/**
 * Repairing a sync record the browser lost, from the gist's copy.
 *
 * A record damaged on disk (`NotReadableError`) that sync carries pauses every push and pull: the pull builds this
 * device's payload first, and that read fails. Clearing it is refused for a carried record (the delete would read as
 * a deletion made here and be taken off the gist), and a Reset writes defaults that the next push uploads over the
 * gist. The safe way out is to put back what the gist holds for that one record, so the sync reads whole again.
 *
 * Nothing here runs by itself: each repair is a button the player presses in Settings → Diagnostics.
 *
 * What is never done: write anything without having read the gist first, write over a record that has become
 * readable again (`putIfDamaged` and `deleteIfDamaged` read it in the write's own transaction), or push. After a
 * repair the normal sync resumes and reads the store whole on its next run.
 *
 * Two repairs:
 * - {@link repairFromGist}: a damaged record the payload carries takes the gist's value for that key, or is deleted
 *   when the gist holds none.
 * - {@link rebuildExternalKeys}: the remembered key-prefix registry is written again from the gist's list, unioned
 *   with what this page's scripts registered, because a registry written without the gist's list would, once
 *   pushed, drop another script's carried keys from the gist.
 */

import storage from '../../core/storage.js';
import settingsStorage from '../../core/settings-storage.js';
import { GistError } from './gist-client.js';
import { readGistRecord, learnGistExternalKeys } from './sync-payload.js';
import { latchKeysFor, reconcileRepairedTombstones } from '../../utils/full-backup.js';
import { flushPersistedRecords } from '../../utils/persisted-record.js';
import { announceSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { KEY_EXTERNAL_KEYS, rewriteDamagedExternalKeys } from './sync-external-keys.js';

const SETTINGS_STORE = 'settings';

/**
 * Plain words for each way a repair can end without writing.
 * @type {Record<string, string>}
 */
const REFUSALS = {
    'not-damaged': 'That record can be read again, so nothing was changed.',
    'not-linked':
        'Sync is not set up on this device, so there is no gist to take a copy from. Turn sync on and add the ' +
        'token in Settings → Cross-Device Sync first. Nothing was changed.',
    'no-gist': 'This device is not linked to a gist yet, so there is nothing to take a copy from. Nothing was changed.',
    'other-server':
        "The linked gist is the other game server's, so it was not used. Set this server's Gist ID in Settings " +
        '→ Cross-Device Sync. Nothing was changed.',
    passphrase:
        'The gist is encrypted and no sync passphrase is set on this device, so it could not be read. Nothing was ' +
        'changed.',
    'gist-unreadable': 'The gist could not be read right now, so nothing was changed. Try again later.',
    busy: 'A sync is running; try again once it has finished. Nothing was changed.',
    'queued-write':
        'A save for this record is waiting in this tab, so it was left alone. Reload the page and try again. ' +
        'Nothing was changed.',
    restoring: 'A restore is waiting for a reload, so nothing was changed. Reload the page and try again.',
    'not-carried': 'Sync does not carry that record, so there is no gist copy to take. Nothing was changed.',
    'store-not-in-gist':
        "The gist does not carry that record's store (it was written for a narrower sync scope), so it cannot say " +
        'what the record held. Nothing was changed.',
    unusable: "The gist's copy of that record is not in a form this build can use. Nothing was changed.",
    unsupported: "The gist's copy of that record needs a pull to land it. Nothing was changed.",
    'stamps-only':
        'That record says when each setting last changed on this device. Replaced from the gist on its own it would ' +
        'make newer local settings look older than the gist\u2019s, so it is not replaced. Nothing was changed.',
    'companion-changed':
        "Another tab changed the record's list of deletions while the repair ran, so nothing was changed. Try again.",
    'tombstones-unreadable':
        'The list of what was deleted from that record could not be read, so nothing was changed. If Diagnostics ' +
        'lists that one as damaged too, repair it first, then this one.',
    'link-changed':
        'Sync was turned off, or its token or gist link changed, while the gist was downloading, so the download ' +
        'was not used. Nothing was changed.',
    'held-in-page':
        'This page read that record earlier this session and may still hold a newer copy than the gist has. ' +
        'Saving the setting or feature again rewrites the record; replacing it from the gist would lose that copy. ' +
        'Nothing was changed.',
    'timed-out':
        'The browser did not report whether the write finished, so what the record holds now is unknown. Reload the ' +
        'page before trying again.',
};

/**
 * Tell the pull subscribers what a repair wrote or deleted, as a pull does.
 * @param {Record<string, string[]>} written - Keys written, by store
 * @param {Record<string, string[]>} [deleted] - Keys deleted, by store
 */
function announceRepaired(written, deleted = {}) {
    // As a pull announces what it landed: a record that cached an empty value after the damaged read re-reads
    try {
        announceSyncPullApplied(written, deleted);
    } catch (error) {
        console.error('[SyncRepair] Could not announce the repaired record:', error);
    }
}

/**
 * Whether storage lists a record as damaged right now.
 * @param {string} store - Object store
 * @param {string} key - Storage key
 * @returns {boolean} True when listed
 */
function isListedDamaged(store, key) {
    try {
        return (storage.damagedRecords?.() || []).some((entry) => entry.store === store && entry.key === key);
    } catch {
        return false;
    }
}

/**
 * Download the gist for a repair, or say why not.
 * @param {{configured: boolean, busy: boolean, readGist: Function}} deps - What the manager knows
 * @returns {Promise<{text: string}|{reason: string}>} The gist's payload text, or the reason it was not read
 */
async function downloadForRepair(deps) {
    if (!deps.configured) return { reason: 'not-linked' };
    if (deps.busy) return { reason: 'busy' };
    let remote;
    try {
        remote = await deps.readGist();
    } catch (error) {
        if (error instanceof GistError) {
            if (error.kind === 'wrong-server') return { reason: 'other-server' };
            if (error.kind === 'passphrase') return { reason: 'passphrase' };
        }
        console.warn('[SyncRepair] Could not read the gist:', error);
        return { reason: 'gist-unreadable' };
    }
    if (remote === null) return { reason: 'no-gist' };
    if (!remote || typeof remote.payload !== 'string' || !remote.payload) return { reason: 'gist-unreadable' };
    return { text: remote.payload };
}

/**
 * Build the answer for a repair that wrote nothing.
 * @param {string} reason - A key of `REFUSALS`, or another reason from storage
 * @returns {{ok: false, reason: string, message: string}} The outcome
 */
function refused(reason) {
    return { ok: false, reason, message: REFUSALS[reason] || `Nothing was changed (${reason}).` };
}

/**
 * Replace a damaged carried record with the gist's copy of it, or delete it when the gist holds none.
 *
 * Only the one key is taken from the gist. The write reads the record again in its own transaction and goes
 * ahead only if it is still damaged; a record another tab has rewritten since is left alone.
 * @param {{store: string, key: string}} record - The damaged record
 * @param {{configured: boolean, busy: () => boolean, readGist: () => Promise<{payload: string}|null>}} deps -
 *   Whether sync is set up, whether a sync is running (asked again right before the write), and the gist
 *   download (refusing the other server's gist); `lastPushedAt` answers when this device last uploaded its
 *   own data, for the tombstones a repair keeps
 * @returns {Promise<{ok: boolean, action?: 'replaced'|'deleted', reason?: string, message: string}>} What happened
 */
export async function repairFromGist(record, deps) {
    const store = String(record?.store ?? '');
    const key = String(record?.key ?? '');
    if (!store || !key) return refused('not-damaged');
    if (!isListedDamaged(store, key)) return refused('not-damaged');
    // Read fine earlier this page: a module may hold edits the gist lacks, which a replace and a latch would lose
    if (storage.wasReadableThisSession?.(key, store) === true) return refused('held-in-page');

    const download = await downloadForRepair({ ...deps, busy: deps.busy() });
    if (download.reason) return refused(download.reason);

    const found = await readGistRecord(download.text, store, key);
    if (found.state === 'refused') return refused(found.reason);

    // As a pull does before it reads what it reconciles: land this tab's waiting saves (a tombstone a record
    // still holds in memory among them), and hold storage's debounce timers until the write is done (a direct
    // write is not held). Otherwise a deletion queued here when the repair runs is left out of the tombstones it
    // reads, and the latch below then refuses it
    await flushPersistedRecords();
    await storage.beginRestore?.();
    try {
        return await landRepair(store, key, found, deps);
    } finally {
        await storage.endRestore?.();
    }
}

/**
 * The write half of {@link repairFromGist}, inside its restore hold: reconcile the tombstones, write the record
 * (or delete it), latch it.
 * @param {string} store - Object store
 * @param {string} key - The damaged record's key
 * @param {{state: string, value?: *, companions?: Object}} found - The gist's copy, as `readGistRecord` answered
 * @param {Object} deps - As {@link repairFromGist}
 * @returns {Promise<{ok: boolean, action?: 'replaced'|'deleted', reason?: string, message: string}>} What happened
 */
async function landRepair(store, key, found, deps) {
    // What a pull writes beside the record: a settings map's stamps (from the gist), and this device's tombstones
    // for the ids the gist's copy holds dropped, as a pull drops them. Without the second, a session or archived
    // listing another device restored stays hidden here, and this device's next push carries its tombstone back up
    let companions = found.companions && typeof found.companions === 'object' ? found.companions : {};
    /** Tombstone keys written, and the stored value each was built from: re-checked in the write's transaction */
    let expect = null;
    if (found.state === 'present') {
        // A tombstone stamped after this device's last push is its own deletion, not yet pushed: the gist's copy
        // still holding that id says nothing about it, so it is kept (see reconcileRepairedTombstones)
        const keepAfter = await lastPushedAt(deps);
        const reconciled = await reconcileRepairedTombstones(store, { [key]: found.value }, { keepAfter });
        // Unreadable tombstones: writing them empty would bring back what this device deleted, and leaving them would
        // let the next push carry them up, so nothing is written
        if (reconciled === null) return refused('tombstones-unreadable');
        for (const [companionKey, value] of Object.entries(reconciled.entries)) {
            if (companionKey === key) continue;
            companions = { ...companions, [companionKey]: value };
            if (Object.hasOwn(reconciled.read, companionKey)) {
                expect = { ...(expect || {}), [companionKey]: reconciled.read[companionKey] };
            }
        }
    }
    if (deps.busy()) return refused('busy');
    if (deps.stillLinked && !(await deps.stillLinked())) return refused('link-changed');

    if (found.state === 'absent') {
        const outcome = await storage.deleteIfDamaged(key, store);
        if (!outcome?.deleted) return refused(translateStorageReason(outcome?.reason));
        announceRepaired({}, { [store]: [key] });
        return {
            ok: true,
            action: 'deleted',
            message:
                `The gist holds no copy of ${key}, so the unreadable one was deleted. Sync reads this device in full ` +
                'again on its next run.',
        };
    }

    // The record and what a pull writes beside it (a settings map's stamps, describing the values kept, empty when
    // the gist has none; the reconciled tombstones) commit in one transaction, only if the record is still damaged:
    // all land or none does, so the gist's values never sit beside this device's older stamps or tombstones
    const outcome = expect
        ? await storage.putIfDamaged(key, store, found.value, companions, { expect })
        : await storage.putIfDamaged(key, store, found.value, companions);
    if (!outcome?.written) return refused(translateStorageReason(outcome?.reason));
    announceRepaired({ [store]: [key, ...Object.keys(companions)] });

    // As a pull latches what it replaced, right away: a save of this page's older copy would put it back over the
    // repair and up to the gist. Refused until the page reloads
    const latch = latchKeysFor(store, key);
    let reload = '';
    if (latch.size > 0) {
        try {
            storage.finishRestore?.(new Map([[store, latch]]));
        } catch (error) {
            console.error('[SyncRepair] Could not hold back writes to the repaired record:', error);
        }
        reload =
            ' Reload the page now: until then this page does not save to it, so nothing from before the repair ' +
            'is written back over it.';
        if (store === SETTINGS_STORE && key.startsWith('script_settingsMap')) {
            reload +=
                ' This device\u2019s own sync token and thread counts are not in the gist, so enter them again if ' +
                'sync asks.';
        }
    }
    if (store === SETTINGS_STORE && key.startsWith('script_settingsMap')) {
        // A map landed from elsewhere: forget the key-migration record so the next load reconciles it
        try {
            await settingsStorage.reconcileKeyMigrationState([key]);
        } catch (error) {
            console.error('[SyncRepair] Could not reconcile the key migration state:', error);
        }
    }
    return {
        ok: true,
        action: 'replaced',
        message: `Replaced ${key} with the gist's copy. Sync reads this device in full again on its next run.` + reload,
    };
}

/**
 * When this device last uploaded its own data, for keeping the tombstones it wrote since.
 *
 * The stamp is this device's last successful push's `exportedAt`, on its own clock: a pull never moves it, so a
 * deletion made after it has not reached the gist. One that is missing (never pushed), unreadable as a time, or
 * ahead of this device's clock (set back since) answers -Infinity: every tombstone is then kept, the mild side.
 * @param {{lastPushedAt?: () => Promise<*>}} deps - The repair's deps
 * @returns {Promise<number>} Epoch ms, or -Infinity when not known
 */
async function lastPushedAt(deps) {
    const raw = typeof deps.lastPushedAt === 'function' ? await deps.lastPushedAt() : null;
    const at = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    return Number.isFinite(at) && at <= Date.now() ? at : -Infinity;
}

/**
 * Map the storage layer's reasons onto the ones a player is told.
 * @param {string|undefined} reason - `deleteIfDamaged` / `putIfDamaged`'s reason
 * @returns {string} A reason with a plain-words message, or the storage one as it is
 */
function translateStorageReason(reason) {
    if (reason === 'readable' || reason === 'missing') return 'not-damaged';
    if (reason === 'write-pending' || reason === 'queued-write') return 'queued-write';
    return reason || 'error';
}

/**
 * Write the remembered key-prefix registry again from the gist's list.
 *
 * The gist is read first and its list unioned with what this page's scripts registered; when the gist cannot be
 * read nothing is written, because a registry without another script's prefixes, once pushed, drops that script's
 * keys from the gist.
 * @param {{configured: boolean, busy: () => boolean, readGist: () => Promise<{payload: string}|null>}} deps -
 *   See {@link repairFromGist}
 * @returns {Promise<{ok: boolean, action?: 'rebuilt', reason?: string, message: string}>} What happened
 */
export async function rebuildExternalKeys(deps) {
    if (!isListedDamaged(SETTINGS_STORE, KEY_EXTERNAL_KEYS)) return refused('not-damaged');
    const download = await downloadForRepair({ ...deps, busy: deps.busy() });
    if (download.reason) return refused(download.reason);

    const learned = await learnGistExternalKeys(download.text);
    if (!learned.ok) return refused('gist-unreadable');
    if (deps.busy()) return refused('busy');
    if (deps.stillLinked && !(await deps.stillLinked())) return refused('link-changed');
    // Only now does the gist's list enter memory (untrusted: the same overlap check, prefix cap and entry limit as a
    // pull). The write below can still be refused, which leaves the union in memory: harmless, it holds for the page
    learned.apply?.();

    const outcome = await rewriteDamagedExternalKeys();
    if (!outcome.written) return refused(translateStorageReason(outcome.reason));
    return {
        ok: true,
        action: 'rebuilt',
        message:
            "Rebuilt the key-prefix registry from the gist's list and this page's registrations. Sync works again " +
            'on its next run.',
    };
}

export default { repairFromGist, rebuildExternalKeys };
