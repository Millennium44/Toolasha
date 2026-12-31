/**
 * Price Slip Check
 *
 * Holds the first press of a marketplace form's post button when the price is far from the usual one, and asks in the
 * form. A second press of the same button for the same item, level, price and count goes through untouched.
 *
 * A sell listing is judged on the price in the form. Sell Now and both buys are judged on what they would really get
 * or pay: the standing offers the order takes, each at its own price, and the rest of a listing at the form's price.
 * None asks when a fresh order book shows five other orders at or about that price (`GROUP_ROWS`) that hold enough:
 * that is the market, not a slip. For Buy Now and Sell Now the side being traded into counts as well. No group
 * silences a price at half the usual one or less, or twice it or more. With no usual price known, a fresh book stands
 * in for it.
 *
 * Both lines float over the dialog, outside its layout, so the post button stays under the pointer.
 *
 * The press is caught on the window in the capture phase, ahead of every document listener that would otherwise record
 * a post that never happens. Nothing here presses, fills or changes anything, and anything that goes wrong lets the
 * press through.
 *
 * A walk's press goes through the game's handler and fires no click, so it asks first (`walkPostAllowed`), and is
 * held only for a price the player changed by hand in that form.
 *
 * Which form it is comes from the English title, then the button's class, then the button that opened the form.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { getProductionCostDetailed } from '../../utils/enhancement-pricing.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import {
    BEFORE_WALK_POST,
    findBuyConfirmButton,
    isButtonDisabled,
    modalEnhancementLevel,
} from '../../utils/market-modal.js';
import { GROUP_ROWS, sentBandFor, usualWorth } from '../../utils/market-values.js';
import { isPlayerPriceEdit, modalItemHrid, shownFormPrice } from '../../utils/marketplace-autofill.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { GAME } from '../../utils/selectors.js';
import { tradableRangeFrom } from '../../utils/tradable-range.js';
import { walkAsks } from './instant-order-gap.js';
import { priceSlipHooks } from './price-slip-hooks.js';

const SETTING = 'market_priceSlipCheck';
const PERCENT_SETTING = 'market_priceSlipPercent';
const QUESTION_CLASS = 'mwi-price-slip-question';
const NOTE_CLASS = 'mwi-price-slip-note';
const MODAL = '[class*="Modal_modalContainer"]';
const POST_ROW = '[class*="MarketplacePanel_postButtonContainer"]';
const PRICE_ROW = 'div[class*="MarketplacePanel_priceInputs"]';
const QUANTITY_ROW = 'div[class*="MarketplacePanel_quantityInputs"]';
/** A second press sooner than this is a double click, made before the question could be read */
const ARM_MS = 600;
/** A question answered later than this is asked again */
const CONFIRM_MS = 15_000;
/** How long after its opening button was pressed a form is still taken to be that button's */
const OPENER_MS = 3000;
const REDRAW_MS = 500;
const MAX_BOOK_AGE_MS = 5 * 60_000;
/** The most rows the game sends per side; with fewer, the ones seen are all there are */
const BOOK_ROWS = 20;
/** Pixels between a floating line and what it sits beside */
const LINE_GAP = 4;
const SELL_LABELS = ['post sell order', 'post sell listing', 'sell now'];

const money = (value) => formatWithSeparator(Math.round(value));

/**
 * Where a floating line's top goes, in the viewport: under the dialog, else above it, else inside the dialog above
 * the rows it must not cover, else at the top of the view.
 * @param {Object} rects
 * @param {{top: number, bottom: number}} rects.box - The dialog
 * @param {{top: number}} rects.keep - From here down to the post button stays clear
 * @param {{top: number, bottom: number}} rects.view - What can be seen
 * @param {number} rects.height - The line's height
 * @returns {number}
 */
export function linePlacement({ box, keep, view, height }) {
    const below = box.bottom + LINE_GAP;
    if (below + height <= view.bottom) return below;
    const above = box.top - LINE_GAP - height;
    if (above >= view.top) return above;
    const inside = Math.max(box.top, view.top) + LINE_GAP;
    return inside + height <= keep.top ? inside : view.top;
}

