/**
 * Damaged saved records — what to tell the player when a record on this device can no longer be read.
 *
 * Firefox keeps large IndexedDB values in files of their own. When one of those files is lost, the record's every
 * read fails with `NotReadableError`, and so does every read batched with it: a whole-store read, and with it
 * every sync push. `core/storage.js` finds the record (`damagedRecords()`, `onDamagedRecord`); this module names it
 * in plain words, says once per record per page that it was found, and clears it when the player confirms.
 *
 * Clearing is offered only for a device-local record of Toolasha's (`LOCAL_ONLY_KEY_PREFIXES`), which no sync
 * payload carries. A carried record deleted here would read to the next push as a deletion made on this device and
 * be taken off the gist for every device, which is worse than the damage; for those the sync pauses instead
 * (`readWholeStore` in `sync-payload.js`) and the record is only named. Another script's record is only named too:
 * it is not Toolasha's to delete.
 */

import storage from '../../core/storage.js';
import { LOCAL_ONLY_KEY_PREFIXES, damagedRecordPausesSync, payloadCarriesKey } from '../sync/sync-payload.js';
import syncManager, { unlinkRewritesKey } from '../sync/sync-manager.js';
import { KEY_EXTERNAL_KEYS } from '../sync/sync-external-keys.js';
import { showToast } from '../../utils/toast.js';
import { askChoice } from '../../utils/choice-dialog.js';

/** The real rules, each injectable for a test */
const DEFAULT_RULES = {
    carries: payloadCarriesKey,
    pauses: damagedRecordPausesSync,
    // Called, not held: a module mock without it then fails only the rule (answered false), not the import
    unlinkRewrites: (key) => unlinkRewritesKey(key),
    // Whether sync is switched on with a token, so a repair has a gist to read
    syncOn: () => syncManager.isConfigured(),
    // Whether this page read or wrote the record successfully earlier this session, so it may still hold a copy
    heldReadable: (store, key) => storage.wasReadableThisSession?.(key, store) === true,
};

/**
 * Ask one rule, answering `fallback` when it throws.
 * @param {Function} rule - The rule
 * @param {Array} args - Its arguments
 * @param {boolean} fallback - The answer on a throw
 * @returns {boolean} The answer
 */
function askRule(rule, args, fallback) {
    try {
        return Boolean(rule(...args));
    } catch {
        return fallback;
    }
}

/**
 * A damaged record in plain words.
 * @param {{store: string, key: string}} record - The record
 * @param {Object} [rules] - `carries` (`payloadCarriesKey`), `pauses` (`damagedRecordPausesSync`) and
 *   `unlinkRewrites` (`unlinkRewritesKey`), injectable
 * @returns {{what: string, loses: string, travels: boolean, pausesSync: boolean, clearable: boolean,
 *   unlinkRewrites: boolean, repair: 'gist'|'registry'|null, syncOn: boolean}} What it held, what clearing it
 *   loses, whether a payload carries it, whether sync pauses while it is damaged, whether Diagnostics may offer to
 *   clear it, whether "Unlink gist" rewrites it, which repair from the gist applies (the key-prefix registry is
 *   rebuilt, any other carried record is replaced), and whether sync is on so that repair can run
 */
export function describeDamagedRecord(record, rules = {}) {
    const { carries, pauses, unlinkRewrites, syncOn, heldReadable } = { ...DEFAULT_RULES, ...rules };
    const described = describeContents(record);
    const key = String(record?.key ?? '');
    const store = String(record?.store ?? '');
    // Unknown is answered the safe way: carried, pausing, never offered for clearing
    const travels = askRule(carries, [store, key], true);
    const pausesSync = travels || askRule(pauses, [store, key], true);
    const localOnly = store === 'settings' && LOCAL_ONLY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
    // What a pressed repair from the gist would do: the key-prefix registry is rebuilt from the gist's list, any
    // other record the payload carries takes the gist's copy of that key
    let repair = null;
    if (store === 'settings' && key === KEY_EXTERNAL_KEYS) repair = 'registry';
    // Its stamps record cannot be replaced alone (see `readGistRecord`); it goes with its map
    const stampsRecord = store === 'settings' && key.startsWith('settings_changedAt_');
    if (stampsRecord) repair = null;
    else if (repair === null && travels) repair = 'gist';
    return {
        ...described,
        travels,
        pausesSync,
        clearable: localOnly && !pausesSync,
        unlinkRewrites: store === 'settings' && askRule(unlinkRewrites, [key], false),
        repair,
        syncOn: repair !== null && askRule(syncOn, [], false),
        settingsMap: store === 'settings' && key.startsWith('script_settingsMap'),
        stampsRecord,
        sharedSettingsMap: store === 'settings' && key === 'script_settingsMap_shared',
        heldReadable: repair === 'gist' && askRule(heldReadable, [store, key], false),
    };
}

