/**
 * A hover `title` for a finger: on a touch screen, tapping the element shows its title in a small popover.
 * With a mouse nothing opens and the browser's own hover stays.
 *
 * One popover at a time. The text is the element's title at the moment of the tap, and the popover closes
 * when that stops being true: the element is redrawn or retitled. It also closes on a second tap, a press
 * elsewhere, Escape, a resize and a scroll that moves the element.
 *
 * Follows the labyrinth clear-rate preview: tap on a coarse pointer, dismiss on the next press outside.
 */

import config from '../core/config.js';
import { hasCoarsePointer } from './mobile.js';
import { markToolashaSurface } from './surface-marker.js';

export const TAP_TITLE_CLASS = 'mwi-tap-title';

/** Gap kept from the screen edges */
const MARGIN = 8;

/** The popover that is up: { anchor, release } */
let open = null;

/** Close the popover, if one is up */
export function closeTapTitle() {
    if (!open) return;
    const { release } = open;
    open = null;
    release();
}

/**
 * Put the popover under the element, or above it when there is no room, inside the screen.
 * @param {HTMLElement} popover - The popover, already in the document
 * @param {HTMLElement} anchor - The tapped element
 */
function place(popover, anchor) {
    const rect = anchor.getBoundingClientRect();
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    const left = Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN));
    let top = rect.bottom + 4;
    if (top + height > window.innerHeight - MARGIN) top = Math.max(MARGIN, rect.top - height - 4);
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
}

/**
 * @param {HTMLElement} anchor - The tapped element
 * @param {string} text - Its title
 */
function show(anchor, text) {
    const popover = document.createElement('div');
    popover.className = TAP_TITLE_CLASS;
    popover.textContent = text;
    popover.style.cssText =
        'position: fixed; box-sizing: border-box; width: max-content; max-width: min(320px, calc(100vw - 16px)); ' +
        'max-height: calc(100vh - 16px); overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; ' +
        'text-align: left; padding: 8px 10px; border-radius: 6px; border: 1px solid rgba(128,170,255,0.45); ' +
        `background: rgba(12,16,24,0.97); color: #f2f7ff; font-size: 13px; line-height: 1.4; z-index: ${config.Z_POPUP};`;
    markToolashaSurface(popover, 'popover');

    popover.addEventListener('click', (event) => {
        event.stopPropagation();
        closeTapTitle();
    });
    const onPress = (event) => {
        if (!popover.contains(event.target) && !anchor.contains(event.target)) closeTapTitle();
    };
    // Only a scroll that moves the element: the game's chat scrolls itself as messages arrive
    const onScroll = (event) => {
        if (event.target === document || event.target.contains?.(anchor)) closeTapTitle();
    };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', closeTapTitle);
    // On the way down and stopped there: the marketplace's own Escape would also leave the item
    const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closeTapTitle();
    };
    window.addEventListener('keydown', onKey, true);

    // A redraw replaces the element (or retitles it), and the figures shown would be the old ones
    const observer = new MutationObserver(() => {
        if (!anchor.isConnected || anchor.title !== text) closeTapTitle();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });

    open = {
        anchor,
        release: () => {
            observer.disconnect();
            window.removeEventListener('keydown', onKey, true);
            document.removeEventListener('pointerdown', onPress, true);
            document.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', closeTapTitle);
            popover.remove();
        },
    };
    document.body.appendChild(popover);
    place(popover, anchor);
}

/**
 * Let a tap show this element's title. Call once, when the element is built.
 * @param {HTMLElement} element - An element of our own that carries its text in `title`
 */
export function bindTapTitle(element) {
    if (hasCoarsePointer()) {
        element.style.textDecoration = 'underline dotted';
        element.style.cursor = 'pointer';
    }
    element.addEventListener('click', () => {
        if (!hasCoarsePointer() || !element.title) return;
        // No stopPropagation: nothing in the game listens here, and other open menus close on this click
        const again = open?.anchor === element;
        closeTapTitle();
        if (!again) show(element, element.title);
    });
}
