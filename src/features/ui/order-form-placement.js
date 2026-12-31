/**
 * Order Form Placement
 * Opens the marketplace order forms (both listing forms, Buy Now, Sell Now) just under the first row of the
 * order book behind them, so the best prices stay readable, and holds that top edge while the form is open.
 * A form that does not fit there opens above the row, or is capped and scrolls (see placeOrderForm). While it
 * scrolls, the game's post button is held at its bottom edge (see pinButtonRow).
 *
 * DOM structure (read from the game's bundle and stylesheet, the same in the full page and its popup):
 *   MarketplacePanel_marketListings
 *     MarketplacePanel_orderBook > MarketplacePanel_orderBooksContainer
 *       MarketplacePanel_orderBookTableContainer (asks) and (bids) > table > thead, tbody > tr
 *     Modal_modalContainer           position:fixed, the whole viewport
 *       Modal_modal                  centered by the game; the transform goes here (grid, max-height 96%)
 *         Modal_modalContent         the game's own scroller (overflow auto); the height cap goes here
 *           MarketplacePanel_modalContent
 *             ...MarketplacePanel_postButtonContainer > button (post, Buy Now or Sell Now)
 *
 * The game centers the form, so its top depends on its own height and the window's. The side and the top are
 * chosen again on every change until the player touches the form (scripts add lines at any time), then kept;
 * the offset is worked out from them each time. Forms are found by the game's component classes, never by
 * their (translated) title.
 *
 * Draggable Modals moves the same box. While a form has a book to sit under, this module decides where it
 * goes, takes only the sideways part of the remembered position, and stops once the player drags it.
 */

import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';

export const SETTING = 'orderFormTopRow';
/** Pixels between the bottom of the first row and the top of the form */
const ROW_GAP = 4;
/** Pixels between the top of the screen and a form placed above the row */
const TOP_MARGIN = 8;
/** The least height a form is capped to */
const MIN_ROOM = 340;
/** When to look again for a row that moved after the form opened (the tab strip wrapping) */
const RECHECK_MS = [150, 600];
/** More hidden than this at the bottom is an on-screen keyboard, less is a browser toolbar */
const KEYBOARD_MIN = 100;
/** A form left where the game puts it */
const GAME_PLACE = { side: null };
/** The most the pinned button row may cover, and the least of the form that must stay for the rest */
const MAX_PINNED = 60;
const MIN_SCROLLING = 200;

/** What a player does to a form. Focus is left out, and made-up events ignored: scripts do both by themselves */
const TOUCH_EVENTS = ['pointerdown', 'keydown', 'wheel'];

const FORM_CLASS = 'MarketplacePanel_modalContent';
const FORM_SELECTOR = `[class*="${FORM_CLASS}"]`;
/** Rows of a book that are dividers, not prices */
const SEPARATOR_ROW = '[class*="Separator"]';

/**
 * Height a form on one side of the row can take, from its top edge down.
 * @param {'below'|'above'} side
 * @param {number} top - The form's top
 * @param {{top: number}} row - The book's first row
 * @param {number} areaBottom - Bottom of the space the form is centered in
 * @returns {number}
 */
const roomFor = (side, top, row, areaBottom) =>
    (side === 'below' ? areaBottom : Math.min(row.top - ROW_GAP, areaBottom)) - top;

/**
 * Where a form opens: whole below the row, else whole above it, else below or above with its height capped
 * to the room there (at least MIN_ROOM), else where the game puts it.
 * @param {Object} geometry - All in viewport pixels
 * @param {number} geometry.areaTop - Top of the space the form is centered in
 * @param {number} geometry.areaBottom - Bottom of that space
 * @param {number} geometry.height - The form's height, uncapped
 * @param {{top: number, bottom: number}} geometry.row - The book's first row
 * @returns {{side: 'below'|'above', top: number}|{side: null}}
 */
