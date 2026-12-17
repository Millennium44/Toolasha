/**
 * Open the Alchemy panel on one item and one alchemy tab.
 *
 * Shared by the Missing Materials "return to action" trip and the achievement
 * tier finisher. Both only navigate: nothing here presses an alchemy button.
 */

import dataManager from '../core/data-manager.js';
import { ALCHEMY_TAB_TYPES, getAlchemyTabElements } from '../features/alchemy/alchemy-tabs.js';
import { buildItemHash } from './item-hash.js';
import { findActionInput } from './action-panel-helper.js';
import { setReactInputValue } from './react-input.js';

const INVENTORY_LOCATION = '/item_locations/inventory';

/**
 * Open the Alchemy panel on an item.
 *
 * The game's own `handleAlchemizeItem` takes a stack hash and opens Alchemy with
 * that stack selected, which is the call its inventory menu makes; the hash is a
 * +0 stack in the bag. With no stack, or no such handler, the panel is opened on
 * the alchemy action alone.
 *
 * @param {Object} game - Game component instance
 * @param {{itemHrid: string, actionType: string|null}} ctx - The item and alchemy tab
 * @returns {boolean} Whether a navigation was made
 */
export function openAlchemyOnItem(game, ctx) {
    if (!game) return false;
    const inventory = dataManager.getInventory?.() || [];
    const stack = inventory.find(
        (item) =>
            item &&
            item.itemHrid === ctx.itemHrid &&
            (item.itemLocationHrid || INVENTORY_LOCATION) === INVENTORY_LOCATION &&
            !(Number(item.enhancementLevel) > 0) &&
            (item.count == null || item.count > 0)
    );
    const hash = stack
        ? stack.hash || buildItemHash(dataManager.getCurrentCharacterId?.(), INVENTORY_LOCATION, ctx.itemHrid, 0)
        : null;

    if (hash && typeof game.handleAlchemizeItem === 'function') {
        game.handleAlchemizeItem(hash);
        return true;
    }
    if (ctx.actionType && typeof game.handleGoToAction === 'function') {
        game.handleGoToAction(`/actions/alchemy/${ctx.actionType}`);
        return true;
    }
    return false;
}

/**
 * Select an alchemy tab (Coinify, Decompose, Transmute...) by its position, not its
 * translated label, once the panel's tab strip has mounted. A tab click is
 * navigation, so a plain click is enough. Fails soft: if the tab never appears the
 * player is left on whatever tab the game shows.
 *
 * @param {string} actionType - The tab, e.g. 'transmute'
 * @param {(fn: Function, ms: number) => void} schedule - The caller's timer registry `scheduleTimeout`,
 *   so its teardown cancels the wait
 * @param {() => boolean} [stillWanted] - Checked before each try; false stops the wait
 * @returns {Promise<void>}
 */
export async function selectAlchemyTab(actionType, schedule, stillWanted = () => true) {
    const index = ALCHEMY_TAB_TYPES.indexOf(String(actionType).toLowerCase());
    if (index < 0) return;
    for (let i = 0; i < 20; i++) {
        if (!stillWanted()) return;
        const tab = getAlchemyTabElements()[index];
        if (tab) {
            if (tab.getAttribute('aria-selected') !== 'true') tab.click();
            return;
        }
        await new Promise((resolve) => {
            schedule(resolve, 100);
        });
    }
}

const ALCHEMY_PANEL_SELECTOR = '[class*="SkillActionDetail_alchemyComponent"]';

/**
 * The item the open Alchemy panel has selected, from its input tile's icon. Plain +0 stacks only: an
 * enhanced selection or an icon-less input reads as null (nothing is filled for those).
 * @param {Element} panel - The alchemy component
 * @returns {string|null} The hrid
 */
export function selectedAlchemyItem(panel) {
    const container = panel.querySelector(
        '[class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"]'
    );
    if (!container) return null;
    if (/\+\d+/.test(container.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '')) return null;
    const use = container.querySelector('svg use');
    const itemId = (use?.getAttribute('href') || use?.getAttribute('xlink:href') || '').split('#')[1];
    return itemId ? `/items/${itemId}` : null;
}

/**
 * Put a count in the Alchemy panel's Repeat box, once the panel shows the wanted item. Fills the count
 * only: nothing here presses Start, and the catalyst slot is left as the player has it. Fails soft.
 *
 * @param {string} itemHrid - The item the panel must have selected
 * @param {number} count - The Repeat count
 * @param {(fn: Function, ms: number) => void} schedule - The caller's timer registry `scheduleTimeout`
 * @param {() => boolean} [stillWanted] - Checked before each try; false stops the wait
 * @returns {Promise<boolean>} Whether the count was filled
 */
export async function fillAlchemyCount(itemHrid, count, schedule, stillWanted = () => true) {
    const wanted = Math.max(0, Math.ceil(Number(count) || 0));
    if (!itemHrid || wanted <= 0) return false;
    // About three seconds for the panel to mount and show the item
    for (let i = 0; i < 30; i++) {
        if (!stillWanted()) return false;
        const panel = document.querySelector(ALCHEMY_PANEL_SELECTOR);
        const input = panel ? findActionInput(panel) : null;
        if (input && selectedAlchemyItem(panel) === itemHrid) {
            setReactInputValue(input, String(wanted), { focus: false });
            return true;
        }
        await new Promise((resolve) => {
            schedule(resolve, 100);
        });
    }
    return false;
}
