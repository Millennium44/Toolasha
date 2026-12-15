/**
 * Auto All Button Feature
 * Automatically clicks the "All" button when opening loot boxes/containers
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import { isScrollRunActive } from './scroll-planner/scroll-planner-state.js';

/**
 * When to try a menu after it opens, in ms. A tab busy catching up (back from the background) can draw
 * the menu's name and All button late, and a single try at 50 ms then left the count at 1.
 */
const ATTEMPT_AT_MS = [50, 150, 400];
const DONE = 'done';
const RETRY = 'retry';

class AutoAllButton {
    constructor() {
        this.processedContainers = new WeakSet();
        this.itemNameToHridCache = null;
        this.pendingTimers = new Map();
        this.contentObservers = new Map(); // menu -> observer while it waits to be drawn
    }

    /**
     * Initialize the feature
     */
    initialize() {
        if (!config.getSetting('autoAllButton')) {
            return;
        }

        // Subscribe to tooltip appearances
        tooltipObserver.subscribe('auto-all-button', (element, eventType) => {
            if (eventType === 'opened') {
                this.handleContainer(element);
            } else if (eventType === 'closed') {
                this.releaseContainer(element);
            }
        });
    }

    /**
     * Handle container appearance (tooltip/popper)
     * @param {Element} container - Container element
     */
    handleContainer(container) {
        // One fill per menu: an opening already being handled (or handled) is left alone
        if (this.processedContainers.has(container)) {
            return;
        }
        this.processedContainers.add(container);
        this.scheduleAttempt(container, 0);
    }

    /**
     * Try the menu at {@link ATTEMPT_AT_MS}[step]. A menu whose name or All button has not been drawn yet
     * (a busy tab draws late) is tried again at the next time, and at once when its content changes,
     * until the last try has run.
     * @param {Element} container - Container element
     * @param {number} step - Index into ATTEMPT_AT_MS
     */
    scheduleAttempt(container, step) {
        const wait = ATTEMPT_AT_MS[step] - (step > 0 ? ATTEMPT_AT_MS[step - 1] : 0);
        const timer = setTimeout(() => {
            this.pendingTimers.delete(container);
            this.attempt(container, step);
        }, wait);
        this.pendingTimers.set(container, timer);
    }

    /**
     * One try at the menu
     * @param {Element} container - Container element
     * @param {number} step - Which scheduled try this is
     */
    attempt(container, step) {
        // The removal observer can report closure after this timer runs.
        if (!container.isConnected) {
            this.releaseContainer(container);
            return;
        }
        let result = DONE;
        try {
            result = this.processContainer(container);
        } catch (error) {
            console.error('[AutoAllButton] Error processing container:', error);
        }
        if (result !== RETRY) {
            this.stopWatching(container);
            return;
        }
        if (step + 1 >= ATTEMPT_AT_MS.length) {
            // Out of tries: the menu stays handled, so it is not filled behind the player's back later
            this.stopWatching(container);
            return;
        }
        this.scheduleAttempt(container, step + 1);
        this.watchContent(container);
    }

    /**
     * Try again as soon as the menu's content changes, rather than waiting for the next scheduled try
     * @param {Element} container - Container element
     */
    watchContent(container) {
        if (this.contentObservers.has(container) || typeof MutationObserver !== 'function') return;
        const observer = new MutationObserver(() => {
            const pending = this.pendingTimers.get(container);
            if (pending === undefined) return;
            // An early look at the changed menu, not one of the scheduled tries: a menu drawn in several
            // commits would otherwise use up all the tries in the first few milliseconds and give up before
            // the late All button is there. Only a finished menu ends the wait.
            let result = DONE;
            try {
                result = container.isConnected ? this.processContainer(container) : DONE;
            } catch (error) {
                console.error('[AutoAllButton] Error processing container:', error);
            }
            if (result === RETRY) return;
            clearTimeout(pending);
            this.pendingTimers.delete(container);
            this.stopWatching(container);
        });
        observer.observe(container, { childList: true, subtree: true, characterData: true });
        this.contentObservers.set(container, observer);
    }

