/**
 * Cross-device sync.
 *
 * Two devices, one account, and no server of ours: the settings and history
 * this script accumulates live in IndexedDB, which is per-browser, so a second
 * machine starts empty and a reinstall starts empty again. This carries them
 * across via a single private GitHub gist that the user owns, using a personal
 * access token they supply.
 *
 * The conflict model is deliberately small. Every payload carries an
 * `exportedAt` and — since `KEY_LAST_SYNCED_SEQ` — a Lamport counter that
 * orders the exchanges when the two devices' clocks disagree; newest wins, and
 * the only case that asks a question is the one
 * where both sides moved: the remote is newer than what this device last
 * exchanged *and* this device has changed since then. Anything else resolves
 * without a dialog, because a sync that interrogates you on startup is a sync
 * you turn off.
 *
 * Applying a payload is not an overwrite. Records that can only grow — chest
 * tallies, market listings, XP series, trial records, labyrinth runs — are
 * combined with this device's copy key by key (see `sync-payload.js` and
 * `utils/sync-merge-registry.js`), because there is no reading of "take the
 * remote copy" under which throwing away entries the remote has never seen is
 * what anyone meant. What the conflict dialog actually decides is the fate of
 * the records that *cannot* be combined — settings, watchlists, plans — and
 * whether the union goes straight back up to the gist.
 *
 * "Has this device changed" is answered by fingerprinting the payload. An
 * automatic push first asks a write counter (`sync-dirty.js`, fed by
 * `storage.onWrite`) whether anything synced was written since a build last
 * matched the stored fingerprint, and skips the build when nothing was: the
 * build serializes and hashes every synced store on the main thread, and most
 * ticks it would only confirm that nothing moved.
 *
 * Everything fails soft. A missing token, a spent rate limit, a plane with no
 * wifi — each is a toast and a no-op, never a thrown error into whatever called
 * us, and never a partial write.
 */

import config from '../../core/config.js';
import settingsHistory from '../../core/settings-history.js';
import settingsStorage from '../../core/settings-storage.js';
import connectionState from '../../core/connection-state.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import { GAME } from '../../utils/selectors.js';
import storage from '../../core/storage.js';
import { summarizeSync } from './sync-diagnostics.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { showToast } from '../../utils/toast.js';
import { askChoice } from '../../utils/choice-dialog.js';
import {
    GistError,
    findSyncGist,
    inspectSyncGist,
    readGistHead,
    readSyncGist,
    readSyncGistRevision,
    writeSyncGist,
    chunkPayload,
    clearRawFileCache,
} from './gist-client.js';
import { compressionAvailable, gzipText, gunzipToText } from './sync-compress.js';
import { isServerKind, parseGistId, serverKind, serverName, wrongServerMessage } from './sync-server.js';
import {
    encryptText,
    encryptBytes,
    decryptText,
    decryptBytes,
    bytesToBase64,
    base64ToBytes,
    clearSplitKeys,
} from './sync-crypto.js';
import { createSplitSource, createVerbatimSplitSource, unpackSplit } from './sync-split.js';
import { isSplitManifest, withoutLayoutFields } from './sync-layout.js';
import { gistCleanable } from './sync-devices.js';
import { scriptVersion } from '../../utils/script-version.js';
import {
    buildPayloadJSON,
    applyPayload,
    retryPendingDisplacedDeletes,
    contentHash,
    contentHashSliced,
    hashPayload,
    parsePayloadSliced,
    addsToRemoteSliced,
    mergeForUploadSliced,
    wholeKeyHashesSliced,
    exchangeBaselineSliced,
    registeredKeysDivergeSliced,
    trimmedRegisteredKeys,
    restampRestoredSettings,
    learnExternalKeysFromTextSliced,
    assertExternalKeysSaved,
    RESTORED_BASELINE,
} from './sync-payload.js';
import { syncPhase } from './sync-phase.js';
import { DAMAGED_SYNC_RECORD_NOTICE } from './sync-notices.js';
import { repairFromGist, rebuildExternalKeys } from './sync-repair.js';
import { KEY_EXTERNAL_KEYS } from './sync-external-keys.js';
import {
    startSyncDirtyTracker,
    syncWriteGeneration,
    syncColdWriteGeneration,
    markSyncClean,
    unchangedSinceClean,
    onlyHotSinceClean,
} from './sync-dirty.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { flushPersistedRecords } from '../../utils/persisted-record.js';
import { stableStringify } from '../../utils/stable-stringify.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import {
    buildPullSummary,
    beginPullTiming,
    finishPullTiming,
    formatPullSummaryLine,
    rememberPullSummary,
    clearPullSummary,
    lastPullSummary,
} from './pull-summary.js';
import { openPullSummaryPanel } from './pull-summary-panel.js';
import { askSyncWho, formatSyncWho, startSyncWhoResponder } from './sync-who.js';
import { latchedRecordLabels } from './pull-report.js';
import { recordReloadPrompt } from '../../core/reload-log.js';

const STORE = 'settings';

/** Which gist this device is using. Never uploaded — see sync-payload.js */
const KEY_GIST_ID = 'toolasha_sync_gistId';

/**
 * Set by "Start a new gist": the next push creates a fresh gist for this
 * server instead of discovering one. Cleared once a gist id is recorded, and
 * by linking or unlinking a gist.
 */
const KEY_START_NEW = 'toolasha_sync_startNewGist';

/**
 * Set by choosing a gist (Gist ID box) or "Start a new gist": automatic pulls
 * apply nothing until a pressed Push or Pull has exchanged with that gist.
 *
 * Choosing a gist forgets the baseline (what this device last exchanged), and
 * without one an automatic pull's merge has nothing to tell "this device moved
 * it" from "the gist moved it" — so every whole-value key would silently take
 * the gist's value. A pressed exchange is where the player decides that
 * (Merge with the gist and push, or Pull). Automatic pushes already wait, as
 * `never-synced`. Cleared by the first exchange recorded. Also set by unlinking (or a gist found gone): the next
 * push rediscovers this server's gist with no baseline, and an automatic pull would apply it over every edit made
 * here since (`localChanged` needs a last hash, which the unlink forgot).
 */
const KEY_LINK_PENDING = 'toolasha_sync_linkPending';

/** `exportedAt` of the payload this device last pushed or pulled */
const KEY_LAST_SYNCED_AT = 'toolasha_sync_lastSyncedAt';

/**
 * Changed by every pull just before it writes a store, whether or not the write then completes.
 *
 * A pull that fails one store leaves the success bookkeeping alone on purpose, yet the stores it did write
 * have changed. A sync waiting on a dialog in another tab compares this along with that bookkeeping (see
 * {@link syncExchangeMark}), so it stands down instead of applying its older download over that write.
 */
const KEY_APPLY_EPOCH = 'toolasha_sync_applyEpoch';

/**
 * When this device last pushed its own data to the gist.
 *
 * Separate from KEY_LAST_SYNCED_AT, which a pull overwrites with the *remote's*
 * exportedAt: after a pull that stamp says "this device applied someone else's
 * export", which is not the same question as "is this device's data in the gist".
 * Written only on a successful push.
 */
const KEY_LAST_PUSHED_AT = 'toolasha_sync_lastPushedAt';

/**
 * Lamport counter of the payload this device last pushed or accepted.
 *
 * `exportedAt` is stamped from the pushing device's wall clock, and a clock an
 * hour fast puts an hour of the future in the gist. Every other device records
 * that stamp as `lastSyncedAt`, and every correctly stamped payload after it
 * reads as older — so sync stops applying anything, for an hour, while saying
 * it is up to date. Nothing is destroyed (every merge is a union or a per-field
 * max), which is why it went unnoticed; it just stops.
 *
 * The counter orders the exchanges instead of the clocks: a push carries one
 * above everything this device has seen, and accepting a pull raises this
 * device to the counter it accepted. It decides a comparison only when BOTH
 * sides carry one, so a gist or a device that predates it is unaffected — see
 * {@link isNewer}.
 *
 * Device-local like the rest of this bookkeeping, and under the same
 * `toolasha_sync_` prefix, which is what keeps it out of every payload
 * (`LOCAL_ONLY_KEY_PREFIXES` in sync-payload.js) and per device rather than
 * per account. A counter taken from a payload would be another device's clock.
 */
const KEY_LAST_SYNCED_SEQ = 'toolasha_sync_lastSyncedSeq';

/** Fingerprint of that payload, so local drift since then is detectable */
const KEY_LAST_HASH = 'toolasha_sync_lastHash';

/** Remote payload still has records held back by an unreadable local merge base. */
const KEY_MERGE_HELD = 'toolasha_sync_mergeHeld';

/**
 * Set when an automatic push merged the gist into its upload instead of into
 * this device: the gist then holds another device's changes this device has
 * not applied. `{since}` — the stamp of that push.
 *
 * While it is set, every automatic push merges again (a plain one would drop
 * those changes from the gist), and the next startup or manual pull applies
 * the gist even though its counter is this device's own. Cleared by a pull
 * that applies, and by a pressed Push, which replaces the gist by design.
 */
const KEY_UNAPPLIED = 'toolasha_sync_unapplied';

/**
 * Manifest field: the content is a pre-3.65 stale copy (see `writtenUnraised`) that a restore put back under a
 * raised counter and a `basedOn` of its own. `true` when set. An older build ignores a manifest field it does not
 * know, and the next push by any build writes a manifest without it.
 */
const UNRAISED_COPY = 'unraisedCopy';

/**
 * Manifest field: `[[store, key], ...]`, the whole-value keys whose value in this gist came from a pre-3.65 stale
 * copy, when a folded restore (`_restoreFolded`) put back such a copy together with newer builds' writes. Those
 * keys alone keep this device's value; a newer build's value of any other key is a real edit and is taken. An
 * older build ignores it, and the next push by any build writes a manifest without it.
 */
const UNRAISED_KEYS = 'unraisedKeys';

/**
 * The gist version (a `history` entry) this device's last push produced.
 *
 * GitHub takes every gist write unconditionally, so another device's write
 * can replace this device's without either seeing the other. The replacing
 * device checks its own write (see `_recoverReplaced`); this is how the
 * replaced one can tell too: a newer gist whose manifest is `basedOn` a
 * version older than this push was written by a device that never saw it.
 */
const KEY_LAST_PUSHED_VERSION = 'toolasha_sync_lastPushedVersion';

/**
 * The commit that carried this device's last push's manifest, when a part repair landed right on it and so
 * moved {@link KEY_LAST_PUSHED_VERSION} one above (see gist-client `repairMissingParts`); null otherwise. Recorded
 * only when that commit was read back holding the manifest the push sent. A device that listed the gist between
 * the two is based on it and has seen the push. Written with KEY_LAST_PUSHED_VERSION on every push; a build that
 * does not know it ignores it, and without it the check reads as it always did.
 */
const KEY_LAST_PUSHED_MANIFEST_VERSION = 'toolasha_sync_lastPushedManifestVersion';

/** Re-merges one push makes after finding its write replaced someone else's, before it gives up */
const MAX_RACE_ROUNDS = 2;

/**
 * Each whole-value key's hash at this device's last exchange — the common
 * ancestor the merge asks "which side moved this?" of. See `wholeKeyHashes`.
 */
const KEY_BASELINE = 'toolasha_sync_baseline';

/**
 * "Merge and push" remembered for a pressed Push that would trim: `{gistId, scope}` of the answer.
 * Device-local like the rest of this bookkeeping. Honored only for the same gist and scope, and cleared
 * when the token, the scope or the gist link changes, so a new situation is asked about afresh.
 */
const KEY_MERGE_ON_TRIM = 'toolasha_sync_mergeOnTrim';

/** How many chunk files the gist holds, so a shrinking payload can delete the rest */
const KEY_CHUNK_COUNT = 'toolasha_sync_chunkCount';

/**
 * The last gist version this device saw: `{gistId, etag, files, current}`.
 *
 * `etag` and `files` (size by file name) always come from the same response,
 * so a 304 to a conditional request proves the gist still holds exactly those
 * files — which is what lets a push skip downloading the whole gist to learn
 * which chunks are orphans.
 *
 * `current` says more: this device's data already reflects that version,
 * because it pushed it or pulled it to a conclusion ("not newer", or a complete
 * apply). Only then may a silent pull send the ETag and take a 304 as "nothing
 * to do". A pull that stood down, failed to decrypt or applied partly leaves
 * it false, so the next one downloads and tries again.
 */
const KEY_GIST_VERSION = 'toolasha_sync_gistVersion';

/**
 * This device's id in the gist manifest's device record (see sync-devices.js): random, made at the first
 * write that needs it, and never synced (`toolasha_sync_` stays on the device). Kept across an unlink: it names
 * the device, not the gist.
 */
const KEY_DEVICE_ID = 'toolasha_sync_deviceId';

/**
 * The layout a device that never chose one packs first: `{gistId, split}`, the layout its last push to that gist
 * settled on (split too when a switch to split was refused at a gist ceiling, so the next push tries split first
 * and falls back once, rather than packing chunks, split and chunks). Only a first guess: a wrong one costs a
 * repack (the `layout` GistError), never a write in the wrong layout.
 */
const KEY_WRITE_LAYOUT = 'toolasha_sync_writeLayout';

/**
 * `{gistId}`: an automatic split write to that gist replaced pushes another device wrote meanwhile, and no write
 * since has put the gist back in chunks. A replaced push may be an older build's, which cannot read split; the run
 * that wrote split folds it back in chunks, but a run that stops first (superseded, raced out, a failed rewrite)
 * left the gist split. While this is set, a device following the gist writes chunks to it. Set before anything
 * else after such a write lands; cleared only with a landed write in chunks, or a rewrite that found every
 * replaced push split. Device-local, like all `toolasha_sync_` bookkeeping.
 */
const KEY_CHUNKS_OWED = 'toolasha_sync_chunksOwed';

/**
 * How often auto-sync considers pushing.
 *
 * Long, on purpose. A tick after any synced write rebuilds the payload to
 * fingerprint it, which for the `everything` scope is a full database read;
 * doing that every minute would be a visible stutter in exchange for freshness
 * nobody asked for. A tick with no write since the last clean build skips it
 * (see `sync-dirty.js`).
 */
/**
 * What this tab's sync did and why, newest last: leadership changes, the schedule starting, and every
 * operation's outcome. Silent ticks report nothing on screen — `another-tab`, `busy`, `unchanged`,
 * `not-modified` — so this is the only record of why an automatic sync made no request.
 * Read it from the console with `Toolasha.debug.syncTrace()`.
 */
const syncTrace = [];
const SYNC_TRACE_LIMIT = 100;

/**
 * Record one sync event for `getSyncTrace`.
 * @param {string} event - What happened
 * @param {Object} [detail] - Anything that says why
 */
function traceSync(event, detail = {}) {
    syncTrace.push({ at: new Date().toISOString(), event, ...detail });
    if (syncTrace.length > SYNC_TRACE_LIMIT) syncTrace.shift();
}

/**
 * This tab's recent sync events, oldest first.
 * @returns {Array<Object>} A copy of the trace
 */
/**
 * Which tab leads sync, asked of every open game tab. For the console: `Toolasha.debug.syncLeader()`.
 * @returns {Promise<string>} One line per tab, the leader first
 */
export async function askSyncLeader() {
    const answers = await askSyncWho();
    let locksHeld = null;
    try {
        const state = await navigator.locks?.query?.();
        if (state) locksHeld = (state.held || []).filter((lock) => lock.name === LEADER_LOCK).length;
    } catch {
        locksHeld = null;
    }
    return formatSyncWho(answers, { locksHeld });
}

export function getSyncTrace() {
    return syncTrace.map((entry) => ({ ...entry }));
}

/**
 * The performance export's view of sync: recent trace, leadership, held-back markers, last good push and pull.
 * @returns {Promise<Object>} See `summarizeSync`
 */
export async function getSyncDiagnostics() {
    return summarizeSync({
        trace: syncTrace,
        isLeader: syncManager.isLeader,
        enabled: config.getSetting('sync_enabled', false),
        readKey: (key) => storage.tryGet(key, STORE),
    });
}

export const AUTO_PUSH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The longest the interval push to a chunk-layout gist holds back changes to hot records alone (see
 * `_mayHoldHotOnly`), counted from this device's last landed push. A chunk write re-uploads the whole payload,
 * several megabytes, for an XP series or queue snapshot that changes on nearly every tick.
 */
export const HOT_ONLY_PUSH_EVERY_MS = 60 * 60 * 1000;

/** How long after the settings land a startup pull that stood down for a switch waits for the dust */
const OWED_PULL_DELAY_MS = 5 * 1000;

/**
 * How long the connection banner has to stay, and between later looks at it, before it is taken for a takeover.
 * A switch passes through the same banner on its way to the next character's socket. A takeover's banner
 * stays, so this costs a real takeover next to nothing: the phone's first startup pull is twenty seconds off.
 */
const HANDOFF_SETTLE_MS = 1500;

/** How many looks a banner gets while a switch seems under way, before it is left alone */
const HANDOFF_MAX_LOOKS = 20;

/**
 * Startup pulls, staggered. One pull twenty seconds in raced the handoff: a
 * phone logging in pulls before the tab it kicked has finished pushing, and
 * misses it by seconds. The retries are nearly free when the gist has not
 * changed: a silent pull of a version this device already has is a conditional
 * request that GitHub answers 304, with no body (see KEY_GIST_VERSION).
 */
const STARTUP_PULL_DELAYS_MS = [20 * 1000, 80 * 1000, 200 * 1000];

/** The periodic silent pull sits between the pushes rather than beside them. */
const AUTO_PULL_OFFSET_MS = Math.floor(AUTO_PUSH_INTERVAL_MS / 2);

/**
 * The character whose settings the manager last saw load. The manager is started once per page (settings-ui.js)
 * and lives through every switch, so a settings load naming another character is how it learns of one; see
 * `_noteCharacter`. Module-scoped so a test's `cleanup()` and re-`initialize()` still reads as the same page.
 */
let lastCharacterId = null;

/**
 * Web Lock held by the one tab that runs the automatic schedule. Separate from
 * the `toolasha-sync` operation lock, which every push and pull takes briefly.
 */
const LEADER_LOCK = 'toolasha-sync-leader';

/**
 * The apply's deleted keys with the ones this pull landed before it.
 * @param {Record<string, string[]>|undefined} deleted - Keys per store from the apply
 * @param {Array<{store: string, key: string}>} landed - Records deleted before the apply
 * @returns {Record<string, string[]>}
 */
function withDeleted(deleted, landed) {
    const all = { ...deleted };
    for (const { store, key } of landed) all[store] = [...(all[store] || []), key];
    return all;
}

/**
 * What a pull that applied nothing still has to say when it landed deletes an earlier pull owed.
 * @param {Array<unknown>} keys - The records deleted now
 * @returns {string} A sentence to append, or ''
 */
function deletedNote(keys) {
    if (!keys.length) return '';
    return ` ${keys.length} older record${keys.length === 1 ? ' was' : 's were'} deleted.`;
}

/** A sync busy longer than this is wedged, and a new one may take over. */
const BUSY_STUCK_MS = 5 * 60 * 1000;

/** How long Restore Backup waits for a running sync, here or in another tab, before it refuses */
const RESTORE_WAIT_MS = 60 * 1000;

class SyncManager {
    constructor() {
        this.timers = createTimerRegistry();
        this.busy = false;
        this.isInitialized = false;
        this.settingListeners = [];
        /** This tab's claim on {@link LEADER_LOCK}, held or queued; null when none */
        this.leadership = null;
        /** Whether this tab currently runs the automatic schedule under the leader lock */
        this.isLeader = false;
        /** A page-load pull stood down for a settings reload, owed once it lands. It cannot wait for an interval */
        this.startupPullOwed = false;
        /** Timer running the owed pull, or null */
        this.owedTimer = null;
        /** Timer for the next look at the connection banner, or null */
        this.handoffTimer = null;
        /** How many looks the banner has had since the last sign of a takeover */
        this.handoffLook = 0;
        /** Stops the settings-loaded listener */
        this.settingsLoadedOff = null;
        /**
         * What this tab's last push sent, held for the next upload merge (see `_heldRemote`): `{gistId,
         * version, manifest, chunks, server}` — the wire chunks, the strings the gist client's raw cache
         * also keeps. One payload at most; dropped on every new write, a pull that downloads, sync off,
         * a token or passphrase change, a character switch and any gist link change.
         */
        this.heldUpload = null;
        /** Why each half last failed, `{at, why, saving}`, until it works again. Memory only: what this tab saw */
        this.lastFailure = { push: null, pull: null };
        /** When a pull last failed to save all of its download, or null. Only a reload ends it; see `_doPull` */
        this.unsavedPullAt = null;
        /** The token of a pull whose player chose to keep this device and push: what it did was a push */
        this.pushInstead = null;
        /** When a pull in this tab last worked (a pull's stored stamp is the gist's own time), or null */
        this.lastPullAt = null;
        /** A returned failure's own message, for the status line; the outcome carries only its reason */
        this.quietWhy = null;
        /** Failures told and not over: `{label, kind, key, toast}`; see `_halfWorked` */
        this.failureNotices = [];
        /** The held-back records last named on screen; see `_doPull` */
        this.heldSaid = null;
        /** A rate limit GitHub named an end for, `{from, until}` on this device's clock, or null */
        this.rateLimit = null;
    }

    /**
     * Start the feature. Safe to call when sync is off — it wires the setting
     * listeners and returns, so turning sync on later does not need a reload.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isInitialized) return;
        this.isInitialized = true;

        // Answers `Toolasha.debug.syncLeader()` asked from any tab
        this.whoStop?.();
        this.whoStop = startSyncWhoResponder(() => ({
            character: dataManager.getCurrentCharacterName?.() ?? null,
            isLeader: this.isLeader,
            enabled: config.getSetting('sync_enabled', false),
            visible: typeof document !== 'undefined' ? document.visibilityState : null,
        }));

        const restart = () => {
            traceSync('restart', { enabled: config.getSetting('sync_enabled', false) });
            // Sync switched off: the chunks kept for the next read are only memory now
            if (!config.getSetting('sync_enabled', false)) {
                clearRawFileCache();
                this._dropHeldUpload();
            }
            this.timers.clearAll();
            this._releaseLeadership();
            this.handoffUnregister?.();
            this.handoffUnregister = null;
            this.hiddenUnregister?.();
            this.hiddenUnregister = null;
            this.owedTimer = null;
            this.handoffTimer = null;
            // Its rearm was among the timers just cleared; held, it would stop every later takeover's push
            this.handoffPushed = false;
            this._startAuto();
            this._watchHandoff();
            this._watchHidden();
            this._scheduleOwed();
        };
        for (const key of ['sync_enabled', 'sync_auto', 'sync_onSwitch']) {
            config.onSettingChange(key, restart);
            this.settingListeners.push([key, restart]);
        }
        // A different token or scope is a different situation: the remembered "Merge and push" no longer applies
        const forgetMergeChoice = async () => {
            try {
                await rememberLocal({ [KEY_MERGE_ON_TRIM]: null });
            } catch (error) {
                console.warn('[Sync] Could not clear the remembered merge choice:', error);
            }
        };
        for (const key of ['sync_token', 'sync_scope']) {
            config.onSettingChange(key, forgetMergeChoice);
            this.settingListeners.push([key, forgetMergeChoice]);
        }
        // Another token may reach another account's gists: nothing read with the old one is kept
        const forgetChunks = () => {
            clearRawFileCache();
            // Whether this one works is news, whatever was said of the last; so is any limit on it
            this._forgetAuthNotices();
            this.rateLimit = null;
        };
        config.onSettingChange('sync_token', forgetChunks);
        this.settingListeners.push(['sync_token', forgetChunks]);
        // The held upload is only ever read as the gist this device's last push left: another token or
        // passphrase is a different situation, and it is let go rather than reasoned about
        // The split layout's derived keys are kept per passphrase; an old passphrase's are let go with it
        const dropHeld = () => {
            this._dropHeldUpload();
            clearSplitKeys();
        };
        for (const key of ['sync_token', 'sync_passphrase']) {
            config.onSettingChange(key, dropHeld);
            this.settingListeners.push([key, dropHeld]);
        }
        // Whether this passphrase works is news, whatever was said of the last
        const forgetPassphrase = () => this._forgetPassphraseNotices();
        config.onSettingChange('sync_passphrase', forgetPassphrase);
        this.settingListeners.push(['sync_passphrase', forgetPassphrase]);

        // This instance outlives a character switch, so this runs for every load
        this.settingsLoadedOff =
            config.onSettingsLoaded?.(() => {
                this._noteCharacter();
                this._scheduleOwed();
            }) ?? null;

        this._startAuto();
        this._watchHandoff();
        this._watchHidden();
        this._scheduleOwed();

        // Offered only when a push or pull could actually succeed. Asked
        // fresh each time the palette opens rather than once here: sync is
        // configured from the settings panel, without a re-initialise
        registerCommand({
            name: 'Sync push',
            hint: 'Push settings and data to GitHub now',
            run: () => this.push(),
            when: () => this.isConfigured(),
        });
        registerCommand({
            name: 'Sync pull',
            hint: 'Pull the GitHub copy onto this device',
            run: () => this.pullKeepingSettings(),
            when: () => this.isConfigured(),
        });
        registerCommand({
            name: 'Sync pull summary',
            hint: 'What the last pull on this device reconciled',
            run: () => openPullSummaryPanel(),
            when: () => Boolean(lastPullSummary()),
        });

        this._noteCharacter();
    }

    /**
     * Forget the last pull's summary when the character has changed. The summary describes what this device
     * downloaded, not what this character owns; carrying it across a switch would put one character's pull on
     * another character's screen. A settings reload of the same character (a sync pull's, a retry) keeps it.
     * A pull finishing inside the switch window loses its summary to the arriving load; one finishing after
     * that load records it on the new screen, where it is still true: what it wrote is every character's.
     * @private
     */
    _noteCharacter() {
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        if (characterId === null) return;
        if (lastCharacterId !== null && characterId !== lastCharacterId) {
            clearPullSummary();
            this._dropHeldUpload();
        }
        lastCharacterId = characterId;
    }

    /**
     * Stop timers and setting listeners.
     *
     * Nothing in the page calls this: the manager starts once per page load (settings-ui.js) and runs across
     * character switches by design. Tearing it down on a switch would drop the takeover watch exactly when a
     * takeover during the switch is waiting for the switch's signs to clear (`_lookAtHandoff`), and would
     * cancel a pull whose writes are every character's anyway. It stays as the teardown tests and any future
     * caller use.
     */
    cleanup() {
        // A GitHub request may still be pending. Invalidate that operation's
        // ownership token so it cannot apply its pull after teardown. `busy`
        // itself stays held: an import already under way cannot be stopped, and
        // without Web Locks this flag is the only thing keeping another push
        // from uploading a half-imported database.
        // The cancelled operation's own `finally` releases it.
        if (typeof this.busy === 'number') this.lastCancelledToken = this.busy;
        unregisterCommand('Sync push');
        unregisterCommand('Sync pull');
        unregisterCommand('Sync pull summary');
        this.whoStop?.();
        this.whoStop = null;
        this.handoffUnregister?.();
        this.handoffUnregister = null;
        this.hiddenUnregister?.();
        this.hiddenUnregister = null;
        this.handoffPushed = false;
        // Timers first: a waiting tab takes the schedule over as soon as the
        // leader lock goes, and this tab's intervals must already be dead
        this.timers.clearAll();
        this.owedTimer = null;
        this.handoffTimer = null;
        this._releaseLeadership();
        this.settingsLoadedOff?.();
        this.settingsLoadedOff = null;
        for (const [key, callback] of this.settingListeners) config.offSettingChange(key, callback);
        this.settingListeners = [];
        clearRawFileCache();
        clearSplitKeys();
        this._dropHeldUpload();
        this.isInitialized = false;
    }

    /**
     * Whether sync is switched on and has something to authenticate with.
     * @returns {boolean} True when a push or pull could succeed
     */
    isConfigured() {
        return Boolean(config.getSetting('sync_enabled', false) && this._token());
    }

    /**
     * Push local data to the gist.
     * @param {Object} [options] - Options
     * @param {boolean} [options.silent=false] - Skip when nothing changed, and
     *   only speak up on failure. Used by the interval.
     * @param {boolean} [options.unattended=false] - Nobody pressed a button for this push (the
     *   interval, a session handoff): it never removes the gist's encryption
     *   and never writes a gist it could not list. See `writeSyncGist`.
     * @param {boolean} [options.hourly=false] - The interval's push: with `silent`, it may hold back changes to
     *   hot records alone for up to an hour (see `_mayHoldHotOnly`). Every other push, the session handoff's
     *   included, goes up at once
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     */
    async push({ silent = false, unattended = false, hourly = false } = {}) {
        const heldBack = this._holdForSettings('push', silent);
        if (heldBack) return heldBack;
        return this._run('push', silent, (opToken) =>
            this._withScope(opToken, () => this._doPush(silent, opToken, unattended, null, 0, { hourly }))
        );
    }

    /**
     * The sync scope as stored for the device, read now. `sync_scope` lives in the device-wide shared settings
     * map, and a tab keeps the value it loaded until a reload: a leader opened before the scope changed would
     * build a settings-only payload over an "everything" gist, or apply a pull under the old scope. A stored map
     * that cannot be read, or holds no usable entry, leaves this tab's value.
     * @returns {Promise<'settings'|'everything'>} The scope
     * @private
     */
    async _readScope() {
        let scope = config.getSetting('sync_scope', 'settings');
        try {
            const { readable, entry } = await settingsStorage.readSharedSetting('sync_scope');
            if (readable && (entry?.value === 'settings' || entry?.value === 'everything')) scope = entry.value;
        } catch (error) {
            console.warn('[Sync] Could not read the stored sync scope; using this tab’s:', error);
        }
        return scope;
    }

    /**
     * Run one operation (a push or a pull, with whatever merge or push-back it leads to) under one scope, read
     * once at its start: two reads could disagree mid-operation.
     * @param {number} opToken - The operation's ownership token
     * @param {() => Promise<*>} operation - The operation
     * @returns {Promise<*>} Its outcome
     * @private
     */
    async _withScope(opToken, operation) {
        this._opScopes ??= new Map();
        this._opScopes.set(opToken, await this._readScope());
        try {
            return await operation();
        } finally {
            this._opScopes.delete(opToken);
            this._opBuilds?.delete(opToken);
        }
    }