/** Put a line, a child of the modal container, where `linePlacement` says, as wide as the dialog */
function placeLine(modal, line) {
    const content = modal.querySelector('[class*="Modal_modalContent"]');
    const box = (content?.parentElement || modal).getBoundingClientRect();
    const origin = modal.getBoundingClientRect();
    const seen = window.visualViewport;
    const view = {
        left: seen?.offsetLeft || 0,
        top: seen?.offsetTop || 0,
        right: (seen?.offsetLeft || 0) + (seen?.width || window.innerWidth),
        bottom: (seen?.offsetTop || 0) + (seen?.height || window.innerHeight),
    };
    // A dialog area smaller than the screen is all the room there is
    if (origin.height > 0) {
        view.top = Math.max(view.top, origin.top);
        view.bottom = Math.min(view.bottom, origin.bottom);
    }
    const width = Math.max(0, Math.min(box.width || view.right - view.left, view.right - view.left - 2 * LINE_GAP));
    const left = Math.max(view.left + LINE_GAP, Math.min(box.left, view.right - LINE_GAP - width));
    line.style.width = `${width}px`;
    line.style.left = `${left - origin.left}px`;
    const rows = Array.from(modal.querySelectorAll(`${PRICE_ROW}, ${QUANTITY_ROW}`));
    const keep = { top: Math.min(box.bottom, ...rows.map((row) => row.getBoundingClientRect().top)) };
    const height = line.getBoundingClientRect().height;
    line.style.top = `${linePlacement({ box, keep, view, height }) - origin.top}px`;
}

/**
 * The verdict on one order.
 * @param {Object} order
 * @param {'buy'|'sell'} order.side
 * @param {boolean} order.instant - Buy Now or Sell Now, which drop the units nothing takes
 * @param {number} order.price - The form's price
 * @param {number} order.quantity
 * @param {number|null} order.usual - What the item usually goes for, null when nothing is known
 * @param {number|null} order.cost - What it costs to make, only where every material is priced
 * @param {{asks?: Array, bids?: Array}|null} order.book - A fresh book at the item's level, or null
 * @param {Set<number>} order.ownIds - The player's own listing ids
 * @param {number} order.tolerance - 0.2 for 20%
 * @param {{min: number, max: number}|null} [order.band] - The item's current price range, null when unknown
 * @returns {{question: string|null, note: string|null}}
 */
