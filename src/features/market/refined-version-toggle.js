/**
 * Market Refined Version Toggle
 *
 * Idea from MWI Hourly Rate Show (wangchyan, MIT).
 *
 * Refined gear (`/items/foo_refined`) and its regular counterpart (`/items/foo`) are priced side
 * by side more often than not. This adds one button to the marketplace nav row, just before the
 * game's Refresh button, that opens the other version's order book and says which one it is
 * switching to ("⇄ Refined" / "⇄ Regular"; the hover names the item).
 *
 * The view is kept: on a single-level order book it opens the other item's book at the same
 * enhancement level; on the all-levels view it opens the other item's book at +0, because the
 * game's marketplace handler takes one level and has no all-levels argument.
 *
 * Nothing is sent to the game but a navigation through the shared `navigateToMarketplace`
 * helper; a refused navigation (untradable counterpart, game object not found) does nothing.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { navigateToMarketplace, canOpenInMarketplace } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { GAME } from '../../utils/selectors.js';
import { allowNavRowToWrap, gameNavButtons } from '../../utils/market-nav-row.js';

const NAV_CONTAINER_SEL = '[class*="MarketplacePanel_marketNavButtonContainer"]';
const WATCH_SEL = `${GAME.MARKETPLACE_CURRENT_ITEM}, ${NAV_CONTAINER_SEL}`;

/** Id of the injected button */
export const REFINED_TOGGLE_ID = 'mwi-refined-toggle';

const REFINED_SUFFIX = '_refined';

/**
 * The other version of an item: `_refined` stripped, or appended. Only returned when that item
 * exists and is equipment (every refined item pairs with a regular equipment item).
 * @param {string|null} itemHrid - The open item
 * @param {Object} itemDetailMap - `gameData.itemDetailMap`
 * @returns {{hrid: string, toRefined: boolean}|null} The counterpart, or null when it has none
 */
export function counterpartOf(itemHrid, itemDetailMap) {
    if (!itemHrid || !itemDetailMap) return null;
    const isRefined = itemHrid.endsWith(REFINED_SUFFIX);
    const other = isRefined ? itemHrid.slice(0, -REFINED_SUFFIX.length) : `${itemHrid}${REFINED_SUFFIX}`;
    if (!itemDetailMap[itemHrid]?.equipmentDetail) return null;
    if (!itemDetailMap[other]?.equipmentDetail) return null;
    return { hrid: other, toRefined: !isRefined };
}

/**
 * Read the game's own buttons in the nav row by position, so no client language matters. The row
 * is `[View All Items] [View All Enhancement Levels] [Refresh]` on a single-level book and
 * `[View All Items] [Refresh]` on the all-levels view, so Refresh is last and, with the levels
 * button present, third. Only the row's own top-level buttons count (see `gameNavButtons`): a ☆
 * read off another script's badge in the row once passed for a game star, and on a badge with more
 * buttons one of those passed for Refresh, which put this button inside the badge, where the
 * badge's next redraw (pressing All Levels redraws it) took it away. A short icon-only last
 * button is still allowed for, should the game add one.
 * @param {Element} container - The nav row
 * @returns {{refresh: HTMLButtonElement, singleLevel: boolean}|null} Null when the row is not recognizable
 */
export function readNavRow(container) {
    const natives = gameNavButtons(container);
    if (natives.length < 2) return null;
    const last = natives[natives.length - 1];
    const hasStar = last.textContent.trim().length <= 2;
    const refreshIndex = natives.length - (hasStar ? 2 : 1);
    const refresh = natives[refreshIndex];
    // Never the first button: that one is View All Items
    if (!refresh || refreshIndex < 1) return null;
    return { refresh, singleLevel: refreshIndex >= 2 };
}

class RefinedVersionToggle {
    constructor() {
        this.isInitialized = false;
        this.watcher = null;
        this.button = null;
    }

