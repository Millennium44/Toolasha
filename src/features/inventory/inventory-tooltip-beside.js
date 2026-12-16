/**
 * Item Tooltip Beside
 * Keeps an item's tooltip off the hovered item itself: the inventory, the Loadouts and equipment panels,
 * the marketplace, item pickers, anywhere a tooltip belongs to an item tile. The game's placement above or
 * below is kept whenever it clears the item; a tooltip that would land on it (too tall for either side)
 * moves to the left or right of the item, whichever has more room.
 *
 * The tile is the tooltip's own anchor: the element whose `aria-describedby` names the popper, else the
 * element the pointer entered (the tooltip observer's hover target), never the text it shows. It is found
 * once when the tooltip opens and kept for that hover.
 *
 * Rides the shared tooltip observer for open and close. Positioning is a class on the popper plus two
 * CSS custom properties: Popper.js keeps rewriting the inline transform on its own updates, and a class
 * rule with !important wins over it without a fight. Re-checked when the game moves the popper (its
 * inline style; the first placement lands a frame after open) and when it resizes (features append
 * lines after open); nothing runs on a timer or on pointer move. With no room on either side the game's
 * own placement is left alone. On a phone the tooltip goes above or below the tile instead, capped to the room.
 */

import config from '../../core/config.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { isMobileMode } from '../../utils/mobile.js';

const SUBSCRIBER = 'InventoryTooltipBeside';
const SETTING_KEY = 'inventoryTooltipBeside';
const STYLE_ID = 'toolasha-tip-beside-style';
const CLASS_NAME = 'toolasha-tip-beside';
const INVENTORY_SELECTOR = '[class*="Inventory_items"]';
const TILE_SELECTOR = '[class*="Item_itemContainer"]';
/** An item icon outside the inventory: a Loadouts or equipment slot, a market listing, a picker entry */
const ITEM_SELECTOR = '[class*="Item_item"]';
/** Another tooltip: an anchor inside one is never an item tile. A picker drawn as a menu popper is fine */
const POPPER_SELECTOR = '[class*="MuiTooltip-popper"]';
/** The game draws its item picker (the Loadouts slot list) as an interactive MuiTooltip popper around this menu */
const PICKER_SELECTOR = '[class*="ItemSelector_menu"]';
/** Gap between the tooltip and the hovered item: none, as the game's own above/below placement leaves none */
const PANEL_GAP = 0;
/** The least margin kept from the viewport edge */
const VIEWPORT_MARGIN = 8;
/**
 * One hover's budget, counted per short window. The game re-places a popper a few times on open and on scroll;
 * a placement that keeps flipping between beside and the game's own spot (the game re-placing it for the size the class gives it,
 * which changes what is measured next) or a burst of passes in a short window is a fight with the game, and
 * the tooltip is handed back to the game's placement for the rest of that hover.
 */
const MAX_FLIPS = 6;
/** The narrowest a phone tooltip is squeezed to so it can sit beside the tapped item */
const PHONE_MIN_WIDTH = 160;
const BURST_WINDOW_MS = 250;
const MAX_PASSES_PER_WINDOW = 40;

export const CSS = `
.${CLASS_NAME} {
    position: fixed !important;
    inset: 0 auto auto 0 !important;
    margin: 0 !important;
    transform: translate3d(var(--tl-tip-x, 0px), var(--tl-tip-y, 0px), 0) !important;
}
.${CLASS_NAME} .MuiTooltip-tooltip {
    max-height: var(--tl-tip-max, calc(100vh - ${VIEWPORT_MARGIN * 2}px));
    overflow-y: auto;
}
/* Only a phone placement that squeezed the tooltip narrows it; otherwise the game's own max-width stands
   (a 'none' fallback here lifted it, and desktop tooltips ran the width of the screen) */
.${CLASS_NAME}[style*="--tl-tip-w"] .MuiTooltip-tooltip {
    max-width: var(--tl-tip-w);
}
.${CLASS_NAME} .MuiTooltip-arrow,
.${CLASS_NAME} [data-popper-arrow] {
    display: none !important;
}
`;

/**
 * Whether two rects overlap by more than a pixel.
 * @param {{left: number, top: number, right?: number, bottom?: number, width?: number, height?: number}} a
 * @param {{left: number, top: number, right?: number, bottom?: number, width?: number, height?: number}} b
 * @returns {boolean}
 */
