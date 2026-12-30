/**
 * Listing Next Navigator
 *
 * On a listing's order-book page opened via listing-refresh-navigator's "Refresh" session,
 * replaces the native "Refresh" button with a "Next"/"Back to My Listings" button so a user can
 * cycle through every listing without returning to the My Listings table between each one.
 * Opening a listing's page already re-fetches its order book, so the native per-item Refresh
 * button is redundant while a session is active — it's only hidden while the currently-open
 * item matches the session's current listing, and restored otherwise.
 *
 * It is drawn first in the nav row, in the spot and width of My Listings' Refresh. While a press is
 * still loading its listing the button keeps its place, disabled, so nothing slides under the
 * pointer.
 *
 * The button never advances by itself: one click moves exactly one listing, and the last one
 * ends the session and returns to the table. A walk over items another script handed over ends
 * with "Done" instead, which stays on the page.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { navigateToMyListings } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { GAME } from '../../utils/selectors.js';
import { allowNavRowToWrap } from '../../utils/market-nav-row.js';
import listingRefreshNavigator, { ensureListingButtonStyles, NEXT_BTN_ID } from './listing-refresh-navigator.js';
import { fiberFor } from '../../utils/react-click.js';

const CONTAINER_SEL = '[class*="MarketplacePanel_marketNavButtonContainer"]';
const BTN_CLASS = 'Button_button__1Fe9z Button_small__3fqC7';

/**
 * @param {{itemHrid: string, enhancementLevel: number}|null} a
 * @param {{itemHrid: string, enhancementLevel: number}|null} b
 * @returns {boolean} Whether both name the same order book
 */
function sameBook(a, b) {
    return Boolean(a && b) && a.itemHrid === b.itemHrid && a.enhancementLevel === b.enhancementLevel;
}

/**
 * Whether the game drew this button as its order-book Refresh. The label is translated, but Refresh is the only
 * button in the nav row the game gives a cooldown, so its component's props say which one it is in any language.
 *
 * @param {HTMLButtonElement} button - A button in the nav row
 * @returns {boolean}
 */
function hasRefreshCooldown(button) {
    let fiber = fiberFor(button);
    // The component sits a step or two above the button; the next DOM element up is the row itself
    for (let hops = 0; fiber && hops < 4; hops++, fiber = fiber.return) {
        if (typeof fiber.memoizedProps?.cooldownMs === 'number') return fiber.memoizedProps.cooldownMs > 0;
    }
    return false;
}

class ListingNextNavigator {
    constructor() {
        this.isInitialized = false;
        this.watcher = null;
        this.nextBtn = null;
        this.nativeRefreshBtn = null;
        /** Buttons already found not to be Refresh, so the React tree is not searched again on every change */
        this.otherButtons = new WeakSet();
    }

    /**
     * @param {Element} container - The marketplace nav row
     * @returns {HTMLButtonElement|null} The game's Refresh button
     */
    _findRefresh(container) {
        const buttons = Array.from(container.querySelectorAll('button')).filter((b) => b.id !== NEXT_BTN_ID);
        const english = buttons.find((b) => b.textContent.trim() === 'Refresh');
        if (english) return english;
        return (
            buttons.find((button) => {
                if (this.otherButtons.has(button)) return false;
                if (hasRefreshCooldown(button)) return true;
                this.otherButtons.add(button);
                return false;
            }) || null
        );
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_listingRefreshNavigator')) return;
        this.isInitialized = true;
        this._watch();
    }

    _watch() {
        const update = () => this._update();
        listingRefreshNavigator.waitHooks = {
            openItem: () => this._getCurrentItem(),
            offered: () => this._offered(),
            redraw: update,
            expired: update,
        };

        if (!this.watcher) {
            this.watcher = createMutationWatcher(document.body, update, {
                childList: true,
                subtree: true,
            });
        }

        update();
    }

    /**
     * Item currently open in the order-book panel, read from the DOM.
     *
     * Identity comes from the icon's sprite reference rather than the displayed name, which is
     * translated in the player's chosen game language.
     *
     * @returns {{itemHrid: string, enhancementLevel: number}|null} Null when no item is open.
     */
    _getCurrentItem() {
        const currentItemEl = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (!currentItemEl) return null;

        const itemHrid = itemHridFromIcon(currentItemEl, dataManager.getInitClientData()?.itemDetailMap);
        if (!itemHrid) return null;

        const enhancementEl = currentItemEl.querySelector('[class*="Item_enhancementLevel"]');
        const match = enhancementEl?.textContent.match(/\+(\d+)/);
        const enhancementLevel = match ? parseInt(match[1], 10) : 0;

        return { itemHrid, enhancementLevel };
    }

