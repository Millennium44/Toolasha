/**
 * Instant Order Gap
 *
 * A Buy Now / Sell Now order fills at the other side's best price, so when the best sell offer and the best
 * buy offer are two or more price steps apart, a listing would have done noticeably better. This adds one
 * line to those dialogs saying how many steps apart the two are and what the gap costs, and stays silent when
 * the two are adjacent (one step, or crossed).
 *
 * Nothing here clicks, fills or blocks anything: the line is text, and the dialog's own buttons are untouched.
 *
 * The step is the game's own price increment (`priceIncrement` in utils/market-values.js, the game's
 * `binGap`), which grows with the price and is five times wider for an enhanced item, so the same coin
 * amount can be one step on one item and ten on another.
 *
 * The book comes from the order-book messages the game sends when a market item opens (cached per item), not
 * from the dialog, so the line is silent when no book for the dialog's item has been seen. The dialog's item is
 * read from its icon sprite; whether it is a Buy Now or Sell Now dialog is read from its title, so the line is
 * English-title only.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { nextPriceUp } from '../../utils/market-values.js';
import {
    commitPriceInput,
    findQuantityInput,
    modalItemHrid,
    withPriceInput,
} from '../../utils/marketplace-autofill.js';
import { parseGameNumber, parseItemCount } from '../../utils/number-parser.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { MAX_RAISE_FACTOR, tradableRangeFrom } from '../../utils/tradable-range.js';

const SETTING = 'market_instantOrderGap';
const LINE_CLASS = 'mwi-instant-order-gap';
const FILL_CLASS = 'mwi-buy-listing-fill';
const FILL_ALL_CLASS = 'mwi-buy-listing-fill-all';
// Price levels named in the fill line before the rest are folded into "+N more"
const MAX_LEVELS_SHOWN = 4;
// A bad book can put the two prices very far apart; there is no point counting every step
const MAX_STEPS = 999;
const SHOW_DELAY_MS = 150;
// Fewer steps than this is "adjacent" and says nothing
const MIN_STEPS_TO_WARN = 2;
// An order book older than this may no longer be the book the dialog fills against
const MAX_BOOK_AGE_MS = 5 * 60 * 1000;

/**
 * @param {number} low - The lower price
 * @param {number} high - The higher price
 * @param {number} [enhancementLevel=0]
 * @returns {number} How many "+" clicks of the game's price control get from low to high, capped at MAX_STEPS
 */
export function countPriceSteps(low, high, enhancementLevel = 0) {
    let steps = 0;
    let price = low;
    while (price < high && steps < MAX_STEPS) {
        price = nextPriceUp(price, enhancementLevel);
        steps += 1;
    }
    return steps;
}

/**
 * @param {{asks?: Array<{price: number}>, bids?: Array<{price: number}>}|undefined} book - One enhancement
 *     level of an item's order book
 * @param {number} enhancementLevel
 * @returns {{ask: number, bid: number, steps: number}|null} The gap between the best offers; null when either
 *     side is empty or the two cross
 */
export function measureGap(book, enhancementLevel) {
    const ask = book?.asks?.[0]?.price;
    const bid = book?.bids?.[0]?.price;
    if (!(ask > 0) || !(bid > 0) || ask <= bid) return null;
    return { ask, bid, steps: countPriceSteps(bid, ask, enhancementLevel) };
}

/**
 * @param {Object|Array|undefined} orderBooks - A market item's `orderBooks`, an array or a map by level
 * @param {number} level - Enhancement level
 * @returns {Object|undefined} That level's book
 */
function bookAtLevel(orderBooks, level) {
    return Array.isArray(orderBooks) ? orderBooks[level] : orderBooks?.[String(level)];
}

/**
 * The enhancement level the dialog is set to. An unenhanceable item's dialog has no such field: level 0.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number}
 */
function modalEnhancementLevel(modal) {
    for (const input of modal.querySelectorAll('input')) {
        let parent = input.parentElement;
        for (let step = 0; step < 4 && parent; step++, parent = parent.parentElement) {
            const text = parent.textContent || '';
            if (text.includes('Enhancement Level') && !text.includes('Quantity')) {
                return parseInt(String(input.value).replace(/[^0-9-]/g, ''), 10) || 0;
            }
        }
    }
    return 0;
}

