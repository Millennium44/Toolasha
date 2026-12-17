/**
 * The action queue's used and total rows, read off the game's header.
 *
 * Shared by the walks that add rows to the queue (the Iron Bell walk, the transmute queue walk). Pure DOM read,
 * no module state, so a copy per bundle is harmless.
 */

/**
 * The queue rows still free, read off the game's "Queued Actions (used/total)" header.
 *
 * The limit is not in the data the script holds, only in that header, so it is read from the page; an
 * unreadable header (not drawn, another language) answers null and the caller says the limit is unknown
 * rather than assuming room.
 *
 * @param {Document|null} [doc] - Defaults to the page
 * @returns {{used: number, total: number, free: number}|null} Null when the header cannot be read
 */
export function readQueueSlots(doc = typeof document === 'undefined' ? null : document) {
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
