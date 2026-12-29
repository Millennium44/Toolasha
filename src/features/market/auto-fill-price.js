/**
 * Auto-Fill Market Price
 * Automatically fills marketplace order forms with optimal competitive pricing
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { modalEnhancementLevel } from '../../utils/market-modal.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { styleGameButton } from '../../utils/game-look.js';
import {
    followedSellPrice,
    listingPastLowAsk,
    nextPriceDown,
    ordersAreOwn,
    sellStepsDown,
    usualPriceBounds,
} from '../../utils/market-values.js';
import {
    buyPriceClaimed,
    isPlayerPriceEdit,
    markSellSkipOverridden,
    modalItemHrid,
    sellSkipOverridden,
    setFormPrice,
    shownFormPrice,
} from '../../utils/marketplace-autofill.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { listingAutoFillStrategy } from '../../utils/pricing-side-select.js';
import { GAME } from '../../utils/selectors.js';
import { tradableRangeFrom, clampToRange } from '../../utils/tradable-range.js';
import { ownRowAt, ownSellListings } from './bulk-sell-relist.js';

/**
 * Re-exported from `utils/tradable-range.js`, where the band lives now so the
 * buy-modal autofill (a util reached by every feature bundle) can honour the
 * same one without importing this feature module.
 */
export { tradableRangeFrom, clampToRange };

/**
 * A marketplace price row's own bound/step controls, found by position
 * rather than by button label (the game is localised — "最低", "最高", not
 * "Min"/"Max") or by array index. `marketplace-shortcuts.js` splices its own
 * ÷2/×2 buttons onto either end of this same row, as containers carrying the
 * game's own button-container class plus `mwi-mp-multiplier`, so an
 * index-based pick shifts by one the moment those exist.
 *
 * Row layout, left to right: `[Min] - <input|priceDisplay> + [Max]`. Min and
 * Max exist only when the modal states a tradable range for the item.
 *
 * @param {HTMLElement} row - The `MarketplacePanel_priceInputs` row
 * @returns {{dec: HTMLButtonElement|null, inc: HTMLButtonElement|null, min: HTMLButtonElement|null, max: HTMLButtonElement|null}|null}
 *   The row's controls, or null when the row has no recognizable center cell
 */
function priceRowControls(row) {
    if (!row) return null;

    const center = row.querySelector(
        'div[class*="MarketplacePanel_input"]:not([class*="buttonContainer"]):not([class*="priceInputs"]):not([class*="inputContainer"])'
    );
    if (!center) return null;

    // The row's own controls, in DOM order, with the shortcuts feature's
    // ÷2/×2 wrappers filtered out regardless of which end they landed on.
    const ordered = Array.from(row.children).filter(
        (el) =>
            el === center ||
            (el.matches('div[class*="MarketplacePanel_buttonContainer"]') &&
                !el.classList.contains('mwi-mp-multiplier'))
    );
    const centerIndex = ordered.indexOf(center);
    if (centerIndex === -1) return null;

    const buttonOf = (el) => el?.querySelector('button') || null;
    return {
        dec: buttonOf(ordered[centerIndex - 1]),
        inc: buttonOf(ordered[centerIndex + 1]),
        min: buttonOf(ordered[centerIndex - 2]),
        max: buttonOf(ordered[centerIndex + 2]),
    };
}

/** The line in a sell form that says its price may not be what the item is worth */
const SELL_NOTE_CLASS = 'mwi-sell-price-note';

/**
 * The level the form is set to. An unenhanceable item's form has no level field; the page's badge (none, so +0) is
 * the fallback.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number}
 */
function formEnhancementLevel(modal) {
    const level = modalEnhancementLevel(modal);
    if (level !== null) return level;
    const current = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
    const badge = current?.querySelector('[class*="Item_enhancementLevel"]');
    return parseInt(badge?.textContent.match(/\+(\d+)/)?.[1] ?? '0', 10);
}