    /**
     * The scope an operation runs under (see {@link _withScope}); this tab's value for a call made outside one.
     * @param {number} opToken - The operation's ownership token
     * @returns {'settings'|'everything'} The scope
     * @private
     */
    _scopeFor(opToken) {
        return this._opScopes?.get(opToken) ?? config.getSetting('sync_scope', 'settings');
    }

    /**
     * The upload itself, with no guard around it.
     *
     * Split out from `push()` so the conflict dialog's "keep this device" can
     * reach it: calling `push()` from inside a running `pull()` would be turned
     * away by the same `busy` flag that is protecting the pull, and the user's
     * choice would silently do nothing.
     *
     * @param {boolean} silent - Skip an unchanged payload, and say nothing on success
     * @param {number} [opToken] - This call's `busy` ownership token, from `_run`. Checked
     *   before every write that follows a wait a takeover could have happened during (a
     *   confirmation dialog left open, a hung request) — see `_stillOwns`.
     * @param {boolean} [unattended=false] - Nobody pressed a button for this push; see `push`. An unattended
     *   push that finds the gist ahead of this device merges it into the upload rather than writing over it.
     * @param {{text: string, localText: string, known: Object|null, remoteAdds: boolean, mergeFailed?: boolean,
     *   remoteAt: string|null, remoteSeq: number|null}|null} [merged=null] - An upload `_mergeIntoUpload` built: the merged payload,
     *   this device's own payload it was built from, and the gist version it was merged with. Finding the gist
     *   moved past that version again stands down for the next interval, so one tick merges at most once.
     *   `raceRound` counts the re-merges made after finding this push's write replaced another device's.
     * @param {number} [checkRounds=0] - How many times a pressed Push has found the gist moved since its trim
     *   check and checked again
     * @param {{hourly?: boolean}} [options] - `hourly`: the interval's push, which may hold back changes to hot
     *   records alone (see `push`)
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     * @private
     */
    async _doPush(silent, opToken, unattended = false, merged = null, checkRounds = 0, { hourly = false } = {}) {
        // Every wait below hands the page a frame on a large payload. What they work on cannot move meanwhile:
        // the payload is a string in hand, its fingerprint is of that string, and a write landing later
        // counts toward the next push because the write count was taken before the build. The payload holds
        // every character's keys under their own ids and reads no current character, so no switch can file one
        // character's data under another's; `_stillOwns` is checked again before the write and the record.
        // A previous pull could not read a local history and deliberately held
        // its downloaded counterpart back. Uploading this incomplete union
        // would replace that counterpart in the gist before it can be retried.
        if (await readBookkeeping(KEY_MERGE_HELD, null)) return this._heldBackResult(silent);
        const token = this._token();
        // The stored scope, read once for this whole operation (see `_withScope`)
        const scope = this._scopeFor(opToken);

        // `buildPayloadJSON` reads IndexedDB, and `storage.set` holds a value
        // for three seconds before it gets there — so an unflushed payload is
        // this session's data minus whatever it recorded last. The interval
        // push can shrug that off, because the next tick picks the write up.
        // The push that exists *because* there will be no next tick cannot:
        // the handoff push fires when another device has taken the session
        // over, and would upload a copy with the final seconds cut off, with
        // nothing to ever put them back.
        //
        // An automatic push first asks the write counter (see `sync-dirty.js`)
        // whether anything synced was written since the last build proved this
        // device matched the stored fingerprint. If not, the build would only
        // find that out again, at the cost of serializing every store on the
        // main thread. The count is taken once the flush has landed what was
        // queued — every write is counted again when it commits, so one that
        // is not on disk by then, or lands during the build, counts after it
        // and is never absorbed into the clean point.
        let localPayload = merged?.localText;
        let builtAtGeneration = null;
        // A write in chunks owed to the gist (see KEY_CHUNKS_OWED) is a reason to push with nothing local changed:
        // a switching run superseded by a pull of its own split write leaves this device matching the gist
        const owesChunks = !merged && silent && (await this._chunksOwedToLinkedGist());
        let builtAtColdGeneration = null;
        if (!merged) {
            startSyncDirtyTracker();
            await flushPersistedRecords();
            if (silent && !owesChunks && unchangedSinceClean(scope, await readBookkeeping(KEY_LAST_HASH, null))) {
                return { ok: true, skipped: true, reason: 'unchanged' };
            }
            // The interval's push to a chunk gist, with only hot records written since this device last matched
            // the gist: held for up to an hour (see `_mayHoldHotOnly`)
            if (silent && hourly && !owesChunks && (await this._mayHoldHotOnly(scope))) {
                traceSync('push-held-hot-only');
                return { ok: true, skipped: true, reason: 'hot-only' };
            }
            await storage.flushAll?.();
            builtAtGeneration = syncWriteGeneration(scope);
            builtAtColdGeneration = syncColdWriteGeneration(scope);
            localPayload = await buildPayloadJSON(scope);
            // For the merged upload this build may turn into (see the clean point after the write)
            this._opBuilds ??= new Map();
            this._opBuilds.set(opToken, {
                text: localPayload,
                generation: builtAtGeneration,
                coldGeneration: builtAtColdGeneration,
            });
        }
        // What goes up, and what this device holds. They differ only for a
        // merged upload; the fingerprint remembered is always this device's,
        // because "has this device changed since?" is asked of its own data.
        let payload = merged ? merged.text : localPayload;
        let hash = await contentHashSliced(payload);
        let localHash = merged ? await contentHashSliced(localPayload) : hash;

        if (!merged && silent && !owesChunks && localHash === (await readBookkeeping(KEY_LAST_HASH, null))) {
            markSyncClean({
                generation: builtAtGeneration,
                coldGeneration: builtAtColdGeneration,
                lastHash: localHash,
                scope,
            });
            return { ok: true, skipped: true, reason: 'unchanged' };
        }

        const gistId = await this._resolveGistId(token);

        // A device that has never exchanged with the gist has no idea what it
        // would be overwriting — a fresh phone pushing before its first pull
        // would replace a year of data with an empty database. Ask, with the
        // right answer suggested; the interval never asks, it just declines.
        // A merged upload has folded the gist in already, so it is not asked about again.
        if (gistId && !merged && !(await readBookkeeping(KEY_LAST_SYNCED_AT, null))) {
            if (silent) return { ok: true, skipped: true, reason: 'never-synced' };
            const answer = await this._ask(opToken, {
                title: 'Overwrite the gist?',
                message:
                    'This device has never synced with this gist. Merging combines the gist with this ' +
                    "device's data and pushes the result. Overwriting replaces everything in the gist with " +
                    "this device's data. If this device is the new or empty one, Pull first instead.",
                choices: [
                    { value: 'merge', label: 'Merge with the gist and push', tone: 'primary' },
                    { value: 'push', label: 'Push and overwrite the gist', tone: 'danger' },
                    { value: null, label: 'Cancel' },
                ],
            });
            if (answer !== 'push' && answer !== 'merge') return { ok: true, skipped: true, reason: 'cancelled' };
            // The dialog just above can sit open for as long as the player
            // ignores it — the paradigm case of "wedged" that lets a takeover
            // happen at all (see `_run`). If one did, this push is racing an
            // operation that has already run with a fresher view of both the
            // database and the gist; writing now would stomp whatever it just
            // wrote. Stand down instead of overwriting a newer sync.
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);
            if (answer === 'merge') {
                // Merging keeps only what this device's scope syncs: a Settings-only device merging into a
                // gist that holds histories removes them from it. Said before, not found after
                const remote = await this._readRemote(token, gistId, null, null, null, { refuseOtherServer: true });
                if (!(await this._confirmScopeDrop(remote, scope, opToken))) {
                    return this._stillOwns(opToken)
                        ? { ok: true, skipped: true, reason: 'cancelled' }
                        : this._supersededResult(silent, 'push', opToken);
                }
                return this._mergeIntoUpload(localPayload, opToken, silent, remote, false);
            }
        }

        // A pressed Push overwrites by design, so a device keeping fewer entries
        // of a registered history than the gist holds would cut the gist's copy
        // to its own. Ask first. One gist download, for a rare user-initiated
        // action; a gist that cannot be read here is left to the push's own refusals.
        // The version that check read is the one the answer applies to: the write below is held to it
        let checked = null;
        if (!unattended && !merged && gistId) {
            const asked = await this._askBeforeTrimming(token, gistId, localPayload, scope, opToken);
            // The download named key prefixes another script registered that
            // this device had not heard of: what goes up is the rebuild that
            // carries them, or this push would erase them from the gist
            if (asked.localPayload && asked.localPayload !== localPayload) {
                localPayload = asked.localPayload;
                payload = localPayload;
                hash = await contentHashSliced(payload);
                localHash = hash;
            }
            if (asked.choice === 'cancel') return { ok: true, skipped: true, reason: 'cancelled' };
            if (asked.choice === 'superseded') return this._supersededResult(silent, 'push', opToken);
            if (asked.choice === 'merge') {
                return this._mergeIntoUpload(localPayload, opToken, silent, asked.remote, false);
            }
            checked = asked.remote?.seen ?? null;
        }

        // The gist holds changes this device has not applied, so an automatic
        // push can only merge: go straight there rather than list the gist to
        // learn it is ahead and then download it again to merge it
        const unapplied = await readBookkeeping(KEY_UNAPPLIED, null);
        if (unattended && unapplied && !merged && gistId) return this._mergeIntoUpload(localPayload, opToken, silent);

        // Nor can it go plain when a registered history here is no longer the
        // copy the gist held at the last exchange: a device keeping 20 sessions,
        // after a startup pull of a gist holding 500, would replace the 500 with
        // its 20. A hash cannot tell an addition from a trim, so this costs one
        // gist download on every automatic push whose histories moved since the
        // last exchange; a push that moved only settings or whole keys stays
        // plain. A pressed Push still means this device's copy (see `push`).
        if (unattended && !merged && gistId) {
            const baseline = await readBookkeeping(KEY_BASELINE, null);
            if (await registeredKeysDivergeSliced(localPayload, baseline)) {
                traceSync('history-diverged');
                return this._mergeIntoUpload(localPayload, opToken, silent);
            }
        }

        // The hash above is always of the plaintext — compression and
        // encryption both change the bytes without changing the data (and a
        // fresh salt makes ciphertext different every push), so hashing
        // anything later in the pipeline would make every payload look changed.
        //
        // Pipeline order is gzip first, encrypt second: JSON compresses ~5-10×
        // and ciphertext does not compress at all. This is what fits the
        // "everything" scope under the gist ceiling.
        //
        // In the split layout (see `sync-split.js`) each part is packed on its own, by the write, once it knows
        // which parts the gist already holds; `chunks` is then the split source.
        // Packed by the write below, in the layout it settles on (see `_writeInLayout`). A rewrite after this
        // device replaced a push in chunks (an older build's, maybe) puts it back in chunks whatever the gist's
        // head (this device's own write) says, unless the layout was chosen
        let layout = await this._writeLayout();
        // Following the gist, the first guess is the layout this device's last push to it settled on: packing the
        // other first is a whole payload compressed for nothing on every push
        if (layout.follows) {
            // Only a hint: a record that cannot be read gives no guess, never a stopped push
            let last = null;
            try {
                const read = await storage.tryGet(KEY_WRITE_LAYOUT, STORE);
                last = read?.found && read.value && typeof read.value === 'object' ? read.value : null;
            } catch (error) {
                console.warn('[Sync] Could not read the remembered write layout; packing the default first:', error);
            }
            if (gistId && last && last.gistId === gistId && typeof last.split === 'boolean') {
                layout = { split: last.split && Boolean(globalThis.crypto?.subtle), follows: true };
            }
        }
        if (layout.follows && merged?.replacedChunks) layout = { split: false, follows: false };
        // An earlier switching write that never finished putting a replaced push back in chunks: this one does. Not in
        // a rewrite round, which knows from the pushes it folded whether any was in chunks (`replacedChunks` above)
        if (layout.follows && gistId && !merged?.raceRound && (await this._chunksOwed(gistId))) {
            layout = { split: false, follows: false };
        }
        // The first guess packed here, before the last ownership checks, as it always was
        const firstPacking = await this._packForWrite(payload, layout.split);
        let chunks = firstPacking.chunks;
        // This device in the manifest's record of builds. A rewrite after replacing other devices' pushes starts
        // the record again: the base it carries forward (this device's own write) never saw the replaced writers
        const device = await this._deviceStamp(Boolean(merged?.raceRound));
        const previousChunks = Number(await readBookkeeping(KEY_CHUNK_COUNT, 0)) || 0;

