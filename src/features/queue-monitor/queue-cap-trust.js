/**
 * Whether a switched-away character's offline hour cap may be applied to its projected queue end.
 */

import config from '../../core/config.js';

/**
 * The cap is applied only while queue snapshots sync on their own: sync on (`sync_enabled`), automatic sync on
 * (`sync_auto`, without which nothing moves between devices unless pressed) and the "Everything" scope
 * (`sync_scope`), the only scope that carries the `queueSnapshots` store (sync-ownership.js). Then a device
 * playing the character rewrites its snapshot at least hourly, so a character played online elsewhere is never
 * read as stopped at the cap for more than about an hour. Without that, this device cannot tell a character
 * left offline from one played on another device, and capping would call a running character stopped hours
 * early; its end is projected uncapped, as before the cap was recorded.
 * @returns {boolean}
 */
export function offlineCapTrusted() {
    try {
        return (
            Boolean(config.getSetting('sync_enabled', false)) &&
            Boolean(config.getSetting('sync_auto', false)) &&
            config.getSetting('sync_scope', 'settings') === 'everything'
        );
    } catch {
        return false;
    }
}