/**
 * Which dialog this is, from its title.
 * @param {HTMLElement} modal - Modal container element
 * @returns {'buy'|'sell'|'listing'|null} buy / sell for the instant orders, listing for the New Buy Listing form;
 *     null for anything else (a sell listing, the shop, another modal)
 */
export function instantKind(modal) {
    const title = modal.querySelector('div[class*="MarketplacePanel_header"]')?.textContent || '';
    if (title.includes('Buy Now')) return 'buy';
    if (title.includes('Sell Now')) return 'sell';
    if (title.includes('Buy Listing')) return 'listing';
    return null;
}

/**
 * Walk the sell side of a book the way the game fills a buy order: cheapest ask first, every ask at or below the
 * order's price, each unit paid at the ask's own price (not the order's). Asks at one price are one level.
 * @param {Array<{price: number, quantity: number}>|undefined} asks - One enhancement level's sell offers
 * @param {number} limit - The buy order's price
 * @param {number} quantity - Units wanted
 * @returns {{levels: Array<{price: number, quantity: number}>, filled: number, cost: number, refund: number,
 *     rest: number, askAbove: boolean}} `cost` is what the filled units really cost, `refund` what the game hands
 *     back on the listing (filled units x limit less cost), `rest` the units no visible ask takes, `askAbove`
 *     whether an ask above the limit is visible (so the visible asks at or below it are all of them)
 */
export function walkAsks(asks, limit, quantity) {
    const usable = (Array.isArray(asks) ? asks : [])
        .filter((ask) => ask && ask.price > 0 && ask.quantity > 0)
        .sort((a, b) => a.price - b.price);
    const levels = [];
    let remaining = quantity;
    for (const ask of usable) {
        if (ask.price > limit || remaining <= 0) break;
        const take = Math.min(ask.quantity, remaining);
        const last = levels[levels.length - 1];
        if (last && last.price === ask.price) last.quantity += take;
        else levels.push({ price: ask.price, quantity: take });
        remaining -= take;
    }
    const filled = quantity - remaining;
    const cost = levels.reduce((sum, level) => sum + level.price * level.quantity, 0);
    return {
        levels,
        filled,
        cost,
        refund: filled * limit - cost,
        rest: remaining,
        askAbove: usable.some((ask) => ask.price > limit),
    };
}

/**
 * The price that gets the most of an order filled: the lowest ask level whose running total of units (cheapest
 * first) covers the quantity, or, when no visible level does or it lies above the dialog's tradable-range Max, the
 * Max with whatever fills there. With no Max named there is nothing to fall back to: a book that cannot cover the
 * order within MAX_RAISE_FACTOR of its lowest ask, as far as the auto-raise goes, gets no price.
 * @param {Array<{price: number, quantity: number}>|undefined} asks - Every ask, the player's own included
 * @param {number} quantity - Units wanted
 * @param {number} limit - The price the form is set to
 * @param {number|null} max - The dialog's tradable-range Max, null when it names none
 * @returns {{price: number, filled: number, capped: boolean, visible?: boolean}|null} null when no price above `limit`
 *     fills more, and when `max` is null and no visible level near the lowest ask covers the quantity
 */
export function fillAllTarget(asks, quantity, limit, max) {
    const levels = new Map();
    for (const ask of Array.isArray(asks) ? asks : []) {
        if (!ask || !(ask.price > 0) || !(ask.quantity > 0)) continue;
        levels.set(ask.price, (levels.get(ask.price) || 0) + ask.quantity);
    }
    const prices = [...levels.keys()].sort((a, b) => a - b);
    let running = 0;
    let cover = null;
    for (const price of prices) {
        running += levels.get(price);
        if (running >= quantity) {
            cover = price;
            break;
        }
    }
    const highest = max ?? prices[0] * MAX_RAISE_FACTOR;
    if (cover !== null && cover <= highest) {
        return cover > limit ? { price: cover, filled: quantity, capped: false } : null;
    }
    if (max === null || !(max > limit)) return null;
    const filled = walkAsks(asks, max, quantity).filled;
    if (!(filled > walkAsks(asks, limit, quantity).filled)) return null;
    // No visible level covers it: the book only shows its top rows, so what fills at Max is what is visible
    return { price: max, filled, capped: true, visible: cover === null };
}