        const exportedAt = new Date().toISOString();
        // Read here rather than at the top of the method: the never-synced
        // dialog above can sit open for as long as the player ignores it, and
        // a counter read before that wait would be one a takeover has since
        // moved past. (A takeover is stood down on by `_stillOwns` below
        // anyway; this keeps the number itself honest.)
        const lastSeq = readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));
        const lastSyncedAt = await readBookkeeping(KEY_LAST_SYNCED_AT, null);
        const syncSeq = (lastSeq ?? 0) + 1;
        const manifestFor = ({ chunks: packedChunks, compressed, encrypted }) => ({
            toolashaSync: 1,
            scope,
            exportedAt,
            // In the MANIFEST, never the payload. The payload is byte for byte
            // a full backup, restorable by hand through "Restore Backup", and
            // the manifest is the one part of a sync gist that only this
            // feature reads — an older build's `readSyncGist` gates on
            // `toolashaSync` and `chunks` and passes the rest through
            // untouched, so a field it has never heard of costs it nothing.
            syncSeq,
            // Which game server pushed it, so the other one's automatic syncs refuse it
            server: serverKind(),
            // A split write replaces this and the encoding fields with its own (`chunks: 0`, see sync-layout.js)
            chunks: Array.isArray(packedChunks) ? packedChunks.length : 0,
            bytes: payload.length,
            hash,
            ...(compressed ? { compressed } : {}),
            ...(encrypted ? { encrypted } : {}),
        });
        let manifest = null;

        // Before the write: these are pure functions of the two texts, and hashed after it they were a long
        // gap between a write landing and the record of it, for a page close or a takeover to fall into
        const pushedBaseline = merged
            ? await exchangeBaselineSliced(payload, localPayload)
            : await wholeKeyHashesSliced(localPayload);

        // Last check before the write that actually reaches GitHub. Nothing
        // between the top of this method and here normally takes long enough
        // for a takeover to happen without the dialog above, but a stalled
        // storage read or a gist resolution waiting out its request timeout
        // is the same "wedged" shape, just without a dialog to point at.
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);

        // Another tab's pull may have held records back while this payload was
        // being built. The check at the top is too early to cover that.
        if (await readBookkeeping(KEY_MERGE_HELD, null)) return this._heldBackResult(silent);

        // A remembered listing is handed over only when this device's data
        // already reflects it. One it merely saw — a silent pull that stood
        // down on a conflict — can carry a higher counter than this device's,
        // and a 304 against it would hide that counter from the write below,
        // which raises the manifest's counter above the gist's own.
        // A record written before versions carried the manifest's counter and
        // encryption is not handed over either: a 304 against it would leave
        // the write unable to see either one.
        // Nor while the gist holds changes this device has not applied, or
        // when sending a merge: the write must read the gist's manifest to know
        // whether it moved, and a 304 does not carry one.
        // A merge hands over the version it just downloaded: a 304 against it
        // proves the gist did not move while the merge was built, and saves
        // a third download of the same gist
        const known = merged ? merged.known : await this._knownVersion(gistId);
        const usableKnown =
            (merged || (known?.current && !unapplied)) && typeof known?.encrypted === 'boolean' ? known : null;
        // The version a pressed push is held to: with none on record (no ETag came back) there is nothing to hold to
        const heldTo = unattended ? null : (merged ? merged.known : checked) || null;
        const aheadOf = merged ? { at: merged.remoteAt, seq: merged.remoteSeq } : { at: lastSyncedAt, seq: lastSeq };
        // Whatever this write does, the gist is no longer what the held upload describes
        this._dropHeldUpload();
        let written;
        let settledSplit = null;
        let packings = 0;
        try {
            ({ written, settledSplit } = await this._writeInLayout(
                payload,
                layout,
                async (packed, followGist) => {
                    // A second packing (the gist was in the other layout) is a fresh write: the checks made
                    // before the first are made again, since the repack and the listing took time
                    packings += 1;
                    if (packings > 1) {
                        if (!this._stillOwns(opToken)) throw new GistError('superseded', 'Another sync took over.');
                        if (await readBookkeeping(KEY_MERGE_HELD, null)) {
                            throw new GistError('held-back', 'A pull is holding records back.');
                        }
                    }
                    // The manifest and chunks of the packing that went up, for the records below
                    manifest = manifestFor(packed);
                    chunks = packed.chunks;
                    return writeSyncGist(token, gistId, manifest, chunks, previousChunks, usableKnown, {
                        followGist,
                        device,
                        unattended,
                        // Someone pressed Push on a device with no passphrase, over a gist
                        // that is encrypted. That may be meant, but it removes the
                        // encryption for every device, so it is asked rather than done
                        confirmPlaintext: unattended ? null : () => this._confirmPlaintextPush(opToken),
                        // A gist tagged for the other game server: an automatic push is refused
                        // (`wrong-server`, toasted once by `_run`), a pressed one asks
                        server: serverKind(),
                        confirmServer: unattended
                            ? null
                            : (gistServer) => this._confirmOtherServerPush(gistServer, opToken),
                        // An automatic push never overwrites an exchange this device has
                        // not taken: that is how a setting changed on the other device
                        // was lost on both. It merges first (below). A pressed Push
                        // still means "this device's copy", and overwrites.
                        // A changed gist whose manifest gives no order at all — damaged, or
                        // edited by hand — may hold a newer exchange, so it counts as ahead:
                        // the merge then either folds it in or, unable to read it, holds
                        // automatic pushes until someone presses Push
                        // A pressed Push whose gist was read for the trim check, or whose merge was built from a
                        // download, still overwrites that version on purpose, and only that one: a gist that moved
                        // since holds history the answer was never about
                        isAhead: unattended
                            ? (listed) =>
                                  (!merged && Boolean(unapplied)) ||
                                  (Boolean(listed.unordered) && listingMoved(listed, known)) ||
                                  // A manifest GitHub left out of a large gist's answer, at a version this device
                                  // only saw (a silent pull that stood down on it): that version holds an
                                  // exchange not taken here, and nothing in the listing says so
                                  (!merged && Boolean(listed.manifestUnknown) && !known?.current) ||
                                  // A gist that moved since this device last looked, to a counter below this
                                  // device's: an older build writes its own counter plus one without raising it
                                  // over the gist's, so the counter rule below reads that push as old news and
                                  // the write replaced it. It holds an exchange not taken here: merge first
                                  movedBelow(listed, known, aheadOf.seq) ||
                                  isNewer(listed.exportedAt, aheadOf.at, listed.syncSeq, aheadOf.seq)
                            : heldTo
                              ? (listed) => listingMoved(listed, heldTo)
                              : null,
                    });
                },
                firstPacking
            ));
        } catch (error) {
            if (error instanceof GistError && error.kind === 'cancelled') {
                return { ok: true, skipped: true, reason: 'cancelled' };
            }
            // Raised before a second packing went up (see the write above): nothing was written
            if (error instanceof GistError && error.kind === 'superseded') {
                return this._supersededResult(silent, 'push', opToken);
            }
            if (error instanceof GistError && error.kind === 'held-back') return this._heldBackResult(silent);
            if (!unattended && error instanceof GistError && error.kind === 'behind') {
                // The gist moved after what the answer was about was read: look again, and ask again if it
                // would now trim. A merge is rebuilt from the new version.
                if (checkRounds < 3) {
                    if (merged)
                        return this._mergeIntoUpload(localPayload, opToken, silent, null, false, checkRounds + 1);
                    return this._doPush(silent, opToken, false, null, checkRounds + 1);
                }
                if (!silent) {
                    this._trackFailure(
                        'push',
                        showToast('Sync push stopped: the gist kept changing while it was being checked. Try again.', {
                            kind: 'warn',
                            duration: 0,
                        })
                    );
                }
                return { ok: false, reason: 'behind' };
            }
            if (unattended && error instanceof GistError && error.kind === 'behind') {
                if (merged) {
                    console.warn(
                        '[Sync] The gist moved again while a merge was being sent; the next interval merges it.'
                    );
                    return { ok: false, reason: 'behind' };
                }
                return this._mergeIntoUpload(localPayload, opToken, silent);
            }
            // Quietly: this device's pulls of the same gist already fail on the
            // missing passphrase and say so, and a second sticky toast every
            // interval would add nothing but noise. A gist that could not be
            // listed is retried by the next interval.
            if (unattended && error instanceof GistError && ['passphrase', 'unlisted'].includes(error.kind)) {
                console.warn(`[Sync] Skipped an automatic push (${error.kind}): ${error.message}`);
                this.quietWhy = error.message;
                this._noteRateLimit(error.resetAt);
                return { ok: false, reason: error.kind };
            }
            throw error;
        }

        // The upload already landed — that part cannot be undone or is not
        // worth undoing, since the takeover's own more-recent write (if any)
        // will win the next read anyway. What must not happen is THIS call's
        // bookkeeping clobbering whatever the takeover has since recorded:
        // this `exportedAt`/`hash` describe a snapshot from before the wait,
        // and stamping them now would make a perfectly good later sync look
        // unsynced again.
        // What went up and how: the saving the split layout makes is read off these
        traceSync('push-written', {
            ...(written.sent ?? {}),
            // Parts the gist still lacks after this write; the next write sends them again
            ...(written.repairFailed ? { repairFailed: true } : {}),
        });

        // A split write that replaced other devices' pushes owes the gist a write in chunks until a rewrite either
        // makes it or finds every replaced push split. Noted before any exit below, so a run that stops before its
        // rewrite (superseded, raced out, a failed rewrite) leaves the next push to make it
        if (unattended && written.intervening?.length && isSplitManifest(written.manifest) && written.id) {
            if (!(await rememberLocal({ [KEY_CHUNKS_OWED]: { gistId: written.id } }))) {
                console.warn('[Sync] Could not note that the gist owes a write in chunks.');
            }
        }

        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);

        // The manifest as written says whether it is sealed: a split write builds its own encryption record
        const writtenEncrypted = written.manifest?.encrypted ?? manifest.encrypted;

        // Another device wrote between this push's listing and its write, and
        // this write replaced it (GitHub has no conditional update). Fold what
        // was replaced back in and write again, rather than record a success
        // that leaves that device's push stranded.
        if (unattended && written.intervening?.length) {
            return this._recoverReplaced({
                silent,
                opToken,
                token,
                gistId: written.id,
                written,
                uploadedText: payload,
                localPayload,
                exportedAt,
                encrypted: writtenEncrypted,
                merged,
            });
        }

        await this._remember({
            gistId: written.id,
            exportedAt,
            // A merged upload that kept the gist's copy of a record whose fold failed did not carry this
            // device's data, so it is not remembered as handled: the next automatic push merges again.
            // Never null: a pull reads a missing fingerprint as "no local changes" and would skip its
            // conflict check; this value is truthy and matches no real hash
            hash: merged?.mergeFailed ? `unsettled:${localHash}` : localHash,
            // None for a split write: what the chunk count is kept for (orphans of a gist that cannot be listed)
            // is read off a split gist's listing
            chunkCount: Array.isArray(chunks) ? chunks.length : 0,
            // What the manifest actually carries: the write raises it above a
            // gist another device has since moved further along
            syncSeq: Number.isSafeInteger(written.syncSeq) ? written.syncSeq : syncSeq,
            // The write's own response describes the version it produced, which
            // is this device's data by construction. No ETag, no claim: the
            // next read then downloads in full, as it always did.
            // A merged upload holding changes this device has not applied is
            // not this device's data, so not `current`
            // Marked as a write's record when the version is this write's own (see `_headIsOwnWrite`)
            version: writtenVersion(
                gistVersion(written.id, written.etag, written.files, !merged?.remoteAdds, {
                    syncSeq: Number.isSafeInteger(written.syncSeq) ? written.syncSeq : syncSeq,
                    encrypted: writtenEncrypted,
                    version: written.version,
                    server: manifest.server,
                }),
                written
            ),
            // In the same transaction as the counter. Written after it, a page
            // closing between the two kept the advanced counter and lost the
            // note that the gist holds changes not applied here — and the next
            // automatic push, seeing the gist no longer ahead, replaced it
            extra: {
                [KEY_LAST_PUSHED_AT]: exportedAt,
                [KEY_LAST_PUSHED_VERSION]: written.version ?? null,
                [KEY_LAST_PUSHED_MANIFEST_VERSION]: written.manifestVersion ?? null,
                // A merged upload records both what went up and what this device
                // holds (see exchangeBaseline); a plain one, where they are the
                // same, records the one
                [KEY_BASELINE]: pushedBaseline,
                // A merged upload carried changes this device has not applied, or
                // still carries ones an earlier merge did. A plain push replaced
                // the gist with this device's data, so there are none.
                // `remoteAdds` is read off the merged result, which holds
                // whatever an earlier merge left unapplied too
                [KEY_UNAPPLIED]: merged?.remoteAdds ? { since: exportedAt } : null,
                // The first guess of this device's next push to this gist (see KEY_WRITE_LAYOUT)
                [KEY_WRITE_LAYOUT]: written.id ? { gistId: written.id, split: Boolean(settledSplit) } : null,
                // Paid: the gist is in chunks again, or a rewrite folded every replaced push and none was in chunks
                ...(Array.isArray(chunks) || (merged?.raceRound && !merged.replacedChunks)
                    ? { [KEY_CHUNKS_OWED]: null }
                    : {}),
            },
        });
        // What went up, for the next upload merge to fold into instead of downloading it again
        this._holdUpload(written, chunks, payload);

        // The fingerprint just stored is of the payload built above, so the
        // database as it stood then is clean. A merged upload's local text was
        // built by an earlier call in this operation, whose counts it kept: the
        // same text, so the same database. Any other local text (a pressed Push
        // that rebuilt it) leaves the next push to build once to say so.
        const builtFrom = merged ? this._opBuilds?.get(opToken) : null;
        const clean =
            builtAtGeneration !== null
                ? { generation: builtAtGeneration, coldGeneration: builtAtColdGeneration }
                : builtFrom && builtFrom.text === merged.localText
                  ? builtFrom
                  : null;
        if (clean && !merged?.mergeFailed) {
            markSyncClean({
                generation: clean.generation,
                coldGeneration: clean.coldGeneration,
                lastHash: localHash,
                scope,
            });
        }

        if (!silent) {
            showToast(`Synced to GitHub (${scope === 'everything' ? 'everything' : 'settings only'}).`);
        }
        return { ok: true };
    }

    /**
     * The automatic push found the gist ahead of this device: fold the gist
     * into the upload, in memory, and send the result.
     *
     * Merging into local storage instead (a pull) would latch every store it
     * touches until a reload and put "Reload now" on screen — on two devices in
     * use, every quarter hour each, with recording stopped in between. Nothing
     * local is written here; this device takes the other's changes at its next
     * startup pull (`KEY_UNAPPLIED` says there are some).
     *
     * When the merge adds nothing the gist does not already hold, nothing is
     * sent: the loop guard that stops two devices trading one union for ever.
     * A gist it cannot read for want of a passphrase is the refusal the push
     * makes for it — logged, not toasted — and one in a format this build does
     * not read is left alone rather than half merged.
     *
     * @param {string} localText - This device's payload
     * @param {number} opToken - The push's ownership token
     * @param {boolean} silent - Whether to stay quiet on success
     * @param {{manifest?: Object, payload?: string, seen?: Object|null}|null} [downloaded=null] - A download of the
     *   gist the caller just made; used instead of reading it again
     * @param {boolean} [unattended=true] - False for a pressed Merge, so a gist that moves before the write is
     *   merged again rather than left for the next interval
     * @param {number} [checkRounds=0] - How many times a pressed push has already gone round
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     * @private
     */
    async _mergeIntoUpload(localText, opToken, silent, downloaded = null, unattended = true, checkRounds = 0) {
        traceSync('merge-into-upload');
        const token = this._token();
        const gistId = await this._resolveGistId(token);
        let remote;
        try {
            // The other game server's gist is never merged, pressed or not: a merge would carry the
            // other world's data into this one. Refused before its passphrase is asked for; an
            // automatic one is toasted once by `_run`. A pressed plain Push still asks instead
            remote = downloaded?.payload
                ? downloaded
                : ((await this._heldRemote(token, gistId)) ??
                  (await this._readRemote(token, gistId, null, null, null, { refuseOtherServer: true })));
            const tagged = gistServerOf(remote);
            if (tagged && tagged !== serverKind()) {
                throw new GistError('wrong-server', wrongServerMessage(tagged, serverKind()));
            }
        } catch (error) {
            // A pressed merge reports what stopped it, through `_run`
            if (!unattended) throw error;
            if (error instanceof GistError && error.kind === 'passphrase') {
                console.warn(`[Sync] Skipped an automatic merge (passphrase): ${error.message}`);
                this.quietWhy = error.message;
                return { ok: false, reason: 'passphrase' };
            }
            // A gist that is corrupt or in a newer format stays that way until
            // someone pushes over it on purpose (a pressed Push still does).
            // Saying so every interval is noise; once is the record.
            if (error instanceof GistError && error.kind === 'parse') {
                this._logStuckOnce('parse', error);
                this.quietWhy = error.message;
                return { ok: false, reason: 'parse' };
            }
            throw error;
        }
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);

        // The gist named key prefixes another script registered that this
        // device had not heard of. Rebuilt with them, this device's payload
        // carries whatever it holds under them, and the fingerprint remembered
        // below is of a payload with the registry it now has — not of one
        // without it, which every later rebuild would read as a local change
        if (await learnExternalKeysFromTextSliced(remote.payload)) {
            localText = await buildPayloadJSON(this._scopeFor(opToken));
        }

        const baseline = await readBookkeeping(KEY_BASELINE, null);
        // A stale copy from a build older than 3.65: this device's whole-value keys are kept
        const ownSeq = readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));
        // Rows the gist's own evidence proves doubled leave it only once no device writing it would put them back
        const cleanGist = gistCleanable(remote.manifest);
        let merged;
        try {
            merged = await mergeForUploadSliced(localText, remote.payload, baseline, {
                keepLocal: keepLocalFor(remote.manifest, ownSeq),
                cleanGist,
            });
        } catch (error) {
            this._logStuckOnce('unmergeable', error);
            if (!unattended) {
                this._trackFailure(
                    'push',
                    showToast(
                        `Sync push stopped: the gist could not be merged with this device's data ` +
                            `(${error?.message || 'unknown reason'}). Nothing was pushed. "Push and overwrite the ` +
                            'gist" replaces it instead.',
                        { kind: 'error', duration: 0 }
                    )
                );
            }
            return { ok: false, reason: 'unmergeable' };
        }
        // Whatever the gist taught the registry is saved before the result goes up
        await assertExternalKeysSaved();

        // An upload that only sheds stores this device's scope no longer syncs
        // adds nothing, yet is the write that stops every device downloading them
        const changesRemote =
            merged.dropsFromRemote || (await addsToRemoteSliced(merged.text, remote.payload, { cleanGist }));
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);
        // Records whose fold threw went up as the gist's copy alone. This device's data is then not
        // fully exchanged, so no fingerprint of it is remembered below and the next automatic push tries again
        const mergeFailed = merged.mergeFailed?.length ? merged.mergeFailed : null;
        if (mergeFailed) {
            console.warn(
                '[Sync] Some records could not be merged for upload; this device will try again:',
                mergeFailed.map((entry) => entry.label).join(', ')
            );
            if (!unattended) {
                showToast(
                    `Sync could not combine ${mergeFailed.map((entry) => entry.label).join(', ')} with the gist, so ` +
                        "the gist's copy was kept for now. Push again to retry.",
                    { kind: 'warn', duration: 0 }
                );
            }
        }
        if (!changesRemote && !merged.remoteAdds && mergeFailed) {
            // Looks like nothing to exchange, but only because the failed records kept the gist's copy
            return { ok: true, skipped: true, reason: 'merge-failed' };
        }
        if (!changesRemote && !merged.remoteAdds) {
            // The two hold the same data: another device pushed nothing this
            // one lacks. Settle on that version exactly as a pull finding
            // nothing new would, so neither the next startup nor the interval
            // pull imports an identical payload, latches the stores and asks
            // for a reload over nothing.
            const lastSeq = readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));
            const settledHash = await contentHashSliced(localText);
            const settledBaseline = await exchangeBaselineSliced(remote.payload, localText);
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);
            await this._remember({
                gistId,
                exportedAt: remote.manifest?.exportedAt ?? null,
                hash: settledHash,
                chunkCount: Number(remote.manifest?.chunks) || 0,
                syncSeq: advanceSeq(lastSeq, readSeq(remote.manifest?.syncSeq)),
                version: remote.seen ? { ...remote.seen, current: true } : null,
                // The gist's side is what the gist holds, not this device's copy:
                // a history trimmed here to this device's retention, recorded as
                // the gist's, would let the next plain push replace the gist's
                // longer copy with it (see `registeredKeysDiverge`)
                extra: { [KEY_BASELINE]: settledBaseline, [KEY_UNAPPLIED]: null },
            });
            if (!unattended) showToast('Nothing to push: the gist already holds the same data as this device.');
            return { ok: true, skipped: true, reason: 'in-step' };
        }

        if (!changesRemote) {
            // The gist already holds everything here, and more. Nothing to
            // send, but the gist is ahead: note it for the startup pull, and
            // remember this device's data as seen so the next interval does
            // not merge again until something changes here.
            const seenHash = await contentHashSliced(localText);
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);
            await rememberLocal({
                // Not stamped while a fold failed: the next automatic push must build and merge again
                [KEY_LAST_HASH]: mergeFailed ? `unsettled:${seenHash}` : seenHash,
                [KEY_UNAPPLIED]: { since: remote.manifest?.exportedAt ?? null },
                ...(remote.seen ? { [KEY_GIST_VERSION]: remote.seen } : {}),
            });
            if (!unattended) {
                showToast(
                    'Nothing to push: the gist already holds everything this device has, and more. Pull to ' +
                        'take the rest.'
                );
            }
            return { ok: true, skipped: true, reason: 'gist-has-it' };
        }

        // A pressed Merge stays a pressed push, so a gist that moves before the write is merged again
        return this._doPush(
            silent,
            opToken,
            unattended,
            {
                text: merged.text,
                localText,
                known: remote.seen,
                remoteAdds: merged.remoteAdds,
                mergeFailed: Boolean(mergeFailed),
                remoteAt: remote.manifest?.exportedAt ?? null,
                remoteSeq: readSeq(remote.manifest?.syncSeq),
            },
            checkRounds
        );
    }

    /**
     * Log, once per session and cause, that an automatic push is held up by
     * a gist it cannot merge. The gist does not change by itself, so the
     * second interval's line would say nothing the first did not.
     * @param {string} reason - 'parse' or 'unmergeable'
     * @param {Error} error - What was thrown
     * @private
     */
    _logStuckOnce(reason, error) {
        this._stuckLogged = this._stuckLogged || new Set();
        const key = `${reason}:${error?.message ?? ''}`;
        if (this._stuckLogged.has(key)) return;
        this._stuckLogged.add(key);
        console.warn(
            `[Sync] Automatic pushes are held: the gist cannot be merged (${reason}). A pressed Push replaces it.`,
            error
        );
    }

    /**
     * This push's write replaced versions another device wrote after this
     * push listed the gist. Read each back, fold it into what was just
     * written with the same upload merge, and write the result.
     *
     * The rewrite lists against the version just written, so its own check
     * catches a third device writing meanwhile. After `MAX_RACE_ROUNDS` such
     * rounds it stops without recording success: this device stays "changed"
     * (its fingerprint was never moved), so the next interval tries again, and
     * the device whose push is still missing can tell from the gist's
     * manifest (see KEY_LAST_PUSHED_VERSION).
     *
     * @param {Object} state - The push so far
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     * @private
     */
    async _recoverReplaced({
        silent,
        opToken,
        token,
        gistId,
        written,
        uploadedText,
        localPayload,
        exportedAt,
        encrypted,
        merged,
    }) {
        const round = (merged?.raceRound ?? 0) + 1;
        traceSync('write-replaced', { versions: written.intervening.length, round });
        if (round > MAX_RACE_ROUNDS) {
            console.warn('[Sync] Other devices kept writing over this push; the next interval tries again.');
            return { ok: false, reason: 'raced' };
        }

        // More revisions were replaced than one check reads back. The older ones
        // cannot be folded in, and a rewrite built from the newest few would be
        // recorded as a success that leaves them stranded in the gist's history
        // with nothing left to look for them. Undo this write instead, the way
        // an unreadable revision is: the gist is put back as the newest replaced
        // push, a normal revision, so this device's fingerprint stays "changed"
        // and the next interval merges onto it as an ordinary push. Not a hold:
        // nothing about the gist is unmergeable, only this write's view of it.
        if (written.interveningTruncated) {
            console.warn(
                `[Sync] More than ${written.intervening.length} other pushes landed while this one was written; ` +
                    'undid it and will merge onto the latest on the next interval.'
            );
            await this._restoreReplaced(token, gistId, written.intervening.at(-1), written.intervening.slice(0, -1), {
                version: written.version,
                opToken,
            });
            return { ok: false, reason: 'raced' };
        }

        // Folded without the baseline, every key the replaced pushes moved would take their copy over this
        // device's newer one. This write has replaced them already, so they go back, as for a failed fold
        let baseline;
        // This device's counter before this write is recorded: what a replaced write is weighed against
        let ownSeq;
        try {
            baseline = await readBookkeeping(KEY_BASELINE, null);
            ownSeq = readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));
        } catch (error) {
            console.warn(
                '[Sync] Could not read the baseline to fold in the replaced pushes; putting them back:',
                error
            );
            await this._restoreReplaced(token, gistId, written.intervening.at(-1), [], {
                version: written.version,
                opToken,
            });
            return { ok: false, reason: 'storage' };
        }
        let text = uploadedText;
        let remoteAdds = Boolean(merged?.remoteAdds);
        let mergeFailed = Boolean(merged?.mergeFailed);
        // Carried across nested rounds: once a replaced push was in chunks, every rewrite of this push stays in them
        let replacedChunks = Boolean(merged?.replacedChunks);
        for (const version of written.intervening) {
            try {
                // A replaced write from the other game server (a confirmed pressed Push there) is never
                // folded in: that would upload the other world's data as this server's
                const replaced = await this._readRemote(token, gistId, null, null, version, {
                    refuseOtherServer: true,
                });
                // A stale copy from a build older than 3.65 keeps this device's whole-value keys, as the merge does
                const folded = await mergeForUploadSliced(text, replaced.payload, baseline, {
                    keepLocal: keepLocalFor(replaced.manifest, ownSeq),
                });
                text = folded.text;
                // A replaced push in chunks may be an older build's: the rewrite puts it back readable to it
                if (!isSplitManifest(replaced.manifest)) replacedChunks = true;
                if (folded.mergeFailed?.length) mergeFailed = true;
            } catch (error) {
                // The gist goes back to the newest replaced write as it was, which for the usual race is
                // the other server's own; this device records no success, and `_run` says so once.
                // Automatic pushes then find the gist tagged for the other server and are held there
                if (error instanceof GistError && error.kind === 'wrong-server') {
                    console.warn(`[Sync] This push replaced the other game server's write (${version}); undid it.`);
                    await this._restoreReplaced(token, gistId, written.intervening.at(-1), [], {
                        version: written.version,
                        opToken,
                    });
                    throw error;
                }
                // A revision this device cannot read (no passphrase, a corrupt
                // one) or cannot merge (a newer build's format) cannot be folded
                // in, and this write has just replaced it. Left that way, the
                // next interval lists this device's own write as current and the
                // other device's data survives only in the gist's history; an
                // encrypted one is replaced in the clear again at every interval.
                // Put the gist back as it was, under a counter above this write,
                // so the next automatic push finds it ahead and refuses it there
                console.warn(`[Sync] Could not fold in a revision this push replaced (${version}):`, error);
                await this._restoreReplaced(token, gistId, written.intervening.at(-1), [], {
                    version: written.version,
                    opToken,
                });
                if (error instanceof GistError && error.kind === 'passphrase') {
                    this.quietWhy = error.message;
                    return { ok: false, reason: 'passphrase' };
                }
                if (!(error instanceof GistError) || error.kind === 'parse') {
                    this._logStuckOnce('unmergeable', error);
                    return { ok: false, reason: 'unmergeable' };
                }
                return { ok: false, reason: 'raced' };
            }
        }
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'push', opToken);
        // The replaced revisions may have taught the registry prefixes this
        // device could not save: put them back rather than act on it
        try {
            await assertExternalKeysSaved();
        } catch (error) {
            console.warn('[Sync] Could not save what the replaced pushes taught; putting them back:', error);
            await this._restoreReplaced(token, gistId, written.intervening.at(-1), [], {
                version: written.version,
                opToken,
            });
            return { ok: false, reason: 'storage' };
        }
        remoteAdds = remoteAdds || (await addsToRemoteSliced(text, localPayload, { forUpload: false }));

        try {
            return await this._doPush(silent, opToken, true, {
                text,
                localText: localPayload,
                // What was just written is the base of the rewrite
                known: gistVersion(gistId, written.etag, written.files, false, {
                    syncSeq: written.syncSeq,
                    encrypted,
                    version: written.version,
                    server: serverKind(),
                }),
                remoteAdds,
                mergeFailed,
                remoteAt: exportedAt,
                remoteSeq: Number.isSafeInteger(written.syncSeq) ? written.syncSeq : null,
                raceRound: round,
                replacedChunks,
            });
        } catch (error) {
            // A record that became unreadable between the first pass and the rewrite: the first pass has
            // replaced another device's push and nothing here can fold it in. Put it back, as for the
            // baseline read above, so the failure's "nothing was changed" is true of the gist. Marked, so a
            // nested rewrite's restore (the newest revision) is not overwritten by this one's older one
            if (
                error instanceof GistError &&
                error.kind === 'store-unreadable' &&
                !error.gistRestoreTried &&
                this._stillOwns(opToken)
            ) {
                error.gistRestoreTried = true;
                const restored = await this._restoreReplaced(token, gistId, written.intervening.at(-1), [], {
                    version: written.version,
                    opToken,
                });
                // The record's message says the gist's copy is untouched; only a restore that wrote makes it so
                if (!restored) {
                    error.message = String(error.message).replace(
                        "The gist's copy is untouched.",
                        "This push may have replaced another device's push in the gist; that device puts it back at its next sync."
                    );
                }
            }
            throw error;
        }
    }

    /**
     * Whether a write in chunks is owed to the gist this device is linked to, for an automatic push deciding whether
     * it may skip as unchanged. Only a record read and naming that gist counts: one that cannot be read lets the skip
     * stand (pushing on every tick for an unreadable record would cost a full write each time), while the layout
     * step still errs toward chunks on whatever push does run.
     * @returns {Promise<boolean>}
     * @private
     */
    async _chunksOwedToLinkedGist() {
        try {
            const read = await storage.tryGet(KEY_CHUNKS_OWED, STORE);
            if (!read?.found || !read.value?.gistId) return false;
            return read.value.gistId === (await storage.get(KEY_GIST_ID, STORE, null));
        } catch {
            return false;
        }
    }

    /**
     * Whether a write in chunks is owed to this gist (see KEY_CHUNKS_OWED). A record that cannot be read counts as
     * owed: chunks lock nobody out, so the wrong guess costs only a repack.
     * @param {string} gistId
     * @returns {Promise<boolean>}
     * @private
     */
    async _chunksOwed(gistId) {
        try {
            const read = await storage.tryGet(KEY_CHUNKS_OWED, STORE);
            if (!read) return true;
            return Boolean(read.found && read.value && read.value.gistId === gistId);
        } catch (error) {
            console.warn('[Sync] Could not read whether the gist owes a write in chunks; writing chunks:', error);
            return true;
        }
    }

    /**
     * The layout this device's writes use: the setting, and the SubtleCrypto every part's hash needs. The stored
     * value is read at each write from the device-wide map: another tab that switched it wrote the shared map,
     * while this tab's config keeps what it loaded until a reload, and a leader on that stale copy would rewrite
     * the gist in the other layout every time leadership moved. A stored value that cannot be read (or is not
     * stored) leaves the in-memory one, never "off".
     *
     * Only a value a player chose on this device (the device-wide map's own change stamp for it, neither a
     * fill nor a system write; the setting does not sync) is followed as given. Left at its default, the write follows
     * the gist instead (`followGist`, see gist-client `listedLayout`), since a split write over a chunk gist
     * locks out every device on a build older than the split layout. The stored value is then only the first
     * guess, and the layout of a gist that holds nothing yet. A chunk gist whose manifest shows every writer on a
     * build that reads split, for a whole window, is followed into split by an automatic push (see gist-client
     * `writeSyncGist`). Stamps that cannot be read count as no choice.
     * @returns {Promise<{split: boolean, follows: boolean}>} Whether to write split, and whether the gist's own
     *   layout overrides that
     * @private
     */
    async _writeLayout() {
        if (!globalThis.crypto?.subtle) return { split: false, follows: false };
        let on = Boolean(config.getSetting('sync_splitGist', false));
        // The value and whether it was chosen, from one place: the device-wide map and its own stamps. A
        // character map's stamp may describe a value since replaced there (another character's Reset), and
        // pairing it with that value would turn a stale choice of off into a split write nobody chose
        let chosen = false;
        try {
            const { entry, chosen: picked } = await settingsStorage.readSharedSettingChoice('sync_splitGist');
            if (typeof entry?.isTrue === 'boolean') {
                on = entry.isTrue;
                chosen = picked;
            }
        } catch (error) {
            console.warn('[Sync] Could not read the stored split-layout setting; following the gist:', error);
        }
        return { split: on, follows: !chosen };
    }

    /**
     * Whether the interval's push may hold back what changed since this device last matched the gist, for at most
     * {@link HOT_ONLY_PUSH_EVERY_MS} after its last landed push. Only when every one of these holds; anything
     * unknown or unreadable pushes:
     * - every write since the clean point touched hot records only (sync-dirty `onlyHotSinceClean`, which also
     *   needs other tabs' writes to be heard, the stored fingerprint and scope unchanged, and a point under an
     *   hour old). A page load has no clean point, so its first interval push sends whatever the last page left;
     * - this device's last push to the linked gist settled on chunks (`KEY_WRITE_LAYOUT`). A split gist is never
     *   held: its write sends only the changed parts;
     * - the device did not choose split by hand (its next write switches the gist);
     * - the next tick would still fall inside the hour since the last landed push (`KEY_LAST_PUSHED_AT`), by
     *   this device's clock; a stamp in the future or missing pushes.
     * @param {'settings'|'everything'} scope - The operation's scope
     * @returns {Promise<boolean>} True to skip this tick
     * @private
     */
    async _mayHoldHotOnly(scope) {
        try {
            if (!onlyHotSinceClean(scope, await readBookkeeping(KEY_LAST_HASH, null))) return false;
            const gistId = await readBookkeeping(KEY_GIST_ID, null);
            const last = await readBookkeeping(KEY_WRITE_LAYOUT, null);
            if (!gistId || !last || typeof last !== 'object' || last.gistId !== gistId || last.split !== false) {
                return false;
            }
            const layout = await this._writeLayout();
            if (layout.split && !layout.follows) return false;
            const pushedAt = Date.parse(await readBookkeeping(KEY_LAST_PUSHED_AT, null));
            const elapsed = Date.now() - pushedAt;
            if (!Number.isFinite(elapsed) || elapsed < 0) return false;
            return elapsed + AUTO_PUSH_INTERVAL_MS < HOT_ONLY_PUSH_EVERY_MS;
        } catch (error) {
            console.warn('[Sync] Could not tell whether the push may wait; pushing:', error);
            return false;
        }
    }

    /**
     * This device in the gist manifest's device record (see sync-devices.js): its id, made and kept the first
     * time, and the running build. Null when the id cannot be read or kept, and the write then carries no
     * record; the stamp never stops a push.
     * @param {boolean} [reset=false] - Start the record again (this write replaces another device's push)
     * @returns {Promise<{id: string, build: string|null, reset?: boolean}|null>} The writer, or null
     * @private
     */
    async _deviceStamp(reset = false) {
        try {
            let id = await readBookkeeping(KEY_DEVICE_ID, null);
            if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
                const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(16));
                if (!bytes) return null;
                id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
                if (!(await rememberLocal({ [KEY_DEVICE_ID]: id }))) return null;
            }
            return { id, build: scriptVersion(), ...(reset ? { reset: true } : {}) };
        } catch (error) {
            console.warn('[Sync] Could not read this device’s sync id; the push carries no device record:', error);
            return null;
        }
    }

    /**
     * Pack and write a payload in this device's layout, packing again when the gist turns out to be written in
     * the other one (a `layout` GistError, only for a device following the gist). A gist found in chunks is
     * then written in chunks with no further check, since chunks lock nobody out; one found split is followed
     * again, so a gist rewritten in chunks between the two listings is still seen. At most three packs.
     * @param {string} payload - Plaintext payload
     * @param {{split: boolean, follows: boolean}} layout - From `_writeLayout`
     * @param {(packed: {chunks: Array<string>|Object, compressed: ?string, encrypted: ?Object},
     *   followGist: boolean) => Promise<Object>} write - Writes one packing, as `writeSyncGist` would
     * @param {Object|null} [firstPacking] - The first guess, already packed in `layout.split`
     * @returns {Promise<{written: Object, packed: Object, settledSplit: boolean}>} What the write returned, the
     *   packing it sent, and the layout the next push should pack first: the one sent, or split when a switch to
     *   split was refused at a gist ceiling (that push then falls back after one split packing)
     * @private
     */
    async _writeInLayout(payload, layout, write, firstPacking = null) {
        let current = layout;
        let ready = firstPacking;
        let ceilingRefused = false;
        for (;;) {
            const packed = ready ?? (await this._packForWrite(payload, current.split));
            ready = null;
            try {
                const written = await write(packed, current.follows);
                return { written, packed, settledSplit: ceilingRefused || !Array.isArray(packed.chunks) };
            } catch (error) {
                if (!(error instanceof GistError) || error.kind !== 'layout' || !current.follows) throw error;
                if (error.ceiling) ceilingRefused = true;
                // Split needs the SubtleCrypto every part's hash uses, as `_writeLayout` checks; without it, chunks
                const split = error.layout === 'split' && Boolean(globalThis.crypto?.subtle);
                current = { split, follows: split };
            }
        }
    }

    /**
     * What `writeSyncGist` takes for a payload in a layout: the packed chunks with their manifest flags, or a
     * split source that packs each part itself (no flags: the write records its own).
     * @param {string} payload - Plaintext payload
     * @param {boolean} split - Write the split layout
     * @returns {Promise<{chunks: Array<string>|Object, compressed: ?string, encrypted: ?Object}>} What to write
     * @private
     */
    async _packForWrite(payload, split) {
        if (split) {
            return {
                chunks: createSplitSource(payload, { passphrase: this._passphrase() }),
                compressed: null,
                encrypted: null,
            };
        }
        const { body, compressed, encrypted } = await this._packBody(payload);
        return { chunks: chunkPayload(body), compressed, encrypted };
    }

    /**
     * Run a payload through the push pipeline: gzip first, then encrypt with
     * this device's passphrase when it has one.
     * @param {string} payload - Plaintext payload
     * @returns {Promise<{body: string, compressed: ?string, encrypted: ?Object}>} The wire body and its manifest flags
     * @private
     */
    async _packBody(payload) {
        const passphrase = this._passphrase();
        const compressed = compressionAvailable() ? 'gzip' : null;
        const bodyBytes = compressed ? await gzipText(payload) : null;

        let body;
        let encrypted = null;
        if (passphrase) {
            const sealed = compressed
                ? await encryptBytes(bodyBytes, passphrase)
                : await encryptText(payload, passphrase);
            body = sealed.ciphertext;
            encrypted = {
                v: 1,
                algorithm: sealed.algorithm,
                kdf: sealed.kdf,
                iterations: sealed.iterations,
                salt: sealed.salt,
                iv: sealed.iv,
            };
        } else {
            body = compressed ? bytesToBase64(bodyBytes) : payload;
        }
        return { body, compressed, encrypted };
    }

    /**
     * This device's counter, for telling whether a revision a restore puts back is a stale copy. Null when it
     * cannot be read: the restore then goes back unmarked, as before.
     * @returns {Promise<number|null>} The counter
     * @private
     */
    async _ownSeqForRestore() {
        try {
            return readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));
        } catch (error) {
            console.warn('[Sync] Could not read the counter for a restore:', error);
            return null;
        }
    }

    /**
     * Restore the newest replaced revision with the older replaced ones folded
     * into it, so data unique to any of them stays in the gist.
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {string} version - The newest replaced revision
     * @param {Array<string>} older - Older replaced revisions, oldest first
     * @returns {Promise<boolean>} True when the folded restore was written; false leaves the byte restore to the caller
     * @private
     */
    async _restoreFolded(token, gistId, version, older, own = null) {
        try {
            const newest = await this._readRemote(token, gistId, null, null, version);
            const newestServer = gistServerOf(newest);
            // Oldest first, each later revision as the incoming side: a value the merges cannot combine goes
            // to the newest revision, not the oldest. A revision fold, so this device's baseline cannot turn
            // that round, and the result carries the newest revision's scope whatever the older ones synced
            const scope = JSON.parse(newest.payload)?.syncScope ?? 'settings';
            const payloads = [];
            // Whether every replaced push was split: one in chunks may be an older build's, which must still read it
            let allSplit = isSplitManifest(newest.manifest);
            // Which of them are pre-3.65 stale copies: the restore says which keys took their value from one
            // (see UNRAISED_COPY and UNRAISED_KEYS)
            const ownSeq = await this._ownSeqForRestore();
            const manifests = [];
            for (const olderVersion of older) {
                const revision = await this._readRemote(token, gistId, null, null, olderVersion);
                // Two game servers' writes are never folded together: the newest goes back as it was
                const revisionServer = gistServerOf(revision);
                if (revisionServer && newestServer && revisionServer !== newestServer) {
                    console.warn('[Sync] The replaced pushes came from both game servers; not folding them.');
                    return false;
                }
                if (!isSplitManifest(revision.manifest)) allSplit = false;
                manifests.push(revision.manifest);
                payloads.push(revision.payload);
            }
            manifests.push(newest.manifest);
            payloads.push(newest.payload);
            const staleMarker = foldedStaleMarker(manifests, payloads, ownSeq);
            let text = payloads[0];
            for (const incoming of payloads.slice(1)) {
                text = (await mergeForUploadSliced(text, incoming, null, { revisionFold: true, scope })).text;
            }
            // Repacked in the layout this device writes. One that never chose a layout puts the pushes back in
            // theirs, not in its own write's (the gist's head now): chunks unless every replaced push was split
            const layout = await this._writeLayout();
            const { chunks, compressed, encrypted } = await this._packForWrite(
                text,
                layout.follows ? allSplit : layout.split
            );
            // The manifest is the newest revision's, repacked: its size, hash and encoding describe the new body
            const {
                basedOn: _basedOn,
                [UNRAISED_COPY]: _copy,
                [UNRAISED_KEYS]: _keys,
                ...manifest
            } = withoutLayoutFields(newest.manifest);
            await writeSyncGist(
                token,
                gistId,
                {
                    ...manifest,
                    chunks: Array.isArray(chunks) ? chunks.length : 0,
                    bytes: text.length,
                    hash: contentHash(text),
                    ...(compressed ? { compressed } : {}),
                    ...(encrypted ? { encrypted } : {}),
                    ...staleMarker,
                },
                chunks,
                0,
                null,
                // The newest revision's resolved server (an old build's push keeps the marker but not the manifest's word)
                { unattended: true, markerServer: newestServer, isAhead: restoreGuard(own) }
            );
            console.warn("[Sync] Put back the other devices' pushes this device replaced, folded together.");
            return true;
        } catch (error) {
            console.warn(
                '[Sync] Could not fold the replaced pushes together; putting back the newest as it was:',
                error
            );
            return false;
        }
    }

    /**
     * Write a revision this push replaced back over it, byte for byte: its
     * manifest and its chunks as they were, under a counter above the write
     * it undoes. For a revision this device cannot decrypt, read or merge.
     * Best effort: a failure is logged, and the next interval's push is
     * refused or merges as it would have before.
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {string} version - The newest revision the push replaced
     * @param {Array<string>} [older=[]] - Older replaced revisions, oldest first. When given and every one
     *   reads and merges, the restore is the newest folded with them (never this device's own payload, so
     *   the push still backs off); otherwise it is the newest byte for byte
     * @param {{version: string|null, opToken?: number}|null} [own=null] - The write this device made that
     *   replaced them: the restore happens only while the gist's head is still that version
     * @returns {Promise<boolean>} Whether a restore was written
     * @private
     */
    async _restoreReplaced(token, gistId, version, older = [], own = null) {
        // Only while the gist still holds this device's own write. Another device that pushed on top of it has
        // folded in or replaced what this restore would put back, and writing the older revision over theirs
        // would lose their change with nothing to tell their device (its push is then not "replaced"). The
        // replaced device recovers its push through the history instead. An unknown write cannot be told apart
        // from a later one, so it is left too
        try {
            if (!own?.version) return false;
            const head = await readSyncGist(token, gistId);
            if (head?.version !== own.version) {
                console.warn('[Sync] The gist moved on after this push; the push it replaced is not put back over it.');
                return false;
            }
            if (own.opToken !== undefined && !this._stillOwns(own.opToken)) return false;
        } catch (error) {
            console.warn('[Sync] Could not check the gist before putting back the push this device replaced:', error);
            return false;
        }
        if (older.length && (await this._restoreFolded(token, gistId, version, older, own))) return true;
        try {
            const revision = await readSyncGistRevision(token, gistId, version);
            if (own.opToken !== undefined && !this._stillOwns(own.opToken)) return false;
            // `basedOn` is the write's own: the restore is based on what it undoes
            const { basedOn: _basedOn, ...restored } = revision.manifest;
            // The write adds its own `basedOn` and raises the counter: a pre-3.65 stale copy is marked as one, so
            // every reader still keeps its own whole-value keys over it (see UNRAISED_COPY)
            const manifest = writtenUnraised(revision.manifest, await this._ownSeqForRestore())
                ? { ...restored, [UNRAISED_COPY]: true }
                : restored;
            // Put back in the revision's own layout, whatever this device writes: its packed files are written
            // as they were, never opened, since this is the restore for a revision this device cannot read
            const split = isSplitManifest(manifest);
            const chunks = split ? createVerbatimSplitSource(manifest, revision.parts) : chunkPayload(revision.payload);
            const written = split ? withoutLayoutFields(manifest) : { ...manifest, chunks: chunks.length };
            await writeSyncGist(token, gistId, written, chunks, 0, null, {
                unattended: true,
                // The revision's resolved server (marker, manifest, description), not only its manifest's word
                markerServer: gistServerOf(revision),
                isAhead: restoreGuard(own),
            });
            console.warn("[Sync] Put back another device's push that this device replaced and could not merge.");
            return true;
        } catch (error) {
            console.error("[Sync] Could not put back another device's push that this device replaced:", error);
            return false;
        }
    }

    /**
     * Download the gist and undo the push pipeline: decrypt, decompress, and
     * check the result against its manifest.
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {Object|null} known - The remembered version, for `seen`
     * @param {string|null} [etag] - Ask conditionally against this ETag
     * @param {string|null} [revision] - Read this past version instead of the current one
     * @param {Object} [options] - Options
     * @param {boolean} [options.refuseOtherServer=false] - Throw `wrong-server` for a gist tagged for the other
     *   game server. Checked before decrypting (the tag is in the clear), so the other server's encrypted gist
     *   is refused as what it is rather than asked for a passphrase this device should never have
     * @returns {Promise<{notModified?: boolean, manifest?: Object, payload?: string, seen?: Object|null}>}
     *   The plaintext payload and its manifest, and the version record this download proves
     * @private
     */
    async _readRemote(
        token,
        gistId,
        known,
        etag = null,
        revision = null,
        { refuseOtherServer = false, phaseKind = null } = {}
    ) {
        // Names each step for the stall ledger when the caller asks (a pull); otherwise just runs it
        const phase = phaseKind ? (name, fn) => syncPhase(phaseKind, name, fn) : (name, fn) => fn();
        const remote = await phase('download', () =>
            revision
                ? readSyncGistRevision(token, gistId, revision)
                : readSyncGist(token, gistId, etag ? { etag } : undefined)
        );
        if (remote.notModified) return { notModified: true };
        if (refuseOtherServer) {
            const tagged = gistServerOf(remote);
            if (tagged && tagged !== serverKind()) {
                throw new GistError('wrong-server', wrongServerMessage(tagged, serverKind()));
            }
        }
        const manifest = remote.manifest;
        // What this download proves about the gist's file set, whatever the
        // caller goes on to decide. It stays `current` only if it already was;
        // the outcomes that settle the content upgrade it.
        const seen = gistVersion(gistId, remote.etag, remote.files, known?.current && known.etag === remote.etag, {
            ...manifest,
            version: remote.version,
            server: gistServerOf(remote),
        });
        const packed = isSplitManifest(manifest) ? remote.parts : remote.payload;
        const { payload, payloadHash } = await this._unpackPayload(manifest, packed, phase);
        return {
            manifest,
            payload,
            payloadHash,
            seen,
            history: remote.history ?? null,
            server: remote.server ?? null,
        };
    }

    /**
     * Undo the push pipeline on a gist's wire text: decrypt, decompress, and check the result against its
     * manifest.
     * @param {Object} manifest - The gist's manifest
     * @param {string|Array<string>} packed - The chunks, joined; for a split gist, each part's file content in order
     * @param {(name: string, fn: Function) => Promise<*>} [phase] - Names each step for the stall ledger
     * @returns {Promise<{payload: string, payloadHash: string|null}>} The plaintext payload and its content hash
     * @private
     */
    async _unpackPayload(manifest, packed, phase = (_name, fn) => fn()) {
        let payload = packed;

        // A split gist: every part opened and checked on its own, then joined back into the text that was hashed
        if (isSplitManifest(manifest)) {
            payload = await phase('unpack-parts', () => unpackSplit(manifest, packed, this._passphrase()));
        } else if (manifest?.encrypted) {
            // Decrypt first, then decompress. A manifest without either flag is a
            // payload from before they existed, and reads exactly as it always did.
            const passphrase = this._passphrase();
            if (!passphrase) {
                throw new GistError(
                    'passphrase',
                    'This sync gist is encrypted, and no sync passphrase is set on this device.'
                );
            }
            const sealed = { ...manifest.encrypted, ciphertext: payload };
            payload = await phase('decrypt', async () =>
                manifest.compressed
                    ? await gunzipToText(await decryptBytes(sealed, passphrase))
                    : await decryptText(sealed, passphrase)
            );
        } else if (manifest?.compressed) {
            payload = await phase('decompress', () => gunzipToText(base64ToBytes(payload)));
        }

        // The content hash the check worked out, kept so a pull does not hash the same text again
        const payloadHash = await phase('manifest-check', () => verifyAgainstManifest(manifest, payload));
        return { payload, payloadHash };
    }

    /**
     * Keep what a push just sent, for the next upload merge (see `_heldRemote`). Only a write whose own
     * response named its version is kept: that version is the one the merge later finds at the head.
     * @param {{id: string, version?: string|null, versionFromWrite?: boolean, manifest?: Object}} written -
     *   What `writeSyncGist` returned
     * @param {Array<string>|Object} chunks - The wire chunks it sent, or for a split write its split source
     * @param {string} [text] - The plaintext it sent: what a split write's held copy keeps, since most of its
     *   parts were never packed by this write
     * @private
     */
    _holdUpload(written, chunks, text) {
        const split = isSplitManifest(written?.manifest);
        const keep =
            written?.versionFromWrite === true &&
            typeof written.version === 'string' &&
            Boolean(written.version) &&
            typeof written.id === 'string' &&
            written.manifest !== null &&
            typeof written.manifest === 'object' &&
            (split ? typeof text === 'string' : Array.isArray(chunks));
        this.heldUpload = keep
            ? {
                  gistId: written.id,
                  version: written.version,
                  manifest: written.manifest,
                  ...(split ? { text } : { chunks }),
                  server: serverKind(),
              }
            : null;
    }

    /** Let the held upload go. */
    _dropHeldUpload() {
        this.heldUpload = null;
    }

    /**
     * The gist as this tab's last push left it, read from the held upload instead of downloaded: the
     * leader's automatic push merges every interval, and each merge downloaded the whole gist again though
     * nobody had written since its own push.
     *
     * Used only when the held upload is of this gist, the version on record is that write's (`fromWrite`) and
     * is the recorded last push, and the gist's head is still that version (`_headIsOwnWrite`). Any doubt —
     * nothing held, another tab's or device's write since, a head that cannot be read — answers null, and the
     * merge downloads as before. Unpacked through the same steps as a download, so a passphrase this device no
     * longer has refuses it the same way, and the text is checked against the manifest's hash.
     *
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @returns {Promise<{manifest: Object, payload: string, payloadHash: string|null, seen: Object,
     *   history: null, server: string|null}|null>} What a download of that version gives, or null
     * @private
     */
    async _heldRemote(token, gistId) {
        const held = this.heldUpload;
        if (!held || held.gistId !== gistId) return null;
        const known = await this._knownVersion(gistId);
        if (!known || known.version !== held.version) return null;
        if (!(await this._headIsOwnWrite(token, gistId, known))) return null;
        // Dropped or replaced while the head was asked
        if (this.heldUpload !== held) return null;
        let unpacked;
        try {
            if (typeof held.text === 'string') {
                // A split write's copy is its plaintext. Refused as a download would be without the passphrase
                // it was sealed with, and checked against the manifest the same way
                if (held.manifest?.encrypted && !this._passphrase()) {
                    throw new GistError(
                        'passphrase',
                        'This sync gist is encrypted, and no sync passphrase is set on this device.'
                    );
                }
                unpacked = { payload: held.text, payloadHash: await verifyAgainstManifest(held.manifest, held.text) };
            } else {
                unpacked = await this._unpackPayload(held.manifest, held.chunks.join(''));
            }
        } catch (error) {
            // Whatever is wrong with the held copy, a download says the same thing or does not: let it go and
            // download, rather than stall every automatic push on it until a reload
            console.warn('[Sync] The held upload could not be read back; downloading the gist instead:', error);
            if (this.heldUpload === held) this._dropHeldUpload();
            return null;
        }
        const { payload, payloadHash } = unpacked;
        traceSync('merge-held-copy');
        return {
            // A copy, as each download parses its own: nothing a merge does reaches the next one's
            manifest: structuredClone(held.manifest),
            payload,
            payloadHash,
            // As a download made with no remembered version records it: not `current`
            seen: { ...known, current: false },
            history: null,
            server: held.server,
        };
    }

    /**
     * Whether the gist's newest write replaced this device's last push without
     * having seen it: the manifest says which version that write was based on,
     * and the history puts this device's push after it.
     *
     * Undecidable — and answered no — without a recorded push version, a
     * `basedOn` (a write from before it was recorded), or a history that still
     * lists both.
     *
     * A push whose part repair landed right on the commit that carried its manifest counts from that commit: a
     * write based on it saw the push (the repair holds the same manifest, so the same data).
     *
     * @param {{manifest?: Object, history?: Array<string>|null}} remote - What a pull downloaded
     * @param {string|null} lastPushed - KEY_LAST_PUSHED_VERSION
     * @param {string|null} [manifestCommit] - KEY_LAST_PUSHED_MANIFEST_VERSION
     * @returns {boolean} True when this device's push is not in the gist
     * @private
     */
    _pushWasReplaced(remote, lastPushed, manifestCommit = null) {
        const basedOn = remote?.manifest?.basedOn;
        const history = remote?.history;
        if (!lastPushed || !basedOn || !Array.isArray(history)) return false;
        const mine = history.indexOf(lastPushed);
        const base = history.indexOf(basedOn);
        // Only the commit right under the recorded push, as the push recorded it: a stale value is ignored
        const pushedAt =
            mine > 0 && typeof manifestCommit === 'string' && manifestCommit && history[mine + 1] === manifestCommit
                ? mine + 1
                : mine;
        return mine > 0 && base > pushedAt;
    }

    /**
     * For a pressed Push: when replacing the gist would cut a registered history it holds, ask whether to
     * merge instead.
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {string} localPayload - This device's payload
     * @param {string} scope - The scope `localPayload` was built for, which the remembered answer is keyed to:
     *   rereading the setting here would key it to a scope changed while the gist was downloading
     * @param {number} opToken - The push's ownership token; a takeover during the dialog stands the push down
     * @returns {Promise<{choice: 'push'|'merge'|'cancel'|'superseded', remote: Object|null, localPayload: string}>}
     *   What to do ('push' replaces as before), the download it was decided on (null when the gist could not be
     *   read), and this device's payload — rebuilt when the download taught this device key prefixes another
     *   script registered, so the push carries them
     * @private
     */
    async _askBeforeTrimming(token, gistId, localPayload, scope, opToken) {
        let remote;
        try {
            remote = await this._readRemote(token, gistId, null);
        } catch (error) {
            console.warn('[Sync] Could not check whether a push would trim the gist; pushing as asked:', error);
            return { choice: 'push', remote: null, localPayload };
        }
        const decided = await this._decideTrim(token, gistId, remote, localPayload, scope, opToken);
        return { ...decided, localPayload: decided.localPayload ?? localPayload };
    }

    /**
     * The body of `_askBeforeTrimming`, once the gist is in hand.
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {Object} remote - The download
     * @param {string} builtPayload - This device's payload as built
     * @param {string} scope - The scope it was built for
     * @param {number} opToken - The push's ownership token
     * @returns {Promise<{choice: string, remote: Object|null, localPayload?: string}>} The decision
     * @private
     */
    async _decideTrim(token, gistId, remote, builtPayload, scope, opToken) {
        let localPayload = builtPayload;
        if (remote?.payload && (await learnExternalKeysFromTextSliced(remote.payload))) {
            await assertExternalKeysSaved();
            localPayload = await buildPayloadJSON(scope);
        }
        const trimmed = remote?.payload ? trimmedRegisteredKeys(localPayload, remote.payload) : [];
        if (!trimmed.length) return { choice: 'push', remote: remote ?? null, localPayload };
        const remembered = await readBookkeeping(KEY_MERGE_ON_TRIM, null);
        const rememberedHere = remembered?.gistId === gistId && remembered?.scope === scope;
        traceSync('push-would-trim', {
            keys: trimmed.map(({ store, key }) => `${store}/${key}`),
            remembered: rememberedHere,
        });
        if (rememberedHere) return { choice: 'merge', remote, localPayload };
        const labels = [...new Set(trimmed.map(({ label }) => label))];
        const named = labels.slice(0, 4).join(', ') + (labels.length > 4 ? `, and ${labels.length - 4} more` : '');
        const answer = await this._ask(opToken, {
            title: 'Replace longer history on GitHub?',
            message:
                `GitHub has more: ${named}.\n\n` +
                'The copy on GitHub holds more history than this device does (for example, older sessions or ' +
                'records this device no longer keeps). Pushing as is replaces it with this device’s ' +
                'shorter copy, and the extra history is gone from GitHub.\n\n' +
                'Merging keeps everything from both sides and pushes the result. Choosing it also merges ' +
                'future pushes from this device without asking.',
            choices: [
                { value: 'merge', label: 'Merge and push (recommended)', tone: 'primary' },
                { value: 'replace', label: 'Replace anyway', tone: 'danger' },
                { value: null, label: 'Cancel' },
            ],
        });
        if (!this._stillOwns(opToken)) return { choice: 'superseded', remote, localPayload };
        if (answer === 'merge') {
            await rememberLocal({ [KEY_MERGE_ON_TRIM]: { gistId, scope } });
            return { choice: 'merge', remote, localPayload };
        }
        if (answer === 'replace') return { choice: 'push', remote, localPayload };
        return { choice: 'cancel', remote, localPayload };
    }

    /**
     * Ask before a push in the clear replaces an encrypted gist.
     * @param {number} opToken - The push's ownership token; a takeover during the dialog cancels it
     * @returns {Promise<boolean>} True to go ahead
     * @private
     */
    async _confirmPlaintextPush(opToken) {
        const answer = await this._ask(opToken, {
            title: 'Remove the gist\u2019s encryption?',
            message:
                'The sync gist is encrypted, and this device has no sync passphrase. Pushing replaces it with an ' +
                'UNENCRYPTED copy, which removes the encryption for every device that shares the gist. To keep it ' +
                'encrypted, cancel and enter the same passphrase here first.',
            choices: [
                { value: 'push', label: 'Push unencrypted', tone: 'danger' },
                { value: null, label: 'Cancel' },
            ],
        });
        return answer === 'push' && this._stillOwns(opToken);
    }

    /**
     * Before a pressed merge whose scope is narrower than the gist's: name the
     * stores the merged upload would remove from the gist, and ask.
     *
     * The upload carries what this device's scope syncs (see `mergeForUpload`),
     * so "Settings only" over a gist holding histories takes them out of it —
     * not what "merge" sounds like.
     *
     * @param {{payload?: string}} remote - The gist's download
     * @param {string} scope - This device's sync scope
     * @param {number} opToken - The push's ownership token; a takeover during the dialog stands it down
     * @returns {Promise<boolean>} True to merge; also true when nothing would be removed
     * @private
     */
    async _confirmScopeDrop(remote, scope, opToken) {
        if (scope === 'everything') return true;
        let stores = {};
        try {
            stores = JSON.parse(remote?.payload ?? '{}')?.stores || {};
        } catch {
            // An unreadable payload is the merge's own refusal to make
            return true;
        }
        const dropped = Object.entries(stores)
            .filter(([name, entries]) => name !== STORE && entries && Object.keys(entries).length > 0)
            .map(([name]) => name);
        if (!dropped.length) return true;
        const named = dropped.slice(0, 6).join(', ') + (dropped.length > 6 ? `, and ${dropped.length - 6} more` : '');
        const answer = await this._ask(opToken, {
            title: 'Remove the gist’s history?',
            message:
                `The gist holds history this device does not sync: ${named}.

` +
                'Sync scope here is "Settings only", so merging keeps only settings and removes that history ' +
                'from the gist. To keep it, cancel, set Sync scope to "Everything", and merge again.',
            choices: [
                { value: null, label: 'Cancel', tone: 'primary' },
                { value: 'merge', label: 'Merge settings and remove the history', tone: 'danger' },
            ],
        });
        return answer === 'merge' && this._stillOwns(opToken);
    }

    /**
     * Ask before a pressed push writes over the gist the other game server syncs with.
     * @param {'live'|'test'} gistServer - The server the gist is tagged for
     * @param {number} opToken - The push's ownership token; a takeover during the dialog cancels it
     * @returns {Promise<boolean>} True to go ahead
     * @private
     */
    async _confirmOtherServerPush(gistServer, opToken) {
        const here = serverKind();
        const answer = await this._ask(opToken, {
            title: `Push over ${serverName(gistServer)}\u2019s gist?`,
            message:
                `The sync gist this device uses is marked as ${serverName(gistServer)}\u2019s, and this is ` +
                `${serverName(here)}. Pushing replaces it with this device's data and marks it as ` +
                `${serverName(here)}\u2019s, so ${serverName(gistServer)} will refuse it from then on. To keep ` +
                'the two apart, cancel and set the Gist ID in Settings \u2192 Cross-Device Sync, or start a new ' +
                'gist there.',
            choices: [
                { value: 'push', label: 'Push anyway', tone: 'danger' },
                { value: null, label: 'Cancel' },
            ],
        });
        return answer === 'push' && this._stillOwns(opToken);
    }

    /**
     * What a push returns when a pull's held-back records have not landed yet.
     * @param {boolean} silent - Whether to say anything about it
     * @returns {{ok: boolean, reason: string}} Outcome
     * @private
     */
    _heldBackResult(silent) {
        if (!silent) {
            this._trackFailure(
                'push',
                showToast(
                    'Sync push paused: some downloaded records are still waiting. Pull again after storage recovers.',
                    { kind: 'warn', duration: 0 }
                )
            );
        }
        return { ok: false, reason: 'held-back' };
    }

    /**
     * Pull remote data down, newest-wins, asking first if both sides moved.
     * @param {Object} [options] - Options
     * @param {boolean} [options.silent=false] - Only act when the remote is
     *   strictly newer, and stay quiet otherwise. Used at startup.
     * @param {boolean} [options.startup=false] - One of the page-load pulls. It also takes what an automatic
     *   merge left in the gist for this device, and merges when both sides moved instead of standing down.
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     */
    async pull({ silent = false, startup = false } = {}) {
        const heldBack = this._holdForSettings('pull', silent, startup);
        if (heldBack) return heldBack;
        return this._run('pull', silent, (opToken) =>
            this._withScope(opToken, () => this._doPull(silent, opToken, startup))
        );
    }

    /**
     * The pull a player asked for, with a copy of their settings from before it when it changed them.
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} The pull's outcome
     */
    async pullKeepingSettings() {
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const before = owner === null ? null : await config.storedValuesOf?.(owner);
        const token =
            before && dataManager.getCurrentCharacterId() === owner
                ? await settingsHistory.saveBefore(owner, 'pull', before)
                : null;
        const timeouts = storage.writeTimeoutCount?.();
        try {
            return await this.pull();
        } finally {
            if (token) await config.settleBefore(owner, token, { timeouts, learnAfter: true });
        }
    }

    /**
     * The download itself, with no guard around it.
     * @param {boolean} silent - Only act on a strictly newer remote, and stay quiet otherwise
     * @param {number} [opToken] - This call's `busy` ownership token, from `_run`. See `_stillOwns`.
     * @param {boolean} [startup=false] - A page-load pull; see `pull`
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     * @private
     */
    async _doPull(silent, opToken, startup = false) {
        // Noted before anything is awaited, for the pull report (numbers and a visibility word only)
        const timingStart = beginPullTiming();
        // Each phase is named for the PFormance stall ledger; observation only
        const phase = (name, fn) => syncPhase('pull', name, fn);
        const token = this._token();
        const gistId = await this._resolveGistId(token);
        if (!gistId) {
            if (!silent) {
                const startNew = await readBookkeeping(KEY_START_NEW, null);
                showToast(
                    startNew
                        ? 'This device is set to start a new gist. Push once to create it.'
                        : `No sync gist for ${serverName(serverKind())} found for this token yet. Push once to ` +
                              'create it, or set the Gist ID in Settings \u2192 Cross-Device Sync.',
                    { kind: 'warn' }
                );
            }
            return { ok: true, skipped: true, reason: 'no-gist' };
        }

        // A gist chosen by hand has not been exchanged with yet: automatic pulls
        // wait for the pressed Push or Pull that decides how (see KEY_LINK_PENDING)
        if (silent && (await readBookkeeping(KEY_LINK_PENDING, null))) {
            return { ok: true, skipped: true, reason: 'link-pending' };
        }

        // A silent pull asks GitHub whether the gist moved before downloading
        // it. Held-back records are the exception: they wait on a re-read of
        // the very version this device already has. So is a gist an automatic
        // merge left changes in for this device, for the pulls that take them.
        const unapplied = await readBookkeeping(KEY_UNAPPLIED, null);
        const takeUnapplied = Boolean(unapplied) && (startup || !silent);
        const known = await this._knownVersion(gistId);
        // Asked conditionally whether or not this device's data reflects the
        // version: one it saw and stood down on, or merged into an upload, has
        // already been weighed, and downloading it again every interval to
        // weigh it again the same way costs the whole gist each time. A change
        // to the gist still comes down in full; the next automatic push merges
        // whatever is left.
        const conditional =
            silent && !takeUnapplied && known && !(await readBookkeeping(KEY_MERGE_HELD, null)) ? known.etag : null;
        // The version on record is this device's own last write, whose ETag no GET ever answers 304 to: the
        // conditional read below would download the whole gist every interval to learn it had not moved.
        // Asked of the gist's head instead, and taken as the 304 it stands for when the head is still that write
        if (conditional && (await this._headIsOwnWrite(token, gistId, known))) {
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
            traceSync('head-unchanged');
            await retryPendingDisplacedDeletes();
            return { ok: true, skipped: true, reason: 'not-modified' };
        }
        // The other game server's gist is never applied here, pressed or not: the cure for a wrong
        // gist is choosing the right one (the Gist ID box), not importing the other world's data.
        // Refused before any passphrase is asked for, and nothing is recorded, so choosing the
        // right gist starts clean
        const remote = await this._readRemote(token, gistId, known, conditional, null, {
            refuseOtherServer: true,
            phaseKind: 'pull',
        });
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
        if (remote.notModified) {
            // An unchanged gist answers 304 before any download, so deletes an earlier pull owes are
            // retried here too or they would wait for the gist to move
            await retryPendingDisplacedDeletes();
            return { ok: true, skipped: true, reason: 'not-modified' };
        }
        // A pull that downloads goes on to weigh and maybe apply: the held upload is let go
        this._dropHeldUpload();
        const { manifest, seen } = remote;
        const payload = remote.payload;
        // `contentHash(payload)`, worked out once and sliced: the download is hashed by up to four of the
        // checks below, and each pass over a played-in payload was a long task of its own. The manifest check
        // usually worked it out already
        let remoteHash = typeof remote.payloadHash === 'string' ? remote.payloadHash : null;
        const remoteContentHash = async () =>
            (remoteHash ??= await phase('hash-download', () => contentHashSliced(payload)));

        const remoteAt = manifest?.exportedAt ?? null;
        const lastSyncedAt = await readBookkeeping(KEY_LAST_SYNCED_AT, null);
        const remoteSeq = readSeq(manifest?.syncSeq);
        const lastSeq = readSeq(await readBookkeeping(KEY_LAST_SYNCED_SEQ, null));

        // A partially applied pull records its stamp so other changes are not
        // replayed indefinitely, but its held-back keys still need the same
        // remote payload. Only retry the exact download, not an older gist.
        const held = await readBookkeeping(KEY_MERGE_HELD, null);
        const retryHeld = held?.exportedAt === remoteAt && held?.hash === (await remoteContentHash());

        // This device's own last push may be missing from the gist: another
        // device wrote over it without having seen it (the gist's manifest is
        // based on a version older than that push). Then the gist is not a
        // fast-forward of this device, whatever the fingerprint says — and not
        // old news either: that write took the counter under this device's
        // push, so it carries the same one, and its stamp is from before it
        const replaced = this._pushWasReplaced(
            remote,
            await readBookkeeping(KEY_LAST_PUSHED_VERSION, null),
            await readBookkeeping(KEY_LAST_PUSHED_MANIFEST_VERSION, null)
        );

        // A gist that moved since the version this device last saw, to a counter below its own, holds a push an
        // older build wrote without raising the counter (see `movedBelow`): news, though the counter says not.
        // Settled here as old news, it was marked current, and the next automatic push then took it as unmoved
        // and wrote over it
        const movedLower = !replaced && Boolean(seen) && movedBelow({ ...seen, syncSeq: remoteSeq }, known, lastSeq);
        const lastHash = await readBookkeeping(KEY_LAST_HASH, null);
        // Content this device has not exchanged, pushed whole by a build older than 3.65 (see `writtenUnraised`):
        // a stale copy, not old news, and not a newer one either. Weighed below with this
        // device's whole-value keys kept, so the older build's additions land and nothing of this device's is lost
        const unraised = !replaced && writtenUnraised(manifest, lastSeq) && (await remoteContentHash()) !== lastHash;
        if (
            !retryHeld &&
            !takeUnapplied &&
            !replaced &&
            !movedLower &&
            !unraised &&
            !isNewer(remoteAt, lastSyncedAt, remoteSeq, lastSeq)
        ) {
            // Settled: nothing in this version is news to this device. Deletes an earlier pull could not
            // land are still owed, and this path never reaches the retry in the apply
            const landed = [];
            await retryPendingDisplacedDeletes(landed);
            // A held-back marker for a download older than this device's stamp has been overtaken: a later pull
            // took the gist since (a pull stopped mid-import can write one that late). Nothing will retry it, as
            // that download is gone from the gist, and left here it would refuse every push until another device
            // happened to write
            const settled = {
                ...(seen ? { [KEY_GIST_VERSION]: { ...seen, current: true } } : {}),
                ...(held && isNewer(lastSyncedAt, held.exportedAt) ? { [KEY_MERGE_HELD]: null } : {}),
            };
            if (Object.keys(settled).length) await rememberLocal(settled);
            if (!silent)
                showToast(
                    (await phase('up-to-date-check', () => this._upToDateMessage(payload, this._scopeFor(opToken)))) +
                        deletedNote(landed)
                );
            return { ok: true, skipped: true, reason: 'not-newer' };
        }

        // The very content this device last exchanged — its own push, put back
        // over a write that replaced it (see `_restoreReplaced`) — holds nothing
        // to apply, whatever its counter says. Settled the way a merge that adds
        // nothing settles: the counter taken, nothing imported, no reload asked
        if (!retryHeld && !takeUnapplied && Boolean(lastHash) && (await remoteContentHash()) === lastHash) {
            const landed = [];
            await retryPendingDisplacedDeletes(landed);
            await this._remember({
                gistId,
                exportedAt: remoteAt,
                hash: lastHash,
                chunkCount: Number(manifest?.chunks) || 0,
                syncSeq: advanceSeq(lastSeq, remoteSeq),
                version: seen ? { ...seen, current: true } : null,
            });
            if (!silent)
                showToast(
                    (await phase('up-to-date-check', () => this._upToDateMessage(payload, this._scopeFor(opToken)))) +
                        deletedNote(landed)
                );
            return { ok: true, skipped: true, reason: 'in-step' };
        }

        // Both sides moved: the remote is ahead of what we last exchanged, and so
        // are we. Newest-wins would throw away whichever is older without saying
        // so, which is not a thing to do to a year of history.
        // Fingerprinting reads IndexedDB, not the debounce queue. Land recent
        // edits first so a pull cannot mistake an edited list for the last
        // synced copy and replace it without the conflict decision.
        await phase('flush', async () => {
            await flushPersistedRecords();
            await storage.flushAll?.();
        });
        const localText = await phase('build-local', () => buildPayloadJSON(this._scopeFor(opToken)));
        const localHash = await phase('hash-local', () => contentHashSliced(localText));

        // The gist holds exactly what this device would build now: in one
        // browser, the leader tab's own merged push. Its text is ordered by the
        // merge, so the fingerprint above rarely matches it, and the note an
        // automatic merge leaves (`KEY_UNAPPLIED`) sent every reload here to
        // import an identical payload, latch the stores and ask for a reload
        // over nothing. Settled the way an upload merge that adds nothing
        // settles (see `_mergeIntoUpload`): nothing imported, nothing said.
        // Held-back records and a replaced push keep their own paths.
        let standDown =
            !retryHeld &&
            !replaced &&
            (await phase('compare', async () =>
                this._sameContent(payload, localText, localHash, await remoteContentHash())
            ));
        // Owed deletes this pull lands before it goes on, which its notice still has to count
        const landed = [];
        if (standDown) {
            // `addsToRemote` ignores a stale out-of-window key, so this shortcut would otherwise settle
            // over a displaced delete that is still owed. One that still fails is not settled over: the
            // pull takes the normal path, whose apply retries it, and no hash is recorded as seen
            const stillOwed = await retryPendingDisplacedDeletes(landed);
            if (stillOwed > 0) standDown = false;
        }
        if (standDown) {
            const settledBaseline = await phase('baseline', () => exchangeBaselineSliced(payload, localText));
            // The flush and the build above can outlast a takeover, whose own
            // record this one would roll back
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
            await this._remember({
                gistId,
                exportedAt: remoteAt,
                hash: localHash,
                chunkCount: Number(manifest?.chunks) || 0,
                syncSeq: advanceSeq(lastSeq, remoteSeq),
                version: seen ? { ...seen, current: true } : null,
                // A hold from an earlier version has nothing left to wait for:
                // this device's copy was just read whole, and it is the gist's
                mergeHeld: null,
                extra: { [KEY_BASELINE]: settledBaseline, [KEY_UNAPPLIED]: null },
            });
            if (!silent) showToast(`Already up to date with GitHub.${deletedNote(landed)}`);
            return { ok: true, skipped: true, reason: 'same-content' };
        }

        const localChanged = replaced || (Boolean(lastHash) && localHash !== lastHash);

        /** Whether the union this pull produces is sent straight back up */
        let pushBack = false;
        /** Whether the player chose "Apply the GitHub copy here only", which replaces this device's values */
        let gistChosen = false;

        // The silent paths never ask: a modal they raised sat unanswered
        // behind the game while `busy` stayed held — the "auto-sync randomly
        // stops until I reload" report. The interval pull applies only a clean
        // fast-forward and stands down when both sides moved; the next
        // automatic push merges the gist into its upload instead of
        // overwriting it (see `_mergeIntoUpload`), so nothing is lost by
        // waiting. A startup pull merges into this device — it is the moment
        // a reload is expected anyway — with settings by their change stamps,
        // histories by their folds and other keys by the baseline.
        if (localChanged && silent && !startup) {
            // Not settled, so not `current`: the next silent pull downloads
            // again. The listing is still true, and the next push uses it.
            // A gist that replaced this device's push can carry its counter, so
            // the push would not find it ahead: the note sends it to the merge.
            // So can one that moved to a counter below this device's: with its
            // version recorded here, the push no longer sees it as moved either.
            // And one a build that does not raise the counter wrote at this
            // device's own counter, which the push reads as no newer
            const standDown = {
                ...(seen ? { [KEY_GIST_VERSION]: seen } : {}),
                ...(replaced || movedLower || unraised ? { [KEY_UNAPPLIED]: { since: remoteAt } } : {}),
            };
            if (Object.keys(standDown).length) await rememberLocal(standDown);
            console.warn('[Sync] Silent pull found both sides changed; the next automatic push merges them.');
            return { ok: true, skipped: true, reason: 'conflict' };
        }
        if (localChanged && !silent) {
            // Here only for the note an automatic merge left: the gist is this browser's own last push, which
            // folded in another device's changes, not a newer copy. Said so, as "newer" pointed at the wrong thing
            const unappliedOnly = takeUnapplied && !replaced && !isNewer(remoteAt, lastSyncedAt, remoteSeq, lastSeq);
            const opening = unappliedOnly
                ? `The copy on GitHub (${formatWhen(remoteAt)}) holds changes from another device that are not ` +
                  'applied here yet, and this device has changed since it last synced.\n\n'
                : `The copy on GitHub is newer (${formatWhen(remoteAt)}), and this device has changed ` +
                  'since it last synced.\n\n';
            const answer = await this._ask(opToken, {
                title: 'Sync conflict',
                message:
                    opening +
                    'Histories that only ever grow — treasure tallies, market listings, XP series, trial ' +
                    'records, labyrinth runs — are combined either way, so nothing recorded on either side ' +
                    'is lost. Settings and edited lists (watchlists, plans, custom tabs) can only take one ' +
                    "side, and that is what this asks: applying the GitHub copy replaces this device's.",
                choices: [
                    { value: 'merge', label: 'Merge and push the result back', tone: 'primary' },
                    { value: 'pull', label: 'Apply the GitHub copy here only' },
                    { value: 'push', label: 'Keep this device and push' },
                    { value: null, label: 'Do nothing' },
                ],
            });
            // The dialog above is the one this file's "wedged" comments are
            // about — it can sit open for as long as the player ignores it.
            // A takeover during that wait means an operation with a fresher
            // view of both the database and the gist has already run; this
            // pull's decision was made against a snapshot that no longer
            // exists, and applying it now would silently undo whatever that
            // operation just did.
            if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
            if (answer === 'push') {
                this.pushInstead = opToken;
                return this._doPush(false, opToken);
            }
            if (answer !== 'pull' && answer !== 'merge') return { ok: true, skipped: true, reason: 'cancelled' };
            pushBack = answer === 'merge';
            gistChosen = answer === 'pull';
        }
        // A stale copy from a build older than 3.65 keeps this device's whole-value keys, and its
        // settings by their stamps, unless the player chose the GitHub copy
        // A folded restore names the keys a stale copy gave the gist: those alone (see UNRAISED_KEYS)
        const keepLocal = gistChosen ? null : unraised ? true : unraisedKeysOf(manifest);

        // The download's hash is in hand by here (most pulls took it above), so nothing after the import
        // waits on it: a held-back marker is recorded in the same turn as the takeover check before it
        const pulledHash = await remoteContentHash();
        // Last check before the write that actually lands in IndexedDB. On the
        // no-dialog path this catches a slow download or fingerprint taking
        // long enough for a takeover — the same "wedged" shape as the dialog
        // above, just without a dialog to point at.
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);

        const baseline = await readBookkeeping(KEY_BASELINE, null);
        // The baseline read can wait for storage to recover too. A character switch or takeover during
        // it must stand down before importing the old download and latching the new session's writes.
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
        // Marked before anything is written, so a sync waiting on a dialog in another tab notices this pull
        // even if it lands only part of the data. Unmarked, that tab could apply its older copy over it.
        // The mark is all this wrote: landing late, it only makes that other tab look again, so no reload is owed
        if (!(await rememberLocal({ [KEY_APPLY_EPOCH]: applyMark() }))) {
            console.error('[Sync] Could not mark the pull before applying it; nothing was applied.');
            if (this._sayIncompleteOnce(silent, 'incomplete:nothing-applied')) {
                this._trackFailure(
                    'pull',
                    showToast('Sync pull could not write to storage. Nothing was applied; reload and try again.', {
                        kind: 'error',
                        duration: 0,
                    }),
                    { kind: 'incomplete', key: 'incomplete:nothing-applied' }
                );
            }
            return { ok: false, reason: 'incomplete-apply' };
        }
        if (!this._stillOwns(opToken)) return this._supersededResult(silent, 'pull', opToken);
        // Counted, not owned by `busy`: an apply another sync has taken over goes on writing, and a backup restore
        // waits for it (see `holdForRestore`)
        this._applying = (this._applying || 0) + 1;
        const appliedResult = await applyPayload(payload, {
            mode: silent || keepLocal ? 'merge' : 'pull',
            baseline,
            keepLocal,
            retryHeld,
            // Which records the marker says were held, when it says
            heldKeys: retryHeld && Array.isArray(held?.keys) ? held.keys : null,
            // The apply reads and folds for a while before it writes; a takeover or character switch in that
            // window stands it down before the import, as the checks above do before it starts
            canContinue: () => this._stillOwns(opToken),
        }).finally(() => (this._applying -= 1));
        // Nothing was imported, so there is nothing to reload for and the stamp stays for a retry
        if (appliedResult?.superseded) return this._supersededResult(silent, 'pull', opToken);
        const {
            merged,
            mergeFailed,
            mergeHeld,
            complete,
            failed,
            applied,
            expected,
            unchanged,
            writtenWholeKeys,
            latched,
            latchedKeys,
            deleted,
        } = appliedResult;
        const pendingHeld = mergeHeld?.length
            ? {
                  exportedAt: remoteAt,
                  hash: pulledHash,
                  keys: mergeHeld.map(({ store, key }) => ({ store, key })),
              }
            : null;

        // An import already in progress cannot be cancelled between its store
        // transactions. If cleanup happened during it, leave the remote stamp
        // alone so a fresh session can retry instead of claiming completion.
        // The import may have held back an unreadable local history and latched
        // restored stores against further writes. Guard the remote copy from a
        // switch push and tell the new screen to reload, even though the old
        // operation no longer owns its normal success toast.
        if (!this._stillOwns(opToken)) {
            if (pendingHeld && sameHeldMarker(await storage.get(KEY_MERGE_HELD, STORE, null), held)) {
                await rememberLocal({ [KEY_MERGE_HELD]: pendingHeld });
            }
            return this._stoppedAfterApply({ latched, latchedKeys, complete, mergeFailed, mergeHeld });
        }

        // If rebuilding the post-import fingerprint fails, the pull has still
        // applied other records. Leave a durable guard before that read, so a
        // later push cannot replace the records this pull held back. Before the
        // check below too: a store failing does not undo the hold, and the
        // stopped path above keeps it the same way.
        if (pendingHeld) await rememberLocal({ [KEY_MERGE_HELD]: pendingHeld });

        // A pull that wrote nothing must not move the stamp. Remembering the
        // remote's `exportedAt` after a failed apply makes every later pull
        // answer 'not-newer' — the data never arrives and sync reports success
        // for ever. One store aborting its transaction is enough to get here.
        if (complete === false) {
            const stores = (failed || []).map((entry) => entry.store).join(', ');
            console.error('[Sync] The pull did not apply cleanly; leaving the sync stamp alone.', failed);
            this.unsavedPullAt = new Date().toISOString();
            // Stores that did write are latched against further saves, so stored data changed under this
            // tab (auto-reload may act); with nothing latched this is a write failure, recovery only
            const changedUnderneath = Number(latched) > 0 || (latchedKeys?.length ?? 0) > 0;
            // The interval's retry failing on the same records is no news. One that latched something always is:
            // changes made before the reload are lost, so it is said each time, as before
            const notice = `incomplete:${JSON.stringify([
                (failed || []).map((entry) => entry.store).sort(),
                (mergeHeld || []).map((entry) => `${entry.store}/${entry.key}/${entry.label}`).sort(),
            ])}`;
            if (!this._sayIncompleteOnce(silent, notice) && !changedUnderneath) {
                return { ok: false, reason: 'incomplete-apply' };
            }
            const reloadPrompt = this._recordReloadPrompt(
                'sync-pull',
                'Sync pull did not apply cleanly; reload advised',
                latchedKeys,
                {
                    kind: changedUnderneath ? 'data-changed' : 'recovery',
                    extraRecords: [
                        ...(failed || []).map((entry) => `${entry.store} (not written)`),
                        ...(mergeHeld || []).map((entry) => entry.label).filter(Boolean),
                    ],
                }
            );
            showToast(
                mergeHeld?.length
                    ? `Sync pull could not safely combine ${mergeHeld.map((entry) => entry.label).join(', ')}. ` +
                          "This device's copies were kept. Nothing was recorded as synced; reload and pull again."
                    : `Sync pull could not write ${stores || 'some stores'}. Nothing was recorded as synced — ` +
                          'free some space or reload and try again.',
                { kind: 'error', duration: 0, onClose: () => reloadPrompt?.settle('dismissed') }
            );
            // Its toast is never taken down: a write that timed out counts as failed and is not latched, yet can
            // still land. The next pull then finds storage equal to the gist and works, while this page holds the
            // copy from before and would write it back. Only a reload settles that
            this._trackFailure('pull', null, { kind: 'incomplete', key: notice });
            return { ok: false, reason: 'incomplete-apply' };
        }

        // The loop guard. An automatic merge goes back up only when this
        // device's copy, folded into the gist's the way the other device will
        // fold it, would change something. Otherwise the two devices would
        // trade the same union back and forth for ever. The fingerprint
        // remembered follows: the gist's own text when a push is owed (so the
        // push, and its retry if it fails, sees this device as changed), and
        // the rebuilt copy when not (so nothing does).
        let mergedRebuild = null;
        let pushOwed = false;
        let appliedHash;
        try {
            if (silent && !mergeHeld?.length) {
                mergedRebuild = await phase('build-local', () => buildPayloadJSON(this._scopeFor(opToken)));
                pushOwed = await phase('push-check', () =>
                    addsToRemoteSliced(mergedRebuild, payload, { cleanGist: gistCleanable(manifest) })
                );
                // Also owed when this device's scope or cleaning would take something
                // out of the gist (a Settings-only device pulling a gist that still
                // holds history stores): the trimmed upload is what stops every
                // device downloading them. The remembered fingerprint then stays the
                // gist's, so the push is not 'unchanged'; once it lands, it is.
                if (!pushOwed) {
                    try {
                        pushOwed = (await phase('push-check', () => mergeForUploadSliced(mergedRebuild, payload, null)))
                            .dropsFromRemote;
                    } catch (error) {
                        console.warn(
                            '[Sync] Could not check whether the gist holds more than this device syncs:',
                            error
                        );
                    }
                }
            }

            // Worked out before the record is written, each a wait of its own: a takeover during them (the
            // rebuild, the weighing above) leaves the stamp alone, as one during the import does. Its marker
            // landed above while this pull still owned the operation, so it is not written again: whatever is
            // stored by now is the newer operation's, and putting this one back would only force a spurious retry
            appliedHash = mergedRebuild
                ? pushOwed
                    ? pulledHash
                    : await phase('hash-applied', () => contentHashSliced(mergedRebuild))
                : mergeHeld?.length
                  ? await phase('hash-applied', async () =>
                        contentHashSliced(await buildPayloadJSON(this._scopeFor(opToken)))
                    )
                  : (applied ?? payload) === payload
                    ? pulledHash
                    : await phase('hash-applied', () => contentHashSliced(applied));
        } catch (error) {
            // The import has landed, but this device could not be read back whole to fingerprint it (see
            // `buildPayloadJSON`). Recording the pull without that fingerprint would remember a state this
            // device may not hold, so the stamp is left alone and the next sync works it out again; the
            // stores the import latched still need the reload.
            // The baseline is recorded all the same, as the record below would: it is the download's hashes, not
            // this device's, and the download did land. Left at the exchange before, a key the player edits now
            // reads to the next merge as one the gist moved, and the gist's copy is written over the edit
            const pulledHashes = await phase('hash-keys', () => wholeKeyHashesSliced(payload));
            if (this._stillOwns(opToken)) {
                await rememberLocal({ [KEY_BASELINE]: heldAsUnapplied(pulledHashes, mergeHeld) });
            }
            return this._unconfirmedAfterApply(error, opToken, silent, {
                latched,
                latchedKeys,
                complete,
                mergeFailed,
                mergeHeld,
            });
        }
        const pulledHashes = await phase('hash-keys', () => wholeKeyHashesSliced(payload));
        if (!this._stillOwns(opToken)) {
            return this._stoppedAfterApply({ latched, latchedKeys, complete, mergeFailed, mergeHeld });
        }

        await phase('remember', () =>
            this._remember({
                gistId,
                exportedAt: remoteAt,
                // The CONTENT hash of what was APPLIED — remembered so the next
                // local rebuild of the same content compares equal. Not the raw
                // download: a merging pull rewrites the payload before importing
                // it, so the downloaded text describes something that was never
                // stored. The manifest's own hash (older devices hashed the raw
                // text, stamp included) could never match a rebuild either, and
                // manufactured a permanent conflict.
                // Held-back records remain on this device even though they were
                // removed from `applied`; fingerprint the actual local snapshot
                // so a retry does not mistake that expected difference for an edit.
                hash: appliedHash,
                chunkCount: Number(manifest?.chunks) || 0,
                // Lamport's rule on receive: this device is now at least as far
                // along as the payload it accepted. Written only here, after the
                // `complete === false` return above — a counter advanced by a
                // half-applied pull would make the retry answer 'not-newer' and
                // the data would never arrive, which is the same trap the stamp
                // already has to avoid.
                syncSeq: advanceSeq(lastSeq, remoteSeq),
                mergeHeld: pendingHeld,
                // Applied whole, this version is now this device's. Held-back
                // records mean it is not yet, and the retry must re-download it.
                version: seen ? { ...seen, current: !pendingHeld } : null,
                // One transaction with the stamp and counter, as on the push side
                extra: {
                    // The gist's values are now the last exchange: a key this device
                    // kept over an unmoved gist value stays "moved here" against it
                    [KEY_BASELINE]: heldAsUnapplied(pulledHashes, mergeHeld),
                    // Whatever an automatic merge left in the gist has landed now —
                    // unless records were held back, which the retry has to take
                    ...(pendingHeld ? {} : { [KEY_UNAPPLIED]: null }),
                },
            })
        );

        // Every figure below comes out of the apply result; nothing here re-reads
        // storage to find out what changed. The apply left out every key this
        // device already held with the same value, so what it wrote is what changed
        // (see `pull-summary.js`).
        const summary = buildPullSummary({
            merged,
            mergeFailed,
            mergeHeld,
            writtenWholeKeys,
            latchedKeys,
            latched,
            expected,
            unchanged,
            deleted: withDeleted(deleted, landed),
            at: new Date().toISOString(),
            timing: this._pullTiming(timingStart),
        });

        // Nothing written means nothing latched, so there is nothing to reload
        // for. An apply result without the counts is taken as having written.
        // Nor is its summary kept: an earlier pull's "Reload now" toast may
        // still be on screen, and its "What changed?" has to show that pull.
        const wroteNothing =
            Boolean(expected) &&
            !mergeHeld?.length &&
            !summary.deleted &&
            Object.values(expected).every((count) => !Number.isFinite(count) || count === 0);
        if (wroteNothing) {
            console.debug('[Sync] Pull matched this device; nothing written.', summary);
            // A merge that pushes back is about to say what it sent; only a bare pull has to tell
            // whether this device is merely in step or holds changes the gist lacks
            if (!silent)
                showToast(
                    pushBack
                        ? 'Already up to date with GitHub.'
                        : await phase('up-to-date-check', () => this._upToDateMessage(payload, this._scopeFor(opToken)))
                );
            if (pushBack) {
                return this._pushBackAfterPull(opToken, appliedHash, 0);
            }
            return { ok: true, merged: 0, reason: 'wrote-nothing' };
        }
        rememberPullSummary(summary);

        // A record whose fold threw took the remote copy whole, which is this
        // device's entries for it gone. The pull still succeeded, so this is a
        // sentence rather than an error — but an unqualified "records were
        // combined" over it would be a claim about data that was in fact
        // overwritten.
        const notCombined = mergeFailed?.length
            ? ` ${mergeFailed.length} could not be combined and took the downloaded copy ` +
              `(${mergeFailed.map((entry) => entry.label).join(', ')}).`
            : '';
        // A record whose local copy could not be READ kept that copy and did
        // not take the download at all — the opposite outcome to the line
        // above, and one the player has to be able to tell apart, because the
        // fix is different: this one says the database is unhealthy and the
        // downloaded entries are still waiting on the next pull.
        // The count is in the summary line above, so this fragment only has to
        // name the records and say what to do about them.
        const heldBack = mergeHeld?.length
            ? ` The records kept from this device (${mergeHeld.map((entry) => entry.label).join(', ')}) ` +
              'could not be read here; pull again once storage is healthy. Pushes are paused until then.'
            : '';
        // A pull that landed only records whose readers fold storage under memory (`liveSafe`) latched
        // nothing: no write is refused, so there is nothing to reload for. A result without the count is
        // taken as having latched.
        if (latched === 0 && !notCombined && !heldBack) {
            console.debug('[Sync] Pull landed live-safe records only; no reload needed.', summary);
            if (!silent) {
                showToast(`Synced from GitHub. ${formatPullSummaryLine(summary)}`, {
                    action: { label: 'What changed?', onClick: () => openPullSummaryPanel() },
                });
            }
            if (pushBack && !mergeHeld?.length) {
                return this._pushBackAfterPull(opToken, appliedHash, merged?.length || 0);
            }
            return { ok: true, merged: merged?.length || 0 };
        }

        // The interval retries held records on every pull. The same ones, still held since the last pull (its
        // marker was there when this one started) and with nothing to reload for, were already said
        const heldNow = heldBack
            ? JSON.stringify(mergeHeld.map((entry) => `${entry.store}/${entry.key}/${entry.label}`).sort())
            : null;
        const heldRepeat = silent && latched === 0 && !notCombined && Boolean(held) && this.heldSaid === heldNow;
        this.heldSaid = heldNow;
        if (heldBack && heldRepeat) return { ok: true, merged: merged?.length || 0 };

        // Not politeness: the stores this pull replaced stop accepting writes
        // until the reload (see `storage.finishRestore`), because anything this
        // session still holds in memory is the pre-pull copy and writing it
        // back would undo the pull. Saying so is the difference between a
        // reload the player chooses and changes they lose without being told.
        // Nothing latched when only a fold failed or a record was held back: no write is refused, so the
        // reload sentence would be a false instruction. The warning is the whole message
        const reloadAdvice = latched === 0 ? '' : ' Reload now — changes made before reloading will not be kept.';
        const reloadPrompt =
            latched === 0
                ? null
                : this._recordReloadPrompt('sync-pull', 'Sync pull latched records; reload advised', latchedKeys);
        showToast(`Synced from GitHub. ${formatPullSummaryLine(summary)}${notCombined}${heldBack}${reloadAdvice}`, {
            duration: 0,
            kind: notCombined || heldBack ? 'warn' : 'info',
            action: { label: 'What changed?', onClick: () => openPullSummaryPanel() },
            onClose: () => reloadPrompt?.settle('dismissed'),
        });

        // The union only exists on this device until it is sent up. Pushing it
        // now is what stops the other device pulling the pre-merge copy back
        // and re-opening the same conflict. `_remember` above already recorded
        // the remote's stamp, so this push is no longer a "never synced" one
        // and will not stop to ask.
        if (pushBack && !mergeHeld?.length) {
            return this._pushBackAfterPull(opToken, appliedHash, merged?.length || 0);
        }

        if (pushBack && mergeHeld?.length) return { ok: true, merged: merged?.length || 0, pushedBack: false };

        return { ok: true, merged: merged?.length || 0 };
    }

    /**
     * Send a merging pull's union back up, after the pull has already applied.
     *
     * The apply is done and latched by here, so a push that throws (a record that became unreadable, a failed
     * write) must not be reported as a failed pull: the error is marked `pullApplied` for `_run` to say so. A
     * failed push-back also leaves this device's fingerprint unsettled, since the one the pull stored matches
     * the union and the next automatic push would call that unchanged and never send it.
     *
     * @param {number} opToken - The pull's ownership token
     * @param {string|undefined} appliedHash - The fingerprint the pull remembered
     * @param {number} mergedCount - Records the pull combined
     * @returns {Promise<{ok: boolean, merged: number, pushedBack: boolean}>} The pull's result
     * @throws {Error} What the push threw, marked `pullApplied`
     * @private
     */
    async _pushBackAfterPull(opToken, appliedHash, mergedCount) {
        let pushed;
        try {
            pushed = await this._doPush(false, opToken);
        } catch (error) {
            if (error && typeof error === 'object') error.pullApplied = true;
            await this._leavePushOwed(opToken, appliedHash);
            throw error;
        }
        if (pushed?.ok || this._stillOwns(opToken)) this._noteOutcome('push', pushed);
        // A trim dialog the player cancelled sends nothing either, and stands the push down as a success
        if (pushed?.ok === false || pushed?.reason === 'cancelled') await this._leavePushOwed(opToken, appliedHash);
        return { ok: true, merged: mergedCount, pushedBack: pushed?.ok === true && !pushed?.skipped };
    }

    /**
     * Mark this device's fingerprint as not settled with the gist, so the next automatic push builds and sends.
     * Skipped when a newer operation owns the sync, or when the fingerprint record cannot be read (a damaged
     * record is left for "Unlink gist" to rewrite, never overwritten here).
     * @param {number} opToken - The operation's ownership token
     * @param {string|undefined} appliedHash - The fingerprint to mark
     * @returns {Promise<void>}
     * @private
     */
    async _leavePushOwed(opToken, appliedHash) {
        if (!this._stillOwns(opToken)) return;
        try {
            await readBookkeeping(KEY_LAST_HASH, null);
            if (!this._stillOwns(opToken)) return;
            await rememberLocal({ [KEY_LAST_HASH]: `unsettled:${appliedHash ?? 'pull'}` });
        } catch (error) {
            console.warn('[Sync] Could not mark the push back as owed:', error?.message || error);
        }
    }

    /**
     * Close a pull's timing for its summary. Never throws: a page that was blocked, or a storage without
     * diagnostics, costs the report a line, not the pull its summary.
     * @param {Object} start - From `beginPullTiming`
     * @returns {Object|null} Timing for `buildPullSummary`, or null
     * @private
     */
    _pullTiming(start) {
        try {
            let lostTime = null;
            try {
                lostTime = storage.diagnostics?.()?.lostTime ?? null;
            } catch {
                lostTime = null;
            }
            return finishPullTiming(start, lostTime);
        } catch (error) {
            console.warn('[Sync] Could not time the pull:', error);
            return null;
        }
    }

    /**
     * What a pull that applied nothing tells the player. "Already up to date" is only true when this device
     * has nothing the gist lacks; otherwise the next push has something to send, and saying so is the
     * difference between a settled sync and one that is waiting on a push.
     * @param {string} remoteText - The gist's payload, as downloaded
     * @param {string} scope - The scope the pull runs under
     * @returns {Promise<string>} The toast text
     * @private
     */
    async _upToDateMessage(remoteText, scope) {
        const upToDate = 'Already up to date with GitHub.';
        try {
            await flushPersistedRecords();
            await storage.flushAll?.();
            const localText = await buildPayloadJSON(scope);
            if (
                (await addsToRemoteSliced(localText, remoteText)) ||
                (await mergeForUploadSliced(localText, remoteText, null)).dropsFromRemote
            ) {
                return 'Nothing new from GitHub; this device has changes the next push will send.';
            }
        } catch (error) {
            console.warn('[Sync] Could not tell whether this device holds changes the gist lacks:', error);
        }
        return upToDate;
    }

    /**
     * Whether a download holds the same data as this device's own payload: neither would change anything
     * applied to the other. The fingerprint answers when the texts match; otherwise the comparison is by
     * value, key by key, folded the way each side would take the other (see `addsToRemote`), because a merged
     * upload lists the same keys in another order. Anything it cannot read counts as different.
     * @param {string} remoteText - The gist's payload, as downloaded
     * @param {string} localText - This device's payload, just built
     * @param {string} localHash - `contentHash(localText)`
     * @param {string|null} [remoteHash] - `contentHash(remoteText)`, when the caller already has it
     * @returns {Promise<boolean>} True when the two hold the same data
     * @private
     */
    async _sameContent(remoteText, localText, localHash, remoteHash = null) {
        if ((remoteHash ?? (await contentHashSliced(remoteText))) === localHash) return true;
        try {
            // The store comparison reads only `stores`. A download whose format
            // or registry differs must reach the apply, which refuses a newer
            // format and learns the registry. Parsed in slices: two whole parses
            // back to back were one long task over a payload of megabytes
            const remote = await parsePayloadSliced(remoteText);
            const local = await parsePayloadSliced(localText);
            if (remote?.formatVersion !== local?.formatVersion) return false;
            if (stableStringify(remote?.externalKeys ?? null) !== stableStringify(local?.externalKeys ?? null)) {
                return false;
            }
            return (
                !(await addsToRemoteSliced(remoteText, localText, { forUpload: false })) &&
                !(await addsToRemoteSliced(localText, remoteText))
            );
        } catch (error) {
            console.warn('[Sync] Could not compare the download with this device; applying it:', error);
            return false;
        }
    }

    /**
     * Keep every sync away while a full backup is restored: none runs, here or in another tab, from before the
     * restore stamps its settings until it has been recorded for the next merge (see `noteFullRestore`).
     *
     * A pull already writing would put the gist's values over the restored ones, and a push would send a mix. One
     * that is running is waited for, up to {@link RESTORE_WAIT_MS}; past that the restore is refused with nothing
     * changed. Two do not hold it up: a sync waiting on a dialog here is stood down (one in another tab stands
     * itself down when answered, finding the apply mark moved), and one stuck for {@link BUSY_STUCK_MS} is taken over,
     * as the next sync would, unless it is writing.
     * @param {{waitMs?: number, onWait?: () => void}} [options] - `onWait`: called once if it has to wait
     * @returns {Promise<{ok: true, release: () => Promise<void>}|{ok: false, message: string}>} `release` lets syncs run
     *   again; call it however the restore ended, and wait for it before anything that waits for the player
     */
    async holdForRestore({ waitMs = RESTORE_WAIT_MS, onWait = null } = {}) {
        const until = Date.now() + waitMs;
        const refusal = {
            ok: false,
            message:
                'a sync, or another tab, is still busy with your saved data. Nothing was changed. Try again in a ' +
                'minute; if it still fails, close the other game tabs and reload this page.',
        };
        let waited = false;
        const wait = () => {
            if (!waited) onWait?.();
            waited = true;
        };
        const mayTakeOver = () => {
            const lease = this._lockLeases?.get(this.busy);
            // Waiting on a dialog, with the lock let go meanwhile (see `_ask`)
            if (lease && !lease.pinned && !lease.isHeld()) return true;
            return Date.now() - (this.busySince || 0) > BUSY_STUCK_MS;
        };
        while (this._restoring || this._applying > 0 || (this.busy && !mayTakeOver())) {
            if (Date.now() >= until) return refusal;
            wait();
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        // Everything up to the lock request runs in this turn, so no sync of this tab starts in between
        const before = { busy: this.busy, since: this.busySince };
        const lease = before.busy ? this._lockLeases?.get(before.busy) : null;
        // A stuck sync's own lock serves, as for a takeover (see `_runUntraced`)
        const theirLock = Boolean(before.busy) && (lease?.isHeld?.() ?? true);
        const pinned = theirLock && lease && !lease.pinned ? lease : null;
        if (pinned) pinned.pinned = true;
        const token = (this._busySeq = (this._busySeq || 0) + 1);
        this.busy = token;
        this.busySince = Date.now();
        this._restoring = true;

        let unlock = null;
        const letGo = () => {
            unlock?.();
            unlock = null;
            pinned?.unpin();
            this._restoring = false;
        };
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (!theirLock && typeof locks?.request === 'function') {
            const patience = new AbortController();
            const timer = setTimeout(() => patience.abort(), Math.max(0, until - Date.now()));
            const hint = setTimeout(wait, 500);
            unlock = await acquireSyncLock(locks, false, patience.signal);
            clearTimeout(timer);
            clearTimeout(hint);
            // Refused outright (not timed out), the browser has no lock to give and nothing else holds one
            if (!unlock && patience.signal.aborted) {
                letGo();
                // Ended meanwhile, the sync found itself taken over and left `busy` alone: nothing would clear it
                this.busy = lease?.done ? false : before.busy;
                this.busySince = before.since;
                return refusal;
            }
        }
        // For a sync waiting on a dialog in another tab. Written again with the restore's record, should this fail
        try {
            if (!(await rememberLocal({ [KEY_APPLY_EPOCH]: applyMark() }))) throw new Error('not written');
        } catch (error) {
            console.warn('[Sync] Could not mark the restore before it starts:', error);
        }
        let held = true;
        return {
            ok: true,
            release: async () => {
                if (!held) return;
                held = false;
                letGo();
                if (this.busy === token) this.busy = false;
                // The browser frees the lock only once this turn is over, and an alert would keep it from ending
                await new Promise((resolve) => setTimeout(resolve, 0));
            },
        };
    }

    /**
     * Ready a full backup for restoring: stamp the settings it lands as
     * changed now (see `restampRestoredSettings`). Call before importing it.
     * @param {Object} payload - The parsed backup, mutated in place
     * @returns {void}
     */
    prepareFullRestore(payload) {
        restampRestoredSettings(payload);
    }

    /**
     * Record that a full backup was restored, so the next merge takes the keys
     * it wrote as this device's newer copy instead of reverting them to the
     * gist's (see `RESTORED_BASELINE`). Call after the restore, with the stores
     * that landed whole — a partial restore latched those, and they are as
     * much the player's choice as a complete one.
     *
     * Only the keys the restore wrote are recorded: what the importer says it wrote (a deletions key cleared of
     * the restored rows among them, and not a key it left alone), or the backup's own keys without its word.
     * Anything else in those stores — a key created after the backup was taken — was left as it
     * was, and is merged against its last exchange as before.
     *
     * A baseline that cannot be read is left alone, never replaced by one holding only the marker: that would
     * forget every other key's last exchange, and the next merge would take the gist's copy of each. A damaged
     * one keeps sync paused until "Unlink gist" rewrites it, which forgets the marker anyway.
     *
     * @param {Object} payload - The backup that was restored
     * @param {Array<string>} storeNames - Stores the restore wrote in full
     * @param {Record<string, Array<string>>|null} [writtenKeys] - Per store, the keys `importEverything` wrote
     * @returns {Promise<boolean>} Whether the marker was recorded
     */
    async noteFullRestore(payload, storeNames = [], writtenKeys = null) {
        const keys = {};
        for (const storeName of storeNames) {
            const entries = payload?.stores?.[storeName];
            if (Array.isArray(writtenKeys?.[storeName])) keys[storeName] = writtenKeys[storeName];
            else if (entries && typeof entries === 'object') keys[storeName] = Object.keys(entries);
        }
        if (Object.keys(keys).length === 0) return false;
        // Added to the baseline rather than replacing it: a key the restore
        // did not write keeps its last exchange to be merged against
        let baseline;
        try {
            baseline = (await readBookkeeping(KEY_BASELINE, null)) || {};
        } catch (error) {
            console.warn('[Sync] The restore was not recorded for the next merge:', error?.message || error);
            // With sync off nothing merges against the restore, so a marker that is missing costs nothing
            return !config.getSetting('sync_enabled', false);
        }
        const written = await rememberLocal({
            [KEY_BASELINE]: { ...baseline, [RESTORED_BASELINE]: { at: Date.now(), keys } },
            [KEY_APPLY_EPOCH]: applyMark(),
        });
        return written || !config.getSetting('sync_enabled', false);
    }

    /**
     * Forget which gist this device uses, without touching the gist itself.
     * The next push discovers this server's gist or creates one. Automatic sync then waits for a pressed Push
     * (which offers to merge) or Pull with a gist it finds (KEY_LINK_PENDING).
     * @returns {Promise<void>}
     */
    async forgetGist() {
        return this._exclusive(async () => {
            await this._forgetGistNow();
            return {
                ok: true,
                message:
                    'Unlinked. When a gist for this server is found again, automatic sync waits until you Push ' +
                    '(and merge) or Pull once.',
            };
        });
    }

    /**
     * `forgetGist`'s body, for a caller already holding the sync lock (`_run`, on a gist that is gone).
     * @returns {Promise<void>}
     * @private
     */
    async _forgetGistNow() {
        // Whatever gist this device links to next (rediscovered by the next sync, or chosen) is merged with or
        // pulled by a pressed exchange first, as a gist chosen by hand is: the baseline is gone, so an automatic
        // pull would take the gist's value of every key over the edits made here since
        await rememberLocal({ ...forgottenGistEntries(), [KEY_LINK_PENDING]: true });
        this._resetOnceNotices();
        this._notifyLinkChange();
    }

    /**
     * Be told when this device's gist link changes: chosen, started anew, unlinked, forgotten as gone,
     * or first recorded by a push or discovery.
     * @param {() => void} listener - Called after the change is stored
     * @returns {() => void} Stops the calls
     */
    onLinkChange(listener) {
        this._linkListeners = this._linkListeners || new Set();
        this._linkListeners.add(listener);
        return () => this._linkListeners?.delete(listener);
    }

    /**
     * Tell the link listeners. One that throws does not stop the others.
     * @private
     */
    _notifyLinkChange() {
        // Another gist (or none): the chunks kept from the old one are never read again
        clearRawFileCache();
        this._dropHeldUpload();
        for (const listener of [...(this._linkListeners || [])]) {
            try {
                listener();
            } catch (error) {
                console.error('[Sync] A gist link listener failed:', error);
            }
        }
    }

    /**
     * This device's gist link, for the Gist ID box.
     * @returns {Promise<{gistId: string|null, startNew: boolean, server: 'live'|'test'}>} The stored gist id,
     *   whether the next push starts a new gist, and the server this page is on
     */
    async gistLinkState() {
        const gistId = await storage.get(KEY_GIST_ID, STORE, null);
        const startNew = Boolean(await storage.get(KEY_START_NEW, STORE, null));
        return { gistId: typeof gistId === 'string' && gistId ? gistId : null, startNew, server: serverKind() };
    }

    /**
     * Put a damaged sync record right from the gist, for the pressed Diagnostics button.
     *
     * The registry of other scripts' key prefixes is rebuilt from the gist's list; any other record the payload
     * carries is replaced with the gist's copy (or deleted when the gist holds none). Nothing is written unless
     * the gist was read first, and never over a record that has become readable again. It does not push: the
     * next sync reads the store whole again.
     * @param {{store: string, key: string}} record - The damaged record
     * @returns {Promise<{ok: boolean, action?: string, reason?: string, message: string}>} What happened
     */
    async repairDamagedRecord(record) {
        // Held like a push or a pull for the whole repair, download through write: a gist change (`useGist`,
        // `startNewGist`) and every sync wait until it ends
        const outcome = await this._exclusive(async (opToken) => {
            const token = this._token();
            let linkedGistId = null;
            const deps = {
                configured: this.isConfigured(),
                busy: () => !this._stillOwns(opToken),
                readGist: async () => {
                    linkedGistId = await readBookkeeping(KEY_GIST_ID, null);
                    if (!linkedGistId) return null;
                    return this._readRemote(token, linkedGistId, null, null, null, { refuseOtherServer: true });
                },
                // Sync turned off, the token changed or the gist link moved while the gist was downloading: what
                // came down belongs to a link this device no longer has
                stillLinked: async () =>
                    this.isConfigured() &&
                    this._token() === token &&
                    (await readBookkeeping(KEY_GIST_ID, null)) === linkedGistId,
                // This device's last upload of its own data, on its own clock: every tombstone stamped after it is
                // one the gist has not seen, and stays. Not KEY_LAST_SYNCED_AT, which a pull (a startup merge that
                // uploads nothing included) moves to the remote's stamp, past this device's unpushed deletions
                lastPushedAt: () => readBookkeeping(KEY_LAST_PUSHED_AT, null),
            };
            try {
                if (record?.store === STORE && record?.key === KEY_EXTERNAL_KEYS)
                    return await rebuildExternalKeys(deps);
                return await repairFromGist(record, deps);
            } catch (error) {
                console.error('[Sync] Repairing a damaged record failed:', error);
                return {
                    ok: false,
                    reason: 'error',
                    message: 'The repair failed; check Diagnostics for whether the record is still listed.',
                };
            }
        });
        return outcome?.message ? outcome : { ...outcome, message: 'The repair did not run.' };
    }

    /**
     * Switch this device to a gist someone chose: an id, or a gist link.
     *
     * The gist is read first, so a typo, a gist this token cannot see, or the
     * other server's gist changes nothing. Then this device forgets everything
     * it knew about the gist it was using (as `forgetGist` does) and records the
     * new id: with no stamp, fingerprint, counter, baseline or remembered ETag,
     * the first exchange downloads the gist in full and is never settled as
     * "unchanged". Automatic pushes and pulls then wait for a pressed exchange
     * (KEY_LINK_PENDING): a pressed Push asks before it replaces the gist and
     * offers to merge, and a pressed Pull combines histories and applies the
     * gist's values for everything else.
     *
     * @param {string} input - What was typed or pasted into the Gist ID box
     * @returns {Promise<{ok: boolean, reason?: string, message: string, gistId?: string}>} Outcome, with a
     *   message for the box
     */
    async useGist(input) {
        const gistId = parseGistId(input);
        if (!gistId) {
            return {
                ok: false,
                reason: 'invalid',
                message: 'That is not a gist id or gist link. A gist id is 32 letters and digits (0-9, a-f).',
            };
        }
        const token = this._token();
        if (!token) return { ok: false, reason: 'no-token', message: 'Add a GitHub token above first.' };
        return this._exclusive(async (opToken) => {
            let found;
            try {
                found = await inspectSyncGist(token, gistId);
            } catch (error) {
                if (!(error instanceof GistError)) throw error;
                const message =
                    error.kind === 'not-found'
                        ? 'No gist with that id was found, or this token cannot see it.'
                        : error.message;
                return { ok: false, reason: error.kind, message: `${message} Nothing was changed.` };
            }
            if (!this._stillOwns(opToken)) {
                return { ok: false, reason: 'superseded', message: 'A sync started meanwhile. Try again.' };
            }
            const here = serverKind();
            if (isServerKind(found.server) && found.server !== here) {
                return {
                    ok: false,
                    reason: 'wrong-server',
                    message:
                        `That gist is ${serverName(found.server)}\u2019s sync gist, and this is ${serverName(here)}. ` +
                        'Nothing was changed. Use a gist for this server, or start a new one.',
                };
            }
            if (found.public) {
                return {
                    ok: false,
                    reason: 'public',
                    message:
                        'That gist is public, and anyone can read it; sync gists must be secret. Nothing was ' +
                        'changed. Use a secret gist, or start a new one.',
                };
            }
            if (!found.isSyncGist && found.otherFiles > 0) {
                return {
                    ok: false,
                    reason: 'not-sync',
                    message:
                        'That gist holds other files and no sync data, so it is not a sync gist. Nothing was ' +
                        'changed. Use a sync gist, or start a new one.',
                };
            }
            const current = await this.gistLinkState();
            if (current.gistId === found.id && !current.startNew) {
                return { ok: true, reason: 'unchanged', gistId: found.id, message: 'Already using that gist.' };
            }
            await rememberLocal({ ...forgottenGistEntries(), [KEY_GIST_ID]: found.id, [KEY_LINK_PENDING]: true });
            this._resetOnceNotices();
            this._notifyLinkChange();
            return {
                ok: true,
                gistId: found.id,
                message: found.isSyncGist
                    ? 'Linked. Automatic sync waits for your first exchange: Push and choose "Merge with the ' +
                      'gist and push" to combine the two, or Pull, which takes the gist\u2019s values for ' +
                      'settings and lists.'
                    : 'Linked. That gist holds no sync data yet; the next Push writes into it.',
            };
        });
    }

    /**
     * Make the next push create a fresh gist for this server rather than find
     * one. This device forgets the gist it was using, as `forgetGist` does.
     * @returns {Promise<{ok: boolean, reason?: string, message: string}>} Outcome, with a message for the box
     */
    async startNewGist() {
        return this._exclusive(async () => {
            await rememberLocal({ ...forgottenGistEntries(), [KEY_START_NEW]: true, [KEY_LINK_PENDING]: true });
            this._resetOnceNotices();
            this._notifyLinkChange();
            return { ok: true, message: `The next Push creates a new gist for ${serverName(serverKind())}.` };
        });
    }

    /**
     * Run a change to the gist link while no sync is running, here or in another tab: a push finishing
     * after the change would record the old gist's id over the new one.
     * @param {(opToken: number) => Promise<Object>} operation - The change, given a `busy` token
     * @returns {Promise<Object>} The change's outcome, or a refusal with a message
     * @private
     */
    async _exclusive(operation) {
        if (this.busy) {
            return { ok: false, reason: 'busy', message: 'A sync is running. Try again when it finishes.' };
        }
        const token = (this._busySeq = (this._busySeq || 0) + 1);
        this.busy = token;
        this.busySince = Date.now();
        try {
            const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
            if (typeof locks?.request !== 'function') return await operation(token);
            let ran = false;
            let outcome;
            await locks.request('toolasha-sync', { ifAvailable: true }, async (lock) => {
                if (!lock) return;
                ran = true;
                outcome = await operation(token);
            });
            if (ran) return outcome;
            return {
                ok: false,
                reason: 'another-tab',
                message: 'Sync is running in another tab. Try again when it finishes.',
            };
        } finally {
            if (this.busy === token) this.busy = false;
        }
    }

    /**
     * Forget which once-a-session notices were shown, so a problem with the next gist is said again.
     * @private
     */
    _resetOnceNotices() {
        this._toastedSilently = null;
        this._stuckLogged = null;
        this.heldSaid = null;
        this._endFailures(({ kind }) => GIST_LINK_KINDS.has(kind));
        // What was last told was about the gist this device has let go. `unsavedPullAt` is not: the reload is owed
        this.lastFailure = { push: null, pull: null };
        this.lastPullAt = null;
    }

    /**
     * Whether an automatic sync should say this, and note that it did. A pressed one always says it, and does
     * not use up the automatic one's notice.
     * @param {boolean} silent - Whether nobody pressed a button for it
     * @param {string} key - What the notice is about
     * @returns {boolean} False when it was already said
     * @private
     */
    _sayOnce(silent, key) {
        if (!silent) return true;
        this._toastedSilently = this._toastedSilently || new Set();
        if (this._toastedSilently.has(key)) return false;
        this._toastedSilently.add(key);
        return true;
    }

    /**
     * `_sayOnce` for a pull that did not apply whole, where another set of records is a change: the set before it
     * is forgotten, so going back to it is news too.
     * @param {boolean} silent - Whether nobody pressed a button for it
     * @param {string} key - `incomplete:` and what was not applied
     * @returns {boolean} False when it was already said
     * @private
     */
    _sayIncompleteOnce(silent, key) {
        for (const said of [...(this._toastedSilently || [])]) {
            if (said.startsWith('incomplete:') && said !== key) this._toastedSilently.delete(said);
        }
        return this._sayOnce(silent, key);
    }

    /**
     * Keep a failure's notice until the half it is about works again.
     * @param {'push'|'pull'} label - The half that failed
     * @param {{dismiss: Function}|null|undefined} toast - Its toast, when it should come down then
     * @param {{kind?: string, key?: string|null}} [notice] - The failure's kind, and its once-only key
     * @private
     */
    _trackFailure(label, toast, { kind = 'stopped', key = null } = {}) {
        this.failureNotices.push({ label, kind, key, toast: toast ?? null });
    }

    /**
     * Take down the failure toasts that are over, and let the same problems be said again.
     * @param {(notice: {label: string, kind: string}) => boolean} isOver - Which ones
     * @private
     */
    _endFailures(isOver) {
        const over = this.failureNotices.filter(isOver);
        if (!over.length) return;
        this.failureNotices = this.failureNotices.filter((notice) => !over.includes(notice));
        for (const { key, toast } of over) {
            if (key) this._toastedSilently?.delete(key);
            toast?.dismiss?.();
        }
    }

    /**
     * One half got through to the gist: its last failure is over, and what was said of it.
     *
     * Not a record that could not be read (`store-unreadable`): a pull in step with the gist reads few of them,
     * so only a push that went up clears that (see `_runUntraced`).
     *
     * Nor a download that could not be saved here, when this one saved nothing either: a gist that has not moved,
     * or one stood down on, proves GitHub answers and nothing about this device's storage.
     * @param {'push'|'pull'} label - The half that worked
     * @param {string} [reason] - Why it applied nothing, when it did not
     * @private
     */
    _halfWorked(label, reason) {
        const savedNothing = label === 'pull' && (reason === 'not-modified' || reason === 'conflict');
        if (!savedNothing || !this.lastFailure[label]?.saving) this.lastFailure[label] = null;
        this.rateLimit = null;
        this._forgetOutageNotices(label);
        this._endFailures(
            (notice) =>
                notice.label === label &&
                notice.kind !== 'store-unreadable' &&
                !(savedNothing && notice.kind === 'incomplete')
        );
    }

    /**
     * Take what a push or pull returned into the status line. An outcome that never asked GitHub (nothing
     * changed, another tab's turn, held for a settings load) says nothing about whether that half works.
     * @param {'push'|'pull'} label - The half
     * @param {{ok: boolean, skipped?: boolean, reason?: string}|undefined} outcome - What it returned
     * @private
     */
    _noteOutcome(label, outcome) {
        if (outcome?.ok) {
            if (outcome.skipped && !GIST_READ_REASONS.has(outcome.reason)) {
                // Everything here is in the gist, so there is no failed push left to speak of
                if (label === 'push' && outcome.reason === 'gist-has-it') this.lastFailure.push = null;
                return;
            }
            this._halfWorked(label, outcome.reason);
            // One that stood down because both sides moved took nothing, and an unchanged gist does not make up
            // for a download that is still not saved here
            const settled = !this.lastFailure.pull && !this.unsavedPullAt;
            if (label === 'pull' && outcome.reason !== 'conflict' && settled) {
                this.lastPullAt = new Date().toISOString();
            }
            return;
        }
        const why = RETURNED_FAILURES[outcome?.reason];
        if (!why) return;
        // Said by the status for as long as the reload is owed, which outlasts this failure
        if (label === 'pull' && outcome.reason === 'incomplete-apply' && this.unsavedPullAt) {
            this.lastFailure.pull = null;
            return;
        }
        const saving = outcome.reason === 'incomplete-apply' || outcome.reason === 'unconfirmed-apply';
        this._noteFailure(label, saving ? why : this.quietWhy || why, saving);
    }

    /**
     * Remember why one half failed, for the status line.
     * @param {'push'|'pull'} label - The half
     * @param {string} message - The failure's message
     * @param {boolean} [saving=false] - A download that could not be saved here, rather than one that did not come
     * @private
     */
    _noteFailure(label, message, saving = false) {
        this.lastFailure[label] = { at: new Date().toISOString(), why: shortReason(message), saving };
    }

    /**
     * Remember when GitHub said a rate limit lifts. A time it did not give, or already past, sets nothing.
     * @param {Date|null|undefined} resetAt - From the refusal, on this device's clock
     * @private
     */
    _noteRateLimit(resetAt) {
        const until = resetAt instanceof Date ? resetAt.getTime() : NaN;
        const from = Date.now();
        if (until > from) this.rateLimit = { from, until };
    }

    /**
     * Whether a rate limit still stands. A clock set back to before it was noted ends it rather than extends it.
     * @returns {boolean} True while GitHub would refuse
     * @private
     */
    _rateLimitStands() {
        const now = Date.now();
        return Boolean(this.rateLimit) && now >= this.rateLimit.from && now < this.rateLimit.until;
    }

    /**
     * One tick of the repeating schedule, let pass while a rate limit stands: the next tick does the same work.
     *
     * Only the schedule and the hidden tab's push wait. A pressed sync always tries, and so do the three page-load
     * pulls and the push on a takeover: those do not come again, and a refused request costs less than a chance missed.
     * @param {'push'|'pull'} label - The half this tick runs
     * @param {Function} run - Starts it
     * @private
     */
    _scheduledTick(label, run) {
        if (this._rateLimitStands()) {
            traceSync('held-for-rate-limit', { label });
            return;
        }
        run();
    }

    /**
     * Let the next token failure be said again: a push went up with the token, or it was changed.
     * @private
     */
    _forgetAuthNotices() {
        for (const key of [...(this._toastedSilently || [])]) {
            if (key.startsWith('auth:')) this._toastedSilently.delete(key);
        }
    }

    /**
     * Let the next outage, refused payload or passphrase problem of one half be said again: that half worked.
     * @param {string} label - 'push' or 'pull'
     * @private
     */
    _forgetOutageNotices(label) {
        for (const key of [...(this._toastedSilently || [])]) {
            for (const kind of ONCE_AN_OUTAGE_KINDS) {
                if (key.startsWith(`${kind}:${label}:`)) this._toastedSilently.delete(key);
            }
        }
    }

    /**
     * Let the next passphrase failure be said again: the passphrase was changed.
     * @private
     */
    _forgetPassphraseNotices() {
        for (const key of [...(this._toastedSilently || [])]) {
            if (key.startsWith('passphrase:')) this._toastedSilently.delete(key);
        }
    }

    /**
     * A short summary for the settings panel: where the gist link stands, when each half last worked, and what
     * stands in the way. Failures and the last pull are what this tab saw; the rest is stored for the device.
     * @returns {Promise<string>} Status text
     */
    async describeStatus() {
        if (!config.getSetting('sync_enabled', false)) return 'Sync is off.';
        if (!this._token()) return 'Sync is on, but no GitHub token is set.';
        const parts = [await this._describeLink()];
        for (const label of ['push', 'pull']) {
            const failure = this.lastFailure[label];
            if (failure) parts.push(`The last ${label} failed (${formatWhen(failure.at)}): ${failure.why}`);
        }
        if (this.unsavedPullAt) {
            const at = formatWhen(this.unsavedPullAt);
            parts.push(`Some of a download could not be saved on this device (${at}), so reload the page.`);
        }
        if (config.getSetting('sync_auto', false) && this._rateLimitStands()) {
            const until = new Date(this.rateLimit.until).toLocaleTimeString();
            parts.push(`Automatic sync waits until ${until}, when GitHub's limit lifts.`);
        }
        return parts.join(' ');
    }

    /**
     * The stored half of `describeStatus`. A record that cannot be read is said to be unreadable, never taken for
     * one that is not there: that told a linked device it had no gist yet.
     * @returns {Promise<string>} Status text
     * @private
     */
    async _describeLink() {
        const keys = [
            KEY_GIST_ID,
            KEY_LAST_SYNCED_AT,
            KEY_LAST_PUSHED_AT,
            KEY_START_NEW,
            KEY_LINK_PENDING,
            KEY_MERGE_HELD,
        ];
        const reads = await Promise.all(keys.map((key) => storage.tryGet(key, STORE)));
        if (reads.some((read) => !read)) return 'The sync status could not be read just now.';
        const [gistId, lastSyncedAt, lastPushedAt, startNew, linkPending, held] = reads.map((read) =>
            read.found ? (read.value ?? null) : null
        );
        if (!gistId) {
            return startNew
                ? `Ready. The next Push creates a new gist for ${serverName(serverKind())}.`
                : 'Ready. No gist yet — press Push to find or create one.';
        }
        const parts = [];
        if (!lastSyncedAt) {
            parts.push(
                linkPending
                    ? 'Linked to a gist, not yet synced. Automatic sync waits until you Push (and choose "Merge with ' +
                          'the gist and push") or Pull once.'
                    : 'Linked to a gist, not yet synced.'
            );
        } else {
            if (lastPushedAt) parts.push(`Last successful push: ${formatWhen(lastPushedAt)}.`);
            // The stored stamp is the time of the gist's copy, not of the pull that took it: only a pull this
            // tab saw has a time of its own
            if (this.lastPullAt) parts.push(`Last successful pull: ${formatWhen(this.lastPullAt)}.`);
            else if (lastSyncedAt !== lastPushedAt) parts.push(`Last synced ${formatWhen(lastSyncedAt)}.`);
            // While a reload is owed a pull may well have run without setting the time above
            else if (!this.unsavedPullAt) parts.push('No pull since this page loaded.');
        }
        if (held) parts.push('Pushes are paused until a pull brings in the records still waiting.');
        return parts.join(' ');
    }

    /**
     * Whether a sync must wait for the settings, and the answer it gets if so.
     *
     * The automatic schedule stands down while a character switch has the settings map empty: features are
     * tearing down, and a build or a pull landing then would run under them. A push goes up with the next
     * interval, as a switch never starts one. Only a page-load pull is owed: it exists to collect a handoff
     * from another device, and the next interval pull does not take what `startup` takes. A pressed sync is
     * told to try again: a push's trim check and a pull's folds weigh this character's settings, which are not
     * in hand. Neither runs on settings that were never read, which is told apart from a token that is really
     * missing, and that still says so.
     * @param {'push'|'pull'} label - The sync asked for
     * @param {boolean} silent - Whether nobody pressed a button for it
     * @param {boolean} [startup=false] - A pull's page-load flag
     * @returns {{ok: boolean, skipped?: boolean, reason: string}|null} The answer, or null to go ahead
     * @private
     */
    _holdForSettings(label, silent, startup = false) {
        const known = config.areSharedSettingsKnown?.() !== false;
        const reloading = Boolean(config.isSettingsReloading?.());
        if (known && !reloading) return null;
        if (!silent) {
            if (known) {
                if (!this.isConfigured()) return null;
                showToast('Switching characters. Press it again in a moment.', { kind: 'warn' });
                return { ok: false, reason: 'settings-reloading' };
            }
            const reloadPrompt = recordReloadPrompt({
                source: 'sync-settings-unread',
                kind: 'recovery',
                message: `Sync ${label} did not run: the sync settings could not be read just now. Reload the page.`,
                records: ['Sync settings'],
                characterId: dataManager.getCurrentCharacterId?.() ?? null,
            });
            showToast(`Sync ${label} did not run: the sync settings could not be read just now. Reload the page.`, {
                kind: 'warn',
                onClose: () => reloadPrompt.settle('dismissed'),
            });
            return { ok: false, reason: 'settings-unread' };
        }
        traceSync('held-for-settings', { label });
        if (label === 'pull' && startup) this.startupPullOwed = true;
        return { ok: true, skipped: true, reason: 'settings-reloading' };
    }

    /**
     * Run the page-load pull that stood down, a moment after the settings land. It was asked for by the
     * automatic schedule, so `sync_auto` turned off meanwhile ends it; sync turned off or another switch begun
     * answers for itself. A sync still running turns it away, so it stays owed for another look.
     * @private
     */
    _scheduleOwed() {
        if (this.owedTimer !== null || !this.startupPullOwed) return;
        if (config.isSettingsReloading?.()) return;
        this.owedTimer = this.timers.scheduleTimeout(async () => {
            this.owedTimer = null;
            this.startupPullOwed = false;
            if (!config.getSetting('sync_auto', false)) return;
            try {
                const outcome = await this.pull({ silent: true, startup: true });
                if (outcome?.reason !== 'busy') return;
                this.startupPullOwed = true;
                this._scheduleOwed();
            } catch (error) {
                console.error('[Sync] A startup pull held for a settings reload failed:', error);
            }
        }, OWED_PULL_DELAY_MS);
    }

    /**
     * The token, trimmed. Never logged, never put in a URL, never returned to
     * anything outside this module.
     * @returns {string} Token, or empty string
     * @private
     */
    _token() {
        const raw = config.getSetting('sync_token', '');
        return typeof raw === 'string' ? raw.trim() : '';
    }

    /**
     * The sync passphrase, trimmed. Empty means "sync in the clear", which is
     * what every gist written before this setting existed is.
     * @returns {string} Passphrase, or empty string
     * @private
     */
    _passphrase() {
        const raw = config.getSetting('sync_passphrase', '');
        return typeof raw === 'string' ? raw.trim() : '';
    }

    /**
     * Start (or decline to start) the automatic schedule.
     *
     * One tab per browser runs it. Every tab used to run its own, so four
     * characters open meant four quarter-hourly pushes and four silent pulls of
     * one and the same device-wide database — the operation lock only stopped
     * them overlapping. The leader is whichever tab holds the
     * {@link LEADER_LOCK} Web Lock; the others queue on it, and the browser
     * hands it to one of them when the leader's tab closes or its feature is
     * cleaned up. Without Web Locks every tab schedules, as before.
     * @private
     */
    _startAuto() {
        if (!config.getSetting('sync_auto', false) || !this.isConfigured()) return;

        // Every tab that starts pulls a few times early, leader or not: a tab opened on a character another
        // device just handed off must collect that handoff now, not at the leader's next interval. Only
        // the repeating schedule is the leader's. An unchanged gist answers these with an empty 304.
        for (const delay of STARTUP_PULL_DELAYS_MS) {
            this.timers.scheduleTimeout(() => {
                this.pull({ silent: true, startup: true });
            }, delay);
        }

        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request !== 'function') {
            this._scheduleAuto();
            return;
        }
        this._requestLeadership(locks);
    }

    /**
     * Queue for the leader lock, and run the automatic schedule while holding it.
     *
     * The lock is held by a promise that only `_releaseLeadership` settles, so
     * leadership lasts until cleanup, a restart, or the tab going away. A
     * request still queued at release is aborted, so a torn-down instance never
     * becomes leader afterwards.
     * @param {LockManager} locks - `navigator.locks`
     * @private
     */
    _requestLeadership(locks) {
        this._releaseLeadership();
        const ticket = {};
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        this.leadership = { ticket, release, controller };

        const options = controller ? { signal: controller.signal } : {};
        // A lock manager that refuses outright (a SecurityError, an unsupported option) must not leave
        // this tab with no schedule at all: it runs the schedule itself, as with no Web Locks
        const unled = (error) => {
            if (this.leadership?.ticket !== ticket || this.isLeader) return;
            console.warn('[Sync] Could not take the sync-leader lock; this tab runs its own schedule:', error);
            this.isLeader = true;
            this._scheduleAuto();
        };
        let granted;
        try {
            traceSync('leader-requested');
            granted = locks.request(LEADER_LOCK, options, async () => {
                if (this.leadership?.ticket !== ticket) {
                    traceSync('leader-granted-stale');
                    return;
                }
                traceSync('leader-granted');
                this.isLeader = true;
                this._scheduleAuto();
                await held;
            });
        } catch (error) {
            unled(error);
            return;
        }
        Promise.resolve(granted).catch((error) => {
            // Aborted while queued is our own release, not a failure
            if (error?.name === 'AbortError') return;
            unled(error);
        });
    }

    /**
     * Give up leadership, or stop queueing for it. Timers are the caller's to
     * clear; this only lets the lock go.
     * @private
     */
    _releaseLeadership() {
        const current = this.leadership;
        if (current) traceSync('leader-released', { wasLeader: this.isLeader });
        this.leadership = null;
        this.isLeader = false;
        if (!current) return;
        current.release();
        current.controller?.abort();
    }

    /**
     * The leader's repeating schedule (the startup pulls are every tab's, see `_startAuto`): the push
     * interval, and the silent-pull interval offset between pushes.
     * @private
     */
    _scheduleAuto() {
        traceSync('schedule-started');
        this.timers.registerInterval(
            setInterval(() => {
                this._scheduledTick('push', () => this.push({ silent: true, unattended: true, hourly: true }));
            }, AUTO_PUSH_INTERVAL_MS)
        );

        // The other half of a two-device loop: the pushes above put changes up,
        // and this brings the other device's changes down while both stay open.
        // A silent pull is safe to run unattended — it applies only a clean
        // fast-forward (remote newer, nothing changed here) and stands down on
        // a conflict without asking.
        this.timers.scheduleTimeout(() => {
            this.timers.registerInterval(
                setInterval(() => {
                    this._scheduledTick('pull', () => this.pull({ silent: true }));
                }, AUTO_PUSH_INTERVAL_MS)
            );
            this._scheduledTick('pull', () => this.pull({ silent: true }));
        }, AUTO_PULL_OFFSET_MS);
    }

    /**
     * Push what the interval is holding back (see `_mayHoldHotOnly`) when this tab is hidden. The takeover push
     * (`_watchHandoff`) runs only with `sync_onSwitch`, which is off by default, so without this a device closed
     * mid-hold kept its held records until its next session, while another device played on and later met them
     * in a both-changed merge. Hidden is the last moment a page can count on, on a phone above all.
     *
     * Only the leader's tab, with automatic sync on, and only while a hold is in effect: something was written
     * since the last clean point and the interval would hold it. Not while an operation runs (that one is already
     * sending or about to), and not within 15 minutes of the last landed push. The push is an ordinary unattended
     * one, never `hourly`, so it is not held itself.
     * @private
     */
    _watchHidden() {
        if (!config.getSetting('sync_auto', false) || !this.isConfigured()) return;
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        const onVisibility = () => {
            if (document.visibilityState !== 'hidden') return;
            this._pushHeldOnHidden().catch((error) => {
                console.warn('[Sync] Could not send held changes as the tab was hidden:', error);
            });
        };
        document.addEventListener('visibilitychange', onVisibility);
        this.hiddenUnregister = () => document.removeEventListener('visibilitychange', onVisibility);
    }

    /**
     * The hidden tab's push, when a hold is in effect (see `_watchHidden`).
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}|null>} The push's outcome, or null
     *   when none was started
     * @private
     */
    async _pushHeldOnHidden() {
        if (!this.isLeader || this.busy || !config.getSetting('sync_auto', false)) return null;
        // Every switch away from the tab comes here, so a rate limit holds these as it does the schedule
        if (this._rateLimitStands()) return null;
        const scope = await this._readScope();
        const storedHash = await readBookkeeping(KEY_LAST_HASH, null);
        if (unchangedSinceClean(scope, storedHash)) return null;
        if (!(await this._mayHoldHotOnly(scope))) return null;
        // Never more often than the interval used to push: a player switching tabs every few minutes would
        // otherwise send the whole payload on each switch. A stamp missing, unreadable or ahead sends nothing
        // (and `_mayHoldHotOnly` holds nothing then, so the interval pushes)
        const sincePush = Date.now() - Date.parse(await readBookkeeping(KEY_LAST_PUSHED_AT, null));
        if (!Number.isFinite(sincePush) || sincePush < AUTO_PUSH_INTERVAL_MS) return null;
        if (this.busy) return null;
        traceSync('push-held-sent-on-hidden');
        return this.push({ silent: true, unattended: true });
    }

    /**
     * Push the moment another login takes this session over.
     *
     * The game replaces the page with its connection banner when a second
     * device logs the character in; the socket is gone but GitHub is not, so
     * this is the last, best moment to hand the session's changes to the
     * device that just took over — whose own staggered startup pulls will
     * collect them seconds later. Once per banner: the flag rearms only after
     * the banner goes away (a reconnect), so a flickering connection does not
     * hammer the gist.
     *
     * A takeover is heard from the connection, not from the banner's arrival: the game turns the banner on
     * by adding its class to an element already on the page, which an observer of added nodes never sees, and
     * the class can come a second or two later. The observer stays for the banner that does arrive as a new
     * element, as when the game page mounts again.
     *
     * An in-page character switch shows the same banner on its way to the next
     * socket, and a switch never starts a push: see `_switchSeemsUnderWay`.
     * @private
     */
    _watchHandoff() {
        if (!config.getSetting('sync_onSwitch', false) || !this.isConfigured()) return;
        const startLooking = () => {
            if (this.handoffPushed) return;
            // A fresh sign earns a fresh count, on any look already pending
            this.handoffLook = 0;
            if (this.handoffTimer === null) this._lookAtHandoff();
        };
        const onDisconnected = (data) => {
            // This script's own recovery close reconnects by itself, and is not a takeover
            if (webSocketHook.wasClosedByToolasha?.(data?.socket ?? data?.event?.target)) return;
            startLooking();
        };
        const offBanner = domObserver.onClass('SyncHandoff', 'GamePage_connectionMessage', () => {
            if (document.querySelector(GAME.CONNECTION_MESSAGE)) startLooking();
        });
        connectionState.on('disconnected', onDisconnected);
        this.handoffUnregister = () => {
            offBanner?.();
            connectionState.off('disconnected', onDisconnected);
        };
    }

    /**
     * Give the banner a moment, then decide. Not there yet while the connection is still down, it is waited
     * for, a bounded number of looks. Gone once the connection is back means a reconnect or a switch that
     * finished, which owes nothing. There with a switch seeming under way, it is looked at again rather than
     * dropped: a takeover landing during a switch keeps its banner once the switch's signs have cleared.
     * @private
     */
    _lookAtHandoff() {
        this.handoffTimer = this.timers.scheduleTimeout(() => {
            this.handoffTimer = null;
            if (this.handoffPushed) return;
            this.handoffLook += 1;
            const look = this.handoffLook;
            if (!document.querySelector(GAME.CONNECTION_MESSAGE)) {
                if (connectionState.getState() === 'disconnected' && look < HANDOFF_MAX_LOOKS) this._lookAtHandoff();
                return;
            }
            if (this._switchSeemsUnderWay()) {
                traceSync('handoff-held-for-switch', { look });
                if (look < HANDOFF_MAX_LOOKS) this._lookAtHandoff();
                return;
            }
            // Checked when it runs: the setting can be turned off after the watcher started
            if (!config.getSetting('sync_onSwitch', false)) return;
            this.handoffPushed = true;
            traceSync('handoff-push', { look });
            this.push({ silent: true, unattended: true });
            // Rearm when the banner clears — checked lazily on the next appearance
            const rearm = setInterval(() => {
                if (!document.querySelector(GAME.CONNECTION_MESSAGE)) {
                    this.handoffPushed = false;
                    clearInterval(rearm);
                }
            }, 30 * 1000);
            this.timers.registerInterval(rearm);
        }, HANDOFF_SETTLE_MS);
    }

    /**
     * Whether the banner on screen looks like a character switch rather than a takeover.
     *
     * Missing a takeover is the failure that loses data on the other device, and taking a switch for one
     * only costs a push, so this answers true only on a sign no takeover shows. A takeover leaves the page
     * where it is, on this character's own URL, with the socket closed and no new one: the game does not
     * reconnect by itself. Its close code cannot tell them apart, as a socket this page closes itself also
     * reports 1005.
     * @returns {boolean} True when a switch is under way
     * @private
     */
    _switchSeemsUnderWay() {
        if (dataManager.getIsCharacterSwitching?.() || config.isSettingsReloading?.()) return true;
        // A new socket is opening, which is not what a takeover does
        if (connectionState.getState?.() === 'reconnecting') return true;
        const { pathname = '', search = '' } = globalThis.location ?? {};
        if (pathname.includes('characterSelect')) return true;
        // On the way to another character: the URL has moved and the character has not yet
        const heading = new URLSearchParams(search).get('characterId');
        const current = dataManager.getCurrentCharacterId?.();
        return Boolean(heading && current !== null && current !== undefined && String(heading) !== String(current));
    }

    /**
     * The gist to use: the one this device remembers, else this server's one
     * already on the account (which is how a second device finds the first
     * one's gist from nothing but the same token), else none — and none,
     * without looking, after "Start a new gist".
     *
     * Null is the answer for "there isn't one", which `push` reads as "create
     * it" and `pull` reads as "nothing to read yet".
     *
     * @param {string} token - GitHub token
     * @returns {Promise<string|null>} Gist id, or null when the account has none
     * @private
     */
    async _resolveGistId(token) {
        const stored = await readBookkeeping(KEY_GIST_ID, null);
        if (stored) return stored;

        // "Start a new gist": the push creates one, whatever the account already holds
        if (await readBookkeeping(KEY_START_NEW, null)) return null;

        // Only this server's gist; several untagged ones on live throw `ambiguous` rather than
        // answer none, so nothing is created while it is unclear which gist is live's
        const found = await findSyncGist(token, serverKind());
        if (found) {
            await rememberLocal({ [KEY_GIST_ID]: found });
            this._notifyLinkChange();
            return found;
        }

        return null;
    }

    /**
     * Record what this device now believes about the gist.
     * @param {{gistId: string, exportedAt: string, hash: string, chunkCount: number,
     *   syncSeq?: number|null, mergeHeld?: Object|null, version?: Object|null, extra?: Object}} state - New state. `syncSeq`
     *   is null for an exchange with a gist that carries no counter, which must not invent one. `mergeHeld`
     *   is passed only by a pull, which is the one exchange that can land or hold back records; a push leaves
     *   the marker alone. `version` is the gist version the exchange leaves behind (see KEY_GIST_VERSION).
     *   `extra` is any other bookkeeping that must land in the same transaction.
     * @private
     */
    async _remember({
        gistId,
        exportedAt,
        hash,
        chunkCount,
        syncSeq = null,
        mergeHeld = undefined,
        version,
        extra = {},
    }) {
        const before = await storage.get(KEY_GIST_ID, STORE, null);
        await rememberLocal({
            ...extra,
            [KEY_GIST_ID]: gistId,
            // A gist is recorded, so a pending "Start a new gist" is done, and so is the
            // first exchange with a gist chosen by hand
            ...(gistId ? { [KEY_START_NEW]: null, [KEY_LINK_PENDING]: null } : {}),
            [KEY_LAST_SYNCED_AT]: exportedAt,
            [KEY_LAST_HASH]: hash,
            [KEY_CHUNK_COUNT]: chunkCount,
            [KEY_LAST_SYNCED_SEQ]: syncSeq,
            // In the same transaction as the stamp it vouches for: a version
            // marked current with an older stamp beside it would let a 304
            // skip a pull the stamp says is still owed
            [KEY_GIST_VERSION]: version ?? null,
            ...(mergeHeld === undefined ? {} : { [KEY_MERGE_HELD]: mergeHeld }),
        });
        // A push that created the gist: whoever shows the id redraws
        if (before !== gistId) this._notifyLinkChange();
    }

    /**
     * Whether the gist's head is still the version this device's own last push wrote: nobody has written
     * since, so the gist holds exactly what that push sent.
     *
     * Asked only of a version record taken from this device's write (`fromWrite`, whose version came from
     * the write's own response) that is also the recorded last push. Any doubt answers no, and the caller
     * reads the gist in full as before: a head that could not be read, a record from a read, another
     * device's write since (a new commit is a new head; a head never goes back).
     *
     * @param {string} token - GitHub token
     * @param {string} gistId - Gist id
     * @param {Object|null} known - The remembered version (`_knownVersion`)
     * @returns {Promise<boolean>} True only when the head is that write
     * @private
     */
    async _headIsOwnWrite(token, gistId, known) {
        if (!known || known.gistId !== gistId || known.fromWrite !== true) return false;
        if (typeof known.version !== 'string' || !known.version) return false;
        if ((await readBookkeeping(KEY_LAST_PUSHED_VERSION, null)) !== known.version) return false;
        return (await readGistHead(token, gistId)) === known.version;
    }

    /**
     * The remembered gist version, if it is for this gist and well formed.
     * @param {string|null} gistId - The gist about to be read or written
     * @returns {Promise<{gistId: string, etag: string, files: Record<string, number>, current: boolean}|null>}
     *   The version, or null
     * @private
     */
    async _knownVersion(gistId) {
        if (!gistId) return null;
        const stored = await readBookkeeping(KEY_GIST_VERSION, null);
        if (!stored || stored.gistId !== gistId || typeof stored.etag !== 'string' || !stored.etag) return null;
        if (!stored.files || typeof stored.files !== 'object') return null;
        return stored;
    }

    /**
     * Guard, classify and report one sync operation.
     *
     * The `busy` lock is not politeness: two pushes racing can interleave chunk
     * writes and leave a gist whose manifest describes neither payload, and a
     * push racing a pull tears `buildPayloadJSON`, which reads the stores one
     * after another while the pull is rewriting them.
     *
     * It holds a token rather than `true` because of the takeover below. When a
     * wedged operation is taken over, the wedged one is still running — and its
     * own `finally` would clear a flag it no longer owns, unlocking mid-takeover
     * and admitting a third operation alongside the second. Each operation
     * clears the lock only if the token in it is still the one it took.
     *
     * @param {string} label - 'push' or 'pull', for messages
     * @param {boolean} silent - Suppress the "nothing to do" chatter
     * @param {Function} operation - The work
     * @returns {Promise<{ok: boolean, skipped?: boolean, reason?: string}>} Outcome
     * @private
     */
    /**
     * Run a sync under a browser-wide lock, so tabs queue instead of racing.
     *
     * The automatic schedule runs in one tab (see `_startAuto`), but manual,
     * character-switch and handoff syncs run in whichever tab asked, and two
     * pushes to one gist at once get the loser a 409. The `busy` flag above is
     * per-tab; this is the cross-tab half, and it never waits: the lock is
     * taken only if free (a held lock is a sync running in another tab), and
     * Web Locks release on their own when a tab dies, so nothing can wedge it
     * open for ever. A takeover of a stuck same-tab sync bypasses this — the
     * stuck operation is the one holding the lock. No Web Locks API (an old
     * browser) runs unguarded, as before.
     *
     * @param {boolean} silent - Whether this is an interval sync nobody asked for
     * @param {Function} operation - What to run, called with this call's `busy` token
     * @param {number} opToken - This call's `busy` ownership token, forwarded to `operation`
     * @returns {Promise<*>} The operation's result, or a skipped outcome
     * @private
     */
    async _withCrossTabLock(silent, operation, opToken) {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request !== 'function') return operation(opToken);

        // Held as a lease rather than for the length of one callback, so a dialog can let it go while it waits
        // for the player (see `_ask`): one left open held every tab's sync for hours (2026-12-03)
        // The operation starts inside the lock's callback, in the turn the lock is granted, as it always has
        let release = null;
        let running = null;
        this._lockLeases = this._lockLeases || new Map();
        const leases = this._lockLeases;
        // Waited on only until the lock is granted or refused: once granted it is held as long as the lease says,
        // which a takeover can stretch past this operation's own end (`unpin`)
        let decided;
        const decision = new Promise((resolve) => (decided = resolve));
        const request = locks.request('toolasha-sync', { ifAvailable: true }, (lock) => {
            decided();
            if (!lock) return undefined;
            const held = new Promise((resolve) => (release = resolve));
            const lease = {
                pinned: false,
                isHeld: () => Boolean(release),
                // A pinned lease is one a takeover runs on (see `_runUntraced`): it is never let go early
                release: () => {
                    if (lease.pinned) return false;
                    release?.();
                    release = null;
                    return true;
                },
                reacquire: async () => {
                    if (!release) release = await acquireSyncLock(locks, false);
                    return Boolean(release);
                },
                // Called by the takeover that pinned it, when that takeover ends
                unpin: () => {
                    lease.pinned = false;
                    // Still running, its own `finally` lets it go
                    if (lease.done) {
                        release?.();
                        release = null;
                    }
                },
                done: false,
            };
            leases.set(opToken, lease);
            running = (async () => {
                try {
                    return await operation(opToken);
                } finally {
                    lease.done = true;
                    // A pinned lock is the takeover's now: it lets it go when it ends (`unpin`)
                    if (!lease.pinned) {
                        release?.();
                        release = null;
                    }
                    leases.delete(opToken);
                }
            })();
            // Errors are the caller's, through `running`; the lock only waits for the release
            running.catch(() => {});
            return held;
        });
        (async () => {
            try {
                await request;
            } finally {
                decided();
            }
        })().catch(() => {});
        await decision;
        if (running) return running;

        // Another tab's sync holds the lock right now. An interval tick has
        // nothing to add — the next tick re-checks. A manual operation must
        // be reported, not run outside the lock: a 409 retry merely replays a
        // stale whole-gist snapshot and cannot protect the other tab's update.
        traceSync('skipped-another-tab', { silent });
        this._lockRefusedToken = opToken;
        if (silent) return { ok: true, skipped: true, reason: 'another-tab' };
        showToast('Sync is running in another tab. Try again when it finishes.', { kind: 'warn' });
        return { ok: false, reason: 'another-tab' };
    }

    /**
     * Whether a push or pull is running right now. A reload in the middle of one would cut off the push of a
     * merged union.
     * @returns {boolean} True while an operation holds the lock
     */
    isOperationInFlight() {
        return Boolean(this.busy);
    }

    /**
     * Put a reload prompt in the reload log, naming the records that forced it.
     * @param {string} source - Which path asked
     * @param {string} message - What the player was told
     * @param {Array<{store: string, key: string}>} [latchedKeys] - The keys the import latched
     * @param {{kind?: string, extraRecords?: Array<string>}} [options] - Prompt kind, and labels to add
     * @returns {{settle: Function}} The log handle
     * @private
     */
    _recordReloadPrompt(source, message, latchedKeys, { kind = 'data-changed', extraRecords = [] } = {}) {
        let records = [];
        try {
            records = latchedRecordLabels(latchedKeys);
        } catch (error) {
            console.warn('[Sync] Could not name the latched records for the reload log:', error);
        }
        return recordReloadPrompt({
            source,
            message,
            records: [...records, ...extraRecords],
            kind,
            characterId: dataManager.getCurrentCharacterId?.() ?? null,
        });
    }

    /**
     * The end of a pull whose import landed after another operation took over: the stamp is left for a
     * retry, and the new screen is told to reload when the import latched anything. Keeping any hold is the
     * caller's, which knows whether its marker has landed yet.
     * @param {{latched: number|undefined, complete: boolean, mergeFailed: Array|undefined,
     *   mergeHeld: Array|undefined}} imported - What the import reported
     * @returns {{ok: false, reason: 'stopped-after-apply'}} The pull's result
     * @private
     */
    _stoppedAfterApply({ latched, latchedKeys, complete, mergeFailed, mergeHeld }) {
        console.warn('[Sync] Pull import finished after cleanup; leaving the sync stamp for a retry.');
        if (complete === false) this.unsavedPullAt = new Date().toISOString();
        // A pull that landed only live-safe records latched nothing (see below), so a takeover has
        // nothing to reload for either. A result without the count is taken as having latched.
        if (latched !== 0) {
            const reloadPrompt = this._recordReloadPrompt(
                'sync-pull',
                'Sync imported data during a character switch; reload advised',
                latchedKeys
            );
            showToast('Sync imported data during a character switch. Reload now before making more changes.', {
                kind: 'warn',
                duration: 0,
                onClose: () => reloadPrompt?.settle('dismissed'),
            });
        } else if (complete === false) {
            // A store write that timed out is counted as failed but not latched (its outcome is
            // uncertain), so it can still land later, unguarded: only a reload settles it
            const reloadPrompt = this._recordReloadPrompt(
                'sync-pull',
                'Sync stopped before all downloaded data could be applied; reload and pull again advised',
                latchedKeys
            );
            showToast(
                'Sync stopped before all downloaded data could be applied. Reload and pull again to retry the ' +
                    'remaining records.',
                { kind: 'warn', duration: 0, onClose: () => reloadPrompt?.settle('dismissed') }
            );
        } else if (mergeHeld?.length) {
            showToast(
                'Sync stopped before all downloaded data could be applied. Pull again to retry the remaining records.',
                { kind: 'warn', duration: 0 }
            );
        } else if (mergeFailed?.length) {
            // Everything was applied; these records could not be combined and took the downloaded copy whole
            showToast(
                `Sync applied the download, but ${mergeFailed.length} record(s) could not be combined with this ` +
                    "device's copy and took the downloaded one whole. Pull again to retry.",
                { kind: 'warn', duration: 0 }
            );
        }
        return { ok: false, reason: 'stopped-after-apply' };
    }

    /**
     * The end of a pull whose import landed but whose post-import read of this device failed (a store that
     * could not be read whole): the stamp is left for the next sync to settle, and a latched store is still
     * reloaded for. A takeover meanwhile ends it as {@link _stoppedAfterApply} does.
     * @param {Error} error - What stopped the read
     * @param {number} opToken - The pull's ownership token
     * @param {boolean} silent - An automatic pull says nothing unless a latched store needs the reload
     * @param {{latched: number|undefined, latchedKeys: Array|undefined, complete: boolean,
     *   mergeFailed: Array|undefined, mergeHeld: Array|undefined}} imported - What the import reported
     * @returns {{ok: false, reason: string}} The pull's result
     * @private
     */
    _unconfirmedAfterApply(error, opToken, silent, imported) {
        if (!this._stillOwns(opToken)) return this._stoppedAfterApply(imported);
        console.error(
            '[Sync] The pull was applied, but this device could not be read back to record it; leaving the sync ' +
                'stamp for the next sync.',
            error
        );
        // A result without the count is taken as having latched, as on the other paths
        const latched = imported.latched !== 0;
        const reloadPrompt = latched
            ? this._recordReloadPrompt(
                  'sync-pull',
                  'Sync pull applied but could not be recorded; reload advised',
                  imported.latchedKeys
              )
            : null;
        if (silent && !latched) return { ok: false, reason: 'unconfirmed-apply' };
        showToast(
            'Sync applied the download from GitHub, but could not read this device back to record it, so it was ' +
                'not marked as synced.' +
                (latched
                    ? ' Reload now — changes made before reloading will not be kept.'
                    : ' The next sync checks again.'),
            { kind: 'warn', duration: 0, onClose: () => reloadPrompt?.settle('dismissed') }
        );
        return { ok: false, reason: 'unconfirmed-apply' };
    }

    /**
     * Whether the `busy` lock this call took is still the one in effect.
     *
     * A takeover (see `_run`) does not stop the operation it replaces — it
     * cannot; there is nothing to cancel a hung request or a dialog nobody has
     * answered. It only stops *honouring* that operation's lock. The operation
     * itself is still running, and when it finally gets an answer — a user
     * clicking a conflict dialog they left open ten minutes ago, or a `fetch`
     * fallback's request finally resolving — it is about to act on a
     * database and a gist that have since moved on under a newer operation.
     * Every write that follows such a wait checks this first, so a superseded
     * operation stands down instead of overwriting what the takeover wrote.
     *
     * @param {number} opToken - The token this operation's `_run` call took
     * @returns {boolean} True while this operation still owns `busy` and was not cancelled by cleanup
     * @private
     */
    _stillOwns(opToken) {
        // Cleanup keeps a cancelled operation's lock held (see `cleanup`) but
        // stops honouring its work, the same way a takeover does.
        return (
            this.busy === opToken &&
            opToken > (this.lastCancelledToken || 0) &&
            !(this._overtakenTokens?.has(opToken) ?? false) &&
            // Restored under it in another tab: it started before this one had heard
            !storage.restoreTabs?.needsReload()
        );
    }

    /**
     * Ask the player during a sync, with the browser-wide lock let go while the dialog waits.
     *
     * A dialog can sit open for hours. Held through it, the lock stopped every other tab's sync, the leader's
     * automatic pushes included (2026-12-03: a conflict dialog left open from 6 pm held the gist for over four
     * hours). The lock is taken back after the answer, waiting for any tab that took it meanwhile; if one
     * landed a pull or push in between, this operation's view of the gist and the database is stale, and it is
     * marked overtaken so the `_stillOwns` check after every dialog stands it down instead of acting on it.
     * @param {number} opToken - The asking operation's `busy` token
     * @param {Object} question - What `askChoice` takes
     * @returns {Promise<*>} The answer
     * @private
     */
    async _ask(opToken, question) {
        // Taken over or cancelled: whatever it would ask is no longer its to decide, and a takeover that ran
        // without the lock relies on this one still holding it
        if (!this._stillOwns(opToken)) return null;
        const lease = this._lockLeases?.get(opToken);
        if (!lease || lease.pinned) return askChoice(question);
        const before = await syncExchangeMark();
        // A takeover can start during the read above and pin this lease: then it is no longer this one's to let go
        if (!this._stillOwns(opToken)) return null;
        if (!lease.release()) return askChoice(question);
        let answer;
        try {
            answer = await askChoice(question);
        } finally {
            const retaken = await lease.reacquire();
            let after = null;
            try {
                after = await syncExchangeMark();
            } catch {
                after = null;
            }
            if (!retaken || after !== before) {
                this._overtakenTokens = this._overtakenTokens || new Set();
                this._overtakenTokens.add(opToken);
            }
        }
        return answer;
    }

    /**
     * What a push or pull returns when it discovers, after a wait, that a
     * takeover has already run in its place.
     * @param {boolean} silent - Whether to say anything about it
     * @param {string} label - 'push' or 'pull'
     * @param {number} opToken - The superseded operation's ownership token
     * @returns {{ok: boolean, skipped: boolean, reason: string}} Outcome
     * @private
     */
    _supersededResult(silent, label, opToken) {
        const stopped = opToken <= (this.lastCancelledToken || 0);
        console.warn(
            stopped
                ? `[Sync] A ${label} finished after cleanup; discarding its result.`
                : `[Sync] A ${label} was superseded by a takeover while it was waiting; discarding its result.`
        );
        // Cleanup means the old character has gone away. A status toast from
        // that operation belongs to the previous screen, not the new one.
        if (!silent && !stopped) {
            showToast(
                `Sync ${label} was overtaken by a newer sync while it waited. Nothing was lost — try again if needed.`
            );
        }
        return { ok: true, skipped: true, reason: 'superseded' };
    }

    async _run(label, silent, operation) {
        const outcome = await this._runUntraced(label, silent, operation);
        traceSync(label, {
            silent,
            isLeader: this.isLeader,
            ok: outcome?.ok,
            reason: outcome?.reason ?? (outcome?.skipped ? 'skipped' : null),
        });
        return outcome;
    }

    /**
     * `_run`'s body: the guards and the operation, without the trace entry.
     * @private
     */
    async _runUntraced(label, silent, operation) {
        if (!config.getSetting('sync_enabled', false)) {
            if (!silent) showToast('Cross-device sync is turned off.', { kind: 'warn' });
            return { ok: false, reason: 'disabled' };
        }
        if (!this._token()) {
            if (!silent) showToast('Add a GitHub token in Settings → Cross-Device Sync first.', { kind: 'warn' });
            return { ok: false, reason: 'no-token' };
        }
        // Never taken over: its writes go past every check a sync makes of whether it still owns the operation
        if (this._restoring) {
            if (!silent) showToast('A backup is being restored. Sync again when it is done.', { kind: 'warn' });
            return { ok: false, reason: 'busy' };
        }
        // A pull now would put the gist's copy of what was left out of the backup beside the restored records (the
        // list of upgrades a settings map already had, for one), and this page still holds the data from before
        if (storage.restoreTabs?.needsReload()) {
            if (!silent) showToast('A backup was restored. Reload this page, then sync.', { kind: 'warn' });
            // The schedule is for a page that can sync
            this._releaseLeadership();
            return { ok: false, reason: 'restore-pending' };
        }
        let takingOver = false;
        let stuckHoldsLock = false;
        let stuckToken = null;
        let pinnedLease = null;
        let stuckSince = 0;
        if (this.busy) {
            // A sync that has been "running" this long is a wedged one — a
            // hung request or an abandoned dialog — and honouring its lock
            // forever is how auto-push died quietly for days. Take over.
            if (Date.now() - (this.busySince || 0) > BUSY_STUCK_MS) {
                console.warn(
                    `[Sync] A ${label} is taking over a sync stuck busy since ${new Date(this.busySince).toISOString()}.`
                );
                takingOver = true;
                // A sync waiting on a dialog has let the lock go (see `_ask`): then the takeover takes it like
                // any other sync, or it would run alongside another tab's
                const stuckLease = this._lockLeases?.get(this.busy);
                stuckHoldsLock = stuckLease?.isHeld?.() ?? true;
                // Running unlocked on the strength of the stuck one's lock: it must keep it from here on
                if (stuckLease && stuckHoldsLock) {
                    stuckLease.pinned = true;
                    pinnedLease = stuckLease;
                }
                stuckToken = this.busy;
                stuckSince = this.busySince;
            } else {
                if (!silent) showToast('A sync is already running.', { kind: 'warn' });
                return { ok: false, reason: 'busy' };
            }
        }

        const token = (this._busySeq = (this._busySeq || 0) + 1);
        this.busy = token;
        this.busySince = Date.now();
        this.quietWhy = null;
        try {
            // A takeover skips the cross-tab lock: the wedged operation it is
            // replacing is the very thing still holding it
            const outcome = await (takingOver && stuckHoldsLock
                ? operation(token)
                : this._withCrossTabLock(silent, operation, token));
            // A pull answered with "Keep this device and push" pulled nothing: only the push half can have worked
            const half = this.pushInstead === token ? 'push' : label;
            // A push that went up read every store whole, so the next store that cannot be read is news again.
            // Not any success: a pull in step with the gist, or a skipped push, read nothing whole
            if (half === 'push' && outcome?.ok && !outcome.skipped) {
                this._toastedSilently?.delete('store-unreadable');
                this._toastedSilently?.delete(DAMAGED_RECORD_NOTICE);
                this._forgetAuthNotices();
                this._endFailures(({ kind }) => kind === 'store-unreadable' || kind === 'auth');
            }
            // One that got through to the gist ends the outage or the mistake this half's failure was told
            // about, so the next one is news. A skip that never asked GitHub ends nothing
            // A failure from a sync another has taken over is old news, and would stand over the newer one's success
            if (outcome?.ok || this._stillOwns(token)) this._noteOutcome(half, outcome);
            // A push that found the gist already held everything read and opened it, though it sent nothing
            if (outcome?.ok && outcome.reason === 'gist-has-it') this._forgetOutageNotices('pull');
            return outcome;
        } catch (error) {
            if (!this._stillOwns(token)) return this._supersededResult(silent, label, token);
            // A merging pull whose push back failed, or one answered with a push: the pull is not what failed
            const half = error?.pullApplied || this.pushInstead === token ? 'push' : label;
            if (error?.pullApplied) this._noteOutcome('pull', { ok: true });
            // GistError messages are written to be shown; anything else is a bug
            // here and gets a generic message with the detail in the console.
            // Neither path can carry the token: it only ever appears in a header.
            if (error instanceof GistError) {
                console.warn(`[Sync] ${label} failed (${error.kind})`, error.githubMessage || '');
                if (error.kind === 'not-found') await this._forgetGistNow();
                this._noteRateLimit(error.resetAt);
                // A corrupt or newer-format gist fails every unattended sync the
                // same way until someone pushes over it. One sticky toast says
                // so; repeating it every interval only stacks them.
                // The other server's gist and an unclear choice of gist are the same: one sticky
                // toast for pushes and pulls alike, until the half that said it works or the gist link changes
                const outage = ONCE_AN_OUTAGE_KINDS.has(error.kind);
                const once = outage || ONCE_A_SESSION_KINDS.has(error.kind);
                // A damaged record has its own key: a failed read that clears by itself must not use up the
                // one notice of a record the player has to act on
                // A token that may not write the gist and one GitHub rejects are both `auth`: told apart by message,
                // so the second is still said after the first
                const byMessage = error.kind === 'parse' || error.kind === 'auth';
                const repeat =
                    error.notice ||
                    (outage ? outageNotice(error, label) : byMessage ? `${error.kind}:${error.message}` : error.kind);
                this._noteFailure(half, error.message);
                if (once && !this._sayOnce(silent, repeat)) return { ok: false, reason: error.kind };
                // A failure the player has to act on must not fade before they have read what to do about it.
                // It comes down by itself once that half works
                const stays = ACTIONABLE_KINDS.has(error.kind) || Boolean(error.actionable);
                const toast = showToast(
                    error.pullApplied ? describePushBackFailure(error) : describeFailure(label, error),
                    {
                        kind: error.kind === 'rate-limit' ? 'warn' : 'error',
                        duration: stays ? 0 : undefined,
                    }
                );
                if (stays || once) {
                    this._trackFailure(half, stays ? toast : null, {
                        kind: error.kind,
                        key: silent && once ? repeat : null,
                    });
                }
            } else {
                console.error(`[Sync] ${label} failed:`, error);
                this._noteFailure(half, error?.message || 'unexpected error');
                showToast(
                    error?.pullApplied
                        ? `Sync pull applied, but sending the merged result back failed: ` +
                              `${error?.message || 'unexpected error'}. The next push tries again.`
                        : `Sync ${label} failed: ${error?.message || 'unexpected error'}. Try again; if it keeps ` +
                              'happening, reload the page — the console has the detail.',
                    { kind: 'error' }
                );
            }
            return {
                ok: false,
                reason: error instanceof GistError ? error.kind : 'error',
                ...(error?.pullApplied ? { pullApplied: true } : {}),
            };
        } finally {
            // Only if nobody took over: the wedged operation this one replaced
            // may still be in flight, and its `finally` must not unlock ours
            if (this.busy === token) {
                // A takeover that never got the lock ran nothing: the sync it meant to replace is still the
                // one running, and stays the owner rather than being stood down for it
                const refused = takingOver && !stuckHoldsLock && this._lockRefusedToken === token;
                this.busy = refused ? stuckToken : false;
                if (refused) this.busySince = stuckSince;
            }
            if (this._lockRefusedToken === token) this._lockRefusedToken = null;
            pinnedLease?.unpin();
            this._overtakenTokens?.delete(token);
            if (this.pushInstead === token) this.pushInstead = null;
        }
    }
}