export function judgeOrder({ side, instant, price, quantity, usual, cost, book, ownIds, tolerance, band }) {
    const sell = side === 'sell';
    // Best first: the lowest asks, the highest bids
    const best = (rows) =>
        (rows || []).filter((row) => row?.price > 0).sort((a, b) => (sell ? a.price - b.price : b.price - a.price));
    const rows = best(sell ? book?.asks : book?.bids);
    const others = rows.filter((row) => !ownIds?.has(row.listingId));
    // A group holds the order's units, or for a larger order more than one unit a row: single units are cheap bait
    const holds = (grouped) => {
        const units = grouped.reduce((sum, row) => sum + (row.quantity || 0), 0);
        return grouped.length >= GROUP_ROWS && (units >= quantity || units > grouped.length);
    };
    const group = holds(others.slice(0, GROUP_ROWS)) ? others[GROUP_ROWS - 1].price : null;
    const over = (by, of) => by > of * tolerance + of * 1e-9;
    // With no usual price, the middle of the nearest orders stands in: one stray order never does so by itself
    const nearest = usual > 0 ? [] : others.slice(0, GROUP_ROWS);
    const reference = usual > 0 ? usual : (nearest[Math.floor(nearest.length / 2)]?.price ?? null);
    // Buy Now and Sell Now trade into the other side: five orders there near the price are the going price of it
    const traded = instant ? (sell ? book?.bids : book?.asks) || [] : [];
    const farOff = (judged) => {
        if (!(reference > 0)) return false;
        const extreme = sell ? judged <= reference / 2 : judged >= reference * 2;
        // A single other order says little, so only a very large gap from it is asked about
        if (nearest.length === 1) return extreme;
        if (!over(sell ? reference - judged : judged - reference, reference)) return false;
        if (extreme) return true;
        if (group && !over(sell ? group - judged : judged - group, group)) return false;
        const going = traded.filter(
            (row) => row?.price > 0 && !ownIds?.has(row.listingId) && !over(Math.abs(row.price - judged), judged)
        );
        return !holds(going);
    };

    // A listing outside the price range is listed at its edge and moves toward the price over time
    const outside = !instant && band?.max > 0 && (sell ? price < band.min : price > band.max);
    const upTo = outside ? 'up to ' : '';

    if (sell) {
        // Buy offers at or above the form's price are paid at their own prices, the rest at the form's
        const taken = takenFromBids(book?.bids, price, quantity);
        const cutOff =
            taken.units < quantity &&
            (book?.bids?.length || 0) >= BOOK_ROWS &&
            book.bids.every((row) => row.price >= price);
        // Sell Now drops the units nothing takes, unless more may stand past the rows the game sent
        const units = instant && taken.units && !cutOff ? taken.units : quantity;
        const each = (taken.total + (units - taken.units) * price) / units;
        const judged = instant && !cutOff && taken.units ? each : price;
        if (farOff(judged)) {
            const lost =
                each < reference
                    ? `you get ${upTo}${money((reference - each) * units)} less in all`
                    : `buy offers pay ${money(each)} each right now`;
            const against = usual > 0 ? `the usual ${money(usual)}` : `what other sellers ask (${money(reference)})`;
            const what = judged === price ? `${money(price)} is` : `Sell Now pays ${money(judged)} each,`;
            return {
                question: `${what} ${Math.round((1 - judged / reference) * 100)}% under ${against}: ${lost}.`,
                note: null,
            };
        }
        if (cost > 0 && judged < cost) {
            const lowest = others[0]?.price;
            // Under cost at the going price is an ordinary undercut; far under every other offer is not
            if (book && (!lowest || over(lowest - judged, lowest))) {
                return {
                    question:
                        `${money(judged)} is under the ${money(cost)} it costs to make: ` +
                        `${upTo}${money((cost - judged) * units)} under cost in all.`,
                    note: null,
                };
            }
            return { question: null, note: `Under the ${money(cost)} it costs to make.` };
        }
        return { question: null, note: null };
    }

    let pay = price;
    let units = quantity;
    if (book) {
        const walk = walkAsks(book.asks, price, quantity);
        const mayFillBeyond = !walk.askAbove && (book.asks?.length || 0) >= BOOK_ROWS;
        const rest = instant && !mayFillBeyond ? 0 : walk.rest;
        if (walk.filled + rest > 0) {
            units = walk.filled + rest;
            pay = (walk.cost + rest * price) / units;
        }
    }
    if (farOff(pay)) {
        const against = usual > 0 ? `the usual ${money(usual)}` : `what other buyers offer (${money(reference)})`;
        const ratio = pay / reference;
        const gap =
            ratio >= 4
                ? `${formatWithSeparator(Number(ratio.toFixed(ratio < 10 ? 1 : 0)))} times`
                : `${Math.round((ratio - 1) * 100)}% over`;
        return {
            question:
                `You would pay ${money(pay)} each, ${gap} ${against}: ` +
                `${upTo}${money((pay - reference) * units)} more in all.`,
            note: null,
        };
    }
    return { question: null, note: null };
}

/** What the buy offers at or above a price pay for up to `quantity` units */
function takenFromBids(bids, price, quantity) {
    let units = 0;
    let total = 0;
    for (const row of [...(bids || [])].sort((a, b) => b.price - a.price)) {
        if (!(row.price >= price) || units >= quantity) break;
        const take = Math.min(row.quantity || 0, quantity - units);
        units += take;
        total += take * row.price;
    }
    return { units, total };
}