function placeOrderForm({ areaTop, areaBottom, height, row }) {
    const places = [
        { side: 'below', top: row.bottom + ROW_GAP },
        { side: 'above', top: areaTop + TOP_MARGIN },
    ];
    const fits = (need) => places.find(({ side, top }) => need <= roomFor(side, top, row, areaBottom));
    return fits(height) || fits(MIN_ROOM) || GAME_PLACE;
}

/**
 * The bottom of what an on-screen keyboard leaves in view, in the form's own coordinates. A keyboard that
 * covers the page changes only the visual viewport; pinch zoom changes it too and is left alone.
 * @param {number} areaBottom - Bottom of the space the form is centered in
 * @returns {number|null} Null when nothing like a keyboard is up
 */
function keyboardTop(areaBottom) {
    const view = window.visualViewport;
    if (!view || (view.scale ?? 1) > 1.01) return null;
    const bottom = view.offsetTop + view.height;
    return areaBottom - bottom > KEYBOARD_MIN ? bottom : null;
}

/**
 * Cap the game's scroller, or take the cap off.
 * @param {HTMLElement} content - Modal_modalContent
 * @param {number|null} height - Null removes every style set here
 */
function capHeight(content, height) {
    const capped = height !== null;
    content.style.boxSizing = capped ? 'border-box' : '';
    content.style.maxHeight = capped ? `${height}px` : '';
    content.style.overflowY = capped ? 'auto' : '';
}

/**
 * Put the styles that hold the button row on, or take every one of them off.
 * @param {HTMLElement} row - MarketplacePanel_postButtonContainer
 * @param {number|null} below - Pixels of the row under the button, left below the edge; null removes
 */
function styleButtonRow(row, below) {
    const on = below !== null;
    const styles = {
        position: 'sticky',
        bottom: `${on && below ? -below : 0}px`,
        zIndex: '1',
        alignSelf: 'stretch',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        background: 'var(--color-midnight-900)',
        // The line on top, and the form's own color over the scroller's padding under the row
        boxShadow: '0 -1px 0 var(--color-midnight-600), 0 8px 0 var(--color-midnight-900)',
    };
    for (const [name, value] of Object.entries(styles)) row.style[name] = on ? value : '';
}

/**
 * The first price row of the order book in a marketplace panel, when it can be seen.
 * @param {Element} panel - MarketplacePanel_marketListings
 * @returns {{top: number, bottom: number}|null} Null when there is no book, or the row is hidden or
 *     scrolled out of its box
 */
function firstBookRow(panel) {
    const books = panel.querySelector('[class*="MarketplacePanel_orderBooksContainer"]');
    if (!books) return null;
    const booksRect = books.getBoundingClientRect();
    let found = null;
    for (const table of books.querySelectorAll('table')) {
        const row = Array.from(table.querySelectorAll('tbody > tr')).find(
            (tr) => !tr.matches(SEPARATOR_ROW) && tr.getBoundingClientRect().height > 0
        );
        if (!row) continue;
        const rect = row.getBoundingClientRect();
        const box = table.closest('[class*="MarketplacePanel_orderBookTableContainer"]')?.getBoundingClientRect();
        // The column headings stick to the top of the scrolled table and cover a row that passes under them
        const head = table.querySelector('thead tr')?.getBoundingClientRect();
        const top = Math.max(booksRect.top, box?.top ?? booksRect.top, head?.bottom ?? booksRect.top);
        const bottom = Math.min(booksRect.bottom, box?.bottom ?? booksRect.bottom);
        if (rect.top < top - 1 || rect.bottom > bottom + 1) continue;
        // Side by side the two books' rows are one line; one book below the other, the upper row counts
        if (!found || rect.bottom <= found.top) found = { top: rect.top, bottom: rect.bottom };
        else if (rect.top < found.bottom) {
            found = { top: Math.min(found.top, rect.top), bottom: Math.max(found.bottom, rect.bottom) };
        }
    }
    return found;
}

/**
 * The translate already on a box.
 * @param {HTMLElement} box - Modal_modal
 * @returns {{dx: number, dy: number}}
 */