/**
 * @param {{price: number, filled: number, capped: boolean}} target
 * @param {number} quantity
 * @returns {string} The button's label
 */
export function fillAllLabel(target, quantity) {
    return target.capped
        ? `Fill ${formatWithSeparator(target.filled)}${target.visible ? ' visible' : ''} at ${formatWithSeparator(target.price)} (max)`
        : `Fill all ${formatWithSeparator(quantity)} at ${formatWithSeparator(target.price)}`;
}

/**
 * A coin amount for the fill line: whole figures under a million, then K/M/B with up to two decimals, trailing zeros dropped.
 * @param {number} value
 * @returns {string}
 */
function coinText(value) {
    if (Math.abs(value) < 1e6) return formatWithSeparator(Math.round(value * 100) / 100);
    const text = formatKMB(value, 2);
    return text.replace(/(\.\d*?)0+(?=[A-Za-z]|$)/, '$1').replace(/\.(?=[A-Za-z]|$)/, '');
}

/**
 * The Buy Now / New Buy Listing fill line: short text on screen, the breakdown in the hover.
 * @param {ReturnType<typeof walkAsks>} walk
 * @param {number} limit - The buy order's price
 * @param {'buy'|'listing'} [kind='listing'] - The form: Buy Now cancels the units that do not fill (measured live),
 *     a buy listing keeps them up as an order
 * @returns {{text: string, title: string}}
 */
export function fillText(walk, limit, kind = 'listing') {
    const cancels = kind === 'buy';
    if (walk.filled <= 0) {
        return { text: cancels ? 'None fill now: the game cancels the order' : 'None fill now', title: '' };
    }
    const avg = coinText(walk.cost / walk.filled);
    let text;
    if (walk.rest > 0 && !walk.askAbove) {
        // Every visible ask is used and the book shows only its top rows: more may fill beyond it, so no held figure
        text = `Fills ${formatWithSeparator(walk.filled)} for ${coinText(walk.cost)} (avg ${avg}) from the visible book`;
        if (walk.refund > 0) text += ` \u00b7 ${coinText(walk.refund)} back`;
        text += ` \u00b7 ${formatWithSeparator(walk.rest)} more may fill beyond it`;
        text += cancels ? '; what does not is canceled' : ' or stay as a buy order';
    } else if (walk.rest > 0) {
        // Units no ask takes: a buy listing keeps them up as an order paid for up front, Buy Now cancels them
        text = `Fills ${formatWithSeparator(walk.filled)} now for ${coinText(walk.cost)} (avg ${avg})`;
        if (walk.refund > 0) text += ` \u00b7 ${coinText(walk.refund)} back`;
        text += cancels
            ? ` \u00b7 ${formatWithSeparator(walk.rest)} not bought: the game cancels them`
            : ` \u00b7 ${formatWithSeparator(walk.rest)} stay as a buy order at ${coinText(limit)} (${coinText(walk.rest * limit)} held)`;
    } else {
        text = `You actually pay ${coinText(walk.cost)} \u00b7 avg ${avg}`;
        if (walk.refund > 0) text += ` \u00b7 ${coinText(walk.refund)} back`;
    }
    const shown = walk.levels
        .slice(0, MAX_LEVELS_SHOWN)
        .map((l) => `${formatWithSeparator(l.quantity)} @ ${coinText(l.price)}`);
    const hidden = walk.levels.length - shown.length;
    if (hidden > 0) shown.push(`+${hidden} more price${hidden === 1 ? '' : 's'}`);
    let title = `${shown.join(', ')}; total ${coinText(walk.cost)}`;
    if (walk.rest > 0 && !walk.askAbove) {
        title += `; ${formatWithSeparator(walk.rest)} more past the visible sell offers`;
        if (cancels) title += '; what does not fill is canceled';
    } else if (walk.rest > 0) {
        title += cancels
            ? `; ${formatWithSeparator(walk.rest)} more not bought: the game cancels them`
            : `; ${formatWithSeparator(walk.rest)} more wait as a buy order at ${coinText(limit)}`;
    }
    return { text, title };
}

/**
 * The price a buy listing form is set to. The game draws it as text (`MarketplacePanel_priceDisplay`, moved by the
 * Min / - / + / Max buttons) and swaps in an input only while it is being typed.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number} 0 when the form shows no price
 */