/** The post button of a marketplace form, found by class; its English labels only where the class is missing */
function postButton(modal) {
    const inRow = Array.from(modal.querySelectorAll(`${POST_ROW} button`)).find(
        (button) => !String(button.className || '').includes('mwi-')
    );
    if (inRow) return inRow;
    return (
        findBuyConfirmButton(modal) ||
        Array.from(modal.querySelectorAll('button')).find((button) =>
            SELL_LABELS.includes(button.textContent.trim().toLowerCase())
        ) ||
        null
    );
}

/** What kind of order a form posts, or null when that cannot be told */
function formKind(modal, button, opener) {
    const title = modal.querySelector('div[class*="MarketplacePanel_header"]')?.textContent || '';
    if (title.includes('Sell Now')) return { side: 'sell', instant: true };
    if (title.includes('Sell Listing')) return { side: 'sell', instant: false };
    if (title.includes('Buy Now')) return { side: 'buy', instant: true };
    if (title.includes('Buy Listing')) return { side: 'buy', instant: false };
    // A translated client. A modal with no marketplace form in it is not ours
    if (!modal.querySelector(PRICE_ROW) || !modal.querySelector(POST_ROW)) return null;
    const cls = String(button.className || '');
    if (cls.includes('Button_sell')) return { side: 'sell', instant: Boolean(opener?.instant) };
    if (cls.includes('Button_buy')) return { side: 'buy', instant: Boolean(opener?.instant) };
    return opener ? { side: opener.side, instant: opener.instant } : null;
}

/** The level the form is set to: its one input that is neither price nor count, else the level field or the page */
function formLevel(modal) {
    const others = Array.from(modal.querySelectorAll('input')).filter(
        (input) => !input.closest(PRICE_ROW) && !input.closest(QUANTITY_ROW)
    );
    if (others.length === 1) return parseInt(String(others[0].value).replace(/[^0-9]/g, ''), 10) || 0;
    const level = modalEnhancementLevel(modal);
    if (level !== null) return level;
    const badge = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM)?.querySelector('[class*="Item_enhancement"]');
    return parseInt(badge?.textContent.match(/\+(\d+)/)?.[1] ?? '0', 10);
}

/** The form's price, or NaN where it cannot be read: a CJK abbreviation must never read as a small number */
function formPrice(modal) {
    const row = modal.querySelector(PRICE_ROW);
    if (!row) return NaN;
    const input = row.querySelector('input');
    const display = input
        ? input.value
        : (row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.textContent ?? '');
    if (/\p{L}/u.test(display.replace(/[kmbt]/gi, ''))) return NaN;
    return shownFormPrice(modal);
}

/** The order book the game last sent, when it is this item's and recent */
function freshBook(itemHrid, level) {
    const books = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
    const at = dataManager.getLastOrderBooksAt?.();
    if (books?.itemHrid !== itemHrid || !(at > 0) || Date.now() - at > MAX_BOOK_AGE_MS) return null;
    return books.orderBooks?.[level] ?? null;
}

/** What it costs to make one, or null unless every material has a price. Unenhanced only */
function costToMake(itemHrid, level) {
    if (level !== 0) return null;
    const made = getProductionCostDetailed(itemHrid, 'ask', 'profit');
    return made && !made.partial && !made.volatile && made.cost > 0 ? made.cost : null;
}