function readTranslate(box) {
    const match = /translate\(\s*(-?[\d.e+-]+)px(?:\s*,\s*(-?[\d.e+-]+)px)?\s*\)/.exec(box.style.transform);
    return { dx: match ? Number(match[1]) : 0, dy: match?.[2] ? Number(match[2]) : 0 };
}

/**
 * Whether the player is typing in this form on a touch screen. The on-screen keyboard can resize the
 * window there, and the form must not chase the book while it does.
 * @param {HTMLElement} box - Modal_modal
 * @returns {boolean}
 */
function typingOnTouch(box) {
    const active = document.activeElement;
    if (!active || active.tagName !== 'INPUT' || !box.contains(active)) return false;
    return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
}

class OrderFormPlacement {
    constructor() {
        this.initialized = false;
        /** Modal_modal -> what is known about that open form */
        this.forms = new Map();
        this.frame = null;
        this.unregisterObserver = null;
        /** Draggable Modals, when it is on: {savedDx(box), restore(box)} */
        this.host = null;
        this.onResize = () => this.schedule();
        this.onTouch = (event) => {
            if (event.isTrusted === false) return;
            const state = this.forms.get(event.currentTarget);
            if (state) state.touched = true;
        };
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting(SETTING, true)) return;
        this.initialized = true;

