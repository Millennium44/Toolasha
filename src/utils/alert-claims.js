/**
 * Alert claims: one tab announces an alert, not every tab.
 *
 * With several game tabs open on one device, each runs its own copy of an alert
 * poll and each would announce the same event. A claim is a record in device-only
 * storage (the `toolasha_local_` prefix keeps it out of every sync, export and
 * backup) saying "this event was announced at this time". Whichever tab's
 * `storage.update` fold finds no claim writes it and announces; the others, and
 * any reload of the same page, find it and stay quiet.
 *
 * The worst failure is an alert nobody shows, so a claim and its announcement
 * happen in the same tick of the caller, and every failure to reach storage
 * answers "announce". A repeat is the mild side.
 */

import storage from '../core/storage.js';

/** Device-only store key (`toolasha_local_` is never synced) */
export const ALERT_CLAIMS_KEY = 'toolasha_local_alertClaims';

/** Claims older than this are dropped by the fold that next writes the record */
export const CLAIM_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Claim an alert for this tab.
 * @param {string} kind - Alert kind, e.g. 'character-idle'
 * @param {string|number} characterId - The character the alert is about
 * @param {string|number} spell - Identity of the spell/event, e.g. the snapshot timestamp it started at
 * @param {number} [now] - Current time in ms
 * @returns {Promise<boolean>} True when this tab should announce: it won the claim, or storage failed
 */
export async function claimAlert(kind, characterId, spell, now = Date.now()) {
    const id = `${kind}:${characterId}:${spell}`;
    try {
        const result = await storage.update(
            ALERT_CLAIMS_KEY,
            (current) => {
                const claims = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
                if (Object.hasOwn(claims, id)) return undefined;
                const next = {};
                for (const [key, at] of Object.entries(claims)) {
                    if (Number.isFinite(at) && now - at < CLAIM_RETENTION_MS) next[key] = at;
                }
                next[id] = now;
                return next;
            },
            'settings'
        );
        // null: the read, write or commit failed. Announce; a repeat is the mild failure
        if (!result) return true;
        return result.written === true;
    } catch (error) {
        console.error('[AlertClaims] Claim failed, announcing anyway:', error);
        return true;
    }
}