class PriceSlipCheck {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this._reset();
    }

    _reset() {
        // modal -> {key, at}: the question waiting for its second press
        this.asked = new WeakMap();
        this.openers = new WeakMap();
        this.lastOpener = null;
        // Forms whose price the player changed by hand
        this.edited = new WeakSet();
        this.watched = new Map();
    }

    initialize() {
        if (this.isInitialized || !config.getSetting(SETTING)) return;
        this.isInitialized = true;

        const onEdit = (event) => {
            const modal = event.target?.closest?.(MODAL);
            if (!modal) return;
            // The game's best price button sets the price too; only the player's own press is trusted
            const bestPrice =
                event.type === 'click' &&
                event.isTrusted &&
                event.target.closest('[class*="MarketplacePanel_bestPrice"]');
            if (bestPrice || isPlayerPriceEdit(event, modal)) this.edited.add(modal);
        };
        // A held Enter clicks again on every repeat: while a question waits, only a new key press answers it
        const onRepeat = (event) => {
            if (!event.repeat || event.key !== 'Enter') return;
            const button = event.target?.closest?.('button');
            const modal = button?.closest(MODAL);
            if (modal && this.asked.has(modal) && button === postButton(modal)) event.preventDefault();
        };
        const onWalkPost = (event) => {
            const modal = event.target?.closest?.(MODAL);
            // A walk's own price is one the player was shown; only theirs is asked about
            if (modal && this.edited.has(modal) && this.hold(modal)) event.preventDefault();
        };
        for (const [type, listener] of [
            ['input', onEdit],
            ['keydown', onEdit],
            ['keydown', onRepeat],
            ['click', onEdit],
            ['click', (event) => this._onClick(event)],
            [BEFORE_WALK_POST, onWalkPost],
        ]) {
            window.addEventListener(type, listener, true);
            this.cleanupRegistry.registerCleanup(() => window.removeEventListener(type, listener, true));
        }

        const unregister = domObserver.onClass('price-slip-check', 'Modal_modalContainer', (modal) =>
            this._watch(modal)
        );
        this.cleanupRegistry.registerCleanup(unregister);

        priceSlipHooks.hold = (modal) => this.hold(modal);
        this.cleanupRegistry.registerCleanup(() => (priceSlipHooks.hold = null));
    }

    _onClick(event) {
        const button = event.target?.closest?.('button');
        if (!button) return;
        const modal = button.closest(MODAL);
        if (!modal) {
            const cls = String(button.className || '');
            const side = (cls.includes('Button_sell') && 'sell') || (cls.includes('Button_buy') && 'buy');
            // A button in an order book's row sells or buys now; the one above the book opens a listing form
            if (side) this.lastOpener = { side, instant: Boolean(button.closest('table')), at: Date.now() };
            return;
        }
        if (button !== postButton(modal) || isButtonDisabled(button)) return;
        if (this.hold(modal)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }

    _openerOf(modal) {
        if (!this.openers.has(modal)) {
            const last = this.lastOpener;
            this.openers.set(modal, last && Date.now() - last.at <= OPENER_MS ? last : null);
        }
        return this.openers.get(modal);
    }

    /**
     * Read a form and judge it.
     * @param {Element} modal
     * @returns {{key: string, question: string|null, note: string|null}|null} Null when there is nothing to judge
     */
    assess(modal) {
        const button = postButton(modal);
        const kind = button && formKind(modal, button, this._openerOf(modal));
        if (!kind) return null;
        const itemHrid = modalItemHrid(modal);
        const price = formPrice(modal);
        if (!itemHrid || !(price > 0)) return null;
        const level = formLevel(modal);
        const typed = parseItemCount(modal.querySelector(`${QUANTITY_ROW} input`)?.value, 0);
        const quantity = typed > 0 ? typed : 1;
        const key = [dataManager.getCurrentCharacterId?.(), itemHrid, level, kind.side, price, quantity].join('|');
        if (priceSlipHooks.agrees?.(modal, price)) return { key, question: null, note: null };
        const percent = Number(config.getSettingValue(PERCENT_SETTING, 20));
        const verdict = judgeOrder({
            ...kind,
            price,
            quantity,
            usual: usualWorth(itemHrid, level, kind.side),
            cost: kind.side === 'sell' ? costToMake(itemHrid, level) : null,
            book: freshBook(itemHrid, level),
            ownIds: new Set((dataManager.getMarketListings?.() || []).map((listing) => listing.id)),
            tolerance: (percent > 0 ? percent : 20) / 100,
            band: tradableRangeFrom(modal.textContent) || sentBandFor(itemHrid, level),
        });
        return { key, ...verdict };
    }

    /**
     * Whether a press of this form's post button is to be held. Holding draws the question.
     * @param {Element} modal
     * @returns {string|null} The question, or null to let the press through
     */
    hold(modal) {
        if (!this.isInitialized || !modal) return null;
        try {
            const verdict = this.assess(modal);
            const waiting = this.asked.get(modal);
            const age = waiting && waiting.key === verdict?.key ? Date.now() - waiting.at : null;
            if (!verdict?.question || (age !== null && age >= ARM_MS && age <= CONFIRM_MS)) {
                this.asked.delete(modal);
                modal.querySelector(`.${QUESTION_CLASS}`)?.remove();
                return null;
            }
            // A press that comes too soon starts the wait again, so no run of them answers it
            this.asked.set(modal, { key: verdict.key, at: Date.now() });
            const text = `⚠ ${verdict.question} Press the button again to go ahead.`;
            this._watch(modal);
            this._line(modal, QUESTION_CLASS, text, config.COLOR_WARNING);
            return text;
        } catch (error) {
            console.error('[PriceSlipCheck] Check failed, so the press goes through:', error);
            return null;
        }
    }

    /** Draw or update one floating line. It is outside the dialog's layout, so nothing in the form moves */
    _line(modal, className, text, color) {
        let line = modal.querySelector(`.${className}`);
        if (!line) {
            line = document.createElement('div');
            line.className = className;
            line.style.cssText = `position: absolute; z-index: 10; margin: 0; padding: 4px 8px; text-align: center; font-size: 13px; color: ${color}; font-weight: ${className === QUESTION_CLASS ? 'bold' : 'normal'}; background: var(--color-midnight-900, #131419); border: 1px solid ${color}; border-radius: 4px; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;`;
            // A press on the line is not a press on the backdrop, which would close the form
            for (const type of ['pointerdown', 'mousedown', 'click']) {
                line.addEventListener(type, (event) => event.stopPropagation());
            }
            modal.appendChild(line);
        }
        if (line.textContent !== text) line.textContent = text;
        placeLine(modal, line);
        return line;
    }

    /** Keep an open form's quiet line current, and take down a question its figures no longer fit */
    _watch(modal) {
        if (this.watched.has(modal)) return;
        this._openerOf(modal);
        const timer = setInterval(() => this._redraw(modal), REDRAW_MS);
        this.watched.set(modal, timer);
        this.cleanupRegistry.registerInterval(timer);
    }

    _redraw(modal) {
        if (!modal.isConnected) {
            clearInterval(this.watched.get(modal));
            this.watched.delete(modal);
            return;
        }
        try {
            const verdict = this.assess(modal);
            const waiting = this.asked.get(modal);
            if (!waiting || waiting.key !== verdict?.key || Date.now() - waiting.at > CONFIRM_MS) {
                // The answer goes with the question, so going back to the old figures asks again
                this.asked.delete(modal);
                modal.querySelector(`.${QUESTION_CLASS}`)?.remove();
            }
            const question = modal.querySelector(`.${QUESTION_CLASS}`);
            // The dialog can be dragged, scrolled or placed again under a waiting question
            if (question) placeLine(modal, question);
            if (verdict?.note) this._line(modal, NOTE_CLASS, verdict.note, config.COLOR_INFO);
            else modal.querySelector(`.${NOTE_CLASS}`)?.remove();
        } catch (error) {
            console.error('[PriceSlipCheck] Redraw failed:', error);
        }
    }

    disable() {
        this.cleanupRegistry.cleanupAll();
        document.querySelectorAll(`.${QUESTION_CLASS}, .${NOTE_CLASS}`).forEach((line) => line.remove());
        this._reset();
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const priceSlipCheck = new PriceSlipCheck();

export default priceSlipCheck;