    /**
     * Start watching the marketplace.
     * @returns {void}
     */
    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_refinedVersionToggle')) return;
        this.isInitialized = true;
        this.watcher = createMutationWatcher(
            document.body,
            (mutations) => {
                if (mutationsTouchSelector(mutations, WATCH_SEL)) this._update();
            },
            { childList: true, subtree: true }
        );
        this._update();
    }

    /**
     * @returns {string|null} The item whose order book is open, from its icon sprite
     */
    _currentItemHrid() {
        const current = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (!current) return null;
        return itemHridFromIcon(current, dataManager.getInitClientData()?.itemDetailMap);
    }

    /**
     * @returns {number} The open book's enhancement level (0 when it shows no badge)
     */
    _currentLevel() {
        const badge = document
            .querySelector(GAME.MARKETPLACE_CURRENT_ITEM)
            ?.querySelector('[class*="Item_enhancementLevel"]')
            ?.textContent.match(/\+(\d+)/);
        return badge ? parseInt(badge[1], 10) : 0;
    }

    /**
     * Open the other version's book, keeping the view where the game's handler can.
     * @param {string} otherHrid - The counterpart
     * @param {boolean} singleLevel - Whether a single-level book is open
     * @returns {boolean} True when the game was navigated
     */
    _open(otherHrid, singleLevel) {
        return navigateToMarketplace(otherHrid, singleLevel ? this._currentLevel() : 0);
    }

    /**
     * Take the button out.
     * @returns {void}
     */
    _removeButton() {
        this.button?.remove();
        // React can also have dropped it; sweep any stray copy
        document.querySelectorAll(`#${REFINED_TOGGLE_ID}`).forEach((el) => el.remove());
        this.button = null;
    }

    /**
     * Keep the button in step with the page: shown before Refresh when the open item has a
     * counterpart, gone otherwise.
     * @returns {void}
     */
    _update() {
        if (!this.isInitialized) return;

        const container = document.querySelector(NAV_CONTAINER_SEL);
        const itemHrid = container ? this._currentItemHrid() : null;
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
        const counterpart = itemHrid ? counterpartOf(itemHrid, itemDetailMap) : null;
        const row = container && counterpart && canOpenInMarketplace(counterpart.hrid) ? readNavRow(container) : null;
        if (!row) {
            this._removeButton();
            return;
        }

        const label = counterpart.toRefined ? '⇄ Refined' : '⇄ Regular';
        const stamp = `${counterpart.hrid}|${row.singleLevel ? this._currentLevel() : 'all'}`;
        const existing = this.button;
        if (
            existing &&
            existing.isConnected &&
            existing.nextElementSibling === row.refresh &&
            existing.dataset.mwiState === stamp &&
            existing.textContent === label
        ) {
            return;
        }
        this._removeButton();

        allowNavRowToWrap();
        const button = document.createElement('button');
        button.type = 'button';
        button.id = REFINED_TOGGLE_ID;
        // Looks like the game's own button beside it, whatever that class hash is today
        button.className = row.refresh.className;
        button.textContent = label;
        button.dataset.mwiState = stamp;
        const otherName = itemDetailMap?.[counterpart.hrid]?.name;
        button.title = row.singleLevel
            ? `Open ${otherName || counterpart.hrid} at the same enhancement level`
            : `Open ${otherName || counterpart.hrid} (+0 order book)`;
        button.style.flexShrink = '0';
        button.style.whiteSpace = 'nowrap';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._open(counterpart.hrid, row.singleLevel);
        });
        row.refresh.insertAdjacentElement('beforebegin', button);
        this.button = button;
    }

    /**
     * Tear down the watcher and the button.
     * @returns {void}
     */
    cleanup() {
        try {
            this.watcher?.();
            this.watcher = null;
            this._removeButton();
        } catch (error) {
            console.error('[Refined Version Toggle] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const refinedVersionToggle = new RefinedVersionToggle();
export default refinedVersionToggle;
