/**
 * The action queue's used and total rows, read off the game's header.
 *
 * Shared by the walks that add rows to the queue (the Iron Bell walk, the transmute queue walk). Pure DOM read,
 * no module state, so a copy per bundle is harmless.
 */

/**
 * The queue's used and total rows from the character data: the solo actions (rows without a party id) against
 * `characterInfo.actionQueueCap`, as the game's Add Queue button counts them. Pure: the caller passes the data in.
 *
 * @param {Object|null} characterData - `dataManager.characterData`
 * @param {Array|null} actions - `dataManager.getCurrentActions()`
 * @returns {{used: number, total: number, free: number}|null} Null when the cap or the action list is missing
 */
export function queueSlotsFromData(characterData, actions) {
    const total = Number(characterData?.characterInfo?.actionQueueCap);
    if (!Array.isArray(actions) || !Number.isFinite(total) || total <= 0) return null;
    const used = actions.filter((row) => row && !row.partyID).length;
    return { used, total, free: Math.max(0, total - used) };
}

/**
 * The queue rows still free, read off the game's "Queued Actions (used/total)" header.
 *
 * Without character data the limit is read from that header on the page; an
 * unreadable header (not drawn, another language) answers null and the caller says the limit is unknown
 * rather than assuming room.
 *
 * @param {Document|null} [doc] - Defaults to the page
 * @param {{characterData?: Object|null, actions?: Array|null}} [source] - When given and complete, the character
 *   data answers first (the header is drawn only while the queued-actions menu is open); the header is the fallback
 * @returns {{used: number, total: number, free: number}|null} Null when the header cannot be read
 */
export function readQueueSlots(doc = typeof document === 'undefined' ? null : document, source = null) {
    const fromData = source ? queueSlotsFromData(source.characterData, source.actions) : null;
    if (fromData) return fromData;
    if (!doc) return null;
    for (const element of doc.querySelectorAll('div, span, h1, h2, h3, h4, h5, h6')) {
        if (element.children.length > 0) continue;
        const match = /^\s*Queued Actions\s*\((\d+)\s*\/\s*(\d+)\)\s*$/i.exec(element.textContent || '');
        if (!match) continue;
        const used = Number(match[1]);
        const total = Number(match[2]);
        if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
            return { used, total, free: Math.max(0, total - used) };
        }
    }
    return null;
}
