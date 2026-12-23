/**
 * Marketplace Shortcuts Module
 * Adds a "Marketplace Action" dropdown to the inventory item submenu
 * with quick actions: Sell Now, Buy Now, New Sell Listing, New Buy Listing
 */

import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { setReactInputValue } from '../../utils/react-input.js';
import estimatedListingAge from './estimated-listing-age.js';
import { formatRelativeTime, formatWithSeparator } from '../../utils/formatters.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { isMobileMode } from '../../utils/mobile.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { GAME } from '../../utils/selectors.js';
import { serverNow } from '../../core/server-clock.js';

/** Press events kept inside the portaled panel so the game's click-away closer never sees them. */
const PANEL_PRESS_EVENTS = ['touchstart', 'touchend', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];

/** Native input value setter for triggering React state updates */
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;

/**
 * MarketplaceShortcuts class manages the dropdown in item submenus
 */
class MarketplaceShortcuts {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.timerRegistry = createTimerRegistry();
        this.itemNameToHridCache = null;
        this.closeHandler = null;
        this.escapeHandler = null;
        this.portalObserver = null;
        this.scrollHandler = null;
        this.resizeHandler = null;
        this.dropdowns = new Set();
        this.pendingQuantity = null;
        // Owner of pendingQuantity: the executeAction call that set it. A newer call, a failed opener or the
        // post-click window running out clears it, so it cannot fill an unrelated later form.
        this.actionSeq = 0;
        this.pendingIntent = null;
        this.addMode = false;
        this.lifecycleGeneration = 0;
    }

    /**
     * Initialize marketplace shortcuts feature
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Watch for item action menu popups
        const unregister = domObserver.onClass('MarketplaceShortcuts', 'Item_actionMenu', (actionMenu) => {
            this.injectDropdown(actionMenu);
        });
        this.unregisterHandlers.push(unregister);

        // Watch for marketplace modals to autofill quantity and inject quick input buttons
        const unregisterModal = domObserver.onClass('MarketplaceShortcuts_modal', 'Modal_modalContainer', (modal) => {
            this.autofillQuantity(modal);
            this.injectQuickInputButtons(modal);
            this.injectMultiplierButtons(modal);
            this.injectOwnedCount(modal);
            this.focusQuantityInput(modal);
        });
        this.unregisterHandlers.push(unregisterModal);

        this.closeHandler = () => this.closeAllDropdowns();
        document.addEventListener('click', this.closeHandler);

        this.escapeHandler = (event) => {
            if (event.key !== 'Escape') return;
            // Spent on an open dropdown: a panel behind it stays open
            if ([...this.dropdowns].some((wrapper) => wrapper._isDropdownOpen?.())) event.preventDefault();
            this.closeAllDropdowns();
        };
        document.addEventListener('keydown', this.escapeHandler);
    }

    /**
     * Watch for the game removing an item menu while one of its portaled panels is open.
     *
     * The panel lives in <body>, so React removing the native menu does not take it along; an
     * open one would be left floating. Only an open panel is visible, so the whole-document
     * observer runs only while one is — a closed orphan is swept by the next click or Escape.
     */
    watchOpenPortals() {
        if (this.portalObserver || !document.body) return;
        this.portalObserver = new MutationObserver(() => {
            this.removeDetachedDropdowns();
            this.stopWatchingPortalsIfIdle();
        });
        this.portalObserver.observe(document.body, { childList: true, subtree: true });

        // A fixed panel does not follow its toggle. Only a scroll that moves the toggle
        // closes it: the game scrolls unrelated boxes (chat) on its own.
        this.scrollHandler = (event) => this.closeDropdownsScrolledBy(event.target);
        document.addEventListener('scroll', this.scrollHandler, true);
        this.resizeHandler = () => this.closeAllDropdowns();
        window.addEventListener('resize', this.resizeHandler);
    }

    /**
     * Close the open panels whose toggle a scroll just moved.
     * @param {EventTarget} target - The element (or document) that scrolled
     */
    closeDropdownsScrolledBy(target) {
        const pageScrolled = target === document || target === document.documentElement || target === document.body;
        this.dropdowns.forEach((wrapper) => {
            if (!wrapper._isDropdownOpen?.()) return;
            if (pageScrolled || (target instanceof Node && target.contains(wrapper))) wrapper._closeDropdown?.();
        });
    }

    /** Remove the listeners that exist only while a panel is open. */
    removeOpenPortalListeners() {
        this.portalObserver?.disconnect();
        this.portalObserver = null;
        if (this.scrollHandler) document.removeEventListener('scroll', this.scrollHandler, true);
        this.scrollHandler = null;
        if (this.resizeHandler) window.removeEventListener('resize', this.resizeHandler);
        this.resizeHandler = null;
    }

    /**
     * Place an open panel under its toggle, or above it when the viewport has no room below,
     * and keep it horizontally inside the viewport.
     * @param {HTMLElement} toggle - The Marketplace Action button
     * @param {HTMLElement} panel - Its portaled panel, already displayed so it can be measured
     */
    positionPanel(toggle, panel) {
        const GAP = 4;
        const rect = toggle.getBoundingClientRect();
        const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
        const viewportHeight = window.innerHeight || document.documentElement.clientHeight;

        // A minimum, not a fixed width: at a larger Toolasha text size the zoomed buttons are wider than
        // the toggle, and a pinned width would clip them
        panel.style.minWidth = `${rect.width}px`;
        const width = Math.max(rect.width, panel.getBoundingClientRect().width || 0);
        panel.style.left = `${Math.max(0, Math.min(rect.left, viewportWidth - width))}px`;

        const height = panel.getBoundingClientRect().height || 0;
        let top = rect.bottom + GAP;
        if (top + height > viewportHeight) {
            const above = (rect.top ?? rect.bottom) - GAP - height;
            top = above >= 0 ? above : Math.max(0, viewportHeight - height);
        }
        panel.style.top = `${top}px`;
    }

    /** Disconnect the portal observer once no panel is open. */
    stopWatchingPortalsIfIdle() {
        for (const wrapper of this.dropdowns) {
            if (wrapper._isDropdownOpen?.()) return;
        }
        this.removeOpenPortalListeners();
    }

    /**
     * Close every marketplace action panel, including panels portaled outside their wrappers.
     */
    closeAllDropdowns(exceptWrapper = null) {
        this.removeDetachedDropdowns();
        this.dropdowns.forEach((wrapper) => {
            if (wrapper === exceptWrapper) return;
            wrapper._closeDropdown?.();
        });
    }

    /** Remove portals whose native item menu has been removed by the game. */
    removeDetachedDropdowns() {
        this.dropdowns.forEach((wrapper) => {
            if (wrapper.isConnected) return;
            wrapper._dropdownPanel?.remove();
            this.dropdowns.delete(wrapper);
        });
    }

    /**
     * Inject marketplace dropdown into the item action menu
     * @param {HTMLElement} actionMenu - The Item_actionMenu element
     */
    injectDropdown(actionMenu) {
        // Check if feature is enabled
        if (!config.getSetting('market_marketplaceShortcuts')) return;

        // Skip if already injected
        if (actionMenu.querySelector('.mwi-marketplace-dropdown')) {
            return;
        }

        // Get item name
        const nameEl = actionMenu.querySelector('[class*="Item_name"]');
        if (!nameEl) return;

        const itemName = nameEl.textContent.trim();
        const itemHrid = this.findItemHrid(itemName);
        if (!itemHrid) return;

        // Get enhancement level (e.g. "+3" → 3, absent → 0)
        let enhancementLevel = 0;
        const enhEl = actionMenu.querySelector('[class*="Item_enhancementLevel"]');
        if (enhEl) {
            const match = enhEl.textContent.match(/\+(\d+)/);
            if (match) {
                enhancementLevel = parseInt(match[1], 10);
            }
        }

        // Check tradeability
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return;

        const itemDetails = gameData.itemDetailMap[itemHrid];
        if (!itemDetails?.isTradable) return;

        // Find "View Marketplace" button
        const viewMarketplaceBtn = this.findButtonByText(actionMenu, 'View Marketplace');
        if (!viewMarketplaceBtn) return;

        // Build and insert dropdown
        const dropdown = this.buildDropdown(actionMenu, itemHrid, enhancementLevel);
        viewMarketplaceBtn.insertAdjacentElement('afterend', dropdown);
    }

    /**
     * Build the dropdown UI
     * @param {HTMLElement} actionMenu - The action menu container
     * @param {string} itemHrid - Item HRID for marketplace navigation
     * @param {number} enhancementLevel - Enhancement level (0 for base items)
     * @returns {HTMLElement} Dropdown wrapper element
     */
    buildDropdown(actionMenu, itemHrid, enhancementLevel = 0) {
        const wrapper = document.createElement('div');
        wrapper.classList.add('mwi-marketplace-dropdown');
        wrapper.style.cssText = 'position: relative; width: 100%;';

        // Create toggle button matching game button style
        const toggle = document.createElement('button');
        const existingBtn = actionMenu.querySelector('button');
        if (existingBtn) {
            toggle.className = existingBtn.className;
        }
        toggle.classList.add('mwi-marketplace-dropdown-toggle');
        toggle.style.cssText = 'display: flex; justify-content: space-between; align-items: center; width: 100%;';
        // Build top ask age subtitle if order book data is cached
        let ageHtml = '';
        const cacheEntry = estimatedListingAge.orderBooksCache[itemHrid];
        if (cacheEntry) {
            const orderBookData = cacheEntry.data || cacheEntry;
            const orderBooks = orderBookData?.orderBooks;
            if (orderBooks) {
                // Handle both array format (index = enhancement level) and object format
                const orderBook = Array.isArray(orderBooks)
                    ? orderBooks[enhancementLevel]
                    : orderBooks[enhancementLevel];
                const topAsk = orderBook?.asks?.[0];
                if (topAsk?.createdTimestamp) {
                    const ageMs = serverNow() - new Date(topAsk.createdTimestamp).getTime();
                    if (ageMs > 0) {
                        const ageStr = formatRelativeTime(ageMs);
                        ageHtml = `<div style="font-size: 0.7em; opacity: 0.7; margin-top: 1px;">Top ask: ~${ageStr}</div>`;
                    }
                }
            }
        }

        toggle.innerHTML =
            '<span style="flex: 1; text-align: center;">Marketplace Action' +
            ageHtml +
            '</span>' +
            '<span class="mwi-mp-chevron" style="font-size: 0.65em; transition: transform 0.15s; display: inline-block;">▼</span>';

        // Keep the toggle in the native action menu, but portal the panel to <body>. The
        // game's menu is an overflow-clipped scroll box, so a child panel cannot extend far
        // enough to show all four marketplace actions.
        const panel = document.createElement('div');
        panel.classList.add('mwi-marketplace-dropdown-panel');
        panel.style.cssText = `
            display: none;
            position: fixed;
            z-index: 9999;
            flex-direction: column;
            background: ${GAME_COLORS.background};
            border: 1px solid rgba(255, 255, 255, 0.15);
            border-radius: 6px;
            overflow: hidden;
            box-shadow: 0 6px 20px rgba(0, 0, 0, 0.6);
            padding: 4px;
            gap: 3px;
            box-sizing: border-box;
        `;

        // The panel lives outside the game's item menu, which closes on a touchend that reaches
        // document from outside it. Keep presses inside the panel from bubbling out, or a phone tap
        // removes the menu (and this panel) before the click lands. `click` is left alone.
        for (const type of PANEL_PRESS_EVENTS) panel.addEventListener(type, (e) => e.stopPropagation());

        // Action buttons
        const actions = [
            { label: 'Sell Now', type: 'sell', color: '#c2410c' },
            { label: 'Buy Now', type: 'buy', color: '#2fc4a7' },
            { label: 'New Sell Listing', type: 'sell-listing', color: '#9a3412' },
            { label: 'New Buy Listing', type: 'buy-listing', color: '#2fc4a7' },
        ];

        for (const action of actions) {
            const btn = document.createElement('button');
            btn.textContent = action.label;
            btn.style.cssText = `
                display: block;
                width: 100%;
                padding: 6px 12px;
                border: none;
                border-radius: 4px;
                cursor: pointer;
                font-size: 0.85rem;
                font-weight: 600;
                color: #fff;
                background: ${action.color};
                text-align: center;
                transition: opacity 0.15s;
            `;
            btn.addEventListener('mouseenter', () => {
                btn.style.opacity = '0.85';
            });
            btn.addEventListener('mouseleave', () => {
                btn.style.opacity = '1';
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                closePanel();
                // Dismiss the game's action menu by simulating Escape
                document.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'Escape',
                        code: 'Escape',
                        keyCode: 27,
                        which: 27,
                        bubbles: true,
                        cancelable: true,
                    })
                );
                this.executeAction(action.type, itemHrid, enhancementLevel);
            });
            panel.appendChild(btn);
        }

        // Toggle logic
        let open = false;

        const closePanel = () => {
            open = false;
            panel.style.display = 'none';
            const chevron = toggle.querySelector('.mwi-mp-chevron');
            if (chevron) chevron.style.transform = '';
            this.stopWatchingPortalsIfIdle();
        };

        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            const nextOpen = !open;
            if (nextOpen) this.closeAllDropdowns(wrapper);
            open = nextOpen;
            panel.style.display = open ? 'flex' : 'none';
            if (open) this.positionPanel(toggle, panel);
            const chevron = toggle.querySelector('.mwi-mp-chevron');
            if (chevron) chevron.style.transform = open ? 'rotate(180deg)' : '';
            if (open) this.watchOpenPortals();
            else this.stopWatchingPortalsIfIdle();
        });

        wrapper.appendChild(toggle);
        markToolashaSurface(panel, 'popover');
        document.body.appendChild(panel);
        wrapper._dropdownPanel = panel;
        wrapper._closeDropdown = closePanel;
        wrapper._isDropdownOpen = () => open;
        this.dropdowns.add(wrapper);
        return wrapper;
    }

    /**
     * The item the marketplace is showing right now, read off the page.
     * @returns {{itemHrid: string, enhancementLevel: number}|null} Null when the panel shows none (or none readable)
     */
    currentMarketItem() {
        const element = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (!element) return null;
        const itemHrid = itemHridFromIcon(element, dataManager.getInitClientData?.()?.itemDetailMap);
        if (!itemHrid) return null;
        const match = element.querySelector('[class*="Item_enhancementLevel"]')?.textContent.match(/\+(\d+)/);
        return { itemHrid, enhancementLevel: match ? parseInt(match[1], 10) : 0 };
    }

    /**
     * Execute a marketplace action
     * @param {string} actionType - 'sell', 'buy', 'sell-listing', 'buy-listing'
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level (0 for base items)
     */
    async executeAction(actionType, itemHrid, enhancementLevel = 0) {
        const generation = this.lifecycleGeneration;
        const seq = ++this.actionSeq;
        // A newer shortcut press, or teardown, revokes this run's pending openers.
        // The native marketplace can also move on without a shortcut press: once the page has shown the
        // requested item, showing a different one means the player navigated, and this run is theirs no longer.
        let reachedItem = false;
        const showsRequested = (current) =>
            current.itemHrid === itemHrid && current.enhancementLevel === (Number(enhancementLevel) || 0);
        reachedItem = Boolean(this.currentMarketItem() && showsRequested(this.currentMarketItem()));
        const isCancelled = () => {
            if (generation !== this.lifecycleGeneration || seq !== this.actionSeq) return true;
            const current = this.currentMarketItem();
            if (current && showsRequested(current)) reachedItem = true;
            return Boolean(reachedItem && current && !showsRequested(current));
        };
        // Never press a button while the page shows a different item than was asked for (it may not have
        // caught up with the navigation yet). An unreadable page is no evidence either way.
        const isReady = () => {
            const current = this.currentMarketItem();
            return !current || showsRequested(current);
        };
        // Quantity left over from an earlier shortcut belongs to that shortcut, not this one.
        this.pendingQuantity = null;
        this.pendingIntent = null;

        // Read quantity from item submenu input before navigating away
        const amountInput = document.querySelector('[class*="Item_amountInputContainer"] input');
        if (amountInput) {
            const qty = parseItemCount(amountInput.value, NaN);
            if (qty > 0) {
                this.pendingQuantity = qty;
            }
        }

        // If no quantity was captured, default to inventory count for sell actions
        if (!this.pendingQuantity && (actionType === 'sell' || actionType === 'sell-listing')) {
            const inventory = dataManager.characterItems || [];
            const match = inventory.find(
                (item) =>
                    item.itemHrid === itemHrid &&
                    (item.enhancementLevel || 0) === enhancementLevel &&
                    item.itemLocationHrid === '/item_locations/inventory'
            );
            if (match && match.count > 0) {
                this.pendingQuantity = match.count;
            }
        }

        // What the quantity belongs to; a modal for another item or the other side never consumes it
        if (this.pendingQuantity) {
            const sell = actionType === 'sell' || actionType === 'sell-listing';
            this.pendingIntent = { itemHrid, enhancementLevel: Number(enhancementLevel) || 0, sell, seq };
        }

        // Navigate to marketplace for this item
        navigateToMarketplace(itemHrid, enhancementLevel);

        // Wait for the marketplace panel to render
        await new Promise((r) => setTimeout(r, 300));
        if (isCancelled()) {
            // Cancelled by native navigation there is no newer shortcut to own the quantity; drop it
            if (generation === this.lifecycleGeneration && seq === this.actionSeq) {
                this.pendingQuantity = null;
                this.pendingIntent = null;
            }
            return;
        }

        let opened = false;
        try {
            switch (actionType) {
                case 'sell':
                    await this.clickInstantActionButton('Sell', 3000, isCancelled, isReady);
                    break;
                case 'buy':
                    await this.clickInstantActionButton('Buy', 3000, isCancelled, isReady);
                    break;
                case 'sell-listing':
                    await this.clickListingButton('+ New Sell Listing', 'Button_sell', 3000, isCancelled, isReady);
                    break;
                case 'buy-listing':
                    await this.clickListingButton('+ New Buy Listing', 'Button_buy', 3000, isCancelled, isReady);
                    break;
            }
            opened = true;
        } catch {
            // Instant sell/buy failed (no matching orders) — fall back to listing form
            if (!isCancelled()) {
                try {
                    if (actionType === 'sell') {
                        await this.clickListingButton('+ New Sell Listing', 'Button_sell', 3000, isCancelled, isReady);
                        opened = true;
                    } else if (actionType === 'buy') {
                        await this.clickListingButton('+ New Buy Listing', 'Button_buy', 3000, isCancelled, isReady);
                        opened = true;
                    }
                } catch {
                    opened = false;
                }
            }
        }

        // Nothing opened: the stored quantity has no form to fill and must not wait for a later unrelated one.
        if (!opened) {
            if (seq === this.actionSeq) {
                this.pendingQuantity = null;
                this.pendingIntent = null;
            }
            return;
        }
        // Opened: the modal observer consumes the quantity within moments; if it never does, drop it.
        this.timerRegistry.scheduleTimeout(() => {
            if (seq === this.actionSeq) {
                this.pendingQuantity = null;
                this.pendingIntent = null;
            }
        }, 3000);
    }

    /**
     * Find and click an instant action button (Sell/Buy) on the marketplace order book.
     * These buttons have text inside MarketplacePanel_actionButtonText divs.
     * @param {string} buttonText - 'Sell' or 'Buy'
     * @param {number} timeout - Max wait time in ms (default 3000)
     * @param {Function|null} isCancelled - Polled each tick; true stops the search without clicking
     * @param {Function|null} isReady - Polled each tick; false holds the click (the page shows another item)
     * @returns {Promise<void>}
     */
    async clickInstantActionButton(buttonText, timeout = 3000, isCancelled = null, isReady = null) {
        const start = Date.now();

        return new Promise((resolve, reject) => {
            const interval = setInterval(() => {
                if (isCancelled?.()) {
                    clearInterval(interval);
                    reject(new Error('Cancelled'));
                    return;
                }
                const actionTexts =
                    isReady && !isReady()
                        ? []
                        : document.querySelectorAll('[class*="MarketplacePanel_actionButtonText"]');
                for (const div of actionTexts) {
                    // Skip entries with SVGs (those are icon-only buttons)
                    if (!div.querySelector('svg') && div.textContent.trim() === buttonText) {
                        const parentBtn = div.closest('button');
                        if (parentBtn) {
                            clearInterval(interval);
                            parentBtn.click();
                            resolve();
                            return;
                        }
                    }
                }

                if (Date.now() - start > timeout) {
                    clearInterval(interval);
                    reject(new Error(`Timeout waiting for instant action button: ${buttonText}`));
                }
            }, 50);

            this.timerRegistry.registerInterval(interval);
        });
    }

    /**
     * Find and click a new listing button (+ New Sell Listing / + New Buy Listing).
     * These buttons use game's Button_sell or Button_buy CSS classes.
     * @param {string} buttonText - Full button text to match
     * @param {string} partialClass - Partial CSS class to match (e.g. 'Button_sell')
     * @param {number} timeout - Max wait time in ms (default 3000)
     * @param {Function|null} isCancelled - Polled each tick; true stops the search without clicking
     * @param {Function|null} isReady - Polled each tick; false holds the click (the page shows another item)
     * @returns {Promise<void>}
     */
    async clickListingButton(buttonText, partialClass, timeout = 3000, isCancelled = null, isReady = null) {
        const start = Date.now();

        return new Promise((resolve, reject) => {
            const interval = setInterval(() => {
                if (isCancelled?.()) {
                    clearInterval(interval);
                    reject(new Error('Cancelled'));
                    return;
                }
                const candidates = isReady && !isReady() ? [] : document.querySelectorAll(`[class*="${partialClass}"]`);
                for (const btn of candidates) {
                    if (btn.textContent.trim() === buttonText) {
                        clearInterval(interval);
                        btn.click();
                        resolve();
                        return;
                    }
                }

                if (Date.now() - start > timeout) {
                    clearInterval(interval);
                    reject(new Error(`Timeout waiting for listing button: ${buttonText}`));
                }
            }, 50);

            this.timerRegistry.registerInterval(interval);
        });
    }

    /**
     * Autofill quantity into a marketplace modal when it appears.
     * Delayed slightly to run after auto-click-max has processed the modal.
     * @param {HTMLElement} modal - Modal container element
     */
    autofillQuantity(modal) {
        if (!this.pendingQuantity) return;

        // Check if this is a marketplace action modal (Sell Now, Buy Now, or listing form)
        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        if (!header) return;

        const headerText = header.textContent.trim();
        const isMarketplaceModal =
            headerText.includes('Buy Now') ||
            headerText.includes('Buy Listing') ||
            headerText.includes('Sell Now') ||
            headerText.includes('Sell Listing');
        if (!isMarketplaceModal) return;

        // A quantity belongs to one shortcut: the other side's form, or another item's, is not its form
        const intent = this.pendingIntent;
        if (intent) {
            const sellModal = headerText.includes('Sell');
            if (sellModal !== intent.sell) return;
            const current = this.currentMarketItem();
            if (
                current &&
                (current.itemHrid !== intent.itemHrid || current.enhancementLevel !== intent.enhancementLevel)
            ) {
                this.pendingQuantity = null;
                this.pendingIntent = null;
                return;
            }
        }

        // Delay to run after auto-click-max which fires synchronously on modal appearance
        const qty = this.pendingQuantity;
        this.pendingQuantity = null;
        this.pendingIntent = null;

        // A value the player types before the fill lands is theirs; only real (trusted) input counts, the
        // game's own and other scripts' synthetic events do not
        let editedByPlayer = false;
        const noteEdit = (event) => {
            if (event.isTrusted) editedByPlayer = true;
        };
        modal.addEventListener('input', noteEdit, true);
        const wasConnected = modal.isConnected;

        this.timerRegistry.scheduleTimeout(() => {
            modal.removeEventListener('input', noteEdit, true);
            if (editedByPlayer || (wasConnected && !modal.isConnected)) return;
            // Nothing is written when the field cannot be identified: the
            // alternative was the old positional guess, which in a woken sell
            // modal is the price field. An unfilled quantity costs the player a
            // keystroke; a stack count typed into the price does not
            const quantityInput = this.findQuantityInput(modal);
            if (!quantityInput) return;

            nativeInputValueSetter.call(quantityInput, qty.toString());
            quantityInput.dispatchEvent(new Event('input', { bubbles: true }));
        }, 100);
    }

    /**
     * Auto-focus desktop buy quantities without opening a mobile keyboard.
     * Runs after autofill; never steals an editor the player already chose.
     * @param {HTMLElement} modal - Modal container element
     */
    focusQuantityInput(modal) {
        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        if (!header) return;

        const headerText = header.textContent.trim();
        if (
            !headerText.includes('Buy Now') &&
            !headerText.includes('Buy Listing')
            // !headerText.includes('Sell Now') &&
            // !headerText.includes('Sell Listing')
        ) {
            return;
        }

        // Delay to run after autofill (100ms) and quick input injection
        this.timerRegistry.scheduleTimeout(() => {
            if (!modal.isConnected || isMobileMode()) return;
            const quantityInput = this.findQuantityInput(modal);
            const active = document.activeElement;
            if (
                active !== quantityInput &&
                active?.matches('input, textarea, [contenteditable]:not([contenteditable="false"])')
            ) {
                return;
            }
            if (quantityInput) {
                quantityInput.focus();
                quantityInput.select();
            }
        }, 150);
    }

    /**
     * Inject quick input buttons (10, 100, 1000, + toggle) into a marketplace modal.
     * @param {HTMLElement} modal - Modal container element
     */
    injectQuickInputButtons(modal) {
        // Check setting
        if (!config.getSetting('market_quickInputButtons')) return;

        // Check if this is a marketplace modal
        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        if (!header) return;

        const headerText = header.textContent.trim();
        const isMarketplaceModal =
            headerText.includes('Buy Now') ||
            headerText.includes('Buy Listing') ||
            headerText.includes('Sell Now') ||
            headerText.includes('Sell Listing');
        if (!isMarketplaceModal) return;

        // Delay to let the modal fully render
        this.timerRegistry.scheduleTimeout(() => {
            // Skip if already injected
            if (modal.querySelector('.mwi-mp-quick-input')) return;

            const quantityInput = this.findQuantityInput(modal);
            if (!quantityInput) return;

            // Create button row
            const row = document.createElement('div');
            row.className = 'mwi-mp-quick-input';
            row.style.cssText =
                'display: flex; align-items: center; justify-content: center; gap: 2px; margin-top: 2px;';

            // + toggle button
            const addToggle = document.createElement('button');
            addToggle.textContent = '+';
            addToggle.title = 'Toggle add mode: click to accumulate counts instead of setting them';
            addToggle.style.cssText = `
                font-size: 11px;
                font-weight: 700;
                padding: 1px 5px;
                border-radius: 4px;
                border: 1px solid rgba(215, 183, 255, 0.3);
                background: transparent;
                color: rgba(215, 183, 255, 0.5);
                cursor: pointer;
                margin-right: 4px;
                line-height: 1.4;
                transition: background 0.15s, color 0.15s, border-color 0.15s;
            `;

            const applyToggleStyle = (active) => {
                if (active) {
                    addToggle.style.background = 'rgba(215, 183, 255, 0.2)';
                    addToggle.style.color = '#d7b7ff';
                    addToggle.style.borderColor = '#d7b7ff';
                } else {
                    addToggle.style.background = 'transparent';
                    addToggle.style.color = 'rgba(215, 183, 255, 0.5)';
                    addToggle.style.borderColor = 'rgba(215, 183, 255, 0.3)';
                }
            };

            applyToggleStyle(this.addMode);
            addToggle.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.addMode = !this.addMode;
                applyToggleStyle(this.addMode);
            });
            row.appendChild(addToggle);

            // Preset count buttons
            const defaults = [10, 100, 1000];
            const raw = config.getSettingValue('market_quickInputButtons_presets', '');
            const parsed = raw
                .split(',')
                .map((s) => parseInt(s.trim(), 10))
                .filter((n) => Number.isFinite(n) && n > 0);
            const presetValues = parsed.length > 0 ? [...new Set(parsed)].sort((a, b) => a - b).slice(0, 8) : defaults;
            for (const value of presetValues) {
                const btn = document.createElement('button');
                btn.textContent = value.toLocaleString();
                btn.className = 'mwi-quick-input-btn';
                btn.style.cssText = `
                    background-color: white;
                    color: black;
                    padding: 1px 6px;
                    margin: 1px;
                    border: 1px solid #ccc;
                    border-radius: 3px;
                    cursor: pointer;
                    font-size: 0.9em;
                `;
                btn.addEventListener('mouseenter', () => {
                    btn.style.backgroundColor = '#f0f0f0';
                });
                btn.addEventListener('mouseleave', () => {
                    btn.style.backgroundColor = 'white';
                });
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (this.addMode) {
                        const current = parseItemCount(quantityInput.value, 0);
                        setReactInputValue(quantityInput, current + value, { focus: true });
                    } else {
                        setReactInputValue(quantityInput, value, { focus: true });
                    }
                });
                row.appendChild(btn);
            }

            // Insert below the quantity input row (1 / input / Max)
            const inputRow = quantityInput.closest('div')?.parentElement?.parentElement;
            if (inputRow) {
                inputRow.insertAdjacentElement('afterend', row);
            }
        }, 150);
    }

    /**
     * Inject "owned: X" count into Buy Now / Buy Listing modals.
     * @param {HTMLElement} modal - Modal container element
     */
    injectOwnedCount(modal) {
        if (!config.getSetting('market_showOwnedInBuyModal')) return;

        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        if (!header) return;

        const headerText = header.textContent.trim();
        if (!headerText.includes('Buy Now') && !headerText.includes('Buy Listing')) return;

        this.timerRegistry.scheduleTimeout(() => {
            if (modal.querySelector('.mwi-owned-count')) return;

            // The dialog stays open while its enhancement level is changed, so the count is read again after
            // any press or typing in it
            const readOwned = () => this.readOwnedCount(modal);
            const count = readOwned();
            if (count === null) return;

            // Inject below the "Price" label area, before "Quantity"
            const quantityInput = this.findQuantityInput(modal);
            if (!quantityInput) return;

            // Find the Quantity label container
            const quantityRow = quantityInput.closest('div')?.parentElement?.parentElement;
            if (!quantityRow) return;

            const ownedEl = document.createElement('div');
            ownedEl.className = 'mwi-owned-count';
            ownedEl.style.cssText = `text-align: center; font-size: 13px; color: ${config.COLOR_TEXT_SECONDARY}; margin: 4px 0;`;
            ownedEl.innerHTML = `Owned: <span style="color: ${config.COLOR_ACCENT}; font-weight: 600;">${formatWithSeparator(count)}</span>`;
            quantityRow.insertAdjacentElement('beforebegin', ownedEl);

            const repaint = () => {
                if (!ownedEl.isConnected) return;
                const next = readOwned();
                if (next === null) return;
                const value = ownedEl.querySelector('span');
                const text = formatWithSeparator(next);
                if (value.textContent !== text) value.textContent = text;
            };
            modal.addEventListener('input', repaint, true);
            // The level buttons set the field through React, which fires no input event
            modal.addEventListener('click', () => this.timerRegistry.scheduleTimeout(repaint, 0), true);
        }, 100);
    }

    /**
     * How many of the dialog's item, at the enhancement level it asks for, are in the inventory.
     * @param {HTMLElement} modal - Modal container element
     * @returns {number|null} Null when the dialog names no item
     */
    readOwnedCount(modal) {
        // Extract item HRID from the SVG icon in the modal
        const useEl = modal.querySelector('svg use[href], svg use[xlink\\:href]');
        if (!useEl) return null;
        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
        if (!href) return null;
        const idMatch = href.match(/#(.+)$/);
        if (!idMatch) return null;
        const itemSlug = idMatch[1];
        const itemHrid = `/items/${itemSlug}`;

        // Determine enhancement level from modal (if present)
        let enhancementLevel = 0;
        const allInputs = modal.querySelectorAll('input');
        for (const input of allInputs) {
            const parent = input.closest('div');
            if (parent?.textContent?.includes('Enhancement Level')) {
                enhancementLevel = parseInt(input.value) || 0;
                break;
            }
        }

        // Look up inventory count for this specific item + enhancement level
        const inventory = dataManager.characterItems || [];
        let count = 0;
        for (const item of inventory) {
            if (
                item.itemHrid === itemHrid &&
                (item.enhancementLevel || 0) === enhancementLevel &&
                item.itemLocationHrid === '/item_locations/inventory'
            ) {
                count += item.count || 0;
            }
        }

        return count;
    }

    /**
     * Find the quantity input in a marketplace modal.
     *
     * Equipment items have several inputs (enhancement level, price, quantity),
     * so the right one is identified by the label its container carries — the
     * label is a *sibling* of the field's wrapper in the game's markup, so the
     * ancestor is walked outward a level at a time rather than read off
     * `closest('div')`.
     *
     * Answers null when nothing identifies the field, and never a positional
     * guess. It used to end in `return allInputs[0]`, and in a Sell Now modal
     * whose price control has been woken into a real input that first input is
     * the PRICE — so a modal this could not read handed its caller a price. The
     * caller that matters is the Bulk Sell strip's Confirm guard, which compares
     * that number against the queued count before pressing the game's own sell
     * button: fail-closed only by the accident of a price rarely equalling a
     * count, on the one feature in the script that sells for you. Every caller
     * already returns on null, so refusing is the shape they were written for.
     *
     * @param {HTMLElement} modal - Modal container element
     * @returns {HTMLInputElement|null} Quantity input element, or null when the
     *   field cannot be positively identified
     */
    findQuantityInput(modal) {
        // The game's own quantity row — reliable, and works whether the fields are
        // number inputs (pre-8/13 marketplace update) or typable text ones (after).
        const rowInput = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input');
        if (rowInput) return rowInput;

        // Any input, not just number — the fields are text since the update.
        const allInputs = Array.from(modal.querySelectorAll('input'));

        if (allInputs.length === 0) return null;
        // Not a positional guess: the price control sleeps as a display div
        // until it is clicked, so a marketplace modal carrying exactly one
        // input is carrying the quantity field and nothing else
        if (allInputs.length === 1) return allInputs[0];

        // Multiple inputs — find the one near "Quantity" text, not "Enhancement Level"
        for (let level = 0; level < 4; level++) {
            for (const input of allInputs) {
                let parent = input.parentElement;
                for (let j = 0; j < level && parent; j++) {
                    parent = parent.parentElement;
                }
                if (!parent) continue;

                const text = parent.textContent;
                if (text.includes('Quantity') && !text.includes('Enhancement Level')) {
                    return input;
                }
            }
        }

        return null;
    }

    /**
     * Find a button by its text content
     * @param {HTMLElement} container - Container to search in
     * @param {string} text - Button text to find
     * @returns {HTMLElement|null} Button element or null
     */
    findButtonByText(container, text) {
        const buttons = container.querySelectorAll('button');
        for (const btn of buttons) {
            if (btn.textContent.trim() === text) return btn;
        }
        return null;
    }

    /**
     * Find item HRID by name using game data
     * @param {string} itemName - Item display name
     * @returns {string|null} Item HRID or null
     */
    findItemHrid(itemName) {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return null;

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
     * Inject ÷2 and ×2 multiplier buttons into price and quantity rows.
     * @param {HTMLElement} modal - Modal container element
     */
    injectMultiplierButtons(modal) {
        if (!config.getSetting('market_multiplierButtons')) return;

        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        if (!header) return;

        const headerText = header.textContent.trim();
        const isMarketplaceModal =
            headerText.includes('Buy Now') ||
            headerText.includes('Buy Listing') ||
            headerText.includes('Sell Now') ||
            headerText.includes('Sell Listing');
        if (!isMarketplaceModal) return;

        this.timerRegistry.scheduleTimeout(() => {
            if (modal.querySelector('.mwi-mp-multiplier')) return;

            const priceRow = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
            const quantityRow = modal.querySelector('div[class*="MarketplacePanel_quantityInputs"]');

            for (const row of [priceRow, quantityRow]) {
                if (!row) continue;

                // The 8/14/2026 update rebuilt the price control as a display
                // div that only swaps its real <input> in when clicked, so "no
                // input in the row" no longer means "no field" — it means the
                // field is asleep. The buttons go in either way; each press
                // resolves the input at click time, waking the display first
                // when it has to.
                const hasField =
                    row.querySelector('input') || row.querySelector('div[class*="MarketplacePanel_priceDisplay"]');
                if (!hasField) continue;

                const withInput = (apply) => {
                    const input = row.querySelector('input');
                    if (input) {
                        apply(input);
                        return;
                    }
                    row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.click();
                    this.timerRegistry.scheduleTimeout(() => {
                        const revealed = row.querySelector('input');
                        if (revealed) apply(revealed);
                    }, 120);
                };

                const buttonContainers = row.querySelectorAll('div[class*="MarketplacePanel_buttonContainer"]');
                if (buttonContainers.length < 2) continue;

                const firstContainer = buttonContainers[0];
                const lastContainer = buttonContainers[buttonContainers.length - 1];

                const existingBtn = firstContainer.querySelector('button');
                const btnClass = existingBtn?.className || '';

                const divideWrapper = document.createElement('div');
                divideWrapper.className = firstContainer.className + ' mwi-mp-multiplier';
                const divideBtn = document.createElement('button');
                divideBtn.className = btnClass;
                divideBtn.textContent = '÷2';
                divideBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    withInput((input) => {
                        const current = parseItemCount(input.value, 0);
                        // Nothing to halve in an empty box; the floor of 1 would fill a price or
                        // quantity the player never entered
                        if (!(current > 0)) return;
                        setReactInputValue(input, Math.max(1, Math.floor(current / 2)));
                    });
                });
                divideWrapper.appendChild(divideBtn);

                const multiplyWrapper = document.createElement('div');
                multiplyWrapper.className = lastContainer.className + ' mwi-mp-multiplier';
                const multiplyBtn = document.createElement('button');
                multiplyBtn.className = btnClass;
                multiplyBtn.textContent = '×2';
                multiplyBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    withInput((input) => {
                        const current = parseItemCount(input.value, 0);
                        if (!(current > 0)) return;
                        setReactInputValue(input, current * 2);
                    });
                });
                multiplyWrapper.appendChild(multiplyBtn);

                firstContainer.insertAdjacentElement('beforebegin', divideWrapper);
                lastContainer.insertAdjacentElement('afterend', multiplyWrapper);
            }
        }, 100);
    }

    /**
     * Disable and cleanup
     */
    disable() {
        this.lifecycleGeneration += 1;
        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];

        if (this.closeHandler) {
            document.removeEventListener('click', this.closeHandler);
            this.closeHandler = null;
        }
        if (this.escapeHandler) {
            document.removeEventListener('keydown', this.escapeHandler);
            this.escapeHandler = null;
        }
        this.removeOpenPortalListeners();

        this.timerRegistry.clearAll();

        document.querySelectorAll('.mwi-marketplace-dropdown').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-marketplace-dropdown-panel').forEach((el) => el.remove());
        this.dropdowns.clear();
        document.querySelectorAll('.mwi-mp-quick-input').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-mp-multiplier').forEach((el) => el.remove());

        this.itemNameToHridCache = null;
        this.pendingQuantity = null;
        this.pendingIntent = null;
        this.addMode = false;
        this.isInitialized = false;
    }
}

const marketplaceShortcuts = new MarketplaceShortcuts();

// Auto-initialize (always enabled feature)
marketplaceShortcuts.initialize();

export default marketplaceShortcuts;
