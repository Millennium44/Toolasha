/**
 * The price, maximum price and order type a bill line may carry, and the filling of the buy form for one.
 *
 * The rule that everything here serves: a form is never filled with more units than are still needed, or at a
 * price over the line's maximum (over its price, when it names no maximum). When that cannot be told, nothing is
 * filled and the form says why. The limits bind only what is written here: the player may type anything and post
 * it, and a form they have edited is not written to again. Nothing here presses a button that spends.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { getItemPrices } from '../../utils/market-data.js';
import {
    commitPriceInput,
    findQuantityInput,
    isPlayerPriceEdit,
    modalItemHrid,
    shownFormPrice,
    withPriceInput,
} from '../../utils/marketplace-autofill.js';
import { modalEnhancementLevel } from '../../utils/market-modal.js';
import { nextPriceDown, nextPriceUp, ordersAreOwn } from '../../utils/market-values.js';
import { bestPrice, priceCoveringQuantity } from '../../utils/order-book.js';
import { setReactInputValue } from '../../utils/react-input.js';

/** The line fields this module understands, published so another script can tell whether they are */
export const BILL_LINE_FIELDS = Object.freeze(['price', 'maxPrice', 'form']);

const NOTE_CLASS = 'mwi-bill-line-note';
/** Milliseconds for the game to take a committed price before it is read back */
const SETTLE_MS = 150;
/** Milliseconds after which a price control that never woke is given up on */
const WAKE_GIVE_UP_MS = 400;

/** Forms already dealt with, and forms the player has typed in. Neither is written to again */
const handled = new WeakSet();
const edited = new WeakSet();

/** Two figures side by side, in full when their short forms would read the same */
function pair(first, second) {
    const short = [formatKMB(first), formatKMB(second)];
    return short[0] === short[1] ? [formatWithSeparator(first), formatWithSeparator(second)] : short;
}

const isPrice = (value) => value === undefined || (typeof value === 'number' && Number.isFinite(value) && value > 0);

/**
 * What one bill line asks of its buy form.
 * @param {Object} line - A line given to the bill
 * @returns {{price: number|undefined, maxPrice: number|undefined, form: string|undefined, bad: string|null,
 *   claimsPrice: boolean}|null} Null for a line with none of the fields. `bad` says why a malformed line fills
 *   nothing; `claimsPrice` is whether the form's price is this line's to set or leave
 */
export function readLineTerms(line) {
    if (BILL_LINE_FIELDS.every((field) => line?.[field] === undefined)) return null;
    const { price, maxPrice, form } = line;
    const formKnown = form === undefined || form === 'order' || form === 'instant';
    let bad = null;
    if (!formKnown || !isPrice(price) || !isPrice(maxPrice)) {
        bad = 'This line has a price or order type that cannot be read, so nothing was filled';
    } else if (price !== undefined && maxPrice !== undefined && price > maxPrice) {
        const [asked, most] = pair(price, maxPrice);
        bad = `This line's price of ${asked} is over its ${most} maximum, so nothing was filled`;
    }
    return {
        price: bad ? undefined : price,
        maxPrice: bad ? undefined : maxPrice,
        form: formKnown ? form : undefined,
        bad,
        claimsPrice: Boolean(bad) || price !== undefined || maxPrice !== undefined,
    };
}

/**
 * The terms of every line for one item and level, which share one tab. Lines that disagree fill nothing: picking
 * either would drop the other's limit.
 * @param {Array<Object>} lines - The lines for one item and level
 * @returns {ReturnType<typeof readLineTerms>}
 */
export function mergeLineTerms(lines) {
    // A line that asks nothing takes its neighbour's terms: they limit the whole tab
    const all = (lines || []).map(readLineTerms).filter(Boolean);
    if (!all.length) return null;
    const key = (terms) => JSON.stringify([terms.price, terms.maxPrice, terms.form, terms.bad]);
    if (all.every((terms) => key(terms) === key(all[0]))) return all[0];
    return {
        price: undefined,
        maxPrice: undefined,
        form: all.find((terms) => terms.form)?.form,
        bad: 'Two lines for this item ask for different prices, so nothing was filled',
        claimsPrice: true,
    };
}

/**
 * The tab's tooltip for a line with terms.
 * @param {ReturnType<typeof readLineTerms>} terms
 * @returns {string}
 */
export function describeLineTerms(terms) {
    if (!terms) return '';
    if (terms.bad) return terms.bad;
    const parts = [terms.form === 'instant' ? 'Buy now' : 'Buy listing'];
    if (terms.price !== undefined) parts.push(`price ${formatWithSeparator(terms.price)}`);
    if (terms.maxPrice !== undefined) parts.push(`maximum ${formatWithSeparator(terms.maxPrice)}`);
    return parts.join(' · ');
}

/** The order book the game last sent, when it is this item's; null when it is another's */
function loadedBook(itemHrid, level) {
    const books = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
    if (!books || books.itemHrid !== itemHrid) return null;
    return books.orderBooks?.[level] || { asks: [], bids: [] };
}

