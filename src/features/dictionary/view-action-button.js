/**
 * View Action Button Module
 * Adds a "View Action" button to Item Dictionary modal for actionable items
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { navigateToItem, findActionForItem } from '../../utils/item-navigation.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { calculateMaterialRequirements, mergeMaterialsByItem } from '../../utils/material-calculator.js';
import { upgradeLevelForPanel } from '../../utils/upgrade-slot.js';
import {
    getActionHridFromName,
    getItemHridFromName,
    getActionHridFromFiber,
    getItemHridFromIconHref,
    getIconHref,
} from '../../utils/game-lookups.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { watchDictionaryItem } from './dictionary-item-watch.js';

/**
 * How many more of an item are still needed, from a "have" cell and a
 * "/ need" cell read off the requirements row.
 *
 * Built from {@link gameDigitsSource} rather than a hardcoded `[\d,]+(?:\.\d+)?`,
 * which only recognises comma grouping — in a period-grouping locale
 * (de-DE, fr-FR...) the old pattern stopped at the first group boundary and
 * then read the leftover digits as a decimal tail, so "1.234" (one thousand,
 * two hundred thirty-four) was read as 1.234.
 *
 * @param {string} haveText - The left cell, e.g. "12" or "1,234"
 * @param {string} needText - The right cell, e.g. "/ 20" or "/ 1,234"
 * @returns {{matched: boolean, missing: number|null}} `matched` is true once the
 *   cells fit the "X" / "/ Y" shape, whether or not anything is still missing —
 *   the caller stops searching either way, the same as it did before this was
 *   pulled out into its own function
 */
export function parseHaveNeedCount(haveText, needText) {
    const digits = gameDigitsSource();
    const haveMatch = String(haveText || '').match(new RegExp(`^(?:${digits})$`));
    const needMatch = String(needText || '').match(new RegExp(`^\\/\\s*(${digits})$`));
    if (!haveMatch || !needMatch) return { matched: false, missing: null };

    const have = parseGameNumber(haveText);
    const need = parseGameNumber(needMatch[1]);
    if (isNaN(have) || isNaN(need) || need <= 0) return { matched: false, missing: null };

    const missing = Math.ceil(need - have);
    return { matched: true, missing: missing > 0 ? missing : null };
}

/**
 * Crafts that make a number of items: a recipe can give several per craft (15 crushed gems, 10 torches). A
 * gathering action's drops are random, so its count stays the number of items.
 * @param {number} count - Items still needed
 * @param {string} itemHrid - The item
 * @param {{actionHrid: string, type: string}} actionInfo - From `findActionForItem`
 * @returns {number}
 */
function craftsFor(count, itemHrid, actionInfo) {
    if (actionInfo.type !== 'production') return count;
    const outputs = dataManager.getActionDetails(actionInfo.actionHrid)?.outputItems;
    const perCraft = Number(outputs?.find((output) => output.itemHrid === itemHrid)?.count);
    return perCraft > 1 ? Math.ceil(count / perCraft) : count;
}

/**
 * ViewActionButton class manages action button in Item Dictionary
 */