/**
 * What to do about each kind of failure.
 *
 * `GistError.message` already says what went wrong, and for the two failures
 * that resolve themselves — a rate limit, a dead network — it also says when to
 * come back, so those get nothing added. The rest need a next step, because a
 * toast that says only "GitHub rejected the token" leaves the reader with no
 * idea that the token is a text box two clicks away.
 */
const REMEDIES = {
    auth: 'Check the token in Settings → Cross-Device Sync — it needs the "gist" scope.',
    'not-found':
        "This device has forgotten that gist; press Push to find this server's or make a new one, or set the " +
        'Gist ID in Settings \u2192 Cross-Device Sync.',
    'too-large': 'Set Sync scope to "Settings only" in Settings → Cross-Device Sync.',
    passphrase: 'Enter the same sync passphrase in Settings → Cross-Device Sync on every device that shares the gist.',
    parse: 'Push from a device whose data is good to replace what is in the gist.',
    http: 'Try again shortly; githubstatus.com says whether GitHub itself is unwell.',
    ambiguous:
        'Set the Gist ID in Settings \u2192 Cross-Device Sync to the gist this server uses, or start a new gist ' +
        'there.',
    'wrong-server': "Set this server's Gist ID in Settings \u2192 Cross-Device Sync, or start a new gist there.",
};

