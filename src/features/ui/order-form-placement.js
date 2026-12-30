/**
 * Order Form Placement
 * Opens the marketplace order forms (both listing forms, Buy Now, Sell Now) just under the first row of the
 * order book behind them, so the best prices stay readable, and holds that top edge while the form is open.
 * A form that does not fit there opens above the row, or is capped and scrolls (see placeOrderForm).
 *
 * DOM structure (read from the game's bundle and stylesheet, the same in the full page and its popup):
 *   MarketplacePanel_marketListings
 *     MarketplacePanel_orderBook > MarketplacePanel_orderBooksContainer
 *       MarketplacePanel_orderBookTableContainer (asks) and (bids) > table > thead, tbody > tr
 *     Modal_modalContainer           position:fixed, the whole viewport
 *       Modal_modal                  centered by the game; the transform goes here (grid, max-height 96%)
 *         Modal_modalContent         the game's own scroller (overflow auto); the height cap goes here
 *           MarketplacePanel_modalContent
 *
 * The game centers the form, so its top depends on its own height and the window's. The side and the top are
 * chosen once, when the form opens; the offset is worked out from them on every change. Forms are found by the
 * game's component classes, never by their (translated) title.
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
/** A form left where the game puts it */
const GAME_PLACE = { side: null };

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
            // Pressed or typed in: a row that moves afterwards is no longer followed
            touched: false,
            userMoved: false,
            dragging: false,
            sizes: null,
            stopWatching: null,
            timers: RECHECK_MS.map((ms) => setTimeout(() => this.schedule(), ms)),
        };
        this.forms.set(box, state);
        box.addEventListener('pointerdown', this.onTouch, true);
        box.addEventListener('keydown', this.onTouch, true);

        if (typeof ResizeObserver !== 'undefined') {
            state.sizes = new ResizeObserver(() => this.schedule());
            state.sizes.observe(box);
            state.sizes.observe(panel);
        }
        // The book arriving or being redrawn. Changes inside the form itself are the size observer's.
        state.stopWatching = createMutationWatcher(
            panel,
            (mutations) => {
                if (mutations.some((mutation) => !container.contains(mutation.target))) this.schedule();
            },
            { childList: true, subtree: true },
            'OrderFormPlacement'
        );
        this.schedule();
        return state;
    }

    /** Read and place once, in the next frame, however many changes asked for it */
    schedule() {
        if (!this.initialized || this.frame !== null) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = null;
            this.releaseClosed();
            for (const [box, state] of this.forms) this.apply(box, state);
        });
    }

    /**
     * Put one form where it belongs.
     * @param {HTMLElement} box - Modal_modal
     * @param {Object} state - Its state
     */
    apply(box, state) {
        if (!box.isConnected || state.dragging || state.userMoved) return;

        const found = state.row && typingOnTouch(box) ? null : firstBookRow(state.panel);
        // No book has ever been behind this form: it is not ours to move
        if (!found && !state.row) return;
        const row = found || state.row;
        const shift = found && state.row && !state.touched ? found.bottom - state.row.bottom : 0;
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
        if (state.held && (resized || shift)) {
            const { side } = state.held;
            if (side === 'below') state.held = { side, top: state.held.top + shift };
            // A resized window chooses again for a form not yet touched, or one that no longer has room
            const cramped = side && roomFor(side, state.held.top, row, areaBottom) < Math.min(height, MIN_ROOM);
            if (cramped || (resized && !state.touched) || !side) state.held = null;
        }
        state.held ??= placeOrderForm({ areaTop, areaBottom, height, row });

        const { side, top } = state.held;
        const frame = box.getBoundingClientRect().height - content.getBoundingClientRect().height;
        capHeight(content, side ? roomFor(side, top, row, areaBottom) - frame : null);
        const rect = box.getBoundingClientRect();
        const naturalLeft = rect.left - current.dx;
        const dy = side ? top - (rect.top - current.dy) : 0;

        const room = areaRight - areaLeft - rect.width;
        let dx = 0;
        if (room >= 0) {
            const left = naturalLeft + (this.host?.savedDx(box) ?? 0);
            dx = Math.max(areaLeft, Math.min(left, areaLeft + room)) - naturalLeft;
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
        state.sizes?.disconnect();
        state.stopWatching?.();
        state.timers.forEach(clearTimeout);
        box.removeEventListener('pointerdown', this.onTouch, true);
        box.removeEventListener('keydown', this.onTouch, true);
        capHeight(state.content, null);
    }

    disable() {
        this.unregisterObserver?.();
        this.unregisterObserver = null;
        window.removeEventListener('resize', this.onResize);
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