class ViewActionButton {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.injectTimeout = null;
        this.fillTimeout = null;
        this.stopWatching = null;
        this.pendingActionCount = null; // Pre-fill count for next action panel navigation
    }

    /**
     * Initialize view action button feature
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Watch for Item Dictionary modal title to appear
        const unregister = domObserver.onClass('ViewActionButton', 'ItemDictionary_title', (titleElem) => {
            // Debounce to avoid injecting multiple times
            clearTimeout(this.injectTimeout);
            this.injectTimeout = setTimeout(() => {
                this.injectButton(titleElem);
            }, 50);
        });
        this.unregisterHandlers.push(unregister);

        // @run-at document-start: a dictionary already open before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('ViewActionButtonCatchUp', () => {
                const existingTitle = document.querySelector('[class*="ItemDictionary_title"]');
                if (existingTitle) {
                    this.injectButton(existingTitle);
                }
            })
        );

        // Watch for item action menu popups (e.g. clicking an item within an action)
        const unregisterPopup = domObserver.onClass('ViewActionButton_popup', 'Item_actionMenu', (actionMenu) => {
            this.injectPopupButton(actionMenu);
        });
        this.unregisterHandlers.push(unregisterPopup);
    }

    /**
     * Inject "View Action" button into the item action menu popup
     * @param {HTMLElement} actionMenu - The Item_actionMenu element
     */
    injectPopupButton(actionMenu) {
        if (actionMenu.querySelector('.mwi-view-action-popup-button')) return;

        const nameEl = actionMenu.querySelector('[class*="Item_name"]');
        if (!nameEl) return;

        const itemName = nameEl.textContent.trim();
        // The popup's icon sprite names the item whatever the game language; the text is the fallback
        const itemHrid =
            getItemHridFromIconHref(getIconHref(actionMenu, 'items_sprite')) || getItemHridFromName(itemName);
        if (!itemHrid) return;

        const actionInfo = findActionForItem(itemHrid);
        if (!actionInfo) return;

        const btn = document.createElement('button');
        btn.textContent = 'View Action';

        // Copy class from existing popup button for visual consistency
        const existingBtn = actionMenu.querySelector('button');
        if (existingBtn) {
            btn.className = existingBtn.className;
        }
        btn.classList.add('mwi-view-action-popup-button');

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const missing = this._extractRequiredCount(actionMenu, itemHrid, itemName);
            this.pendingActionCount = missing === null ? null : craftsFor(missing, itemHrid, actionInfo);
            // Nothing opened: the count box on screen belongs to the action already there
            if (!navigateToItem(itemHrid)) return;
            this._fillActionCountAfterNavigation();
        });

        actionMenu.appendChild(btn);
    }

    /**
     * Inject "View Action" button into the dictionary
     * @param {HTMLElement} titleElem - The modal title element
     */
    injectButton(titleElem) {
        // Opening another item from this one rewrites the title in place: the button has to follow it
        this.stopWatching?.();
        this.stopWatching = watchDictionaryItem(titleElem, (title) => this.injectButton(title));

        // Remove any existing button first
        const existingButton = document.querySelector('.mwi-view-action-button');
        if (existingButton) {
            existingButton.remove();
        }

        // Get item name from title
        const itemName = titleElem.textContent.trim();

        // The icon drawn under the title names the item whatever the game language; the title text
        // (handles ★ ↔ (R) refined variants) is the fallback
        const body = titleElem.parentElement?.querySelector('[class*="ItemDictionary_itemAndDescription"]');
        const itemHrid = getItemHridFromIconHref(getIconHref(body, 'items_sprite')) || getItemHridFromName(itemName);
        if (!itemHrid) return;

        // Check if this item has an associated action
        const actionInfo = findActionForItem(itemHrid);

        // If no action found, don't show button
        if (!actionInfo) {
            return;
        }

        // Create the action button
        const actionButton = document.createElement('button');
        actionButton.className = 'mwi-view-action-button';
        actionButton.textContent = 'View Action';
        actionButton.style.cssText = `
            background: #2a2a2a;
            color: #ffffff;
            border: 1px solid #555;
            border-radius: 4px;
            padding: 8px 16px;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
            margin-left: 12px;
            transition: all 0.2s;
        `;

        // Add hover effect
        actionButton.addEventListener('mouseenter', () => {
            actionButton.style.background = '#3a3a3a';
            actionButton.style.borderColor = '#666';
        });
        actionButton.addEventListener('mouseleave', () => {
            actionButton.style.background = '#2a2a2a';
            actionButton.style.borderColor = '#555';
        });

        // Add click handler
        actionButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();

            // Find the Item Dictionary modal specifically before navigating
            const dictionaryTitle = document.querySelector('[class*="ItemDictionary_title"]');
            let dictionaryCloseButton = null;

            if (dictionaryTitle) {
                // Navigate up to find the Modal_modal container
                const modal = dictionaryTitle.closest('[class*="Modal_modal"]');
                if (modal) {
                    dictionaryCloseButton = modal.querySelector('[class*="Modal_closeButton"]');
                }
            }

            // Navigate to the action first
            navigateToItem(itemHrid);

            // Close the dictionary modal after a short delay
            setTimeout(() => {
                if (dictionaryCloseButton) {
                    dictionaryCloseButton.click();
                } else {
                    // Fallback: try Escape key
                    const escEvent = new KeyboardEvent('keydown', {
                        key: 'Escape',
                        code: 'Escape',
                        keyCode: 27,
                        which: 27,
                        bubbles: true,
                        cancelable: true,
                    });
                    document.dispatchEvent(escEvent);
                }
            }, 150);
        });

        // Insert button after the title
        titleElem.parentNode.insertBefore(actionButton, titleElem.nextSibling);

        // Adjust title parent to be flexbox
        const parent = titleElem.parentNode;
        if (parent && !parent.style.display) {
            parent.style.cssText = `
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 8px;
            `;
        }
    }

    /**
     * How many of the item the open action is still short of: the Missing Mats figure, or else the item
     * found in the main page DOM (not the tooltip portal) and its "X / Y" sibling quantity text.
     * @param {string} itemName - Display name of the item (e.g. "Reptile Leather")
     * @returns {number|null} Items, not crafts
     */
    _extractRequiredCount(actionMenu, itemHrid, itemName) {
        // Primary: calculate from game data using the same logic as Missing Mats button
        const count = this._calcMissingFromGameData(itemHrid);
        if (count !== null) return count;

        // Fallback: read the split "X" / "/ Y" sibling elements in the action requirements row
        const svgs = document.querySelectorAll(`svg[aria-label="${itemName}"]`);
        for (const svg of svgs) {
            const itemContainer = svg.closest('[class*="Item_itemContainer"]');
            if (!itemContainer) continue;
            const parent = itemContainer.parentElement;
            if (!parent) continue;

            const children = [...parent.children].filter((c) => c !== itemContainer && !c.contains(itemContainer));
            for (let i = 0; i < children.length; i++) {
                const haveText = children[i].textContent.trim();
                const needText = children[i + 1]?.textContent.trim();
                if (!needText) continue;
                const result = parseHaveNeedCount(haveText, needText);
                if (result.matched) return result.missing;
            }
        }
        return null;
    }

    /**
     * Calculate the missing count for an item using the same game data
     * calculation as the Missing Mats button.
     * @param {string} itemHrid
     * @returns {number|null}
     */
    _calcMissingFromGameData(itemHrid) {
        // Find current action name from the panel
        const nameEl = document.querySelector('[class*="SkillActionDetail_name"]');
        if (!nameEl) return null;
        const actionName = Array.from(nameEl.childNodes)
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.textContent)
            .join('')
            .trim();

        // The detail modal's props name the action in any game language; the text is the fallback
        // Name first: the fiber lookup walks the whole React tree, and resolves a translated name
        const actionHrid = getActionHridFromName(actionName) || getActionHridFromFiber(nameEl);
        if (!actionHrid) return null;

        // Read current numActions from the count input
        const input = document.querySelector('[class*="maxActionCountInput"] input');
        const numActions = parseInt(input?.value) || 0;
        if (numActions <= 0) return null;

        // Use the same calculation as the Missing Mats button: its queue setting, its own claim, and the stack the
        // upgrade slot shows
        const accountForQueue = !config.getSetting('actions_missingMaterialsButton_ignoreQueue');
        const materials = calculateMaterialRequirements(actionHrid, numActions, accountForQueue, {
            ownerId: 'missingMats',
            upgradeItemLevel: upgradeLevelForPanel(document, dataManager.getActionDetails(actionHrid)?.upgradeItemHrid),
        });
        // A charm takes its lower tier as an input and again in the upgrade slot: both rows are to be made. Making
        // one gives a +0 copy, so a row for an enhanced stack is not counted
        const mat = mergeMaterialsByItem(materials).find((m) => m.itemHrid === itemHrid && !m.enhancementLevel);
        if (mat && mat.missing > 0) return Math.ceil(mat.missing);

        return null;
    }

    /**
     * Poll for the action count input after navigation, fill it with pendingActionCount if set,
     * and always focus it.
     */
    _fillActionCountAfterNavigation() {
        // One live poll at a time: a second click supersedes the first rather than racing it.
        // Held as a single handle, not in a registry, which only empties at teardown and
        // this feature never tears down in a normal session.
        clearTimeout(this.fillTimeout);
        let retries = 0;
        const tryFill = () => {
            this.fillTimeout = null;
            const container = document.querySelector('[class*="maxActionCountInput"]');
            const input = container?.querySelector('input');
            if (input) {
                if (this.pendingActionCount !== null) {
                    setReactInputValue(input, this.pendingActionCount, { focus: false });
                    this.pendingActionCount = null;
                }
                input.focus();
                return;
            }
            if (++retries < 15) {
                this.fillTimeout = setTimeout(tryFill, 100);
            } else {
                this.pendingActionCount = null;
            }
        };
        this.fillTimeout = setTimeout(tryFill, 100);
    }

    /**
     * Disable the feature and clean up
     */
    disable() {
        clearTimeout(this.injectTimeout);
        this.injectTimeout = null;
        clearTimeout(this.fillTimeout);
        this.fillTimeout = null;
        this.pendingActionCount = null;

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];

        this.stopWatching?.();
        this.stopWatching = null;

        // Remove all injected buttons
        document.querySelectorAll('.mwi-view-action-button').forEach((elem) => elem.remove());
        document.querySelectorAll('.mwi-view-action-popup-button').forEach((elem) => elem.remove());

        this.isInitialized = false;
    }
}

const viewActionButton = new ViewActionButton();

// Auto-initialize (always enabled feature)
viewActionButton.initialize();

export default viewActionButton;