export function rectsOverlap(a, b) {
    const right = (r) => (Number.isFinite(r.right) ? r.right : r.left + (r.width || 0));
    const bottom = (r) => (Number.isFinite(r.bottom) ? r.bottom : r.top + (r.height || 0));
    return a.left < right(b) - 1 && b.left < right(a) - 1 && a.top < bottom(b) - 1 && b.top < bottom(a) - 1;
}

/**
 * Where a tooltip should go so it never covers the hovered item, or null to keep the game's placement.
 *
 * The one rule (the maintainer's): the item itself must stay in view. The game's own placement above or
 * below is kept whenever it already clears the tile; only when it would land on the tile does the
 * tooltip move beside it, to whichever side, left or right, has room (the roomier one when both do),
 * top aligned to the tile and clamped into the viewport. A tooltip running off the top or bottom of the
 * screen is placed the same way even when it clears the tile; with room on neither side (or the setting
 * off) it is pulled vertically into the viewport at the game's x. Otherwise the game decides.
 * @param {DOMRect|Object} gameRect - Where the game placed the tooltip
 * @param {DOMRect|Object} tile - Hovered tile rect
 * @param {{width: number, height: number}} viewport - Viewport size
 * @param {{beside?: boolean}} [options] - `beside: false` skips the move beside the tile and only keeps the tooltip on screen
 * @returns {{x: number, y: number, maxHeight?: number}|null}
 */
export function placeClear(gameRect, tile, viewport, { beside = true } = {}) {
    const width = gameRect.width;
    const height = gameRect.height;
    if (!(width > 0)) return null;
    // Cut off, not merely close to an edge: a tooltip the game left fully visible is the game's to place
    const offScreen = gameRect.top < 0 || gameRect.top + height > viewport.height;
    const covers = rectsOverlap(gameRect, tile);
    if (!covers && !offScreen) return null;

    if (beside) {
        const tileRight = Number.isFinite(tile.right) ? tile.right : tile.left + (tile.width || 0);
        const leftX = tile.left - PANEL_GAP - width;
        const rightX = tileRight + PANEL_GAP;
        const leftRoom = tile.left - PANEL_GAP - VIEWPORT_MARGIN;
        const rightRoom = viewport.width - VIEWPORT_MARGIN - tileRight - PANEL_GAP;
        const leftFits = leftX >= VIEWPORT_MARGIN;
        const rightFits = rightX + width <= viewport.width - VIEWPORT_MARGIN;
        let x = null;
        if (leftFits && rightFits) x = leftRoom >= rightRoom ? leftX : rightX;
        else if (leftFits) x = leftX;
        else if (rightFits) x = rightX;
        if (x !== null) {
            let y = tile.top;
            if (y + height > viewport.height - VIEWPORT_MARGIN) y = viewport.height - VIEWPORT_MARGIN - height;
            if (y < VIEWPORT_MARGIN) y = VIEWPORT_MARGIN;
            return { x: Math.round(x), y: Math.round(y) };
        }
    }
    // No beside move (setting off, or no room on either side). A tooltip the game left running off the top or
    // bottom (Popper only clamps x) is pulled into the viewport at the game's own x; a tall one is capped and scrolls.
    if (!offScreen) return null;
    const viewHeight = viewport.height - VIEWPORT_MARGIN * 2;
    const shownHeight = Math.min(height, viewHeight);
    let y = gameRect.top;
    if (y + shownHeight > viewport.height - VIEWPORT_MARGIN) y = viewport.height - VIEWPORT_MARGIN - shownHeight;
    if (y < VIEWPORT_MARGIN) y = VIEWPORT_MARGIN;
    return { x: Math.round(gameRect.left), y: Math.round(y), maxHeight: height > viewHeight ? viewHeight : 0 };
}

/**
 * Where a tooltip goes on a phone, or null to keep the game's placement. Beside the tapped tile first, to the
 * right when the tooltip fits there, else to the left, else squeezed (down to PHONE_MIN_WIDTH) into the roomier
 * side; only when neither side has that much room does it go above or below the tile, on the side with more
 * room. Never over the tile. A tooltip taller than the room is capped to it and scrolls. A tooltip that already
 * clears the tile and fits the screen is left alone.
 * @param {DOMRect|Object} gameRect - Where the game placed the tooltip
 * @param {DOMRect|Object} tile - Tapped tile rect
 * @param {{width: number, height: number}} viewport - Viewport size
 * @returns {{x: number, y: number, maxHeight: number, maxWidth: number}|null} maxHeight and maxWidth are 0 when
 *   no cap is needed
 */
