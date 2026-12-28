/**
 * The game's Alchemy panel, as the transmute queue walk reads and sets it.
 *
 * Kept apart from the walk so the walk's state machine can be tested against a drawn panel without a React tree.
 * Everything here reads the live DOM at the moment it is called; nothing is cached across renders.
 *
 * - The item and the tab are read off the panel (`selectedAlchemyItem`, `readAlchemyTabType`), by sprite and position.
 * - Repeat ∞ is typed the way the Max quick input types it for a gathering action (`setReactInputValue(input, '∞')`).
 * - The catalyst is chosen through the catalyst picker's own `selectItemHandler` prop with the catalyst stack's
 *   hash, the way the talisman controls choose an orb (`talisman-step-controls.js` selectOrb), and taken out
 *   through the `removeItemHandler` prop beside it. Client state only: nothing reaches the server until Add Queue
 *   is pressed, and the slot changes only on the player's own press in the walk.
 * - Add Queue is the one enabled button in the panel's button strip that is not the green (Start Now) one. When the
 *   strip does not hold exactly one green and one other button, nothing is pressed.
 */

import dataManager from '../../core/data-manager.js';
import { readAlchemyTabType } from './alchemy-tabs.js';
import { readSlottedCatalyst } from './alchemy-catalyst-check.js';
import { selectedAlchemyItem } from '../../utils/alchemy-navigation.js';
import { findActionInput } from '../../utils/action-panel-helper.js';
import { buildItemHash } from '../../utils/item-hash.js';
import { fiberFor } from '../../utils/react-click.js';
import { setReactInputValue } from '../../utils/react-input.js';

export const ALCHEMY_PANEL_SELECTOR = '[class*="SkillActionDetail_alchemyComponent"]';
const BUTTONS_SELECTOR = '[class*="SkillActionDetail_buttonsContainer"]';
const CATALYST_SLOT_SELECTOR = '[class*="SkillActionDetail_catalystItemInputContainer"]';
const INVENTORY = '/item_locations/inventory';
/** What the game's Repeat box shows for an endless row */
export const INFINITE = '∞';

/**
 * What the open Alchemy panel shows now.
 * @param {Document|Element} [root=document]
 * @returns {{panel: Element|null, itemHrid: string|null, tab: string|null, infinite: boolean,
 *   catalyst: string|null|undefined}} `catalyst` is null for an empty slot and undefined when it cannot be read
 */
export function readTransmuteSetup(root = document) {
    const panel = root.querySelector(ALCHEMY_PANEL_SELECTOR);
    if (!panel) return { panel: null, itemHrid: null, tab: null, infinite: false, catalyst: undefined };
    const input = findActionInput(panel);
    return {
        panel,
        itemHrid: selectedAlchemyItem(panel),
        tab: readAlchemyTabType(),
        infinite: input?.value === INFINITE,
        catalyst: readSlottedCatalyst(panel),
    };
}

/**
 * Put ∞ in the panel's Repeat box.
 * @param {Element} panel
 * @returns {boolean} Whether a box was found and written
 */
export function setRepeatInfinite(panel) {
    const input = panel ? findActionInput(panel) : null;
    if (!input) return false;
    if (input.value !== INFINITE) setReactInputValue(input, INFINITE, { focus: false });
    return true;
}

/**
 * The catalyst picker's own props, from the React tree under the catalyst slot. Rooted at that slot, never the
 * panel: the item slot has its own, different handlers.
 * @param {Element} panel
 * @param {Array<string>} names - Handler props that must all be on one props object
 * @returns {Object|null}
 */
function catalystSlotProps(panel, names) {
    const slot = panel?.querySelector(CATALYST_SLOT_SELECTOR);
    const root = slot ? fiberFor(slot) : null;
    if (!root) return null;
    const stack = [root.child];
    let guard = 0;
    while (stack.length && guard++ < 5000) {
        const fiber = stack.pop();
        if (!fiber) continue;
        const props = fiber.memoizedProps;
        if (names.every((name) => typeof props?.[name] === 'function')) return props;
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
    }
    return null;
}

/**
 * Choose a held catalyst in the panel's catalyst slot (client state).
 * @param {Element} panel
 * @param {string} catalystHrid
 * @returns {boolean} Whether the picker's handler was called
 */
export function selectCatalyst(panel, catalystHrid) {
    if (!panel || !catalystHrid) return false;
    const handler = catalystSlotProps(panel, ['selectItemHandler'])?.selectItemHandler;
    if (!handler) return false;
    const stack = (dataManager.getInventory?.() || []).find(
        (item) =>
            item?.itemHrid === catalystHrid &&
            (item.itemLocationHrid || INVENTORY) === INVENTORY &&
            !(Number(item.enhancementLevel) > 0) &&
            (Number(item.count) || 0) > 0
    );
    if (!stack) return false;
    const hash = stack.hash || buildItemHash(dataManager.getCurrentCharacterId?.(), INVENTORY, catalystHrid, 0);
    if (!hash) return false;
    try {
        handler(hash);
        return true;
    } catch (error) {
        console.error('[TransmuteQueueWalk] Catalyst select failed:', error);
        return false;
    }
}

const REMOVE_PROPS = ['selectItemHandler', 'removeItemHandler'];

/**
 * Whether the catalyst slot can be emptied here (false after a game update that moves the handler).
 * @param {Element} panel
 * @returns {boolean}
 */
export function canRemoveCatalyst(panel) {
    return catalystSlotProps(panel, REMOVE_PROPS) !== null;
}

/**
 * Empty the panel's catalyst slot (client state).
 * @param {Element} panel
 * @returns {boolean} Whether the slot's remove handler was called
 */
export function removeCatalyst(panel) {
    const props = catalystSlotProps(panel, REMOVE_PROPS);
    if (!props) return false;
    try {
        props.removeItemHandler();
        return true;
    } catch (error) {
        console.error('[TransmuteQueueWalk] Catalyst remove failed:', error);
        return false;
    }
}

/** @param {Element} button @returns {boolean} */
function isGreen(button) {
    return typeof button.className === 'string' && button.className.includes('Button_success');
}

/** @param {Element} button @returns {boolean} */
export function isDisabledButton(button) {
    return (
        !button ||
        button.disabled === true ||
        button.getAttribute?.('aria-disabled') === 'true' ||
        (typeof button.className === 'string' && button.className.includes('Mui-disabled'))
    );
}

/**
 * The game's Add Queue button in an alchemy panel, told apart from Start Now by elimination: the strip's green button
 * is Start Now, and Add Queue is the one other button. Anything else (one button, three, two green) is ambiguous and
 * answers null, because pressing Start Now by mistake would replace what the player is running.
 *
 * @param {Element} panel
 * @returns {{button: Element|null, reason: string}} `reason` is '' when found
 */
export function findAddQueueButton(panel) {
    const strip = panel?.querySelector(BUTTONS_SELECTOR);
    if (!strip) return { button: null, reason: 'no button strip' };
    const buttons = [...strip.querySelectorAll('button')].filter((button) => !/(^|\s)mwi-/.test(button.className));
    const green = buttons.filter(isGreen);
    const others = buttons.filter((button) => !isGreen(button));
    if (green.length !== 1 || others.length !== 1) return { button: null, reason: 'ambiguous buttons' };
    const candidate = others[0];
    // An English label naming Start is never pressed, whatever its color
    if (/\bstart\b/i.test(candidate.textContent || '')) return { button: null, reason: 'ambiguous buttons' };
    return { button: candidate, reason: '' };
}