/**
 * What a record held and what clearing it loses, by its key.
 * @param {{store: string, key: string}} record - The record
 * @returns {{what: string, loses: string}} Plain words
 */
function describeContents(record) {
    const key = String(record?.key ?? '');
    const store = String(record?.store ?? '');
    if (store === 'settings' && key.startsWith('toolasha_local_chatHistory')) {
        const rest = key.slice('toolasha_local_chatHistory'.length);
        let which = 'chat history';
        // `_public` is the record every public channel shared before each had its own `_public_<channel>`.
        if (rest === '_public' || rest.startsWith('_public_')) which = 'public chat history';
        else if (rest.startsWith('_guild_')) which = 'guild chat history';
        else if (rest) which = 'party, whisper and other chat history';
        return {
            what: `saved ${which} on this device`,
            loses: 'the older chat lines Toollennium kept for those tabs on this device. New lines are saved again from now on.',
        };
    }
    if (store === 'settings' && key.startsWith('script_settingsMap')) {
        return {
            what:
                key === 'script_settingsMap_shared'
                    ? 'Toollennium settings shared by every character'
                    : 'Toollennium settings',
            loses: 'those settings, which go back to their defaults.',
        };
    }
    if (store === 'settings' && key.startsWith('toolasha_sync_')) {
        return {
            what: `cross-device sync record "${key}"`,
            loses: "this device's record of where it is with the gist.",
        };
    }
    if (store === 'settings' && key.startsWith('toolasha_local_settingsHistory_')) {
        return {
            what: "Settings history (a character's daily copies of its settings)",
            loses: 'those copies. The settings themselves are not touched, and a new copy is made at the next load.',
        };
    }
    if (store === 'settings' && key.startsWith('toolasha_local_')) {
        return {
            what: `device-local record "${key}"`,
            loses: 'whatever that record kept on this device only.',
        };
    }
    return {
        what: `saved record "${key}" (${store})`,
        loses: 'whatever that record held.',
    };
}

/**
 * Toast once per damaged record per page: the ones already found, and each found from now on.
 * @param {Object} [options] - Injection points
 * @param {Object} [options.storage] - `damagedRecords` / `onDamagedRecord`
 * @param {Function} [options.toast] - `showToast`
 * @param {Object} [options.rules] - See `describeDamagedRecord`
 * @returns {Function} Stop watching
 */
export function watchDamagedRecords(options = {}) {
    const store = options.storage || storage;
    const toast = options.toast || showToast;
    const rules = options.rules || {};
    const told = new Set();
    const tell = (record) => {
        try {
            const id = `${record.store}:${record.key}`;
            if (told.has(id)) return;
            told.add(id);
            const { what, pausesSync, clearable } = describeDamagedRecord(record, rules);
            let next = 'Settings \u2192 Diagnostics names it.';
            if (pausesSync) next = 'Sync pauses while it is damaged; Settings \u2192 Diagnostics has the details.';
            else if (clearable) next = 'Settings → Diagnostics can clear it.';
            toast(`Toollennium could not read the ${what}: the browser lost part of it. ${next}`, {
                kind: 'warn',
                duration: 0,
            });
        } catch (error) {
            console.error('[DamagedRecords] Could not show the notice:', error);
        }
    };
    let unsubscribe = () => {};
    try {
        for (const record of store.damagedRecords?.() || []) tell(record);
        unsubscribe = store.onDamagedRecord?.(tell) || (() => {});
    } catch (error) {
        console.error('[DamagedRecords] Could not watch for damaged records:', error);
    }
    return () => unsubscribe();
}

/**
 * Ask, then delete exactly one damaged record, then read its store again.
 *
 * Refused for a record sync pauses on, and for anything but Toolasha's device-local records (see the header).
 * Nothing is deleted unless the player picks the delete button; dismissing the dialog or picking Cancel leaves the
 * record alone. The delete itself (`storage.deleteIfDamaged`) reads the record again in the same transaction and
 * deletes it only if that read still fails as damaged: the list is this tab's memory, and another tab (or a write
 * here) may have rewritten the record since.
 * @param {{store: string, key: string}} record - The damaged record
 * @param {Object} [options] - Injection points
 * @param {Object} [options.storage] - `deleteIfDamaged` / `getAllChecked` / `damagedRecords`
 * @param {Function} [options.ask] - `askChoice`
 * @param {Object} [options.rules] - See `describeDamagedRecord`
 * @returns {Promise<{cleared: boolean, reason?: string, storeReadable?: boolean}>} What happened
 */