/**
 * The order book of the form's item at the form's level.
 * @param {HTMLElement} modal - Modal container element
 * @returns {{itemHrid: string, level: number, book: Object|undefined}|null} Null when the last book the game sent
 *   is another item's, or the form's item cannot be read
 */
function formBook(modal) {
    const books = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
    const itemHrid = modalItemHrid(modal);
    if (!books || !itemHrid || books.itemHrid !== itemHrid) return null;
    const level = formEnhancementLevel(modal);
    return { itemHrid, level, book: books.orderBooks?.[level] };
}

/**
 * Whether every order at the best price on the form's side of the book is the player's own active listing, so
 * stepping past it would only outbid or undercut themselves. False whenever that cannot be told, a missing book for
 * this item and level included.
 * @param {HTMLElement} modal - Modal container element
 * @param {boolean} isSell - Sell form (asks) rather than buy form (bids)
 * @returns {boolean}
 */
function bestOrderIsOwn(modal, isSell) {
    const book = formBook(modal)?.book;
    const rows = (isSell ? book?.asks : book?.bids) || [];
    return ordersAreOwn(rows, rows[0]?.price, isSell);
}

/**
 * Whether one price under the lowest offer is on or under the best buy offer, where a listing sells straight into it.
 * Bulk Sell's listings stay at the lowest offer there, as its strip says.
 * @param {{level: number, book: Object}|null} form - From `formBook`; no book or no sell offer is not onto a bid
 * @returns {boolean}
 */
function stepsOntoBid(form) {
    const lowest = form?.book?.asks?.[0]?.price;
    return lowest > 0 && nextPriceDown(lowest, form.level) <= (form.book.bids?.[0]?.price ?? 0);
}

/**
 * Whether the player's own sell listing stands at the lowest offer, alone or beside other sellers. Bulk Sell's
 * listings go in at that price, as its strip says.
 * @param {{itemHrid: string, level: number, book: Object}|null} form - From `formBook`
 * @returns {boolean}
 */
function besideOwn(form) {
    const asks = form?.book?.asks;
    return ownRowAt(
        asks,
        asks?.[0]?.price,
        ownSellListings(dataManager.getMarketListings?.(), form?.itemHrid, form?.level)
    );
}

/**
 * Whether the player's override of a skipped offer covers what this form shows now.
 * @param {HTMLElement} modal - Modal container element
 * @returns {boolean}
 */
function overridden(modal) {
    return sellSkipOverridden(modal, modalItemHrid(modal), formEnhancementLevel(modal));
}

/**
 * The price a sell form goes in at instead of following a lowest sell offer far below the usual price.
 * @param {HTMLElement} modal - Modal container element
 * @returns {ReturnType<typeof listingPastLowAsk>} Null when that offer is followed as it is: a fill set to match
 *   asks for exactly that offer, and so does a player who pressed the button under the note
 */
function pastLowAsk(modal) {
    const form = formBook(modal);
    const strategy = listingAutoFillStrategy('sell');
    // A form Bulk Sell opened is priced by its step, decided before the form was: nothing here is to differ from it
    if (!form || strategy === 'match' || modal.dataset.mwiBulkSell || overridden(modal)) return null;
    return listingPastLowAsk(form.book, form.itemHrid, form.level, strategy === 'undercut');
}

/**
 * What the form would be filled with were nothing skipped.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number|null} Null when nothing is skipped in this form
 */
function unskippedPrice(modal) {
    if (!pastLowAsk(modal)) return null;
    const form = formBook(modal);
    return followedSellPrice(form.book, form.level, listingAutoFillStrategy('sell') === 'undercut');
}