/** The top bid from the freshest figure there is, and whether it is the player's own */
function topBid(itemHrid, level) {
    const book = loadedBook(itemHrid, level);
    if (book) {
        const top = bestPrice(book.bids);
        return { top, own: top !== null && ordersAreOwn(book.bids, top, false) };
    }
    const quote = getItemPrices(itemHrid, level);
    const top = quote && !quote.bidEstimated && quote.bid > 0 ? quote.bid : null;
    // The price file names nobody: an open order of the player's at that very price is taken to be it
    const own = (dataManager.getMarketListings?.() || []).some(
        (listing) =>
            !listing.isSell &&
            listing.status === '/market_listing_status/active' &&
            listing.itemHrid === itemHrid &&
            (Number(listing.enhancementLevel) || 0) === level &&
            listing.price === top
    );
    return { top, own: top !== null && own };
}

/** The price a buy listing form is to take, or why it takes none */
function decideOrder(terms, itemHrid, level) {
    const { price, maxPrice } = terms;
    const cap = maxPrice ?? price;
    const { top, own } = topBid(itemHrid, level);
    let target;
    let note = '';

    if (own) {
        // Already first: nothing of the player's own is outbid
        if (price === undefined && top > cap) {
            const [yours, most] = pair(top, cap);
            return { reason: `Your own buy order at ${yours} is over your ${most} maximum, so nothing was filled` };
        }
        target = price ?? top;
    } else if (maxPrice !== undefined && top !== null && top > maxPrice) {
        const [theirs, most] = pair(top, maxPrice);
        return { reason: `Top buy order is ${theirs}, over your ${most} maximum, so nothing was filled` };
    } else if (price === undefined) {
        if (top === null) return { reason: 'No buy order is known to price against, so nothing was filled' };
        target = Math.min(nextPriceUp(top, level), maxPrice);
        if (target <= top) note = `Top buy order is ${formatKMB(top)}, so this order will not be first`;
    } else if (top === null || top < price) {
        target = price;
    } else {
        const step = nextPriceUp(top, level);
        if (maxPrice !== undefined && step <= maxPrice) {
            target = step;
            const [raised, theirs] = pair(step, top);
            note = `Raised to ${raised}, over the top buy order of ${theirs}`;
        } else {
            target = price;
            const [theirs, asked] = pair(top, price);
            note = `Top buy order is ${theirs}, so this order at ${asked} will not be first`;
        }
    }

    // Down to a price the game takes, so that its own rounding cannot carry it over the limit
    const stepped = target >= 2 ? nextPriceDown(Math.floor(target) + 1, level) : null;
    // No order goes under 2 coins
    if (stepped === null || !(stepped <= cap))
        return { reason: 'No valid price fits under the maximum, so nothing was filled' };
    return { price: stepped, cap, note };
}

/** The price and amount a Buy Now form is to take: only what is offered at or under the limit */
function decideInstant(terms, itemHrid, level, needed) {
    const cap = terms.maxPrice ?? terms.price;
    const book = loadedBook(itemHrid, level);
    if (!book) return { reason: 'The sell offers for this item have not loaded, so nothing was filled' };
    const within = (book.asks || []).filter((ask) => ask.price > 0 && ask.price <= cap && ask.quantity > 0);
    const offered = within.reduce((sum, ask) => sum + ask.quantity, 0);
    if (!(offered > 0)) {
        const lowest = bestPrice(book.asks);
        if (lowest === null) return { reason: 'Nothing is offered right now, so nothing was filled' };
        const [theirs, most] = pair(lowest, cap);
        return { reason: `Lowest sell offer is ${theirs}, over your ${most} maximum, so nothing was filled` };
    }
    return {
        price: priceCoveringQuantity(within, Math.min(needed, offered)),
        cap,
        limit: offered,
        note: offered < needed ? `Only ${formatWithSeparator(offered)} offered at ${formatKMB(cap)} or under` : '',
    };
}

/** Say something inside the form; an empty message says nothing */
function showNote(modal, text) {
    modal.querySelector(`.${NOTE_CLASS}`)?.remove();
    if (!text) return;
    const note = document.createElement('div');
    note.className = NOTE_CLASS;
    note.textContent = text;
    // Zero width with a full-width minimum: a long line wraps instead of widening the dialog
    note.style.cssText = `text-align: center; font-size: 13px; margin: 4px 0; color: ${config.COLOR_WARNING}; width: 0; min-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;`;
    const quantityRow = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"]');
    if (quantityRow) quantityRow.insertAdjacentElement('beforebegin', note);
    else modal.appendChild(note);
}

/** Note the player typing in the form or pressing its price or amount buttons */
function watchEdits(modal) {
    const mark = (event) => {
        const amount = event.target?.closest?.('div[class*="MarketplacePanel_quantityInputs"]');
        const amountEdit =
            Boolean(amount) &&
            !event.simulated &&
            (event.type !== 'click' || (event.isTrusted && Boolean(event.target.closest('button'))));
        if (amountEdit || isPlayerPriceEdit(event, modal)) edited.add(modal);
    };
    for (const type of ['input', 'keydown', 'click']) modal.addEventListener(type, mark, true);
}

