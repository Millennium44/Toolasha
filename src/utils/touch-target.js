/**
 * Finger-sized hit areas for small header buttons.
 *
 * The button's own box grows rather than an invisible overlay, so neighbors' hit areas cannot overlap.
 * Under a cursor nothing is touched.
 */

import { hasCoarsePointer } from './mobile.js';

/** Smallest side of a control under a finger */
export const TOUCH_TARGET = '28px';

/**
 * On a touch screen, give each element at least a 28x28 px box that a crowded row cannot shrink.
 *
 * @param {...(HTMLElement|null|undefined)} elements
 */
export function applyTouchTarget(...elements) {
    if (!hasCoarsePointer()) return;
    for (const element of elements) {
        if (!element) continue;
        element.style.minWidth = TOUCH_TARGET;
        element.style.minHeight = TOUCH_TARGET;
        element.style.flexShrink = '0';
    }
}
