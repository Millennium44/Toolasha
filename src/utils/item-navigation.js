/**
 * Item Navigation Utilities
 * Handles Alt+click navigation to crafting/gathering actions or item dictionary
 */

import dataManager from '../core/data-manager.js';
import { openAlchemyOnItem } from './alchemy-navigation.js';
import { isBetterGatheringSource } from './gathering-source.js';

/**
 * Open the Alchemy panel with one item already selected, through the game's own item-menu handler
 * (`handleAlchemizeItem`). Navigation only: nothing is pressed. With no such stack in the bag the game
 * cannot select it, and the panel opens on the alchemy action alone.
 *
 * @param {string} itemHrid - The item to put in the slot
 * @param {string} alchemyType - The tab, e.g. `decompose`
 * @returns {{opened: boolean, selected: boolean}} Whether the game was navigated, and whether an item was
 *   selected for the player (false when it is not held or the handler is missing)
 */
export function navigateToAlchemyItem(itemHrid, alchemyType) {
    const game = getGameObject();
    if (!game) return { opened: false, selected: false };
    const held = (dataManager.getInventory?.() || []).some(
        (item) =>
            item?.itemHrid === itemHrid &&
            (!item.itemLocationHrid || item.itemLocationHrid === '/item_locations/inventory') &&
            !(Number(item.enhancementLevel) > 0) &&
            (item.count == null || item.count > 0)
    );
    const opened = openAlchemyOnItem(game, { itemHrid, actionType: alchemyType });
    return { opened, selected: opened && held && typeof game.handleAlchemizeItem === 'function' };
}

/**
 * Get game object via React fiber tree traversal
 * @returns {Object|null} Game component instance
 */
export function getGameObject() {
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

/**
 * Find which action produces a given item
 * Prioritizes production actions over gathering actions
 * @param {string} itemHrid - Item HRID to search for
 * @param {Object} [options]
 * @param {Function} [options.canGather] - (action) => boolean; gathering actions it refuses are not offered
 * @returns {Object|null} { actionHrid, type: 'production'|'gathering' } or null
 */
export function findActionForItem(itemHrid, { canGather = () => true } = {}) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) {
        return null;
    }

    const itemSlug = itemHrid.split('/').pop();

    // First pass: Look for production actions (outputItems)
    const productionMatches = [];
    for (const [actionHrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.outputItems?.some((item) => item.itemHrid === itemHrid)) {
            productionMatches.push(actionHrid);
        }
    }
    if (productionMatches.length > 0) {
        const exact = productionMatches.find((a) => a.split('/').pop() === itemSlug);
        return { actionHrid: exact || productionMatches[0], type: 'production' };
    }

    // Second pass: Look for gathering actions (dropTable)
    const gatheringMatches = [];
    for (const [actionHrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.dropTable?.some((drop) => drop.itemHrid === itemHrid) && canGather(action)) {
            gatheringMatches.push(actionHrid);
        }
    }
    if (gatheringMatches.length > 0) {
        const exact = gatheringMatches.find((a) => a.split('/').pop() === itemSlug);
        // Otherwise the action that yields the most of it, not whichever the map lists first
        let best = gatheringMatches[0];
        for (const candidate of gatheringMatches) {
            if (
                isBetterGatheringSource(gameData.actionDetailMap[best], gameData.actionDetailMap[candidate], itemHrid)
            ) {
                best = candidate;
            }
        }
        return { actionHrid: exact || best, type: 'gathering' };
    }

    return null;
}

/**
 * Open the game's Item Dictionary for an item.
 * @param {string} itemHrid - Item HRID to open
 * @returns {boolean} True if the dictionary was opened
 */
export function openItemDictionary(itemHrid) {
    const game = getGameObject();
    if (!game?.handleOpenItemDictionary) {
        return false;
    }
    // Validate HRID exists before passing to game (invalid HRIDs crash renderDescription)
    if (!dataManager.getItemDetails(itemHrid)) {
        return false;
    }
    game.handleOpenItemDictionary(itemHrid);
    return true;
}

/**
 * Open the game on an action.
 *
 * The same `handleGoToAction` {@link navigateToItem} already reaches for, exposed
 * on its own for callers that know the action rather than the item — a plan step
 * that says "Train Cheesesmithing 105 → 108 — Griffin Bulwark ★" knows exactly
 * which action it means, and re-deriving it from an item would be a guess.
 *
 * Enhancing has one action (`/actions/enhancing/enhance`), so the enhancing
 * screen is reached the same way rather than through a handler of its own.
 *
 * ## A combat zone hrid (`/actions/combat/*`) does not land on the zone's panel
 *
 * Measured live: `handleGoToAction` opens the **Combat Zones list** for a
 * combat hrid, never the zone's own detail panel — that only mounts once the
 * zone's tile is clicked there. This function returns as soon as navigation is
 * requested (its non-combat callers depend on that), so it cannot chase the
 * click itself. A caller that may be handed a combat hrid — anything ranking
 * combat as an earning method, for instance — should not call this directly
 * for that case; use `openCombatZoneAtTier` (`utils/combat-zone-open.js`)
 * instead, which drives the whole sequence (navigate, wait for the list, click
 * the tile, wait for the panel, optionally set the tier) and is the one place
 * that sequence is implemented.
 *
 * @param {string} actionHrid - Action HRID, e.g. `/actions/cheesesmithing/griffin_bulwark`
 * @returns {boolean} True if the game was navigated, false if it could not be
 */
export function navigateToAction(actionHrid) {
    if (typeof actionHrid !== 'string' || !actionHrid.startsWith('/actions/')) {
        return false;
    }

    const game = getGameObject();
    if (!game?.handleGoToAction) {
        return false;
    }

    game.handleGoToAction(actionHrid);
    return true;
}

/**
 * Open the Enhancing screen with one owned stack already selected.
 *
 * The game's own `handleEnhanceItem` (the item menu's "Enhance" entry) takes an
 * item hash and preselects exactly that stack. It has no target level. The
 * picker only accepts inventory stacks and the handler dereferences the stack it
 * looks up without a null check, so a hash for a worn piece or a stack that is
 * gone is refused here rather than handed over.
 *
 * @param {string} itemHash - `characterId::/item_locations/inventory::itemHrid::level`
 * @returns {boolean} True if the game was navigated
 */
export function navigateToEnhanceItem(itemHash) {
    if (typeof itemHash !== 'string' || !itemHash.includes('::/item_locations/inventory::')) {
        return false;
    }

    const game = getGameObject();
    if (typeof game?.handleEnhanceItem !== 'function') {
        return false;
    }

    game.handleEnhanceItem(itemHash);
    return true;
}

/**
 * Navigate to the action page for an item, or item dictionary if no action found
 * @param {string} itemHrid - Item HRID to navigate to
 * @returns {boolean} True if navigation was attempted, false if game API unavailable
 */
export function navigateToItem(itemHrid) {
    const game = getGameObject();
    if (!game) {
        return false;
    }

    // Try to find action that produces this item
    const actionInfo = findActionForItem(itemHrid);

    if (actionInfo && game.handleGoToAction) {
        // Navigate to the action page
        game.handleGoToAction(actionInfo.actionHrid);
        return true;
    } else if (game.handleOpenItemDictionary) {
        // Validate HRID exists before passing to game (invalid HRIDs crash renderDescription)
        const itemDetails = dataManager.getItemDetails(itemHrid);
        if (!itemDetails) {
            return false;
        }
        game.handleOpenItemDictionary(itemHrid);
        return true;
    }

    return false;
}
