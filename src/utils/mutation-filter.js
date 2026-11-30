/**
 * Mutation batch filter for body-wide watchers.
 *
 * A watcher on `document.body` wakes for every DOM change the game makes, so a handler that opens
 * with a page-wide `querySelector` pays that search all session. This answers, without touching the
 * document, whether a batch could have changed what such a handler looks for.
 */

/**
 * Whether a batch of childList mutations touched the given selector: a node it matches (or contains)
 * was added or removed, or the change happened inside something that matches it.
 *
 * Removals count because a handler that tears its UI down when its anchor leaves needs to hear that
 * the anchor left, not only that one arrived.
 *
 * @param {MutationRecord[]} mutations - Observer batch
 * @param {string} selector - CSS selector for the anchor(s) the handler cares about
 * @returns {boolean} True when the handler should run
 */
export function mutationsTouchSelector(mutations, selector) {
    for (const mutation of mutations) {
        if (mutation.target?.closest?.(selector)) return true;
        for (const nodes of [mutation.addedNodes, mutation.removedNodes]) {
            for (const node of nodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                // `closest` covers the node itself and any ancestor still attached to it
                if (node.closest?.(selector) || node.querySelector?.(selector)) return true;
            }
        }
    }
    return false;
}