export function placePhone(gameRect, tile, viewport) {
    const width = gameRect.width;
    const height = gameRect.height;
    if (!(width > 0)) return null;
    const viewHeight = viewport.height - VIEWPORT_MARGIN * 2;
    const gameBottom = gameRect.top + height;
    const fitsScreen = gameRect.top >= VIEWPORT_MARGIN && gameBottom <= viewport.height - VIEWPORT_MARGIN;
    if (fitsScreen && !rectsOverlap(gameRect, tile)) return null;

    const tileRight = Number.isFinite(tile.right) ? tile.right : tile.left + (tile.width || 0);
    const tileBottom = Number.isFinite(tile.bottom) ? tile.bottom : tile.top + (tile.height || 0);
    const rightRoom = Math.floor(viewport.width - VIEWPORT_MARGIN - tileRight - PANEL_GAP);
    const leftRoom = Math.floor(tile.left - PANEL_GAP - VIEWPORT_MARGIN);

    let side = null;
    if (width <= rightRoom) side = 'right';
    else if (width <= leftRoom) side = 'left';
    else if (Math.max(rightRoom, leftRoom) >= PHONE_MIN_WIDTH) side = rightRoom >= leftRoom ? 'right' : 'left';
    if (side) {
        const room = side === 'right' ? rightRoom : leftRoom;
        const squeezed = width > room;
        const shownWidth = squeezed ? room : width;
        // A squeezed tooltip wraps taller: estimate by area, and cap to the screen either way
        const estimate = squeezed ? Math.ceil((height * width) / shownWidth) : height;
        const shownHeight = Math.min(estimate, viewHeight);
        let y = tile.top;
        if (y + shownHeight > viewport.height - VIEWPORT_MARGIN) y = viewport.height - VIEWPORT_MARGIN - shownHeight;
        if (y < VIEWPORT_MARGIN) y = VIEWPORT_MARGIN;
        const x = side === 'right' ? tileRight + PANEL_GAP : tile.left - PANEL_GAP - shownWidth;
        return {
            x: Math.round(x),
            y: Math.round(y),
            maxHeight: estimate > viewHeight ? viewHeight : 0,
            maxWidth: squeezed ? shownWidth : 0,
        };
    }

    const roomBelow = viewport.height - VIEWPORT_MARGIN - tileBottom;
    const roomAbove = tile.top - VIEWPORT_MARGIN;
    let below;
    if (height <= roomBelow && height <= roomAbove) below = gameRect.top >= tile.top || roomBelow >= roomAbove;
    else if (height <= roomBelow) below = true;
    else if (height <= roomAbove) below = false;
    else below = roomBelow >= roomAbove;
    const room = Math.max(0, Math.floor(below ? roomBelow : roomAbove));
    const shownHeight = Math.min(height, room);
    if (!(shownHeight > 0)) return null;
    const y = below ? tileBottom : tile.top - shownHeight;
    const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - VIEWPORT_MARGIN - width);
    const x = Math.min(Math.max(gameRect.left, VIEWPORT_MARGIN), maxX);
    return { x: Math.round(x), y: Math.round(y), maxHeight: shownHeight < height ? room : 0, maxWidth: 0 };
}

/**
 * The item tile an element sits in, never one inside a tooltip.
 * @param {Element|null|undefined} el
 * @param {Element} popper
 * @returns {Element|null}
 */
function itemTileOf(el, popper) {
    if (!el?.isConnected || typeof el.closest !== 'function') return null;
    if (popper.contains(el)) return null;
    const host = el.closest(POPPER_SELECTOR);
    if (host && !host.querySelector(PICKER_SELECTOR)) return null;
    return el.closest(TILE_SELECTOR) || el.closest(ITEM_SELECTOR);
}

/**
 * The item a tile's icon shows, from `href` or `xlink:href`.
 * @param {Element} tile
 * @returns {string|null}
 */
function spriteHrid(tile) {
    for (const use of tile.querySelectorAll('use')) {
        const ref = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
        if (!ref.includes('items_sprite')) continue;
        const fragment = ref.split('#')[1];
        if (fragment) return `/items/${fragment}`;
    }
    return null;
}

