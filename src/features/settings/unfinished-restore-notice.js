/**
 * Unfinished Restore Notice
 *
 * Restore Backup writes one store at a time. A page closed in between leaves the earlier stores from the backup and
 * the later ones as they were, and nothing on screen would say so after the reload. The restore leaves a marker
 * until its last store is written (`UNFINISHED_RESTORE_KEY` in `utils/full-backup.js`); this says what it means at
 * the next start, and again at each one after it until a restore finishes or the player asks it to stop.
 */

import storage from '../../core/storage.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { clearUnfinishedRestore, unfinishedRestore } from '../../utils/full-backup.js';
import { showToast } from '../../utils/toast.js';

/** Once a page: startup runs again on a character switch */
let checked = false;

/**
 * Tell the player, and drop the marker if they ask not to be told again.
 * @param {{id: string, at: number, exportedAt: string|null}} marker - What the restore left
 * @returns {Promise<void>}
 */
async function say(marker) {
    const started = Number.isFinite(marker.at) ? ` started ${new Date(marker.at).toLocaleString()}` : '';
    const from = marker.exportedAt ? ` (backup from ${new Date(marker.exportedAt).toLocaleString()})` : '';
    const choice = await askChoice({
        title: 'A backup restore did not finish',
        message:
            `The restore${started}${from} was cut short when the page closed. Some of your data is from the backup ` +
            'and some is still what it was before.\n\nTo finish it, run it again: Settings → Restore Backup, with ' +
            'the same file, and keep the page open until it says it is done.',
        choices: [
            { value: 'ok', label: 'OK', tone: 'primary' },
            { value: 'forget', label: "Don't show this again" },
        ],
    });
    if (choice === 'forget') await clearUnfinishedRestore(marker.id);
}

/** Another tab restored a backup under this page, which from now on refuses to save its old copy of that data. */
function sayRestoredElsewhere() {
    showToast(
        'A backup was restored in another tab. Reload this page: it still shows the old data, and changes made here ' +
            'before reloading will not be kept.',
        { kind: 'warn', duration: 0, action: { label: 'Reload now', onClick: () => window.location.reload() } }
    );
}

/** Look again once the restore another tab is running has ended, however long that takes. */
async function sayAfterOtherTab() {
    try {
        const { marker } = await unfinishedRestore({ wait: true });
        if (marker) await say(marker);
    } catch (error) {
        console.error('[UnfinishedRestoreNotice] Checking for an unfinished restore failed:', error);
    }
}

/**
 * Say so when the last restore on this device was cut short. Never throws, and never waits for another tab: startup
 * goes on behind it.
 * @returns {Promise<void>}
 */
async function maybeShow() {
    if (checked) return;
    checked = true;
    storage.restoreTabs?.onRestored(sayRestoredElsewhere);
    try {
        const { busy, marker } = await unfinishedRestore();
        if (busy) void sayAfterOtherTab();
        else if (marker) await say(marker);
    } catch (error) {
        console.error('[UnfinishedRestoreNotice] Checking for an unfinished restore failed:', error);
    }
}

export default { maybeShow };
