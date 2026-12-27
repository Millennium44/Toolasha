/**
 * Keep a popup beside the button it was opened from while the page under it scrolls.
 *
 * The popups are placed once, in viewport coordinates, so without this they stay on the screen while their
 * button scrolls away.
 */

/**
 * Whether any of the anchor shows inside the view of the element that scrolled.
 * @param {DOMRect} rect - The anchor's box
 * @param {Node} scroller - The scroll event's target
 * @returns {boolean}
 */
function inView(rect, scroller) {
    const view =
        scroller === document
            ? { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }
            : scroller.getBoundingClientRect();
    return rect.bottom > view.top && rect.top < view.bottom && rect.right > view.left && rect.left < view.right;
}

/**
 * Move a placed popup by as much as its anchor moves when something holding the anchor scrolls, and hide it
 * while the anchor is out of view or gone from the page.
 *
 * Call it after the popup's `left` and `top` have been set in pixels, and call the returned function wherever
 * the popup is removed or put away. Stopping also undoes the hiding, for a popup element that is reused.
 *
 * @param {HTMLElement} popup - A popup positioned by `left`/`top` in viewport pixels
 * @param {HTMLElement|(() => HTMLElement|null)} anchor - The button, or a function that finds its
 *     replacement when a redraw swaps it out
 * @returns {() => void} Stop following
 */
export function followAnchorOnScroll(popup, anchor) {
    const find = typeof anchor === 'function' ? anchor : () => anchor;
    let last = find()?.getBoundingClientRect();
    /** The scrollers whose view the anchor is currently out of */
    const hiddenBy = new Set();
    let gone = false;

    const onScroll = (event) => {
        const scroller = event.target;
        if (popup.contains(scroller)) return;

        const element = find();
        if (!element?.isConnected) {
            gone = true;
        } else {
            gone = false;
            if (!scroller.contains(element)) {
                popup.style.visibility = hiddenBy.size ? 'hidden' : '';
                return;
            }
            const rect = element.getBoundingClientRect();
            if (last) {
                // A popup inside a zoomed panel has its left and top multiplied by the zoom
                const zoom = popup.currentCSSZoom || 1;
                popup.style.left = `${(parseFloat(popup.style.left) || 0) + (rect.left - last.left) / zoom}px`;
                popup.style.top = `${(parseFloat(popup.style.top) || 0) + (rect.top - last.top) / zoom}px`;
            }
            last = rect;
            if (inView(rect, scroller)) hiddenBy.delete(scroller);
            else hiddenBy.add(scroller);
        }
        popup.style.visibility = gone || hiddenBy.size ? 'hidden' : '';
    };

    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
        document.removeEventListener('scroll', onScroll, { capture: true });
        popup.style.visibility = '';
    };
}
