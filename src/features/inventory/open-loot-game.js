/**
 * The game's item popup and "Opened Loot" window, as the custom tabs' walks read and set them.
 *
 * Kept apart from the walk so its state machine can be tested against drawn markup. Everything here reads the live
 * DOM when called. Tiles are told by their icon, buttons by position, class and the number they print, never by
 * English text.
 */

import dataManager from '../../core/data-manager.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { openableNow } from '../../utils/open-loot-items.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { setReactInputValue } from '../../utils/react-input.js';

const MENU_SELECTOR = '[class*="Item_actionMenu"]';
const SELECTED_SELECTOR = '[class*="Inventory_items"] [class*="Item_selected"]';
const TILE_SELECTOR = '[class*="Inventory_items"] [class*="Item_itemContainer"]';

/** @returns {HTMLElement[]} The game's "Opened Loot" windows on the page */
export function lootModals(root = document) {
    return [...root.querySelectorAll('[class*="Modal_modalContainer"]')].filter((modal) =>
        modal.querySelector('[class*="Inventory_gainedItems"]')
    );
}

/**
 * Close the game's "Opened Loot" window if it is up (client state).
 * @returns {boolean} Whether a close button was pressed
 */
export function closeLootModal(root = document) {
    for (const modal of lootModals(root)) {
        const buttons = [...modal.querySelectorAll('button')].filter((b) => !/(^|\s)mwi-/.test(b.className));
        const close = modal.querySelector('[class*="Modal_closeButton"]') || (buttons.length === 1 ? buttons[0] : null);
        return close ? clickThroughReact(close, { reactFirst: true }) !== 'none' : false;
    }
    return false;
}

/**
 * Where the game's open dialogs are. The frame is measured: its container covers the whole screen.
 * @returns {DOMRect[]} One for each dialog on screen
 */
export function dialogRects(root = document) {
    return [...root.querySelectorAll('[class*="Modal_modalContainer"] [class*="Modal_modal__"]')]
        .map((frame) => frame.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0);
}

/** @returns {HTMLElement[]} Every item popup on the page */
export function itemMenus(root = document) {
    return [...root.querySelectorAll(MENU_SELECTOR)];
}

/**
 * Close the game's item popups with a press outside them. A fallback for a popup the player's own press left up:
 * whether the game obeys an untrusted one is not known, so the caller checks (`itemMenus`), and a popup may fade
 * before it leaves the page.
 */
export function dismissItemMenus(root = document) {
    if (!itemMenus(root).length) return false;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Kind = type.startsWith('pointer') ? window.PointerEvent || MouseEvent : MouseEvent;
        root.body.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, button: 0 }));
    }
    return true;
}

/**
 * The open popup of an item's +0 stack, or null.
 *
 * The popup carries no icon, only the item's name in the player's language. A name in the game data decides; a
 * translated one matches nothing there, and then the tile the game marks as selected says whose popup it is, but
 * only while one popup is up: a left over one would pass the same test. The newest matching popup wins.
 * @param {string} hrid
 * @returns {HTMLElement|null}
 */
export function findItemMenu(hrid, root = document) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    const menus = itemMenus(root);
    for (const menu of [...menus].reverse()) {
        if (Number(menu.querySelector('[class*="Item_enhancementLevel"]')?.textContent.replace('+', '')) > 0) continue;
        const name = menu.querySelector('[class*="Item_name"]')?.textContent.trim();
        if (!name) continue;
        if (name === itemDetailMap?.[hrid]?.name) return menu;
        if (menus.length > 1 || Object.values(itemDetailMap || {}).some((item) => item?.name === name)) continue;
        const selected = root.querySelector(SELECTED_SELECTOR);
        if (itemHridFromIcon(selected, itemDetailMap) === hrid) return menu;
    }
    return null;
}

/**
 * Click the item's +0 inventory tile so the game shows its popup (client state). A tile on screen is preferred; a
 * closed custom tab hides its tiles, and the click still reaches a hidden one.
 * @param {string} hrid
 * @returns {boolean} Whether a tile was found
 */
