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
 * Claim an alert for this tab and keep the claim's token, so a claim that ends up
 * not delivered can be given back with `releaseAlert`.
 * @param {string} kind - Alert kind, e.g. 'character-idle'
 * @param {string|number} characterId - The character the alert is about
 * @param {string|number} spell - Identity of the spell/event, e.g. the snapshot timestamp it started at
 * @param {number} [now] - Current time in ms
 * @returns {Promise<{won: boolean, key: string, token: number|null}>} `won` is true when this tab should
 *   announce: it won the claim, or storage failed. `token` is set only when this tab wrote the claim.
 */
export async function claimAlertWithToken(kind, characterId, spell, now = Date.now()) {
    const key = `${kind}:${characterId}:${spell}`;
    try {
        const result = await storage.update(
            ALERT_CLAIMS_KEY,
            (current) => {
                const claims = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
                if (Object.hasOwn(claims, key)) return undefined;
                const next = {};
                for (const [id, at] of Object.entries(claims)) {
                    if (Number.isFinite(at) && now - at < CLAIM_RETENTION_MS) next[id] = at;
                }
                next[key] = now;
                return next;
            },
            'settings'
        );
        // null: the read, write or commit failed. Announce; a repeat is the mild failure
        if (!result) return { won: true, key, token: null };
        const won = result.written === true;
        return { won, key, token: won ? now : null };
    } catch (error) {
        console.error('[AlertClaims] Claim failed, announcing anyway:', error);
        return { won: true, key, token: null };
    }
}

/**
 * Claim an alert for this tab.
 * @param {string} kind - Alert kind, e.g. 'character-idle'
 * @param {string|number} characterId - The character the alert is about
 * @param {string|number} spell - Identity of the spell/event, e.g. the snapshot timestamp it started at
 * @param {number} [now] - Current time in ms
 * @returns {Promise<boolean>} True when this tab should announce: it won the claim, or storage failed
 */
export async function claimAlert(kind, characterId, spell, now = Date.now()) {
    return (await claimAlertWithToken(kind, characterId, spell, now)).won;
}

/**
 * Give back a claim this tab won but did not deliver (the setting went off, the character
 * switched), so a later pass or tab can still announce. Removes the claim only while it still
 * holds this tab's token, in one fold. A failure leaves the claim: a missed alert is the
 * worse side, but a release that cannot reach storage cannot be helped.
 * @param {string} key - The `key` `claimAlertWithToken` returned
 * @param {number|null} token - The `token` it returned
 * @returns {Promise<boolean>} True when the claim was removed
 */
export async function releaseAlert(key, token) {
    if (token === null || token === undefined) return false;
    try {
        const result = await storage.update(
            ALERT_CLAIMS_KEY,
            (current) => {
                if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
                if (!Object.hasOwn(current, key) || current[key] !== token) return undefined;
                const next = { ...current };
                delete next[key];
                return next;
            },
            'settings'
        );
        return result?.written === true;
    } catch (error) {
        console.error('[AlertClaims] Release failed:', error);
        return false;
    }
}