    /** @returns {boolean} Whether the open page is the one the walk's button belongs on, and is showing */
    _offered() {
        const progress = listingRefreshNavigator.getSessionProgress();
        const container = document.querySelector(CONTAINER_SEL);
        if (!progress || !container || container.checkVisibility?.() === false) return false;
        return sameBook(this._getCurrentItem(), progress.current);
    }

    _restore() {
        if (this.nativeRefreshBtn) {
            this.nativeRefreshBtn.style.display = '';
            this.nativeRefreshBtn = null;
        }
        if (this.nextBtn && document.body.contains(this.nextBtn)) {
            this.nextBtn.remove();
        }
        this.nextBtn = null;
    }

    _update() {
        const progress = listingRefreshNavigator.getSessionProgress();
        // Runs on every DOM change, so leave before searching the page when there is no session
        const container = progress ? document.querySelector(CONTAINER_SEL) : null;

        if (!progress || !container) {
            this._restore();
            return;
        }

        const currentItem = this._getCurrentItem();
        // A given entry is for the item, whichever level the page shows
        const matches = progress.given
            ? currentItem?.itemHrid === progress.current.itemHrid
            : sameBook(currentItem, progress.current);

        // The wait is over once the wanted book is open, or the player opened some other one.
        // No readable item is the page still loading.
        if (matches || (currentItem && !sameBook(currentItem, listingRefreshNavigator.waitingFrom()))) {
            listingRefreshNavigator.endWait();
        }
        const waiting = listingRefreshNavigator.isWaiting();

        if (!matches && !waiting) {
            this._restore();
            return;
        }

        if (this.nextBtn && !document.body.contains(this.nextBtn)) {
            this.nextBtn = null;
        }
        if (this.nativeRefreshBtn && !document.body.contains(this.nativeRefreshBtn)) {
            this.nativeRefreshBtn = null;
        }

        if (!this.nativeRefreshBtn) {
            const found = this._findRefresh(container);
            if (found) {
                found.style.display = 'none';
                this.nativeRefreshBtn = found;
            }
        }

        if (!this.nextBtn) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.id = NEXT_BTN_ID;
            btn.className = BTN_CLASS;
            // The nav row is the game's own and may also carry another script's bar; whatever
            // squeezes the row, an item Toolasha put there must hold its size rather than wrap.
            btn.style.flexShrink = '0';
            btn.style.whiteSpace = 'nowrap';
            btn.addEventListener('click', () => this._handleClick());
            ensureListingButtonStyles();
            // Lets the row wrap rather than squeeze the game's own buttons; see market-nav-row.js.
            allowNavRowToWrap();
            container.appendChild(btn);
            this.nextBtn = btn;
        }

        const wayBack = progress.isLast && !progress.given;
        let label = `Next (${progress.index + 1}/${progress.total})`;
        if (progress.isLast) label = progress.given ? 'Done' : 'Back to My Listings';
        if (this.nextBtn.textContent !== label) {
            this.nextBtn.textContent = label;
            // The way back is longer than the shared width: two small lines within the button's height
            this.nextBtn.toggleAttribute('data-mwi-two-line', wayBack);
            this.nextBtn.style.whiteSpace = wayBack ? 'normal' : 'nowrap';
        }
        if (this.nextBtn.disabled !== waiting) this.nextBtn.disabled = waiting;
    }

    _handleClick() {
        const progress = listingRefreshNavigator.getSessionProgress();
        if (!progress || listingRefreshNavigator.isWaiting()) return;

        if (progress.isLast && progress.given) {
            listingRefreshNavigator.endGiven();
            this._restore();
        } else if (progress.isLast) {
            listingRefreshNavigator.returnToListings();
            this._restore();
            navigateToMyListings();
        } else {
            listingRefreshNavigator.advanceSession();
            // Drawn now rather than on the next DOM change, so a quick second press finds it waiting
            this._update();
        }
    }

    cleanup() {
        try {
            if (this.watcher) {
                this.watcher();
                this.watcher = null;
            }
            this._restore();
            listingRefreshNavigator.waitHooks = null;
        } catch (error) {
            console.error('[Listing Next Navigator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const listingNextNavigator = new ListingNextNavigator();
export default listingNextNavigator;
