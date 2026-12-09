/**
 * Inventory Double-Click to Marketplace
 * Double-clicking an item in the inventory panel opens its Marketplace page, at the tile's enhancement level.
 * Navigation only: nothing is bought, sold or listed.
 */

import config from '../../core/config.js';
import { getIconHref, getItemHridFromIconHref } from '../../utils/game-lookups.js';
import { tileEnhancementLevel } from '../../utils/item-selector-dom.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';

const SETTING = 'inventoryDoubleClickMarket';
const TILE_SELECTOR = '[class*="Item_itemContainer"]';
const INVENTORY_SELECTOR = '[class*="Inventory_items"]';
const MODAL_SELECTOR = '[class*="Modal_modalContainer"], [role="dialog"]';
const ACTION_MENU_SELECTOR = '[class*="Item_actionMenu"]';

/**
 * The inventory item a double-click landed on.
 * Identified by its icon sprite (never its text, which is localized); modals and anything outside the
 * inventory panel (marketplace lists, loadouts, equipment) are not inventory tiles.
 * @param {EventTarget|null} target - The event target
 * @returns {{itemHrid: string, enhancementLevel: number}|null}
 */
function inventoryItemTarget(target) {
    // A fast double press on one of the item menu's own buttons is the game's, not a request to navigate
    if (target?.closest?.(ACTION_MENU_SELECTOR)) return null;
    const tile = target?.closest?.(TILE_SELECTOR);
    if (!tile || !tile.closest(INVENTORY_SELECTOR) || tile.closest(MODAL_SELECTOR)) return null;
    const itemHrid = getItemHridFromIconHref(getIconHref(tile, 'items_sprite'));
    if (!itemHrid) return null;
    return { itemHrid, enhancementLevel: tileEnhancementLevel(tile) };
}

class InventoryMarketDoubleClick {
    constructor() {
        this.isActive = false;
        this.handler = null;
        this.closeTimer = null;
        config.onSettingChange(SETTING, (value) => {
            if (value) this.initialize();
            else this.disable();
        });
    }

    /** Start listening for double-clicks */
    initialize() {
        if (this.isActive || !config.getSetting(SETTING)) return;
        this.handler = (event) => this.handleDoubleClick(event);
        // Capture phase, so the game's own handlers do not stop the event first
        document.addEventListener('dblclick', this.handler, true);
        this.isActive = true;
    }

    /**
     * @param {MouseEvent} event
     */
    handleDoubleClick(event) {
        if (!config.getSetting(SETTING)) return;
        if (event.button || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
        const target = inventoryItemTarget(event.target);
        if (!target) return;
        // An untradable item is refused by the wrapper; leave the game's own behavior alone then
        if (!navigateToMarketplace(target.itemHrid, target.enhancementLevel)) return;
        event.preventDefault();
        event.stopPropagation();
        // The first click of the double-click opened the item menu; close it if it stayed open
        clearTimeout(this.closeTimer);
        this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            if (!document.querySelector(ACTION_MENU_SELECTOR)) return;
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
        }, 0);
    }

    /** Stop listening and drop pending work */
    disable() {
        if (this.handler) {
            document.removeEventListener('dblclick', this.handler, true);
            this.handler = null;
        }
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
        this.isActive = false;
    }

    cleanup() {
        this.disable();
    }
}

const inventoryMarketDoubleClick = new InventoryMarketDoubleClick();

export default inventoryMarketDoubleClick;