class InventoryTooltipBeside {
    constructor() {
        this.isInitialized = false;
        /** popper -> {observers, passes, windowStart, flips, placed}, for every tooltip currently tracked */
        this.tracked = new Map();
        /** Warned once per page about a tooltip given up on */
        this.warned = false;
    }

    async initialize() {
        if (this.isInitialized) return;
        // Always starts: keeping a tooltip on screen is a fix, not a setting. The setting gates only the move beside
        this.isInitialized = true;
        addStyles(CSS, STYLE_ID);
        tooltipObserver.subscribe(SUBSCRIBER, (element, eventType, info) => {
            if (eventType === 'closed') {
                this.release(element);
            } else if (eventType === 'opened') {
                this.handleOpen(element, info);
            }
        });
    }

    /**
     * @param {Element} popper
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info]
     */
    handleOpen(popper, info) {
        if (!info?.isTooltipPopper || !info.isItemTooltip) return;
        if (this.tracked.has(popper)) {
            this.reposition(popper);
            return;
        }
        const tile = this.findTile(popper, info);
        if (!tile) return;
        // The game positions the popper a frame after it is added, so the first check usually sees it
        // unplaced. Re-check whenever the game moves it (its inline style) or it resizes (lines appended).
        const state = { observers: [], passes: 0, windowStart: 0, flips: 0, placed: false, tile, info };
        const update = () => {
            if (!popper.isConnected) {
                this.release(popper);
                return;
            }
            if (this.overBudget(popper, state)) return;
            const placed = this.reposition(popper);
            if (placed !== state.placed) {
                state.placed = placed;
                state.flips += 1;
                if (state.flips > MAX_FLIPS) this.giveUp(popper, `placement flipped ${state.flips} times`);
            }
        };
        const observers = state.observers;
        if (typeof MutationObserver === 'function') {
            const mutationObserver = new MutationObserver(update);
            mutationObserver.observe(popper, { attributes: true, attributeFilter: ['style'] });
            observers.push(mutationObserver);
        }
        if (typeof ResizeObserver === 'function') {
            const resizeObserver = new ResizeObserver(update);
            resizeObserver.observe(popper);
            observers.push(resizeObserver);
        }
        this.tracked.set(popper, state);
        state.placed = this.reposition(popper);
    }

