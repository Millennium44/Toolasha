/**
 * Fork Backup Prompt
 *
 * A one-time offer, the first time this fork runs on a browser that already
 * carries Toolasha data, to download a full backup before the fork's new
 * settings and defaults come into play — so anyone who later wants to go back
 * to upstream Toolasha (or just undo a bad settings import) has a restore point
 * of exactly the state they had before switching.
 *
 * ## Why it runs before the What's New popup
 *
 * The What's New first-run popup can apply a preset or copy another character's
 * settings, which changes settings in place. The backup has to capture the
 * *pre-fork* state, so the entrypoint awaits this before calling `maybeShow()`.
 *
 * ## Why only for existing users
 *
 * A fresh install has nothing worth backing up, and prompting someone with an
 * empty database to "back up before switching" is just noise — so the prompt is
 * gated on there being real, pre-existing data in the shared database.
 */

import storage from '../../core/storage.js';
import settingsStorage from '../../core/settings-storage.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { exportEverythingJSON, leftOutText } from '../../utils/full-backup.js';
import { downloadFile } from '../../utils/csv-export.js';
import { showToast } from '../../utils/toast.js';

/** Shown-once flag. Global (not per character): a backup covers every character. */
const PROMPTED_KEY = 'toolasha_forkBackupPrompted';

/** Data stores whose contents mark a browser as an existing Toolasha user. */
const EVIDENCE_STORES = ['networthHistory', 'marketListings', 'xpHistory', 'combatStats', 'alchemyHistory'];

/**
 * Whether the shared database already holds real Toolasha data — i.e. this is
 * an upgrade from (or a switch to) the fork, not a first-ever install.
 * @returns {Promise<boolean>}
 */
async function hasExistingData() {
    for (const store of EVIDENCE_STORES) {
        try {
            const keys = await storage.getAllKeys(store);
            if (keys && keys.length > 0) return true;
        } catch {
            // Store may not exist yet on a very old/new database — not evidence.
        }
    }
    return false;
}

/**
 * Offer a one-time full backup on first fork run. No-ops after it has run once,
 * and for a fresh install with nothing to back up. Never throws — a failure
 * here must not hold up startup.
 *
 * @returns {Promise<void>}
 */
async function maybeShow() {
    try {
        if (await storage.get(PROMPTED_KEY, 'settings', false)) return;

        if (!(await hasExistingData())) {
            await storage.set(PROMPTED_KEY, true, 'settings', true);
            return;
        }

        const choice = await askChoice({
            title: 'Back up before switching to the fork?',
            message:
                "You're now running the Millennium44 fork of Toolasha. It adds a lot of settings and shares your " +
                'existing Toollennium data. Back up everything now so you can restore your current setup if you ever ' +
                'switch back to upstream Toollennium — or need to undo a settings change. You can always back up later ' +
                'from Settings → Back Up Everything.',
            choices: [
                { value: 'backup', label: '💾 Back up everything', tone: 'primary' },
                { value: 'skip', label: 'Skip' },
            ],
        });

        if (choice === 'backup') {
            let json;
            const leftOut = [];
            try {
                json = await exportEverythingJSON({ leftOut });
            } catch (error) {
                // Not marked as prompted, so the offer comes back; say so rather than leave a silent skip
                console.error('[ForkBackupPrompt] The backup failed:', error);
                showToast(
                    'The backup could not be completed, so no file was saved. Try Settings → Back Up Everything.',
                    {
                        kind: 'error',
                    }
                );
                return;
            }
            const stamp = new Date().toISOString().slice(0, 10);
            const missing = leftOutText(leftOut);
            downloadFile(
                `toolasha-backup-${stamp}${missing ? '-incomplete' : ''}.json`,
                json,
                'application/json;charset=utf-8;'
            );
            if (missing) {
                showToast(
                    `This backup is not complete. Left out, because they are damaged on this device: ${missing}. ` +
                        'Everything else was saved. Restoring this file needs this version or a newer one.',
                    { kind: 'warn', duration: 0 }
                );
            }
            const secrets = await settingsStorage.backupSecretsNotice();
            if (secrets) showToast(secrets, { kind: 'warn', duration: 0 });
        }

        await storage.set(PROMPTED_KEY, true, 'settings', true);
    } catch (error) {
        console.error('[ForkBackupPrompt] Could not show the backup prompt:', error);
    }
}

export default { maybeShow };