        this.unregisterObserver = domObserver.onClass('OrderFormPlacement', FORM_CLASS, (form) => this.adopt(form));
        window.addEventListener('resize', this.onResize);
        // The on-screen keyboard changes only this one; it decides whether the button row is held
        window.visualViewport?.addEventListener('resize', this.onResize);
        // Switched on with a form already open
        document.querySelectorAll(FORM_SELECTOR).forEach((form) => this.adopt(form));
    }

    /**
     * Start following an order form.
     * @param {Element} form - MarketplacePanel_modalContent
     * @returns {Object|null} Its state, or null when it is not a form this can place
     */
    adopt(form) {
        if (!this.initialized) return null;
        const content = form.closest('[class*="Modal_modalContent"]');
        const box = content?.parentElement;
        const panel = form.closest('[class*="MarketplacePanel_marketListings"]');
        if (!box || !panel) return null;
        if (this.forms.has(box)) return this.forms.get(box);
        this.releaseClosed();

        const container = box.closest('[class*="Modal_modalContainer"]') || box.parentElement;
        const state = {
            panel,
            content,
            container,
            row: null,
            books: null,
            // Set once a book row has placed this form; from then on the position is this module's
            held: null,
            areaBottom: 0,
            // Pressed, typed in or scrolled: neither the side nor a row that moves is followed any more
            touched: false,
            userMoved: false,
            dragging: false,
            sizes: null,
            stopWatching: null,
            // The button row held at the bottom of the scrolling form
            pinned: null,
            timers: RECHECK_MS.map((ms) => setTimeout(() => this.schedule(), ms)),
        };
        this.forms.set(box, state);
        for (const type of TOUCH_EVENTS) box.addEventListener(type, this.onTouch, { capture: true, passive: true });

        if (typeof ResizeObserver !== 'undefined') {
            state.sizes = new ResizeObserver(() => this.schedule());
            state.sizes.observe(box);
            // A capped box keeps its size while the form inside it grows
            state.sizes.observe(form);
            state.sizes.observe(panel);
        }
        // The book arriving or being redrawn, and lines added inside a capped form, which changes no size
        state.stopWatching = createMutationWatcher(
            panel,
            () => this.schedule(),
            { childList: true, subtree: true },
            'OrderFormPlacement'
        );
        // A book scrolled into view changes no size and no node
        panel.addEventListener('scroll', this.onResize, { capture: true, passive: true });
        this.schedule();
        return state;
    }

    /** Read and place once, in the next frame, however many changes asked for it */
    schedule() {
        if (!this.initialized || this.frame !== null) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = null;
            this.releaseClosed();
            for (const [box, state] of this.forms) {
                this.apply(box, state);
                this.pinButtonRow(state);
            }
        });
    }

    /**
     * While a form is taller than the room it has, hold the game's post button at its bottom edge. Only styles
     * on the game's own row: the rows above, and any below, scroll as before.
     * @param {Object} state - The form's state
     */
    pinButtonRow(state) {
        const { content } = state;
        const row = content.querySelector('[class*="MarketplacePanel_postButtonContainer"]');
        const button = row?.querySelector('button[class*="Button_success"]') || row?.querySelector('button');
        if (state.pinned && state.pinned !== row) styleButtonRow(state.pinned, null);
        state.pinned = null;
        if (!row) return;

        let below = null;
        if (button && content.scrollHeight - content.clientHeight > 1) {
            const rowRect = row.getBoundingClientRect();
            const under = Math.max(0, rowRect.bottom - button.getBoundingClientRect().bottom);
            const covered = rowRect.height - under;
            // What the on-screen keyboard hides does not count as room
            const view = window.visualViewport;
            const visible = Math.min(
                content.clientHeight,
                view ? view.offsetTop + view.height - content.getBoundingClientRect().top : Infinity
            );
            // The row sits on the scroller's edge, not above its padding: the end of the scroll has no padding
            // under the form's overflow, so a row held above it would still cover the line before it
            const padding = parseFloat(getComputedStyle(content).paddingBottom) || 0;
            if (covered <= MAX_PINNED && visible - covered >= MIN_SCROLLING) below = under + padding;
        }
        styleButtonRow(row, below);
        if (below !== null) state.pinned = row;
    }

    /**
     * Put one form where it belongs.
     * @param {HTMLElement} box - Modal_modal
     * @param {Object} state - Its state
     */
    apply(box, state) {
        if (!box.isConnected || state.dragging || state.userMoved) return;

        // A field focused by a script is not the player typing
        const typing = state.row && state.touched && typingOnTouch(box);
        const found = typing ? null : firstBookRow(state.panel);
        // No book has ever been behind this form: it is not ours to move, and never from under a finger
        if (!state.row && (!found || state.touched)) return;
        const row = found || state.row;
        state.row = row;

        const books = state.panel.querySelector('[class*="MarketplacePanel_orderBooksContainer"]');
        if (books && books !== state.books) {
            state.books = books;
            state.sizes?.observe(books);
        }

        const current = readTranslate(box);
        const area = state.container.getBoundingClientRect();
        const areaLeft = area.width > 0 ? area.left : 0;
        const areaRight = area.width > 0 ? area.right : window.innerWidth;
        const areaTop = area.height > 0 ? area.top : 0;
        const areaBottom = area.height > 0 ? area.bottom : window.innerHeight;

        const { content } = state;
        // With what is scrolled out of sight, so that a capped form measures as its whole self
        const height = box.getBoundingClientRect().height + Math.max(0, content.scrollHeight - content.clientHeight);
        const resized = areaBottom !== state.areaBottom;
        state.areaBottom = areaBottom;
        if (!state.touched) state.held = null;
        else if (state.held && resized) {
            // A touched form keeps its place through a resized window while it has room there
            const { side } = state.held;
            if (!side || roomFor(side, state.held.top, row, areaBottom) < Math.min(height, MIN_ROOM)) state.held = null;
        }
        state.held ??= placeOrderForm({ areaTop, areaBottom, height, row });

        const { side } = state.held;
        let { top } = state.held;
        let room = side ? roomFor(side, top, row, areaBottom) : null;
        // A capped form keeps off the bottom edge as it does off the top
        if (side === 'below' && height > room) room -= TOP_MARGIN;
        const keyboard = keyboardTop(areaBottom);
        if (keyboard !== null) {
            // Only for as long as it is up: end above it, moving up no further than that takes
            const start = side ? top : (areaBottom - height) / 2;
            top = Math.min(start, Math.max(areaTop + TOP_MARGIN, keyboard - TOP_MARGIN - Math.min(height, MIN_ROOM)));
            room = Math.min(room ?? Infinity, keyboard - TOP_MARGIN - top);
        }
        const placed = room !== null;
        const frame = box.getBoundingClientRect().height - content.getBoundingClientRect().height;
        capHeight(content, placed ? room - frame : null);
        const rect = box.getBoundingClientRect();
        const naturalLeft = rect.left - current.dx;
        const dy = placed ? top - (rect.top - current.dy) : 0;

        const spare = areaRight - areaLeft - rect.width;
        let dx = 0;
        if (spare >= 0) {
            const left = naturalLeft + (this.host?.savedDx(box) ?? 0);
            dx = Math.max(areaLeft, Math.min(left, areaLeft + spare)) - naturalLeft;
        }

        const transform = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
        if (box.style.transform !== transform) box.style.transform = transform;
    }

    /**
     * Place a modal now, if it is an order form with a book behind it.
     * @param {HTMLElement} box - Modal_modal
     * @returns {boolean} True when this module owns the box's position
     */
    place(box) {
        const form = box.querySelector(FORM_SELECTOR);
        const state = form ? this.adopt(form) : null;
        if (!state) return false;
        this.apply(box, state);
        return Boolean(state.held);
    }

    /**
     * The player has taken hold of a modal's drag bar.
     * @param {HTMLElement} box - Modal_modal
     */
    startDrag(box) {
        const state = this.forms.get(box);
        if (state) state.dragging = true;
    }

    /**
     * The player has let go. A form they moved stays where they left it until it closes.
     * @param {HTMLElement} box - Modal_modal
     * @param {boolean} moved - Whether it was a drag rather than a click
     * @returns {boolean} True when this is a form placed under a book, whose remembered position takes
     *     only the sideways part
     */
    endDrag(box, moved) {
        const state = this.forms.get(box);
        if (!state) return false;
        state.dragging = false;
        if (moved) state.userMoved = true;
        else this.schedule();
        return Boolean(state.held);
    }

    /**
     * Back to the automatic place (double-click on the drag bar).
     * @param {HTMLElement} box - Modal_modal
     */
    reset(box) {
        const state = this.forms.get(box);
        if (!state) return;
        state.userMoved = false;
        state.held = null;
        this.apply(box, state);
    }

    /**
     * Draggable Modals has been switched on or off.
     * @param {{savedDx: function(HTMLElement): number, restore: function(HTMLElement): void}|null} host
     */
    setHost(host) {
        this.host = host;
        if (!host) {
            // Its drag bars are gone, so a place the player chose with one goes too
            for (const state of this.forms.values()) {
                state.userMoved = false;
                state.dragging = false;
            }
        }
        this.schedule();
    }

    releaseClosed() {
        for (const [box, state] of this.forms) {
            if (box.isConnected) continue;
            this.release(box, state);
            this.forms.delete(box);
        }
    }

    release(box, state) {
        state.panel.removeEventListener('scroll', this.onResize, true);
        state.sizes?.disconnect();
        state.stopWatching?.();
        state.timers.forEach(clearTimeout);
        for (const type of TOUCH_EVENTS) box.removeEventListener(type, this.onTouch, true);
        capHeight(state.content, null);
        if (state.pinned) styleButtonRow(state.pinned, null);
        state.pinned = null;
    }

    disable() {
        this.unregisterObserver?.();
        this.unregisterObserver = null;
        window.removeEventListener('resize', this.onResize);
        window.visualViewport?.removeEventListener('resize', this.onResize);
        if (this.frame !== null) cancelAnimationFrame(this.frame);
        this.frame = null;
        this.initialized = false;

        for (const [box, state] of this.forms) {
            this.release(box, state);
            if (!state.held || state.userMoved) continue;
            box.style.transform = '';
            this.host?.restore(box);
        }
        this.forms.clear();
    }
}

const orderFormPlacement = new OrderFormPlacement();

export { orderFormPlacement };

export default {
    name: 'Order Form Placement',
    initialize: () => orderFormPlacement.initialize(),
    cleanup: () => orderFormPlacement.disable(),
};