    /**
     * Count one observer pass; past the burst budget the tooltip is handed back to the game.
     * @param {Element} popper
     * @param {{passes: number, windowStart: number}} state
     * @returns {boolean} Whether the pass must be skipped
     */
    overBudget(popper, state) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - state.windowStart > BURST_WINDOW_MS) {
            state.windowStart = now;
            state.passes = 0;
            state.flips = 0;
        }
        state.passes += 1;
        if (state.passes <= MAX_PASSES_PER_WINDOW) return false;
        this.giveUp(popper, `${state.passes} passes in ${BURST_WINDOW_MS} ms`);
        return true;
    }

    /**
     * Stop moving a tooltip that is fighting the game's placement, and say so once per page.
     * @param {Element} popper
     * @param {string} why
     */
    giveUp(popper, why) {
        this.release(popper);
        if (this.warned) return;
        this.warned = true;
        const name = popper.querySelector?.('[class*="ItemTooltipText_name"]')?.textContent?.trim() || '?';
        console.warn(
            `[InventoryTooltipBeside] Gave up keeping the "${name}" tooltip off the item (${why}); ` +
                'the game places it for the rest of this hover.'
        );
    }

    /**
     * The hovered item tile a tooltip belongs to, or null when its anchor is not an item.
     *
     * In the inventory, the tile around the trigger (or the trigger itself). Elsewhere, the item tile around
     * the trigger, or around the element the pointer entered when no trigger names the popper; a hover target
     * whose icon shows another item than the tooltip names is a stale one and is not used.
     * @param {Element} popper
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info]
     * @returns {Element|null}
     */
    findTile(popper, info) {
        const trigger = popper.id ? document.querySelector(`[aria-describedby="${popper.id}"]`) : null;
        if (trigger?.closest(INVENTORY_SELECTOR)) return trigger.closest(TILE_SELECTOR) || trigger;
        if (trigger) return itemTileOf(trigger, popper);
        const tile = itemTileOf(info?.hoverTarget, popper);
        if (!tile) return null;
        const shown = spriteHrid(tile);
        if (info?.itemHrid && shown && shown !== info.itemHrid) return null;
        return tile;
    }

    /**
     * The tile kept for a tracked tooltip, found again only when the game has replaced it.
     * @param {Element} popper
     * @returns {Element|null}
     */
    tileFor(popper) {
        const state = this.tracked.get(popper);
        if (!state) return this.findTile(popper);
        if (!state.tile?.isConnected) state.tile = this.findTile(popper, state.info);
        return state.tile;
    }

    /**
     * Measure and set the position. When the game's placement already clears the item, or there is no
     * room beside it, takes the class off so the game's placement applies.
     * @param {Element} popper
     * @returns {boolean} Whether the tooltip is now moved beside the item
     */
    reposition(popper) {
        const tile = this.tileFor(popper);
        if (!tile) {
            this.unplace(popper);
            return false;
        }
        // Where the game itself puts it: measured with the class off, in the same task, so nothing paints
        // in between and the net size the ResizeObserver sees is unchanged
        const wasPlaced = popper.classList.contains(CLASS_NAME);
        if (wasPlaced) popper.classList.remove(CLASS_NAME);
        const gameRect = popper.getBoundingClientRect();
        if (wasPlaced) popper.classList.add(CLASS_NAME);
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const tileRect = tile.getBoundingClientRect();
        const beside = config.isFeatureEnabled(SETTING_KEY);
        const spot =
            beside && isMobileMode()
                ? placePhone(gameRect, tileRect, viewport)
                : placeClear(gameRect, tileRect, viewport, { beside });
        if (!spot) {
            this.unplace(popper);
            return false;
        }
        const x = `${spot.x}px`;
        const y = `${spot.y}px`;
        if (popper.style.getPropertyValue('--tl-tip-x') !== x) popper.style.setProperty('--tl-tip-x', x);
        if (popper.style.getPropertyValue('--tl-tip-y') !== y) popper.style.setProperty('--tl-tip-y', y);
        const cap = spot.maxHeight ? `${spot.maxHeight}px` : '';
        if (cap && popper.style.getPropertyValue('--tl-tip-max') !== cap) popper.style.setProperty('--tl-tip-max', cap);
        else if (!cap && popper.style.getPropertyValue('--tl-tip-max')) popper.style.removeProperty('--tl-tip-max');
        const wide = spot.maxWidth ? `${spot.maxWidth}px` : '';
        if (wide && popper.style.getPropertyValue('--tl-tip-w') !== wide) popper.style.setProperty('--tl-tip-w', wide);
        else if (!wide && popper.style.getPropertyValue('--tl-tip-w')) popper.style.removeProperty('--tl-tip-w');
        popper.classList.add(CLASS_NAME);
        return true;
    }

    /** @param {Element} popper */
    unplace(popper) {
        if (popper.classList.contains(CLASS_NAME)) popper.classList.remove(CLASS_NAME);
        // Only touch the style when there is something to remove: every style write wakes the observer
        if (popper.style.getPropertyValue('--tl-tip-x')) popper.style.removeProperty('--tl-tip-x');
        if (popper.style.getPropertyValue('--tl-tip-y')) popper.style.removeProperty('--tl-tip-y');
        if (popper.style.getPropertyValue('--tl-tip-max')) popper.style.removeProperty('--tl-tip-max');
        if (popper.style.getPropertyValue('--tl-tip-w')) popper.style.removeProperty('--tl-tip-w');
    }

    /** Stop tracking a tooltip and hand it back to the game's placement. */
    release(popper) {
        for (const observer of this.tracked.get(popper)?.observers || []) observer.disconnect();
        this.tracked.delete(popper);
        this.unplace(popper);
    }

    cleanup() {
        for (const popper of [...this.tracked.keys()]) this.release(popper);
        tooltipObserver.unsubscribe(SUBSCRIBER);
        removeStyles(STYLE_ID);
        this.isInitialized = false;
    }
}

const inventoryTooltipBeside = new InventoryTooltipBeside();

export default {
    name: 'Item Tooltip Beside',
    initialize: async () => {
        await inventoryTooltipBeside.initialize();
    },
    cleanup: () => {
        inventoryTooltipBeside.cleanup();
    },
    disable: () => {
        inventoryTooltipBeside.cleanup();
    },
};
export { InventoryTooltipBeside };
