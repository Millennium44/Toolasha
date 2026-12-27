/**
 * Collection Navigation
 * Adds "View Action" and "Item Dictionary" buttons when clicking collection items.
 * Works for both collected items (injects into game popover) and uncollected items
 * (shows a custom popover since the game provides no interaction for those).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import { navigateToItem } from '../../utils/item-navigation.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';

/**
 * Get game object via React fiber tree traversal
 * @returns {Object|null} Game component instance
 */
function getGameObject() {
    const rootEl = document.getElementById('root');
    const rootFiber = rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;
    if (!rootFiber) return null;

    function find(fiber) {
        if (!fiber) return null;
        if (fiber.stateNode?.handleGoToMarketplace) return fiber.stateNode;
        return find(fiber.child) || find(fiber.sibling);
    }

    return find(rootFiber);
}

class CollectionNavigation {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.activePopover = null;
        this.outsideClickHandler = null;
        this.outsideClickTimer = null;
        this.escapeKeyHandler = null;
        this.itemNameToHridCache = null;
        this.itemNameToHridCacheSource = null;
        this.panelObserver = null;
        this.observedPanel = null;
    }

    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.isFeatureEnabled('collectionNavigation')) {
            return;
        }

        this.isInitialized = true;

        // Watch for uncollected (gray) collection tiles added to the DOM
        const unregisterTiles = domObserver.onClass('CollectionNavigation', 'Collection_collection', (tile) => {
            this.handleCollectionTile(tile);
        });
        this.unregisterHandlers.push(unregisterTiles);

        // Watch for the collection panel appearing so we can attach a rescan observer
        // (covers filter checkbox toggles that show/hide existing tiles without re-adding them).
        // The game's panel class is Collection_collectionContainer; the old
        // Collection_collections spelling is kept in case it returns.
        const unregisterPanel = domObserver.onClass(
            'CollectionNavigation',
            ['Collection_collectionContainer', 'Collection_collections'],
            (panel) => {
                this.attachPanelObserver(panel);
                this.rescanGrayTiles(panel);
            }
        );
        this.unregisterHandlers.push(unregisterPanel);

        // @run-at document-start: a panel or tiles rendered before the shared observer attaches
        // to document.body are invisible to the class watchers, so both catch-up scans wait for
        // the observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('CollectionNavigationCatchUp', () => {
                const existingPanel = document.querySelector(
                    '[class*="Collection_collectionContainer"], [class*="Collection_collections"]'
                );
                if (existingPanel) {
                    this.attachPanelObserver(existingPanel);
                }

                document.querySelectorAll('[class*="Collection_tierGray"]').forEach((tile) => {
                    this.handleCollectionTile(tile);
                });
            })
        );

        // Watch for collected item popovers (MuiTooltip containing Collection_actionMenu),
        // through the shared tooltip observer rather than a class handler of our own
        tooltipObserver.subscribe('CollectionNavigation', (tooltipEl, eventType, info) => {
            if (eventType !== 'opened' || !info?.isTooltipPopper) return;
            this.handleTooltip(tooltipEl);
        });
        this.unregisterHandlers.push(() => tooltipObserver.unsubscribe('CollectionNavigation'));
    }

    disable() {
        this.dismissPopover();
        this.unregisterHandlers.forEach((fn) => fn());
        this.unregisterHandlers = [];
        if (this.panelObserver) {
            this.panelObserver();
            this.panelObserver = null;
        }
        this.observedPanel = null;
        this.isInitialized = false;
    }

    /**
     * Attach a MutationObserver to the collection panel to catch filter toggles
     * that show/hide existing tiles without re-adding them to the DOM.
     *
     * `domObserver.onClass` fires again every time the game remounts the panel
     * (leaving the Collections screen and returning is enough), handing this a
     * new node each time. A guard keyed on "an observer already exists" rather
     * than "on this node" left the observer watching the old, detached node
     * forever after the first remount — tiles that loaded in after that point
     * never got their click handler attached until the whole feature cycled on
     * a character switch.
     * @param {Element} panel
     */
    attachPanelObserver(panel) {
        if (this.panelObserver) {
            if (this.observedPanel === panel) return; // Already attached to this node
            this.panelObserver();
        }
        this.observedPanel = panel;
        this.panelObserver = createMutationWatcher(
            panel,
            () => {
                this.rescanGrayTiles(panel);
            },
            { childList: true, subtree: true }
        );
    }

    /**
     * Scan all currently visible gray tiles in the panel and attach listeners to any not yet marked.
     * @param {Element} panel
     */
    rescanGrayTiles(panel) {
        const tiles = panel.querySelectorAll('[class*="Collection_tierGray"]');
        tiles.forEach((tile) => this.handleCollectionTile(tile));
    }

    /**
     * Attach click listener to uncollected (gray) tiles
     * @param {Element} tile
     */
    handleCollectionTile(tile) {
        // If we got a container instead of the tile itself, find the tile inside
        let targetTile = tile;
        if (!tile.className.includes('Collection_tierGray')) {
            targetTile = tile.querySelector('[class*="Collection_tierGray"]');
            if (!targetTile) {
                return;
            }
        }

        // Avoid duplicate listeners
        if (targetTile.dataset.mwiCollectionNav) {
            return;
        }
        targetTile.dataset.mwiCollectionNav = 'true';

        targetTile.style.cursor = 'pointer';

        targetTile.addEventListener('click', (event) => {
            // disable() does not remove this listener, so a tile already wired must do nothing once switched off
            if (!this.isInitialized) return;
            event.stopPropagation();

            const itemHrid = this.extractHridFromTile(targetTile);
            if (!itemHrid) {
                return;
            }

            this.showPopover(targetTile, itemHrid);
        });
    }

    /**
     * Show a custom popover for an uncollected item
     * @param {Element} tile - The collection tile element
     * @param {string} itemHrid - The item HRID
     */
    showPopover(tile, itemHrid) {
        this.dismissPopover();

        const itemDetails = dataManager.getItemDetails(itemHrid);
        const itemName = itemDetails?.name || itemHrid.split('/').pop().replace(/_/g, ' ');

        const rect = tile.getBoundingClientRect();

        const popover = document.createElement('div');
        popover.className = 'mwi-collection-popover';
        popover.style.cssText = `
            position: fixed;
            z-index: ${config.Z_FLOATING_PANEL};
            background: ${GAME_COLORS.background};
            border: 1px solid rgba(255,255,255,0.15);
            border-radius: 4px;
            padding: 8px;
            min-width: 160px;
            box-shadow: 0 4px 16px rgba(0,0,0,0.6);
        `;

        // Item name header
        const nameDiv = document.createElement('div');
        nameDiv.textContent = itemName;
        nameDiv.style.cssText = `
            font-weight: 600;
            font-size: 14px;
            color: #fff;
            margin-bottom: 8px;
            text-align: center;
        `;
        popover.appendChild(nameDiv);

        // View Action button
        const viewActionBtn = this.createNavButton('View Action', () => {
            this.dismissPopover();
            navigateToItem(itemHrid);
        });
        popover.appendChild(viewActionBtn);

        // Item Dictionary button
        const dictBtn = this.createNavButton('Item Dictionary', () => {
            this.dismissPopover();
            const game = getGameObject();
            const itemDetails = dataManager.getItemDetails(itemHrid);
            if (game?.handleOpenItemDictionary && itemDetails) {
                game.handleOpenItemDictionary(itemHrid);
            }
        });
        popover.appendChild(dictBtn);

        markToolashaSurface(popover, 'popover');
        document.body.appendChild(popover);
        this.activePopover = popover;

        // Position below the tile, aligned to its left edge
        const popoverWidth = 160;
        let left = rect.left;
        const top = rect.bottom + 4;

        // Keep within viewport horizontally
        if (left + popoverWidth > window.innerWidth) {
            left = window.innerWidth - popoverWidth - 8;
        }

        popover.style.left = `${left}px`;
        popover.style.top = `${top}px`;
        this.stopPopoverFollow = followAnchorOnScroll(popover, tile);

        // Dismiss on outside click
        this.outsideClickHandler = (e) => {
            if (!popover.contains(e.target) && e.target !== tile) {
                this.dismissPopover();
            }
        };
        const queuedHandler = this.outsideClickHandler;
        this.outsideClickTimer = setTimeout(() => {
            this.outsideClickTimer = null;
            if (this.outsideClickHandler !== queuedHandler) return;
            document.addEventListener('mousedown', this.outsideClickHandler);
        }, 0);

        // Dismiss on Escape
        this.escapeKeyHandler = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault(); // spent: a panel behind this stays open
                this.dismissPopover();
            }
        };
        document.addEventListener('keydown', this.escapeKeyHandler);
    }

    /**
     * Remove the active custom popover and clean up event listeners
     */
    dismissPopover() {
        this.stopPopoverFollow?.();
        this.stopPopoverFollow = null;
        if (this.activePopover) {
            this.activePopover.remove();
            this.activePopover = null;
        }

        if (this.outsideClickTimer !== null) {
            clearTimeout(this.outsideClickTimer);
            this.outsideClickTimer = null;
        }

        if (this.outsideClickHandler) {
            document.removeEventListener('mousedown', this.outsideClickHandler);
            this.outsideClickHandler = null;
        }

        if (this.escapeKeyHandler) {
            document.removeEventListener('keydown', this.escapeKeyHandler);
            this.escapeKeyHandler = null;
        }
    }

    /**
     * Inject navigation buttons into the game's collected-item popover
     * @param {Element} tooltipEl - MuiTooltip-popper element
     */
    handleTooltip(tooltipEl) {
        const actionMenu = tooltipEl.querySelector('[class*="Collection_actionMenu"]');
        if (!actionMenu) {
            return;
        }

        const nameEl = tooltipEl.querySelector('[class*="Collection_name"]');
        if (!nameEl) {
            return;
        }
        const itemName = nameEl.textContent.trim();

        // Guard against duplicate processing, keyed on the item name (mirrors
        // tooltip-prices.js and tooltip-consumables.js). tooltip-observer.js redelivers a
        // popper as freshly "opened" once it has genuinely left and returned to the
        // document — which is what happens when the game closes one item's popover and
        // reuses the same element to open the next item's. A guard keyed only on the
        // element left the FIRST item's buttons — with that item's hrid baked into their
        // click handlers — sitting in the SECOND item's popover, silently navigating to
        // the wrong item when clicked.
        if (tooltipEl.dataset.mwiCollectionEnhanced === itemName) {
            return;
        }

        // Item changed (or first visit) — remove any buttons injected for the previous
        // item so their stale, closed-over hrid can't be clicked from this popover.
        if (tooltipEl.dataset.mwiCollectionEnhanced) {
            actionMenu.querySelectorAll('.mwi-collection-nav-btn').forEach((btn) => btn.remove());
        }
        tooltipEl.dataset.mwiCollectionEnhanced = itemName;

        const itemHrid = this.extractItemHridFromName(itemName);
        if (!itemHrid) {
            return;
        }

        const viewActionBtn = this.createNavButton('View Action', () => {
            navigateToItem(itemHrid);
        });
        actionMenu.appendChild(viewActionBtn);

        const dictBtn = this.createNavButton('Item Dictionary', () => {
            const game = getGameObject();
            const itemDetails = dataManager.getItemDetails(itemHrid);
            if (game?.handleOpenItemDictionary && itemDetails) {
                game.handleOpenItemDictionary(itemHrid);
            }
        });
        actionMenu.appendChild(dictBtn);
    }

    /**
     * Extract item HRID from a collection tile's SVG use href
     * @param {Element} tile
     * @returns {string|null}
     */
    extractHridFromTile(tile) {
        const useEl = tile.querySelector('use');
        if (!useEl) {
            return null;
        }

        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
        if (!href) {
            return null;
        }

        const name = href.split('#')[1];
        if (!name) {
            return null;
        }

        return `/items/${name}`;
    }

    /**
     * Reverse-lookup item HRID from display name using dataManager
     * @param {string} itemName
     * @returns {string|null}
     */
    extractItemHridFromName(itemName) {
        const initData = dataManager.getInitClientData();
        if (!initData?.itemDetailMap) {
            return null;
        }

        if (this.itemNameToHridCache && this.itemNameToHridCacheSource === initData.itemDetailMap) {
            return this.itemNameToHridCache.get(itemName) || null;
        }

        const map = new Map();
        for (const [hrid, item] of Object.entries(initData.itemDetailMap)) {
            map.set(item.name, hrid);
        }

        if (map.size > 0) {
            this.itemNameToHridCache = map;
            this.itemNameToHridCacheSource = initData.itemDetailMap;
        }

        return map.get(itemName) || null;
    }

    /**
     * Create a button styled to match the game's collection popover buttons
     * @param {string} label
     * @param {Function} onClick
     * @returns {HTMLButtonElement}
     */
    createNavButton(label, onClick) {
        const btn = document.createElement('button');
        btn.className = 'Button_button__1Fe9z Button_fullWidth__17pVU mwi-collection-nav-btn';
        btn.textContent = label;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }
}

const collectionNavigation = new CollectionNavigation();

/** The singleton itself, for tests — the default export is the feature shell */
export { collectionNavigation };

export default {
    initialize: () => collectionNavigation.initialize(),
    disable: () => {
        try {
            return collectionNavigation.disable();
        } catch (error) {
            console.error('[Collection Navigation] Disable failed part-way:', error);
        } finally {
            collectionNavigation.isInitialized = false;
        }
    },
};