/** Failures an unattended sync toasts once a session rather than on every interval */
// A store that cannot be read whole (`store-unreadable`) is usually one that stays slow or wedged, and fails
// every interval the same way until it recovers or the page reloads; said once, and again after a sync succeeds
const ONCE_A_SESSION_KINDS = new Set(['auth', 'parse', 'ambiguous', 'wrong-server', 'store-unreadable']);

/**
 * Failures an unattended push or pull toasts once until that same half works again. Their toasts stay up, so one
 * every interval filled the stack through an outage and pushed out the others, a "Reload now" among them.
 */
const ONCE_AN_OUTAGE_KINDS = new Set(['http', 'too-large', 'passphrase']);

/**
 * The notice key of such a failure: by message, so a wrong passphrase is still said after a missing one, and a
 * gist GitHub rejects after an outage. Every 5xx is the same outage whatever its number, and a backup too large
 * is the same problem whatever count of files it would need.
 * @param {GistError} error - The failure
 * @param {string} label - 'push' or 'pull'
 * @returns {string} `kind:half:problem`
 */
function outageNotice(error, label) {
    let problem = error.message;
    if (error.kind === 'http' && /\(HTTP 5\d\d\)/.test(problem)) problem = '5xx';
    if (error.kind === 'too-large') problem = problem.replace(/\d+/g, '#');
    return `${error.kind}:${label}:${problem}`;
}