/** Whether a modal is a marketplace buy form */
function isBuyForm(modal) {
    const header = modal.querySelector('div[class*="MarketplacePanel_header"]')?.textContent || '';
    return header.includes('Buy Now') || header.includes('Buy Listing');
}

/** Whether a form shows this item at this level; a form with no level field shows +0 */
function showsItem(modal, itemHrid, level) {
    const shown = modalEnhancementLevel(modal);
    return modalItemHrid(modal) === itemHrid && (shown === level || (shown === null && level === 0));
}

/** Whether a form's fields have been drawn */
function hasFields(modal) {
    return Boolean(findQuantityInput(modal) && modal.querySelector('div[class*="MarketplacePanel_priceInputs"]'));
}

/**
 * Say in a line's buy form why nothing is filled into it. Once per form; nothing is written.
 *
 * @param {HTMLElement} modal - The buy form
 * @param {Object} options
 * @param {string} options.itemHrid - The line's item
 * @param {number} options.level - The line's enhancement level
 * @param {string} options.reason - What to say; empty says nothing
 * @returns {boolean} False when this is not yet (or not at all) the line's form
 */
export function noteNothingFilled(modal, { itemHrid, level, reason }) {
    if (!reason || !isBuyForm(modal) || !showsItem(modal, itemHrid, level) || !hasFields(modal)) return false;
    if (handled.has(modal)) return true;
    handled.add(modal);
    showNote(modal, reason);
    return true;
}

/**
 * Fill a buy form for a line with terms: the price first, and the amount only once the form shows a price within
 * the limit. Once per form.
 *
 * @param {HTMLElement} modal - The buy form
 * @param {Object} options
 * @param {string} options.itemHrid - The line's item
 * @param {number} options.level - The line's enhancement level
 * @param {ReturnType<typeof readLineTerms>} options.terms - What the line asks
 * @param {() => number} options.quantity - Units still to order, asked again at each write
 * @param {() => boolean} options.isCurrent - Whether the line's bill is still the open one
 * @param {() => string} options.nothingReason - What to say when there is nothing left to order
 * @returns {boolean} False when this is not yet (or not at all) the line's form
 */
export function fillBillForm(modal, { itemHrid, level, terms, quantity, isCurrent, nothingReason }) {
    if (!isBuyForm(modal)) return false;
    const instant = modal.querySelector('div[class*="MarketplacePanel_header"]').textContent.includes('Buy Now');
    const showsLine = () => showsItem(modal, itemHrid, level);
    if (!showsLine()) {
        // An enhanced line's form whose level cannot be read is not filled, and says so. A later try may read it
        if (level > 0 && modalItemHrid(modal) === itemHrid && modalEnhancementLevel(modal) === null) {
            if (hasFields(modal)) showNote(modal, "The form's level could not be read, so nothing was filled");
        }
        return false;
    }
    if (handled.has(modal)) return true;
    if (!hasFields(modal)) return false;
    handled.add(modal);
    watchEdits(modal);

    const say = (text) => showNote(modal, text);
    if (terms.bad) {
        say(terms.bad);
        return true;
    }
    const needed = Math.floor(quantity());
    if (!(needed > 0)) {
        say(nothingReason() || 'Nothing left to order for this line, so nothing was filled');
        return true;
    }
    const decision = instant ? decideInstant(terms, itemHrid, level, needed) : decideOrder(terms, itemHrid, level);
    if (!decision.price) {
        say(decision.reason);
        return true;
    }

    const mayWrite = () => modal.isConnected && !edited.has(modal) && isCurrent() && showsLine();
    let wrote = false;
    const fillAmount = () => {
        if (!mayWrite()) return;
        const shown = shownFormPrice(modal);
        if (!(shown > 0)) {
            say(`The form's price could not be checked against ${formatKMB(decision.cap)}, so no amount was filled`);
            return;
        }
        if (shown > decision.cap) {
            const [there, most] = pair(shown, decision.cap);
            const limit = terms.maxPrice === undefined ? 'price' : 'maximum';
            say(`The form's price is ${there}, over your ${most} ${limit}, so no amount was filled`);
            return;
        }
        const amount = Math.min(Math.floor(quantity()), decision.limit ?? Infinity);
        const box = findQuantityInput(modal);
        if (!(amount > 0) || !box) return;
        setReactInputValue(box, String(amount), { focus: false, dispatchChange: true });
        say(decision.note);
    };
    withPriceInput(modal, (input) => {
        if (!mayWrite()) return;
        wrote = true;
        setReactInputValue(input, String(decision.price), { focus: false, dispatchChange: true });
        commitPriceInput(input);
        setTimeout(fillAmount, SETTLE_MS);
    });
    setTimeout(() => {
        if (!wrote && mayWrite()) say('The price could not be set, so nothing was filled');
    }, WAKE_GIVE_UP_MS);
    return true;
}