    /**
     * Drop the content observer of one menu
     * @param {Element} container - Container element
     */
    stopWatching(container) {
        this.contentObservers.get(container)?.disconnect();
        this.contentObservers.delete(container);
    }

    /**
     * Cancel work for a closed menu and allow the same node to open again.
     * @param {Element} container - Closed tooltip/popper element
     */
    releaseContainer(container) {
        clearTimeout(this.pendingTimers.get(container));
        this.pendingTimers.delete(container);
        this.stopWatching(container);
        this.processedContainers.delete(container);
    }

    /**
     * Process the container - check if it's for a loot box and click All button
     * @param {Element} container - Container element
     */
    processContainer(container) {
        // Find item name
        let itemName = null;

        // Method 1: Look for span with Item_name class
        const nameSpan = container.querySelector('[class*="Item_name"]');
        if (nameSpan) {
            itemName = nameSpan.textContent.trim();
        }

        // Method 2: Try SVG aria-label (fallback for other UI types)
        if (!itemName) {
            const svg = container.querySelector('svg[aria-label]');
            if (svg) {
                itemName = svg.getAttribute('aria-label');
            }
        }

        if (!itemName) {
            return RETRY;
        }

        // Get game data
        const gameData = dataManager.getInitClientData();
        if (!gameData || !gameData.itemDetailMap) {
            return RETRY;
        }

        // Find item HRID from name
        const itemHrid = this.findItemHrid(itemName, gameData);
        if (!itemHrid) {
            return DONE;
        }

        // Check if item is openable or an ability book - exit early if neither
        const itemDetails = gameData.itemDetailMap[itemHrid];
        const isOpenable = itemDetails?.isOpenable;
        const isAbilityBook = itemDetails?.categoryHrid === '/item_categories/ability_book';
        if (!itemDetails || (!isOpenable && !isAbilityBook)) {
            return DONE;
        }

        // A guided Scroll Planner run owns the quantity field of Scroll of... menus: clicking All
        // here would overwrite the quantity it filled in
        if (isScrollRunActive() && itemDetails.categoryHrid === '/item_categories/scroll') {
            return DONE;
        }

        // Skip seals if the exclude setting is on
        if (config.getSetting('autoAllButton_excludeSeals') && itemHrid.startsWith('/items/seal_of_')) {
            return DONE;
        }

        // Item IS openable - find and click the "All" button, or try again once it is drawn
        return this.clickAllButton(container) ? DONE : RETRY;
    }

    /**
     * Find and click the "All" button in the container
     * @param {Element} container - Container element
     * @returns {boolean} Whether an All button was clicked
     */
    clickAllButton(container) {
        const buttons = container.querySelectorAll('button');

        for (const button of buttons) {
            if (button.textContent.trim() === 'All' && !button.disabled) {
                button.click();
                return true;
            }
        }
        return false;
    }

    /**
     * Find item HRID by name
     * @param {string} itemName - Item name
     * @param {Object} gameData - Game data
     * @returns {string|null} Item HRID or null if not found
     */
    findItemHrid(itemName, gameData) {
        // A game patch swaps a new copy into the data manager mid-session: rebuild from it
        if (!this.itemNameToHridCache || this.itemNameToHridSource !== gameData.itemDetailMap) {
            this.itemNameToHridCache = new Map();
            this.itemNameToHridSource = gameData.itemDetailMap;
            for (const [hrid, item] of Object.entries(gameData.itemDetailMap)) {
                if (item.name) {
                    this.itemNameToHridCache.set(item.name, hrid);
                }
            }
        }

        return this.itemNameToHridCache.get(itemName) || null;
    }

    /**
     * Disable the feature
     */
    disable() {
        tooltipObserver.unsubscribe('auto-all-button');
        for (const timer of this.pendingTimers.values()) {
            clearTimeout(timer);
        }
        this.pendingTimers.clear();
        for (const observer of this.contentObservers.values()) observer.disconnect();
        this.contentObservers.clear();
        this.processedContainers = new WeakSet();
        this.itemNameToHridCache = null;
    }
}

const autoAllButton = new AutoAllButton();

export default {
    name: 'Auto All Button',
    initialize: () => autoAllButton.initialize(),
    cleanup: () => autoAllButton.disable(),
};