class AutoFillPrice {
    constructor() {
        this.isActive = false;
        this.unregisterHandlers = [];
        this.processedModals = new WeakSet(); // Track processed modals to prevent duplicates
        this.isInitialized = false;
        this.timerRegistry = createTimerRegistry();
        // Per-modal: the out-of-range price the last bound-press produced, so
        // a game bound that is itself outside a range parsed from rounded
        // text ("77.8M" ceiling, exact button target 77,84x,xxx) is not
        // pressed again on every 300ms tick. See clampPriceToTradableRange.
        this.clampState = new WeakMap();
        // Modals whose price the player has edited themselves. The game posts
        // a listing outside the tradable range (it waits for the band to move),
        // so a price the player chose is theirs, and the clamp only ever pulls
        // back a price Toolasha filled.
        this.playerPricedModals = new WeakSet();
        // Per-modal: the last price written past a sell offer too low to follow, with its level, so a form that
        // comes back to that offer (the player clicked the best price) is not written over again
        this.pastLowAskFills = new WeakMap();
    }

    /**
     * Follow the setting for the rest of the session, so toggling it off stops
     * the fill immediately and toggling it back on resumes it, without a
     * reload. `initialize()` on its own only ever reads the setting once, at
     * the `isInitialized`-guarded start-of-session call from the feature
     * registry, and nothing re-ran it on a later change.
     */
    setupSettingListener() {
        config.onSettingChange('fillMarketOrderPrice', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });
    }

    /**
     * Initialize auto-fill price feature
     */
    initialize() {
        // Guard FIRST (before feature check)
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('fillMarketOrderPrice')) {
            return;
        }

        this.isInitialized = true;

        // Register DOM observer for marketplace order modals
        this.registerDOMObservers();

        this.isActive = true;
    }

    /**
     * Register DOM observers for order modals
     */
    registerDOMObservers() {
        // Watch for order modals appearing
        const unregister = domObserver.onClass('auto-fill-price', 'Modal_modalContainer', (modal) => {
            // Check if this is a marketplace order modal (not instant buy/sell)
            const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
            if (!header) return;

            const headerText = header.textContent.trim();

            // Skip instant buy/sell modals (contain "Now" in title)
            if (headerText.includes(' Now')) {
                return;
            }

            // Handle the order modal
            this.handleOrderModal(modal);
        });

        this.unregisterHandlers.push(unregister);
    }

    /**
     * Handle new order modal
     * @param {HTMLElement} modal - Modal container element
     */
    handleOrderModal(modal) {
        // Prevent duplicate processing (dom-observer can fire multiple times for same modal)
        //
        // Marked only once the work has actually happened. The observer can fire
        // on a modal React has committed the shell of but not yet the controls,
        // and marking on entry spent the one shot on that fire — every later
        // fire, including the one that would have worked, was then refused and
        // the price was never filled.
        if (this.processedModals.has(modal)) {
            return;
        }

        // Clicking an hourglass order deliberately opens a listing at that
        // out-of-band price. The game marks it with a notice explaining how
        // long the tradable band must move before the order can fill. Preserve
        // that patient price instead of replacing it with Best Buy/Sell and
        // then clamping it back inside the current band.
        //
        // Seeing the notice spends the modal's one shot, the same as a fill
        // would: the notice goes away as soon as the player edits the price
        // back inside the band, and a later observer pass must not then fill
        // over the price they chose. A notice that arrives on a later pass
        // than the Best Price label is still honoured as long as that label
        // pass has not happened yet (an early shell fire marks nothing); one
        // that renders only after the fill is too late, since the Best Price
        // press has already replaced the hourglass price.
        if (modal.querySelector('div[class*="MarketplacePanel_priceFeedback"][class*="MarketplacePanel_notice"]')) {
            this.processedModals.add(modal);
            return;
        }

        // Find the "Best Price" button/label
        const bestPriceLabel = modal.querySelector('span[class*="MarketplacePanel_bestPrice"]');
        if (!bestPriceLabel) {
            return;
        }

        // Determine if this is a buy or sell order
        const labelParent = bestPriceLabel.parentElement;
        const labelText = labelParent.textContent.toLowerCase();

        const isBuyOrder = labelText.includes('best buy');
        const isSellOrder = labelText.includes('best sell');

        if (!isBuyOrder && !isSellOrder) {
            return;
        }

        // A bill line with its own price or maximum owns this buy form's price, filled or left alone
        if (isBuyOrder && buyPriceClaimed(modal)) {
            this.processedModals.add(modal);
            return;
        }

        // Click the best price label to populate the suggested price
        this.processedModals.add(modal);
        bestPriceLabel.click();

        // Adjust price after clicking to be optimally competitive
        // For buy orders: increment by 1 to outbid
        // For sell orders: depends on user setting (match or undercut)
        this.timerRegistry.scheduleTimeout(() => {
            this.adjustPrice(modal, isBuyOrder, isSellOrder);
        }, 50);

        // Once the strategy click has settled, pull a price the band no longer
        // admits back inside it — matching a stale offer under the floor fills
        // a listing nobody can trade against
        this.timerRegistry.scheduleTimeout(() => {
            this.clampPriceToTradableRange(modal);
        }, 150);

        this.watchPriceBand(modal, isSellOrder);
    }

    /**
     * Keep the clamp live for the modal's lifetime, not just the opening fill.
     *
     * The range and best offer both re-render inside the open modal — changing
     * the enhancement level swaps in a different item's band, and a best-price
     * click refills the input — so a one-shot clamp at open leaves a later fill
     * sitting outside the band (a buy at a stale best offer under the floor).
     * The input is left alone while it holds focus: a price being typed passes
     * through below-the-floor prefixes that are not the price.
     * @param {HTMLElement} modal - Modal container element
     * @param {boolean} [isSellOrder=false] - Whether to keep the sell form's price note current too
     */
    watchPriceBand(modal, isSellOrder = false) {
        this.watchPlayerPriceEdits(modal);
        if (isSellOrder) this.refreshSellNote(modal);
        // The first fill belongs to `adjustPrice`; from then on a late book or a new level is caught here
        const interval = setInterval(() => {
            if (!modal.isConnected) {
                clearInterval(interval);
                this.clampState.delete(modal);
                return;
            }
            this.clampPriceToTradableRange(modal);
            if (isSellOrder) {
                this.fillPastLowAsk(modal);
                this.refreshSellNote(modal);
            }
        }, 300);
        this.timerRegistry.registerInterval(interval);
    }

    /**
     * Say in a sell form when the offer its price follows cannot be trusted, in the words Bulk Sell uses. Only
     * while the game has its price ranges off, when nothing else stops a listing at a sliver of its worth. A note
     * only: nothing is blocked. It says an offer was skipped only with the skip setting on, and only while the form's
     * price is not down at that offer.
     * @param {HTMLElement} modal - Modal container element
     */
    refreshSellNote(modal) {
        const existing = modal.querySelector(`.${SELL_NOTE_CLASS}`);
        const form = formBook(modal);
        const best = (rows) => rows?.[0]?.price ?? null;
        const past = pastLowAsk(modal);
        const skipped = past && shownFormPrice(modal) >= past.floor;
        const warning = skipped
            ? past.warning
            : form &&
              usualPriceBounds(best(form.book?.asks), best(form.book?.bids), form.itemHrid, form.level)?.warning;
        if (!warning) {
            existing?.remove();
            return;
        }
        const note = existing || document.createElement('div');
        const line = existing ? note.firstChild : note.appendChild(document.createElement('span'));
        const text = `⚠ ${warning.charAt(0).toUpperCase()}${warning.slice(1)}.`;
        if (line.textContent !== text) line.textContent = text;
        this.refreshOverrideButton(note, modal, skipped ? unskippedPrice(modal) : null);
        if (existing) return;
        note.className = SELL_NOTE_CLASS;
        // Zero width with a full-width minimum: a long line wraps instead of widening the dialog
        note.style.cssText = `text-align: center; font-size: 13px; margin: 4px 0; color: ${config.COLOR_WARNING}; width: 0; min-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;`;
        const quantityRow = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"]');
        if (quantityRow) quantityRow.insertAdjacentElement('beforebegin', note);
        else modal.appendChild(note);
    }

    /**
     * The note's button that fills the price the form would have had with nothing skipped.
     * @param {HTMLElement} note - The sell note
     * @param {HTMLElement} modal - Modal container element
     * @param {number|null} price - The price it names, or null for no button
     */
    refreshOverrideButton(note, modal, price) {
        let button = note.querySelector('button');
        if (!(price > 0)) {
            button?.remove();
            return;
        }
        if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            styleGameButton(button, 'quiet', true);
            button.style.fontSize = '13px';
            button.style.maxWidth = '100%';
            button.style.display = 'block';
            button.style.margin = '4px auto 0';
            if (hasCoarsePointer()) button.style.minHeight = '32px';
            button.addEventListener('click', () => this.useSkippedOffer(modal, Number(button.dataset.price)));
            note.appendChild(button);
        }
        button.dataset.price = String(price);
        const label = `Use ${formatWithSeparator(price)}`;
        if (button.textContent !== label) button.textContent = label;
    }

    /**
     * Fill the price the form would have had with nothing skipped, and leave the form alone from then on. Fills the
     * field only. A book that moved since the button was drawn redraws it instead.
     * @param {HTMLElement} modal - Modal container element
     * @param {number} named - The price on the button
     */
    useSkippedOffer(modal, named) {
        const price = unskippedPrice(modal);
        if (price !== named) {
            this.refreshSellNote(modal);
            return;
        }
        markSellSkipOverridden(modal, modalItemHrid(modal), formEnhancementLevel(modal));
        this.pastLowAskFills.delete(modal);
        setFormPrice(modal, price, () => overridden(modal));
        this.refreshSellNote(modal);
    }

    /**
     * Note when the player edits the price themselves: typing in the price
     * field, or pressing one of the row's own buttons (+/-, Min, Max, ÷2/×2).
     * What Toolasha presses or writes does not count (see `isPlayerPriceEdit`),
     * so the strategy step and the bound press stay Toolasha's fill.
     * @param {HTMLElement} modal - Modal container element
     */
    watchPlayerPriceEdits(modal) {
        const mark = (event) => {
            if (isPlayerPriceEdit(event, modal)) this.playerPricedModals.add(modal);
        };
        for (const type of ['input', 'keydown', 'click']) modal.addEventListener(type, mark, true);
    }

    /**
     * With the skip setting on, set a sell form's price past a lowest sell offer too far below the usual price to
     * follow: beside the next offer that is not, or at the usual price (see `listingPastLowAsk`). Not for a player
     * whose fill setting asks for exactly the lowest offer, who keeps it with the note, and never over a price the
     * player set.
     * @param {HTMLElement} modal - Modal container element
     * @returns {boolean} Whether the lowest offer is one to pass over, so nothing is to step from it
     */
    fillPastLowAsk(modal) {
        if (listingAutoFillStrategy('sell') === 'match') return false;
        const past = pastLowAsk(modal);
        if (!past) return false;
        const fill = `${formEnhancementLevel(modal)}:${past.price}`;
        const stillLow = () =>
            !this.playerPricedModals.has(modal) && !overridden(modal) && !(shownFormPrice(modal) >= past.floor);
        if (this.pastLowAskFills.get(modal) === fill || !stillLow()) return true;
        this.pastLowAskFills.set(modal, fill);
        setFormPrice(modal, past.price, () => this.pastLowAskFills.get(modal) === fill && stillLow());
        return true;
    }

    /**
     * Adjust the price to be optimally competitive
     * @param {HTMLElement} modal - Modal container element
     * @param {boolean} isBuyOrder - True if buy order
     * @param {boolean} isSellOrder - True if sell order
     */
    adjustPrice(modal, isBuyOrder, isSellOrder) {
        const row = modal.querySelector(
            'div[class*="MarketplacePanel_inputContainer"] div[class*="MarketplacePanel_priceInputs"]'
        );
        if (!row) {
            return;
        }

        const controls = priceRowControls(row);
        if (!controls) {
            return;
        }

        if (isSellOrder && this.fillPastLowAsk(modal)) return;

        // Already first in line with your own listing: the filled price stays
        if (isBuyOrder && bestOrderIsOwn(modal, false)) return;

        if (isBuyOrder) {
            const buyStrategy = listingAutoFillStrategy('buy');

            if (buyStrategy === 'outbid') {
                controls.inc?.click();
            } else if (buyStrategy === 'undercut') {
                controls.dec?.click();
            }
            // If 'match', do nothing (use best buy price as-is)
        } else if (isSellOrder) {
            // Set to match, or the lowest offer is the player's own: the best sell price stays as-is
            const form = formBook(modal);
            const undercut = listingAutoFillStrategy('sell') === 'undercut';
            const staysPut = modal.dataset.mwiBulkSell && (stepsOntoBid(form) || besideOwn(form));
            if (sellStepsDown(form?.book, undercut) && !staysPut) {
                controls.dec?.click();
            }
        }
    }

    /**
     * Pull the filled price back to the nearest bound of the modal's tradable
     * range when it landed outside it, by pressing the game's own Min/Max
     * button rather than writing the field directly. The row usually has no
     * `<input>` to write at all — the price renders as plain text until the
     * player clicks into it — and the game's own button commits its own
     * exact, binned bound through its own state either way, editing or not.
     * Modals stating no range (or in a locale whose wording differs) are left
     * exactly as filled.
     *
     * A price being typed is left alone: the input is read only when it is
     * not focused. A price the player set themselves is never touched at all
     * (see `watchPlayerPriceEdits`): the game posts outside the band and the
     * listing waits for the band to reach it. And a bound already pressed is not pressed again while the
     * price still reads as what that press produced — the range is parsed
     * from rounded text ("77.8M"), while the game's own exact bound can be
     * e.g. 77,84x,xxx, which still reads "above 77.8M" forever if every tick
     * presses Max again.
     * @param {HTMLElement} modal - Modal container element
     */
    clampPriceToTradableRange(modal) {
        if (this.playerPricedModals.has(modal)) return;
        const range = tradableRangeFrom(modal.textContent);
        if (!range) return;

        const row = modal.querySelector(
            'div[class*="MarketplacePanel_inputContainer"] div[class*="MarketplacePanel_priceInputs"]'
        );
        if (!row) return;

        const input = row.querySelector('input');
        if (input && document.activeElement === input) return;

        const price = input
            ? parseItemCount(input.value, NaN)
            : parseItemCount(row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.textContent, NaN);
        if (!Number.isFinite(price)) return;

        if (clampToRange(price, range) === price) {
            // Back in range: a later excursion is a fresh event, not a repeat.
            this.clampState.delete(modal);
            return;
        }

        const state = this.clampState.get(modal);

        if (state?.armed) {
            // The tick right after a bound press: this is the price it produced.
            this.clampState.set(modal, { armed: false, lastActedPrice: price });
            return;
        }

        if (state && state.lastActedPrice === price) {
            return;
        }

        const controls = priceRowControls(row);
        const button = price < range.min ? controls?.min : controls?.max;
        if (!button) return;

        button.click();
        this.clampState.set(modal, { armed: true, lastActedPrice: state?.lastActedPrice });
    }

    /**
     * Cleanup on disable
     */
    disable() {
        try {
            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];
            this.timerRegistry.clearAll();
            this.clampState = new WeakMap();
            this.playerPricedModals = new WeakSet();
            this.pastLowAskFills = new WeakMap();
            document.querySelectorAll(`.${SELL_NOTE_CLASS}`).forEach((note) => note.remove());
            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Auto Fill Price] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const autoFillPrice = new AutoFillPrice();
autoFillPrice.setupSettingListener();

export default autoFillPrice;
