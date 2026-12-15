/**
 * Combat Buy Supplies Button
 *
 * Replaces the "Consumables" heading on the combat page with a "Buy supplies" button that opens the
 * Consumables panel on its Combat tab: how long the food and drinks last, and the Buy-all walk for
 * whatever is short of the panel's target. The Labyrinth entry screen has the same button (see
 * labyrinth-missing-supplies.js), which opens the Labyrinth tab.
 *
 * The panel lives in the UI bundle, so it is reached through the bundle bridge at press time.
 * Nothing is bought until the player confirms in the game's own form.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { consumablesPanel } from '../../utils/bundle-bridge.js';
import { GAME } from '../../utils/selectors.js';
import { showToast } from '../../utils/toast.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';

const BUTTON_CLASS = 'mwi-combat-buy-supplies-button';
const SETTING_KEY = 'combatBuySuppliesButton';
const GRID_CLASS = 'BattlePanel_combatConsumables';

const HIDDEN_LABEL_ATTR = 'data-mwi-combat-supplies-label-hidden';

/**
 * True when the element carries a class of exactly this game prefix (`Prefix__hash`), not merely a class
 * that contains the text somewhere.
 * @param {Element} el
 * @param {string} prefix - e.g. 'LabyrinthPanel_supplies'
 * @returns {boolean}
 */
function hasGameClass(el, prefix) {
    const classes = typeof el?.className === 'string' ? el.className.split(/\s+/) : [];
    return classes.some((c) => c.startsWith(`${prefix}__`));
}

/**
 * The game's "Consumables" heading: the block's own `BattlePanel_label` child, found by class rather than
 * by text (players run the game in Chinese). Live DOM (2026-11-14): BattlePanel_combatConsumables holds a
 * BattlePanel_label ("Consumables") and then the BattlePanel_combatConsumableGrid. The one place to adjust
 * if the combat page's markup changes.
 * @param {Element} block - The BattlePanel_combatConsumables element
 * @returns {Element|null} The heading, or null when the block has none
 */
export function findConsumablesHeading(block) {
    if (!block) return null;
    return [...block.children].find((child) => hasGameClass(child, 'BattlePanel_label')) || null;
}

/** Open the Consumables panel on its Combat tab (opens it, or switches tab; never closes it). */
export function handleClick() {
    const panel = consumablesPanel();
    if (!panel) {
        // The UI bundle publishes the panel a moment after load; say so rather than ignore the press
        showToast('The Consumables panel is still loading. Try again in a moment.');
        return;
    }
    panel.openTab('combat');
}

function createButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = BUTTON_CLASS;
    button.textContent = 'Buy supplies';
    button.title =
        'Open the Consumables panel on its Combat tab: how long your food and drinks last, with a Buy all walk ' +
        'for whatever is short of your target';
    button.style.cssText =
        'margin: 0; padding: 0 10px; font: inherit; line-height: inherit; color: #ffffff; ' +
        'background: rgba(91, 141, 239, 0.15); border: none; box-shadow: inset 0 0 0 1px rgba(91, 141, 239, 0.5); ' +
        'border-radius: 6px; cursor: pointer;';
    button.addEventListener('click', () => {
        try {
            handleClick();
        } catch (error) {
            console.error('[CombatBuySupplies] Opening the Consumables panel failed:', error);
        }
    });
    return button;
}

/**
 * Take our button (and its holder) out of one block and show the heading again.
 * @param {Element} grid - The BattlePanel_combatConsumables element
 */
function removeButton(grid) {
    grid.querySelectorAll(`.${BUTTON_CLASS}`).forEach((el) => {
        if (el.parentElement?.previousElementSibling?.hasAttribute(HIDDEN_LABEL_ATTR)) el.parentElement.remove();
        else el.remove();
    });
    grid.querySelectorAll(`[${HIDDEN_LABEL_ATTR}]`).forEach((label) => {
        label.style.display = '';
        label.removeAttribute(HIDDEN_LABEL_ATTR);
    });
}

/**
 * Replace the "Consumables" heading with the button, once per rendered block. With no heading found nothing
 * is added. `disable()` takes the button out and shows the heading again.
 * @param {Element} grid - The BattlePanel_combatConsumables element
 */
export function injectButton(grid) {
    if (!grid || !hasGameClass(grid, 'BattlePanel_combatConsumables')) return;
    // A spectated guild trial draws the same battle panel inside the Guild panel; it has no supplies to buy.
    // Same structural test as combat-unit-buff-bars.js's isTrialArea. A block that turns out to be the
    // trial's after we injected gets its heading back.
    if (grid.closest?.(GAME.GUILD_PANEL)) {
        removeButton(grid);
        return;
    }
    if (grid.querySelector(`.${BUTTON_CLASS}`)) return;
    // The game says this character cannot trade: there is nothing to buy supplies from
    if (isIronCowCharacter()) return;
    // No heading, no button: never guess a spot in a block that is not the real consumables block
    const heading = findConsumablesHeading(grid);
    if (!heading) return;
    const button = createButton();
    // In the heading's place, as on the Labyrinth screen: same font and line from the heading's own class,
    // so the row keeps its height. The heading is hidden, not removed, so React still owns it.
    const holder = document.createElement('div');
    holder.className = heading.className;
    holder.appendChild(button);
    heading.setAttribute(HIDDEN_LABEL_ATTR, '');
    heading.style.display = 'none';
    heading.insertAdjacentElement('afterend', holder);
}

let unregister = null;

export function initialize() {
    if (unregister) return;
    if (!config.getSetting(SETTING_KEY)) return;
    unregister = domObserver.onClass('CombatBuySupplies', GRID_CLASS, (grid) => injectButton(grid));
    document.querySelectorAll(`[class*="${GRID_CLASS}"]`).forEach((grid) => injectButton(grid));
}

export function disable() {
    unregister?.();
    unregister = null;
    document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((el) => {
        // The holder that stood in for the heading goes with it
        if (el.parentElement?.previousElementSibling?.hasAttribute(HIDDEN_LABEL_ATTR)) el.parentElement.remove();
        else el.remove();
    });
    document.querySelectorAll(`[${HIDDEN_LABEL_ATTR}]`).forEach((label) => {
        label.style.display = '';
        label.removeAttribute(HIDDEN_LABEL_ATTR);
    });
}

export default { name: 'Combat Buy Supplies Button', initialize, disable };