/**
 * Failures that are about the gist this device is linked to, or a push to it that was stopped: over once it lets
 * that gist go. Not a token or GitHub itself failing, a damaged record, or anything that asks for a reload.
 */
const GIST_LINK_KINDS = new Set([
    'not-found',
    'too-large',
    'passphrase',
    'parse',
    'ambiguous',
    'wrong-server',
    'stopped',
]);

/** Why a pull that read the gist, or was told it has not moved, then applied nothing */
const GIST_READ_REASONS = new Set(['not-modified', 'not-newer', 'in-step', 'same-content', 'conflict']);

/**
 * Failures a push or pull returns rather than throws, in words for the status line. Used when the failure left no
 * message of its own (`quietWhy`). A push refused over held-back records is not here: the status says it is paused
 */
const RETURNED_FAILURES = {
    passphrase: 'The gist needs the sync passphrase.',
    unlisted: 'The gist could not be read before writing it.',
    parse: 'The gist could not be read.',
    unmergeable: "The gist could not be merged with this device's data.",
    behind: 'The gist changed while the push was being checked.',
    raced: 'Another device pushed at the same time.',
    storage: "This device's sync records could not be read.",
    'incomplete-apply': 'Some of the download could not be saved on this device.',
    'unconfirmed-apply': 'The download was applied but could not be recorded.',
};

