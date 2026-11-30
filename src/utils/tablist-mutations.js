/**
 * Mutation-batch filter for features that only care about a tab strip (`[role="tablist"]`).
 */

const TABLIST_SELECTOR = '[role="tablist"]';

/**
 * Whether a node (or anything under it) is a tab strip, or sits inside one.
 * @param {Node} node
 * @returns {boolean}
 */
function nodeTouchesTablist(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(node.closest?.(TABLIST_SELECTOR) || node.querySelector?.(TABLIST_SELECTOR));
}

/**
 * True when a batch of childList mutations added or removed a tab strip, or changed the children of one.
 * Lets a body-wide watcher skip the document-wide query for every unrelated batch (combat ticks, tooltips...).
 * A tab strip removed from the page is reported too, so a watcher can drop its stale references.
 *
 * @param {MutationRecord[]} mutations
 * @returns {boolean}
 */
export function mutationsTouchTablist(mutations) {
    for (const mutation of mutations) {
        const target = mutation.target;
        if (target?.nodeType === Node.ELEMENT_NODE && target.closest?.(TABLIST_SELECTOR)) return true;
        for (const node of mutation.addedNodes) {
            if (nodeTouchesTablist(node)) return true;
        }
        for (const node of mutation.removedNodes) {
            if (nodeTouchesTablist(node)) return true;
        }
    }
    return false;
}