export async function clearDamagedRecord(record, options = {}) {
    const store = options.storage || storage;
    const confirm = options.ask || askChoice;
    const { what, loses, pausesSync, clearable } = describeDamagedRecord(record, options.rules || {});
    if (pausesSync) return { cleared: false, reason: 'synced' };
    if (!clearable) return { cleared: false, reason: 'not-clearable' };
    // Only a record still listed as damaged: a stale button must not delete a record that has since been rewritten
    const stillDamaged = (store.damagedRecords?.() || []).some(
        (entry) => entry.store === record.store && entry.key === record.key
    );
    if (!stillDamaged) return { cleared: false, reason: 'not-damaged' };

    const choice = await confirm({
        title: 'Clear damaged record?',
        message:
            `The ${what} can no longer be read: the browser lost part of it on disk.\n\n` +
            `Clearing deletes this one record (${record.key}) and loses ${loses}\n\n` +
            'Nothing else is touched, and this record never travels with sync.',
        choices: [
            { value: 'cancel', label: 'Cancel' },
            { value: 'clear', label: 'Clear damaged record', tone: 'danger' },
        ],
    });
    if (choice !== 'clear') return { cleared: false, reason: 'cancelled' };

    // Read again and deleted in one transaction, and only if it is still damaged on disk
    let outcome = null;
    try {
        if (typeof store.deleteIfDamaged === 'function')
            outcome = await store.deleteIfDamaged(record.key, record.store);
    } catch (error) {
        console.error('[DamagedRecords] Clearing the damaged record failed:', error);
    }
    if (!outcome?.deleted) {
        const reason = outcome?.reason === 'readable' ? 'not-damaged' : outcome?.reason || 'delete-failed';
        return { cleared: false, reason };
    }

    let storeReadable = false;
    try {
        storeReadable = Boolean((await store.getAllChecked?.(record.store))?.ok);
    } catch {
        storeReadable = false;
    }
    return { cleared: true, storeReadable };
}

/**
 * Ask, then put one damaged sync record right from the gist: the registry of other scripts' key prefixes is
 * rebuilt from the gist's list, any other carried record is replaced with the gist's copy (or deleted when the gist
 * holds none).
 *
 * Nothing is written unless the player picks the repair button, the gist has been read, and the record is still
 * damaged when the write reads it again (`putIfDamaged` / `deleteIfDamaged`, in the write's own transaction).
 * It does not push; the next sync reads the store whole.
 * @param {{store: string, key: string}} record - The damaged record
 * @param {Object} [options] - Injection points
 * @param {Object} [options.storage] - `damagedRecords`
 * @param {Function} [options.ask] - `askChoice`
 * @param {Object} [options.rules] - See `describeDamagedRecord`
 * @param {Function} [options.repair] - `syncManager.repairDamagedRecord`
 * @returns {Promise<{repaired: boolean, reason?: string, message?: string}>} What happened
 */
export async function repairDamagedRecord(record, options = {}) {
    const store = options.storage || storage;
    const confirm = options.ask || askChoice;
    const repair = options.repair || ((entry) => syncManager.repairDamagedRecord(entry));
    const { what, repair: kind, syncOn, heldReadable } = describeDamagedRecord(record, options.rules || {});
    if (!kind) return { repaired: false, reason: 'not-repairable' };
    if (!syncOn) return { repaired: false, reason: 'sync-off' };
    if (heldReadable) return { repaired: false, reason: 'held-in-page' };
    const stillDamaged = (store.damagedRecords?.() || []).some(
        (entry) => entry.store === record.store && entry.key === record.key
    );
    if (!stillDamaged) return { repaired: false, reason: 'not-damaged' };

    const NL2 = '\n\n';
    const message =
        kind === 'registry'
            ? 'The record of key prefixes other scripts registered can no longer be read: the browser lost part of ' +
              'it on disk.' +
              NL2 +
              "Rebuilding reads the gist's list, adds what the scripts on this page registered, and writes the " +
              'record again. Nothing is pushed; sync resumes on its next run.'
            : `The ${what} (${record.key}) can no longer be read: the browser lost part of it on disk.${NL2}` +
              "This reads the gist and replaces only this record with the gist's copy of it (or deletes it when " +
              'the gist holds none). What it held here is already unreadable, and the gist’s copy may be older ' +
              'than it was. Nothing is pushed; sync resumes on its next run.';
    const choice = await confirm({
        title: kind === 'registry' ? 'Rebuild from the gist?' : "Replace with the gist's copy?",
        message,
        choices: [
            { value: 'cancel', label: 'Cancel' },
            { value: 'repair', label: kind === 'registry' ? 'Rebuild from the gist' : "Replace with the gist's copy" },
        ],
    });
    if (choice !== 'repair') return { repaired: false, reason: 'cancelled' };

    let outcome = null;
    try {
        outcome = await repair({ store: record.store, key: record.key });
    } catch (error) {
        console.error('[DamagedRecords] Repairing the damaged record failed:', error);
    }
    if (!outcome?.ok) return { repaired: false, reason: outcome?.reason || 'error', message: outcome?.message };
    return { repaired: true, message: outcome.message };
}

export default { describeDamagedRecord, watchDamagedRecords, clearDamagedRecord, repairDamagedRecord };
