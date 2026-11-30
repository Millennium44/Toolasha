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
import { LOCAL_ONLY_KEY_PREFIXES, payloadCarriesKey } from '../sync/sync-payload.js';
import { showToast } from '../../utils/toast.js';
import { askChoice } from '../../utils/choice-dialog.js';

/**
 * A damaged record in plain words.
 * @param {{store: string, key: string}} record - The record
 * @param {Function} [carries] - `payloadCarriesKey`, injectable
 * @returns {{what: string, loses: string, synced: boolean, clearable: boolean}} What it held, what clearing it
 *   loses, whether a sync carries it, and whether Diagnostics may offer to clear it
 */
export function describeDamagedRecord(record, carries = payloadCarriesKey) {
    const described = describeContents(record);
    const key = String(record?.key ?? '');
    const store = String(record?.store ?? '');
    let synced = false;
    try {
        synced = Boolean(carries(store, key));
    } catch {
        // Unknown is treated as carried: the safe side is never offering the delete
        synced = true;
    }
    const localOnly = store === 'settings' && LOCAL_ONLY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
    // Sync's own bookkeeping never travels, but every push and pull is decided from it: sync pauses on it instead
    const syncBookkeeping = key.startsWith('toolasha_sync_');
    return { ...described, synced: synced || syncBookkeeping, clearable: localOnly && !synced && !syncBookkeeping };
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
        if (rest === '_public') which = 'public chat history';
        else if (rest.startsWith('_guild_')) which = 'guild chat history';
        else if (rest) which = 'party, whisper and other chat history';
        return {
            what: `saved ${which} on this device`,
            loses: 'the older chat lines Toolasha kept for those tabs on this device. New lines are saved again from now on.',
        };
    }
    if (store === 'settings' && key.startsWith('script_settingsMap')) {
        return {
            what:
                key === 'script_settingsMap_shared'
                    ? 'Toolasha settings shared by every character'
                    : 'Toolasha settings',
            loses: 'those settings, which go back to their defaults.',
        };
    }
    if (store === 'settings' && key.startsWith('toolasha_sync_')) {
        return {
            what: `cross-device sync record "${key}"`,
            loses: "this device's record of where it is with the gist.",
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
 * @param {Function} [options.carries] - `payloadCarriesKey`
 * @returns {Function} Stop watching
 */
export function watchDamagedRecords(options = {}) {
    const store = options.storage || storage;
    const toast = options.toast || showToast;
    const carries = options.carries || payloadCarriesKey;
    const told = new Set();
    const tell = (record) => {
        try {
            const id = `${record.store}:${record.key}`;
            if (told.has(id)) return;
            told.add(id);
            const { what, synced, clearable } = describeDamagedRecord(record, carries);
            let next = 'Settings → Diagnostics names it.';
            if (synced)
                next = 'Sync pauses while it is, so the gist keeps its copy; Settings → Diagnostics has the details.';
            else if (clearable) next = 'Settings → Diagnostics can clear it.';
            toast(`Toolasha could not read the ${what}: the browser lost part of it. ${next}`, {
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
 * Refused for a record a sync carries, and for anything but Toolasha's device-local records (see the header). Nothing is deleted unless the player picks the delete
 * button; dismissing the dialog or picking Cancel leaves the record alone.
 * @param {{store: string, key: string}} record - The damaged record
 * @param {Object} [options] - Injection points
 * @param {Object} [options.storage] - `delete` / `getAllChecked` / `damagedRecords`
 * @param {Function} [options.ask] - `askChoice`
 * @param {Function} [options.carries] - `payloadCarriesKey`
 * @returns {Promise<{cleared: boolean, reason?: string, storeReadable?: boolean}>} What happened
 */
export async function clearDamagedRecord(record, options = {}) {
    const store = options.storage || storage;
    const ask = options.ask || askChoice;
    const carries = options.carries || payloadCarriesKey;
    const { what, loses, synced, clearable } = describeDamagedRecord(record, carries);
    if (synced) return { cleared: false, reason: 'synced' };
    if (!clearable) return { cleared: false, reason: 'not-clearable' };
    // Only a record still listed as damaged: a stale button must not delete a record that has since been rewritten
    const stillDamaged = (store.damagedRecords?.() || []).some(
        (entry) => entry.store === record.store && entry.key === record.key
    );
    if (!stillDamaged) return { cleared: false, reason: 'not-damaged' };

    const choice = await ask({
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

    // Asked again after the wait: the dialog may have sat open while the record was rewritten
    const stillDamagedNow = (store.damagedRecords?.() || []).some(
        (entry) => entry.store === record.store && entry.key === record.key
    );
    if (!stillDamagedNow) return { cleared: false, reason: 'not-damaged' };

    let deleted = false;
    try {
        deleted = (await store.delete(record.key, record.store)) === true;
    } catch (error) {
        console.error('[DamagedRecords] Clearing the damaged record failed:', error);
    }
    if (!deleted) return { cleared: false, reason: 'delete-failed' };

    let storeReadable = false;
    try {
        storeReadable = Boolean((await store.getAllChecked?.(record.store))?.ok);
    } catch {
        storeReadable = false;
    }
    return { cleared: true, storeReadable };
}

export default { describeDamagedRecord, watchDamagedRecords, clearDamagedRecord };