/**
 * A failure's message cut to its first sentence, which says why; the rest is advice the toast gives. A gist id it
 * names is left out.
 * @param {string} message - The failure's message
 * @returns {string} One sentence
 */
function shortReason(message) {
    const text = String(message)
        .replace(/ \(gist [^)\s]+\)/g, '')
        .replace(/\bin gist [0-9a-z]{12,}/gi, 'in the gist')
        .trim();
    const first = text.match(/^[\s\S]*?[.!?](?=\s+["A-Z])/)?.[0] ?? text;
    return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** The once-a-session notice key of a sync record damaged on disk, apart from a read that failed for now */
const DAMAGED_RECORD_NOTICE = DAMAGED_SYNC_RECORD_NOTICE;

/** Failures the player has to do something about, so their toast stays up */
const ACTIONABLE_KINDS = new Set(Object.keys(REMEDIES));

/**
 * One line saying which half of sync failed, why, and what to do about it.
 * @param {string} label - 'push' or 'pull'
 * @param {GistError} error - The classified failure
 * @returns {string} Toast text
 */
function describeFailure(label, error) {
    const remedy = REMEDIES[error.kind];
    return `Sync ${label} failed: ${error.message}${remedy ? ` ${remedy}` : ''}`;
}

/**
 * The write-time guard of a restore: the listing the write is made against must still show this device's own
 * write as the head. A device that pushed after the head was checked leaves a different version there, and the
 * restore stops (`behind`) rather than write an older revision over it. The write is then based on the version
 * the listing showed, which is the one it replaces.
 * @param {{version: string|null}|null} own - The write this device made that replaced the pushes
 * @returns {(listing: {version?: string|null}) => boolean} Whether the gist moved past `own`
 */
function restoreGuard(own) {
    return (listing) => listing?.version !== own?.version;
}

/**
 * The toast for a merging pull that applied but could not send its result back up: the pull is not what failed.
 * @param {GistError} error - The classified failure of the push back
 * @returns {string} Toast text
 */
function describePushBackFailure(error) {
    const remedy = REMEDIES[error.kind];
    // A record's own message says nothing was synced or changed, which is true of the push and not of the pull
    const message = String(error.message).replace(
        /so nothing was synced( or changed)?/,
        'so the merged result was not sent'
    );
    return (
        `Sync pull applied, but sending the merged result back to GitHub failed: ${message}` +
        `${remedy ? ` ${remedy}` : ''} The next push tries again.`
    );
}

/**
 * Mark the records a pull held back as not applied in the baseline it leaves.
 *
 * The baseline after a pull is the download's hashes, held-back records
 * included, and a pull folding by the baseline (`applyPayload`) reads a string
 * entry as a value this device settled on: the next pull of an unmoved gist
 * would then leave the held record out for good. Recorded with the local half
 * unknown instead, every other reader sees the same gist half as before.
 * @param {Record<string, *>} baseline - The download's hashes
 * @param {Array<{store: string, key: string}>|null|undefined} held - Records the pull held back
 * @returns {Record<string, *>} The baseline, with those entries' local half unknown
 */
function heldAsUnapplied(baseline, held) {
    if (!held?.length || !baseline || typeof baseline !== 'object') return baseline;
    const out = { ...baseline };
    for (const { store, key } of held) {
        const id = `${store}\u0000${key}`;
        if (typeof out[id] === 'string') out[id] = { gist: out[id], local: null };
    }
    return out;
}

/**
 * Whether "Unlink gist" rewrites a bookkeeping key, which makes a damaged copy of it readable again.
 * @param {string} key - Storage key in the settings store
 * @returns {boolean} True when forgetting the gist writes this key
 */
export function unlinkRewritesKey(key) {
    return Object.hasOwn(forgottenGistEntries(), String(key));
}

/**
 * What forgetting the gist writes: no gist id, and none of what this device
 * knew about the one it was using.
 * @returns {Record<string, *>} Bookkeeping entries for `rememberLocal`
 */
function forgottenGistEntries() {
    return {
        [KEY_GIST_ID]: null,
        [KEY_START_NEW]: null,
        [KEY_LINK_PENDING]: null,
        [KEY_LAST_SYNCED_AT]: null,
        [KEY_LAST_HASH]: null,
        [KEY_CHUNK_COUNT]: 0,
        [KEY_WRITE_LAYOUT]: null,
        [KEY_CHUNKS_OWED]: null,
        // The counter counts exchanges with the gist we just forgot. Kept,
        // it would make the first push to a NEW gist claim a counter above
        // everything that gist has ever carried, and the devices already
        // on it would read their own newer payloads as older.
        [KEY_LAST_SYNCED_SEQ]: null,
        // The push stamp belongs to the gist we just forgot. Leaving it behind makes
        // the next gist look like somewhere this device has already pushed to, which
        // is exactly the check that decides whether a first push stops to ask.
        [KEY_LAST_PUSHED_AT]: null,
        [KEY_MERGE_HELD]: null,
        [KEY_GIST_VERSION]: null,
        [KEY_UNAPPLIED]: null,
        [KEY_BASELINE]: null,
        [KEY_LAST_PUSHED_VERSION]: null,
        [KEY_LAST_PUSHED_MANIFEST_VERSION]: null,
        [KEY_MERGE_ON_TRIM]: null,
    };
}

/**
 * The game server a downloaded gist is tagged for.
 * @param {{server?: *, manifest?: {server?: *}}|null|undefined} remote - A `_readRemote` result
 * @returns {'live'|'test'|null} The server, or null for an untagged gist
 */
function gistServerOf(remote) {
    if (isServerKind(remote?.server)) return remote.server;
    if (isServerKind(remote?.manifest?.server)) return remote.manifest.server;
    return null;
}

/**
 * Write this device's sync bookkeeping.
 *
 * Through `putAll` rather than `set`, for one reason: applying a pull latches
 * the stores it replaced against pre-restore writes (see
 * `storage.finishRestore`), and the settings store is always one of them. This
 * bookkeeping is written *after* the apply and is not pre-restore state — it is
 * the record that the apply happened — so it goes down the bulk path and says
 * so explicitly with `bypassRestoreLatch`. Written through `set` it would be
 * silently refused, and a pull that cannot record its own stamp re-applies the
 * same payload for ever. The flag is deliberate rather than inherited: the bulk
 * path is latched like every other write now, because the recorders that hold a
 * store in memory flush through it too.
 *
 * One transaction for the lot is also simply what these four keys want.
 *
 * @param {Record<string, *>} entries - Bookkeeping keys to write
 * @returns {Promise<boolean>} Whether every key was written
 */
/**
 * Take the browser-wide sync lock and hold it until the returned function is called.
 * @param {LockManager} locks - `navigator.locks`
 * @param {boolean} ifAvailable - True to give up at once when another tab holds it; false to wait for it
 * @param {AbortSignal} [signal] - Ends the wait
 * @returns {Promise<Function|null>} The release function, or null when the lock was not taken
 */
function acquireSyncLock(locks, ifAvailable, signal) {
    return new Promise((resolveAcquired) => {
        let request;
        try {
            request = locks.request(
                'toolasha-sync',
                ifAvailable ? { ifAvailable: true } : signal ? { signal } : {},
                (lock) => {
                    if (!lock) {
                        resolveAcquired(null);
                        return undefined;
                    }
                    // The lock stays held until this promise settles, which the caller does by releasing
                    return new Promise((resolveHeld) => resolveAcquired(() => resolveHeld()));
                }
            );
        } catch {
            resolveAcquired(null);
            return;
        }
        Promise.resolve(request).catch(() => resolveAcquired(null));
    });
}

/** @returns {string} A new value for {@link KEY_APPLY_EPOCH} */
function applyMark() {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * What another tab's sync or gist link change writes in the bookkeeping every tab of this browser shares: a
 * pull or push that landed, or a gist linked or forgotten, writes at least one of these. Compared across a dialog, it tells whether one ran meanwhile.
 * @returns {Promise<string>} A fingerprint of those records
 */
async function syncExchangeMark() {
    const keys = [
        KEY_LAST_SYNCED_AT,
        KEY_LAST_SYNCED_SEQ,
        KEY_LAST_HASH,
        KEY_LAST_PUSHED_VERSION,
        // A gist linked, unlinked or started anew in another tab while the dialog waited (see `_exclusive`)
        KEY_GIST_ID,
        KEY_LINK_PENDING,
        KEY_START_NEW,
        // A pull in another tab that wrote some stores but not all, which leaves the records above unchanged
        KEY_APPLY_EPOCH,
    ];
    const values = [];
    for (const key of keys) values.push(await readBookkeeping(key, null));
    return JSON.stringify(values);
}

async function rememberLocal(entries) {
    const written = await storage.putAll(STORE, entries, { bypassRestoreLatch: true });
    const expected = Object.keys(entries).length;
    if (written !== expected) {
        console.error(`[Sync] Only ${written}/${expected} sync bookkeeping keys were written`);
    }
    return written === expected;
}

/**
 * Read one of sync's own bookkeeping records for a push or pull, or stop it.
 *
 * `storage.get` answers its default for a record it could not read, and every one of these reads decides
 * something from "none": no baseline makes a merge take the gist's copy of every key and a pull write all of
 * it, no held-back marker lets a push replace what a pull held back, no gist id finds or makes another one. A
 * record damaged on disk (`NotReadableError`) reads that way on every try, so the operation stops instead at
 * that read and says which record: before its first write, except in a push's rewrite pass after a replaced
 * write, which then stops as a held-back push does. A record that is simply absent answers `fallback`.
 * @param {string} key - The bookkeeping key
 * @param {*} [fallback] - The answer when nothing is stored under it
 * @returns {Promise<*>} The stored value, or `fallback` when there is none
 * @throws {GistError} With kind 'store-unreadable' when the record could not be read
 */
async function readBookkeeping(key, fallback = null) {
    const read = await storage.tryGet(key, STORE);
    if (read === null || typeof read !== 'object') throw bookkeepingUnreadable(key);
    return read.found && read.value != null ? read.value : fallback;
}

/**
 * The error a bookkeeping record that could not be read stops a sync with.
 * @param {string} key - The bookkeeping key
 * @returns {GistError} Kind 'store-unreadable', with the remedy when the record is damaged
 */
function bookkeepingUnreadable(key) {
    let damaged = false;
    try {
        damaged = (storage.damagedRecords?.() || []).some((entry) => entry.store === STORE && entry.key === key);
    } catch {
        damaged = false;
    }
    console.warn(`[Sync] Sync record ${key} could not be read${damaged ? ' (damaged on disk)' : ''}; nothing synced`);
    if (!damaged) {
        return new GistError(
            'store-unreadable',
            `This device's sync record "${key}" could not be read, so nothing was synced. Sync tries again ` +
                'later; reload the page if it keeps happening.'
        );
    }
    const remedy = unlinkRewritesKey(key)
        ? ' "Unlink gist" in Settings → Cross-Device Sync rewrites it; changes made on this device since the ' +
          "last sync may then take the gist's copy."
        : ' Settings → Diagnostics names it.';
    return new GistError(
        'store-unreadable',
        `This device's sync record "${key}" is damaged and cannot be read, so nothing was synced or ` +
            `changed. The gist's copy is untouched.${remedy}`,
        // Its own once-a-session notice, and one that stays up until read: only the player can clear it
        { notice: DAMAGED_RECORD_NOTICE, actionable: true }
    );
}

/**
 * Whether two held-back markers are the same one: the same download, holding the same records.
 *
 * What a pull reads at its start and finds still stored means no other operation has moved the marker, so the
 * pull may still speak for it. It cannot tell a newer operation that wrote an equal marker from none at all, and
 * in that case writing is the right answer: a marker too many costs a retry, one too few can let a push replace
 * the records it holds back.
 * @param {Object|null} a - A stored marker
 * @param {Object|null} b - A stored marker
 * @returns {boolean} Whether they are the same marker
 */
function sameHeldMarker(a, b) {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Check a reassembled payload against what the manifest says it should be.
 *
 * The manifest already carries the plaintext length and a content hash, and
 * nothing was checking either — so a chunk file truncated by a hand edit, a
 * half-written push, or a gist the API returned short would be parsed as far as
 * it went and applied. A pull that fails loudly is recoverable; a pull that
 * applies half a database is not.
 *
 * Both fields are optional: a gist written by a build from before they existed
 * has neither, and must still read. `hash` is accepted in either of the two
 * forms this script has written — the content hash, and the older raw-text hash
 * that included the `exportedAt` stamp.
 *
 * @param {Object} manifest - The gist's manifest
 * @param {string} payload - The decrypted, decompressed payload text
 * @returns {Promise<string|null>} `contentHash(payload)`, when the manifest has a hash to check it against
 * @throws {GistError} With kind 'parse' when the payload is not what was pushed
 */
async function verifyAgainstManifest(manifest, payload) {
    const expectedBytes = Number(manifest?.bytes);
    if (Number.isFinite(expectedBytes) && expectedBytes > 0 && payload.length !== expectedBytes) {
        throw new GistError(
            'parse',
            `The sync gist is incomplete: its manifest describes ${expectedBytes} characters but ` +
                `${payload.length} came back.`
        );
    }

    const expectedHash = manifest?.hash;
    if (typeof expectedHash === 'string' && expectedHash) {
        // Sliced: the same digest as `contentHash`, without one long task over a payload of megabytes
        const payloadHash = await contentHashSliced(payload);
        if (payloadHash !== expectedHash && hashPayload(payload) !== expectedHash) {
            throw new GistError(
                'parse',
                'The sync gist does not match its own manifest checksum — it looks corrupted or edited by hand.'
            );
        }
        return payloadHash;
    }
    return null;
}

/**
 * A gist version record (see KEY_GIST_VERSION), or null when the response did
 * not carry what one needs.
 * @param {string} gistId - Gist id
 * @param {string|null|undefined} etag - The response's ETag
 * @param {Record<string, number>|null|undefined} files - File sizes from the same response
 * @param {boolean} current - This device's data already reflects this version
 * @param {{syncSeq?: *, encrypted?: *}|null|undefined} manifest - The manifest of that version. Its counter
 *   and whether it is encrypted are kept beside the ETag, because a push that gets a 304 against this record
 *   reads both from it rather than from the gist (see `writeSyncGist`).
 * @returns {{gistId: string, etag: string, files: Record<string, number>, current: boolean,
 *   syncSeq: number|null, encrypted: boolean}|null} Record
 */
function gistVersion(gistId, etag, files, current, manifest) {
    if (!gistId || typeof etag !== 'string' || !etag || !files || typeof files !== 'object') return null;
    return {
        gistId,
        etag,
        files,
        current: Boolean(current),
        syncSeq: readSeq(manifest?.syncSeq),
        encrypted: Boolean(manifest?.encrypted),
        // The server it is tagged for, so a write listed against it by a 304 can still refuse
        // the other server's gist
        server: isServerKind(manifest?.server) ? manifest.server : null,
        // The history version it is, so a write listed against it by a 304
        // still knows what it was based on
        version: typeof manifest?.version === 'string' ? manifest.version : null,
    };
}

/**
 * A version record from this device's own write, marked so when the write's own response named the version
 * (`fromWrite`). Its ETag is the write's, which a GET never answers 304 to, so a read or a listing against it
 * asks the gist's head instead (see `_headIsOwnWrite`). A version read back by a second listing is not marked:
 * it may already be another device's later write.
 * @param {Object|null} record - From `gistVersion`
 * @param {{versionFromWrite?: boolean, version?: string|null}} written - What `writeSyncGist` returned
 * @returns {Object|null} The record, marked when it may be
 */
function writtenVersion(record, written) {
    if (!record || written?.versionFromWrite !== true || typeof written.version !== 'string') return record;
    return { ...record, fromWrite: true };
}

/**
 * Whether a gist listing is a different version from the one this device last
 * saw. Only a matching history version, or failing that a matching ETag, proves
 * it is the same; with no record to compare against, it may have moved.
 * @param {{version?: string|null, etag?: string|null}} listed - The fresh listing
 * @param {{version?: string|null, etag?: string|null}|null} seen - The version record this device holds
 * @returns {boolean} True unless the listing is provably the version already seen
 */
function listingMoved(listed, seen) {
    if (typeof listed?.version === 'string' && typeof seen?.version === 'string') {
        return listed.version !== seen.version;
    }
    if (typeof listed?.etag === 'string' && listed.etag && typeof seen?.etag === 'string') {
        return listed.etag !== seen.etag;
    }
    return true;
}

/**
 * Whether a listing is a gist that moved since this device's last look and now carries a counter below the one
 * this device holds. Both counters must be there: without one the stamps decide, as {@link isNewer} says.
 *
 * Moved is {@link listingMoved}, which answers yes when there is no record to compare with. That is safe here: the
 * write stops as `behind`, the merge downloads the gist and records the version it saw, and the merged write is
 * then judged against that version, so it is not stopped again unless the gist moves once more.
 * @param {{syncSeq?: number|null, version?: string|null, etag?: string|null}} listed - The fresh listing
 * @param {{version?: string|null, etag?: string|null}|null} seen - The version this device last saw
 * @param {number|null} ownSeq - The counter this device is at (or the merged download's)
 * @returns {boolean} True when the gist holds a push this device has not taken despite its lower counter
 */
function movedBelow(listed, seen, ownSeq) {
    const listedSeq = readSeq(listed?.syncSeq);
    if (listedSeq === null || ownSeq === null || ownSeq === undefined) return false;
    return listedSeq < ownSeq && listingMoved(listed, seen);
}

/**
 * Whether a gist's manifest is a stale whole copy from a build older than 3.65 (#1354). Such a build pushed its
 * own counter plus one, without raising it over the gist's, and its whole local copy with no merge first: every
 * value another device changed since that build last pulled comes back at its old value, and the baseline reads
 * that as the gist's change.
 *
 * Told by a counter at or below this device's, or none, on a manifest with no `basedOn` and no record of builds
 * (`devices`). Every build since 3.65 names the version its write was decided against, and every build since 3.98
 * the builds that write the gist. A newer build's write with a counter below this device's (one that could not
 * read a large gist's counter, before 3.99) was merged first, so its values are real edits and the usual merge
 * takes them; a tie from one is two devices pushing from the same base, which the stamps decide.
 *
 * A restore of such a copy (`_restoreReplaced`, `_restoreFolded`) writes it under a raised counter and a `basedOn`
 * of its own, so it carries {@link UNRAISED_COPY} instead, which this reads first.
 *
 * The caller also checks the content is not what this device last exchanged.
 * @param {Object|null} manifest - The gist's manifest
 * @param {number|null} ownSeq - This device's counter
 * @returns {boolean} True for a write whose whole-value keys must not replace this device's
 */
function writtenUnraised(manifest, ownSeq) {
    if (ownSeq === null || ownSeq === undefined || !manifest || typeof manifest !== 'object') return false;
    // Such a copy put back by a restore, which gave it a `basedOn` and a raised counter of its own
    if (manifest[UNRAISED_COPY] === true) return true;
    if (manifest.basedOn || manifest.devices) return false;
    const seq = readSeq(manifest.syncSeq);
    return seq === null || seq <= ownSeq;
}

/**
 * The whole-value keys a manifest names as a stale copy's (see {@link UNRAISED_KEYS}), or null when it names none.
 * @param {Object|null} manifest - The gist's manifest
 * @returns {Array<[string, string]>|null} `[store, key]` pairs
 */
function unraisedKeysOf(manifest) {
    const listed = manifest?.[UNRAISED_KEYS];
    if (!Array.isArray(listed)) return null;
    const pairs = listed.filter(
        (pair) => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string'
    );
    return pairs.length ? pairs : null;
}

/**
 * What the merges keep of this device's over a gist: every whole-value key (`true`) for a stale copy, the keys
 * a folded restore named, or nothing.
 * @param {Object|null} manifest - The gist's manifest
 * @param {number|null} ownSeq - This device's counter
 * @returns {true|Array<[string, string]>|null} The `keepLocal` the payload merges take
 */
function keepLocalFor(manifest, ownSeq) {
    return writtenUnraised(manifest, ownSeq) ? true : unraisedKeysOf(manifest);
}

/**
 * The stale-copy marker a folded restore writes. Revisions fold oldest first, each later one winning a
 * whole-value key both hold, so a key's value is that of the newest revision holding it. Every revision a stale
 * copy: the whole result is one ({@link UNRAISED_COPY}). Otherwise only the whole-value keys whose newest holder is
 * a stale copy (or names the key as one) are listed ({@link UNRAISED_KEYS}): a newer build's value is a real edit.
 * @param {Array<Object>} manifests - The revisions' manifests, oldest first
 * @param {Array<string>} payloads - Their payloads, in the same order
 * @param {number|null} ownSeq - This device's counter
 * @returns {Object} The manifest fields to add (none when nothing is stale)
 */
function foldedStaleMarker(manifests, payloads, ownSeq) {
    const whole = manifests.map((manifest) => writtenUnraised(manifest, ownSeq));
    if (whole.every(Boolean)) return { [UNRAISED_COPY]: true };
    const named = manifests.map((manifest) => new Set((unraisedKeysOf(manifest) ?? []).map(([s, k]) => `${s}/${k}`)));
    if (!whole.some(Boolean) && named.every((set) => set.size === 0)) return {};
    const newest = new Map();
    payloads.forEach((text, index) => {
        const stores = JSON.parse(text)?.stores || {};
        for (const [storeName, entries] of Object.entries(stores)) {
            if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
            for (const key of Object.keys(entries)) {
                const stale = whole[index] || named[index].has(`${storeName}/${key}`);
                newest.set(`${storeName}/${key}`, stale ? [storeName, key] : null);
            }
        }
    });
    const keys = [...newest.values()].filter(
        (pair) =>
            pair &&
            !mergeForKey(pair[0], pair[1]) &&
            !(
                pair[0] === 'settings' &&
                (pair[1].startsWith('script_settingsMap') || pair[1].startsWith('settings_changedAt_'))
            )
    );
    return keys.length ? { [UNRAISED_KEYS]: keys } : {};
}

/**
 * A Lamport counter, or null for "this side carries none".
 *
 * Null is the whole compatibility story: a gist written before the counter
 * existed has no `syncSeq`, a device that has only ever exchanged with such a
 * gist has none stored, and both must go on being ordered by their timestamps.
 * So anything that is not a plain non-negative integer — absent, a boolean, a
 * hand-edited string, a float, `Infinity` — reads as "none" rather than as a
 * number to compare against.
 *
 * @param {*} value - Raw manifest field or stored bookkeeping value
 * @returns {number|null} The counter, or null when there isn't one
 */
function readSeq(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const seq = Number(value);
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/**
 * This device's counter after accepting a payload — Lamport's receive rule.
 *
 * A payload with no counter must not reset one this device already has (that is
 * the mixed fleet: an old device's push would otherwise drag the new device
 * back to zero and let it re-apply payloads it has already taken), and must not
 * start one either, because a device with a counter and a gist without one
 * still has nothing to compare.
 *
 * @param {number|null} localSeq - What this device had
 * @param {number|null} incomingSeq - What the accepted payload carried
 * @returns {number|null} The counter to store
 */
function advanceSeq(localSeq, incomingSeq) {
    if (localSeq === null && incomingSeq === null) return null;
    return Math.max(localSeq ?? 0, incomingSeq ?? 0);
}

/**
 * Is `candidate` strictly after `reference`? An absent reference counts as
 * "never synced", so anything at all is newer.
 *
 * The counters decide it only when both sides have one, and only when they
 * differ. Two reasons for that shape, and both are compatibility:
 *
 * - One side without a counter is an old gist or an old device, and there is
 *   nothing to compare — the stamps answer it exactly as they always did.
 * - EQUAL counters are two devices that pushed from the same base without
 *   seeing each other. Reading that as "not newer" would make each device skip
 *   the other's push for ever and the two would never converge, so a tie falls
 *   through to the stamps, which raise the conflict the tie actually is and
 *   let the merge take both.
 *
 * @param {string|null} candidate - ISO timestamp
 * @param {string|null} reference - ISO timestamp
 * @param {number|null} [candidateSeq] - Counter the candidate carries, if any
 * @param {number|null} [referenceSeq] - Counter this device has recorded, if any
 * @returns {boolean} True when candidate wins
 */
function isNewer(candidate, reference, candidateSeq = null, referenceSeq = null) {
    if (candidateSeq !== null && referenceSeq !== null && candidateSeq !== referenceSeq) {
        return candidateSeq > referenceSeq;
    }
    if (!candidate) return false;
    if (!reference) return true;
    const a = Date.parse(candidate);
    const b = Date.parse(reference);
    if (!Number.isFinite(a)) return false;
    if (!Number.isFinite(b)) return true;
    return a > b;
}

/**
 * A timestamp a person can read.
 * @param {string|null} iso - ISO timestamp
 * @returns {string} Local string, or 'unknown'
 */
function formatWhen(iso) {
    if (!iso) return 'unknown';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? 'unknown' : date.toLocaleString();
}

const syncManager = new SyncManager();
export default syncManager;
export { SyncManager, isNewer };