export function modalPrice(modal) {
    const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
    if (!row) return 0;
    const input = row.querySelector('input');
    if (input) return parseItemCount(input.value, 0);
    const text = row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.textContent;
    // An abbreviated display ("470K", or a CJK unit) would parse as 470: an unknown price, not a small one
    if (/\p{L}/u.test(String(text || ''))) return 0;
    const price = parseGameNumber(text, 0);
    return price > 0 ? price : 0;
}

/**
 * The Max of the dialog's tradable range.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number|null} null when the dialog names no range
 */
function modalMax(modal) {
    return tradableRangeFrom(modal.textContent || '')?.max ?? null;
}

/**
 * The last order-book message the game sent for an item, for a form opened after the book arrived while this module
 * had not cached it (cache pruned, or the module started late).
 * @param {string|null} itemHrid
 * @returns {Object|null} That message's `marketItemOrderBooks`
 */
function lastBookFor(itemHrid) {
    const arrivedAt = dataManager.getLastOrderBooksAt?.();
    // An unknown arrival time counts as too old
    if (!(arrivedAt > 0) || Date.now() - arrivedAt > MAX_BOOK_AGE_MS) return null;
    const books = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
    return books && itemHrid && books.itemHrid === itemHrid ? books : null;
}

/**
 * The text of the warning line.
 * @param {'buy'|'sell'} kind
 * @param {{steps: number, each: number}} gap
 * @param {number} quantity - Quantity typed in the dialog, 0 when empty
 * @returns {string}
 */
export function gapText(kind, gap, quantity) {
    const each = formatWithSeparator(gap.each);
    const head =
        kind === 'sell'
            ? `Sell Now pays ${gap.steps} price steps below the best sell offer (${each} less per item)`
            : `Buy Now costs ${gap.steps} price steps above the best buy offer (${each} more per item)`;
    return quantity > 1
        ? `${head}, ${formatWithSeparator(gap.each * quantity)} for ${formatWithSeparator(quantity)}`
        : head;
}

