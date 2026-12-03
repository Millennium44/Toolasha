/**
 * Apply the settings a sync pull wrote, live.
 *
 * A pull writes the settings maps (`script_settingsMap_<character>`, `_shared`) and their change stamps without
 * latching them (see `isLivePullSafeKey`), so the page does not ask for a reload on their account. What it
 * holds in memory is then the pre-pull copy, and this re-reads it when the pull is announced: `config`
 * fires each changed setting's `onSettingChange`, and the colors are re-applied.
 *
 * A setting tagged `requiresRefresh` only takes effect at startup, so a pull that changed one still says
 * to reload, naming just those settings.
 */

import config from '../../core/config.js';
import settingsStorage from '../../core/settings-storage.js';
import { settingsGroups } from '../../core/settings-schema.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { showToast } from '../../utils/toast.js';
import { refreshRequiredIds } from './settings-inspection.js';

/** The settings store the maps live in */
const SETTINGS_STORE = 'settings';

/**
 * Whether the pull wrote a settings map this page reads: the current character's, or the account-wide one.
 * Another character's map is read when that character is loaded, never into this one.
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @returns {boolean} True when the running settings are stale
 */
function wroteOwnMap(written) {
    const landed = written?.[SETTINGS_STORE];
    if (!Array.isArray(landed)) return false;
    return (
        landed.includes(settingsStorage.getCharacterStorageKey()) ||
        landed.includes(settingsStorage.SHARED_SETTINGS_KEY)
    );
}

/**
 * The label a setting shows in the panel.
 * @param {string} id - Setting id
 * @returns {string} Its label, or the id
 */
function labelOf(id) {
    for (const group of Object.values(settingsGroups)) {
        const label = group.settings?.[id]?.label;
        if (label) return label;
    }
    return id;
}

/**
 * Adopt a pull's settings into the running page.
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @returns {Promise<void>}
 */
export async function adoptPulledSettings(written) {
    if (!wroteOwnMap(written)) return;
    const changed = await config.adoptPulledSettings();
    config.applyColorSettings();
    const refresh = new Set(refreshRequiredIds());
    const needReload = changed.filter((id) => refresh.has(id));
    if (needReload.length === 0) return;
    const names = needReload.map(labelOf);
    showToast(`Synced settings that need a reload to take effect: ${names.join(', ')}.`, {
        duration: 0,
        kind: 'info',
        action: { label: 'Reload', onClick: () => window.location.reload() },
    });
}

/**
 * Start adopting pulled settings; the returned function stops it.
 * @returns {() => void} Unsubscribe
 */
export function startSettingsPullAdoption() {
    return onSyncPullApplied((written) => adoptPulledSettings(written));
}