export function clickInventoryTile(hrid, root = document) {
    const matches = inventoryTiles(hrid, root);
    const tile = matches.find((t) => t.getClientRects().length > 0) || matches[0];
    if (!tile) return false;
    (tile.querySelector('[class*="Item_item"]') || tile).dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true })
    );
    return true;
}

/** The item's +0 inventory tiles, told by their icon */
function inventoryTiles(hrid, root) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    return [...root.querySelectorAll(TILE_SELECTOR)].filter(
        (tile) =>
            itemHridFromIcon(tile, itemDetailMap) === hrid &&
            !(Number(tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent.replace('+', '')) > 0)
    );
}

/**
 * Open exactly one of a chest: the right click of its +0 tile, through the tile's own React handler. No popup.
 *
 * The same handler learns a book or equips gear when the item cannot be opened, so it is called only for loot with
 * its key held, on a tile whose icon is that item. A tile with no handler (not the game's own node) is passed over.
 * @param {string} hrid
 * @returns {boolean} Whether the handler was called; false means nothing was sent
 */
export function rightClickOpenTile(hrid, root = document) {
    if (!(openableNow(hrid).count > 0)) return false;
    const tiles = inventoryTiles(hrid, root);
    // On screen first; a closed custom tab only hides its tiles
    tiles.sort((a, b) => Number(b.getClientRects().length > 0) - Number(a.getClientRects().length > 0));
    return tiles.some(
        (tile) =>
            clickThroughReact(tile.querySelector('[class*="Item_item__"]') || tile, { rightClick: true }) !== 'none'
    );
}

/** @param {HTMLElement} menu @returns {HTMLInputElement|null} The popup's amount box */
export function amountInput(menu) {
    return menu?.querySelector('[class*="Item_amountInputContainer"] input') || menu?.querySelector('input') || null;
}

/**
 * Put an amount in the popup's box.
 * @param {HTMLElement} menu
 * @param {number} count
 * @returns {boolean} True when the box already held it
 */
export function setAmount(menu, count) {
    const input = amountInput(menu);
    if (!input) return false;
    if (Number(input.value) === count) return true;
    setReactInputValue(input, String(count), { focus: false, dispatchChange: true });
    return false;
}

/**
 * The game's Open button for `count`: the one button of the popup, not one of ours or a sell button, whose label has
 * words and whose first number is the count ("Open 21", "Open 4227 (Keys: 99992)"). The "1" quick button has no
 * words. Anything but exactly one such button is ambiguous.
 *
 * @param {HTMLElement} menu
 * @param {number} count
 * @returns {HTMLButtonElement|null}
 */
export function findOpenButton(menu, count) {
    const found = [...(menu?.querySelectorAll('button') || [])].filter((button) => {
        const classes = String(button.className || '');
        if (/(^|\s)(mwi-|toolasha-)/.test(classes) || classes.includes('Button_sell')) return false;
        const label = button.textContent || '';
        const first = label.match(/\d+(?:[,.\s'’]\d{3})*/);
        return /\p{L}/u.test(label) && Boolean(first) && Number(first[0].replace(/\D/g, '')) === count;
    });
    return found.length === 1 ? found[0] : null;
}

/**
 * The game's Learn button in a book's popup: the one right after the amount box's "1" and "All". Told by where it
 * sits, since its label is in the player's language and changes with whether the ability is already learned.
 *
 * @param {HTMLElement} menu
 * @returns {HTMLButtonElement|null}
 */
export function findLearnButton(menu) {
    const input = amountInput(menu);
    if (!input) return null;
    const after = [...menu.querySelectorAll('button')].filter(
        (button) =>
            input.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING &&
            !/(^|\s)(mwi-|toolasha-)/.test(String(button.className || ''))
    );
    const [one, , learn] = after;
    // Anything but "1" first means this is not the popup as measured: press nothing
    if (one?.textContent.trim() !== '1' || !learn) return null;
    if (String(learn.className || '').includes('Button_sell') || !/\p{L}/u.test(learn.textContent || '')) return null;
    return learn;
}