class InstantOrderGap {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.processedModals = new WeakSet();
        // itemHrid -> { books: the last `marketItemOrderBooks` message for it, receivedAt }
        this.orderBooks = new Map();
        // Dialogs currently carrying (or able to carry) the line, so a new book can refresh them.
        // dialog -> the function that releases its listeners and timer
        this.openModals = new Map();
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(SETTING)) return;

        this.isInitialized = true;

        const onBooks = (data) => {
            const books = data?.marketItemOrderBooks;
            if (!books?.itemHrid) return;
            this.pruneOrderBooks();
            this.orderBooks.set(books.itemHrid, { books, receivedAt: Date.now() });
            this.releaseClosedModals();
            for (const modal of [...this.openModals.keys()]) this.refresh(modal);
        };
        dataManager.on('market_item_order_books_updated', onBooks);
        this.cleanupRegistry.registerCleanup(() => dataManager.off('market_item_order_books_updated', onBooks));

        const unregister = domObserver.onClass('instant-order-gap', 'Modal_modalContainer', (modal) => {
            this.handleModal(modal);
        });
        this.cleanupRegistry.registerCleanup(unregister);
    }

    /**
     * @param {HTMLElement} modal - Modal container element
     */
    handleModal(modal) {
        if (!this.isInitialized || this.processedModals.has(modal)) return;
        if (!instantKind(modal)) return;
        this.processedModals.add(modal);
        this.releaseClosedModals();

        // Typing a quantity or changing the enhancement level moves the figures; the listeners go with the dialog
        const onChange = () => this.refresh(modal);
        const releases = [
            this.cleanupRegistry.registerListener(modal, 'input', onChange, true),
            this.cleanupRegistry.registerListener(modal, 'click', () => setTimeout(onChange, 0), true),
        ];
        // Let the dialog finish rendering before reading its state
        // The price is text the buttons rewrite, which fires no input event
        const priceRow = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
        if (priceRow && typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(onChange);
            observer.observe(priceRow, { characterData: true, childList: true, subtree: true });
            releases.push(this.cleanupRegistry.registerObserver(observer));
        }
        const timer = this.cleanupRegistry.scheduleTimeout(() => this.refresh(modal), SHOW_DELAY_MS);
        releases.push(() => this.cleanupRegistry.cancelTimeout(timer));
        this.openModals.set(modal, () => releases.forEach((release) => release()));
    }

    /**
     * Let go of every dialog that has left the page, so a closed dialog is not held for the session.
     */
    releaseClosedModals() {
        for (const [modal, release] of [...this.openModals]) {
            if (modal.isConnected) continue;
            this.openModals.delete(modal);
            release();
        }
    }

    /**
     * Drop order books too old to be used, so the cache does not grow with every item ever opened.
     */
    pruneOrderBooks() {
        const now = Date.now();
        for (const [itemHrid, cached] of [...this.orderBooks]) {
            if (now - cached.receivedAt > MAX_BOOK_AGE_MS) this.orderBooks.delete(itemHrid);
        }
    }

    /**
     * Draw, update or remove the line for one dialog.
     * @param {HTMLElement} modal - Modal container element
     */
    refresh(modal) {
        if (!this.isInitialized) return;
        if (!modal.isConnected) {
            this.openModals.get(modal)?.();
            this.openModals.delete(modal);
            return;
        }
        const existing = modal.querySelector(`.${LINE_CLASS}`);

        const kind = instantKind(modal);
        const itemHrid = modalItemHrid(modal);
        const level = modalEnhancementLevel(modal);
        const cached = itemHrid ? this.orderBooks.get(itemHrid) : null;
        const books = cached && Date.now() - cached.receivedAt <= MAX_BOOK_AGE_MS ? cached.books : null;
        const fillBooks = books || (kind === 'listing' || kind === 'buy' ? lastBookFor(itemHrid) : null);
        if (kind === 'listing') {
            existing?.remove();
            this.refreshFill(
                modal,
                fillBooks && fillBooks.itemHrid === itemHrid ? bookAtLevel(fillBooks.orderBooks, level) : null,
                kind
            );
            return;
        }
        const gap =
            kind && books && books.itemHrid === itemHrid
                ? measureGap(bookAtLevel(books.orderBooks, level), level)
                : null;

        if (kind === 'buy') {
            this.refreshFill(
                modal,
                fillBooks && fillBooks.itemHrid === itemHrid ? bookAtLevel(fillBooks.orderBooks, level) : null,
                kind,
                gap && gap.steps >= MIN_STEPS_TO_WARN
            );
        }
        if (!gap || gap.steps < MIN_STEPS_TO_WARN) {
            existing?.remove();
            return;
        }

        const quantityInput = findQuantityInput(modal);
        const quantity = parseItemCount(quantityInput?.value, 0);
        const el = existing || document.createElement('div');
        if (!existing) {
            el.className = LINE_CLASS;
            // Zero width with a full-width minimum: the line fills the dialog but adds nothing to the width the
            // dialog sizes itself by, so a long message wraps instead of widening it
            el.style.cssText = `text-align: center; font-size: 13px; margin: 4px 0; color: ${config.COLOR_WARNING}; width: 0; min-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;`;
            const quantityRow = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"]');
            if (quantityRow) quantityRow.insertAdjacentElement('beforebegin', el);
            else modal.appendChild(el);
        }
        // The Buy Now fill line sits right under the step line, whichever of the two was drawn first
        const fillLine = kind === 'buy' ? modal.querySelector(`.${FILL_CLASS}`) : null;
        if (fillLine && fillLine.previousElementSibling !== el) el.insertAdjacentElement('afterend', fillLine);
        // The fill-all button stays right under the fill line
        const fillAll = modal.querySelector(`.${FILL_ALL_CLASS}`);
        if (fillLine && fillAll && fillLine.nextElementSibling !== fillAll)
            fillLine.insertAdjacentElement('afterend', fillAll);
        el.textContent = gapText(kind, { steps: gap.steps, each: gap.ask - gap.bid }, quantity);
    }

    /**
     * Draw, update or remove the fill line of a Buy Now or New Buy Listing form.
     * @param {HTMLElement} modal - Modal container element
     * @param {{asks?: Array<{price: number, quantity: number}>}|null} book - The form item's book at the form's level
     * @param {'listing'|'buy'} kind
     * @param {boolean} [stepLine=false] - Buy Now: the step line is showing, so the fill line goes under it
     */
    refreshFill(modal, book, kind, stepLine = false) {
        const existing = modal.querySelector(`.${FILL_CLASS}`);
        const quantity = parseItemCount(findQuantityInput(modal)?.value, 0);
        const limit = modalPrice(modal);
        if (!book || !(quantity > 0) || !(limit > 0)) {
            existing?.remove();
            modal.querySelector(`.${FILL_ALL_CLASS}`)?.remove();
            return;
        }
        // Every ask counts, the player's own included: the game fills a buy order against the player's own resting asks
        const asks = book.asks;
        const el = existing || document.createElement('div');
        if (!existing) {
            el.className = FILL_CLASS;
            el.style.cssText = `text-align: center; font-size: 13px; margin: 4px 0; color: ${config.COLOR_INFO}; width: 0; min-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;`;
            // Next to the game's own "You Pay" line when it is there, else under the quantity
            const youPay = Array.from(modal.querySelectorAll('div, span')).find(
                (node) => !node.querySelector('div, span') && /^\s*You Pay/.test(node.textContent || '')
            );
            const quantityRow = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"]');
            const anchor = (stepLine && modal.querySelector(`.${LINE_CLASS}`)) || youPay || quantityRow;
            if (anchor) anchor.insertAdjacentElement('afterend', el);
            else modal.appendChild(el);
        }
        const walk = walkAsks(asks, limit, quantity);
        const { text, title } = fillText(walk, limit, kind);
        el.textContent = text;
        el.title = title;
        const target = walk.rest > 0 ? fillAllTarget(asks, quantity, limit, modalMax(modal)) : null;
        this.refreshFillAll(modal, el, target, quantity);
    }

    /**
     * Draw, update or remove the button under the fill line that sets the price at which the order fills.
     * @param {HTMLElement} modal - Modal container element
     * @param {HTMLElement} fillLine - The fill line it sits under
     * @param {ReturnType<typeof fillAllTarget>} target - null removes the button
     * @param {number} quantity
     */
    refreshFillAll(modal, fillLine, target, quantity) {
        const existing = modal.querySelector(`.${FILL_ALL_CLASS}`);
        if (!target || isIronCowCharacter()) {
            existing?.remove();
            return;
        }
        const button = existing || document.createElement('button');
        if (!existing) {
            button.type = 'button';
            button.className = FILL_ALL_CLASS;
            button.style.cssText = `display: block; margin: 4px auto; padding: 3px 10px; font-size: 13px; cursor: pointer; color: ${config.COLOR_INFO}; background: transparent; border: 1px solid ${config.COLOR_INFO}; border-radius: 4px;`;
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.pressFillAll(modal, Number(button.dataset.price));
            });
        }
        if (fillLine.nextElementSibling !== button) fillLine.insertAdjacentElement('afterend', button);
        button.dataset.price = String(target.price);
        const label = fillAllLabel(target, quantity);
        if (button.textContent !== label) button.textContent = label;
    }

    /**
     * Set the form's price to the button's price, the way the game's own price control does: wake the price
     * control, write its input through React. Never presses Buy or Post.
     * @param {HTMLElement} modal - Modal container element
     * @param {number} price
     */
    pressFillAll(modal, price) {
        if (!(price > 0)) return;
        const quantityInput = findQuantityInput(modal);
        const quantity = quantityInput?.value;
        withPriceInput(modal, (input) => {
            if (!modal.isConnected) return;
            // The exact live price, read after waking the control: never write a price that is not a raise
            const live = parseItemCount(input.value, NaN);
            if (!Number.isFinite(live) || !(price > live)) return;
            setReactInputValue(input, String(price), { focus: false, dispatchChange: true });
            // The game takes the price (and redraws You Pay) on Enter or blur, not on the typed draft
            commitPriceInput(input);
            // A price change can make the game re-derive the quantity; put back what was asked for
            const after = findQuantityInput(modal);
            if (after && quantity !== undefined && after.value !== quantity) {
                setReactInputValue(after, quantity, { focus: false });
            }
            this.refresh(modal);
        });
    }

    disable() {
        document.querySelectorAll(`.${LINE_CLASS}, .${FILL_CLASS}, .${FILL_ALL_CLASS}`).forEach((el) => el.remove());
        this.cleanupRegistry.cleanupAll();
        this.processedModals = new WeakSet();
        this.openModals = new Map();
        this.orderBooks = new Map();
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const instantOrderGap = new InstantOrderGap();

export default instantOrderGap;
