/**
 * Required Materials Display
 * Shows total required materials and missing amounts for production actions
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { numberFormatter } from '../../utils/formatters.js';
import { calculateMaterialRequirements, isArtisanTeaOutOfStock } from '../../utils/material-calculator.js';
import { pickedLoadoutId, watchPanelLoadout } from './panel-loadout-context.js';
import { upgradeLevelForPanel, watchUpgradeSlot } from '../../utils/upgrade-slot.js';
import {
    findActionInput,
    attachInputListeners,
    performInitialUpdate,
    onActionPanelsRefresh,
    onDetailPanel,
    resolveDetailPanel,
    refreshActionPanels,
} from '../../utils/action-panel-helper.js';

/** Data whose change moves a panel's figures with the input left alone (stock, teas, house and buffs) */
const DATA_EVENTS = ['items_updated', 'consumables_updated', 'buffs_updated'];
const DATA_DEBOUNCE_MS = 300;

class RequiredMaterials {
    constructor() {
        this.initialized = false;
        this.observers = [];
        this.processedPanels = new WeakSet();
        this.unsubscribeRefresh = null;
        this.dataHandler = null;
        this.dataTimer = null;
        // Panel -> takes its input listeners off again
        this.inputCleanups = new Map();
    }

    initialize() {
        if (this.initialized) return;

        // Watch for action panels appearing
        const unregister = onDetailPanel((context) => this.processPanel(context.panel));
        this.observers.push(unregister);

        // The Q'd/Missing figures read the action queue; a finite queue change
        // must redraw a panel already on screen
        this.unsubscribeRefresh = onActionPanelsRefresh((panel, value) => this.updateRequiredMaterials(panel, value));

        this.dataHandler = () => {
            clearTimeout(this.dataTimer);
            this.dataTimer = setTimeout(
                () => refreshActionPanels((panel, value) => this.updateRequiredMaterials(panel, value)),
                DATA_DEBOUNCE_MS
            );
        };
        DATA_EVENTS.forEach((event) => dataManager.on(event, this.dataHandler));

        // Process existing panels
        this.processActionPanels();

        this.initialized = true;
    }

    processActionPanels() {
        const panels = document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]');
        panels.forEach((panel) => this.processPanel(panel));
    }

    /**
     * Attach to one action panel, once
     * @param {HTMLElement} panel
     */
    processPanel(panel) {
        if (this.processedPanels.has(panel)) {
            return;
        }

        // Find the input box using utility
        const inputField = findActionInput(panel);
        if (!inputField) {
            return;
        }

        // Mark as processed
        this.processedPanels.add(panel);

        for (const [known, release] of this.inputCleanups) {
            if (known.isConnected) continue;
            release?.();
            this.inputCleanups.delete(known);
        }

        // Attach input listeners using utility
        const releaseInput = attachInputListeners(panel, inputField, (value) => {
            if (this.initialized) this.updateRequiredMaterials(panel, value);
        });
        const redraw = () => {
            const input = findActionInput(panel);
            if (input) this.updateRequiredMaterials(panel, input.value);
        };
        const releasePick = watchPanelLoadout(panel, redraw);
        const releaseSlot = watchUpgradeSlot(panel, redraw);
        this.inputCleanups.set(panel, () => {
            releaseInput?.();
            releasePick();
            releaseSlot();
        });

        // Initial update if there's already a value
        performInitialUpdate(inputField, (value) => {
            this.updateRequiredMaterials(panel, value);
        });
    }

    updateRequiredMaterials(panel, amount) {
        // Remove existing displays and artisan warning
        const existingDisplays = panel.querySelectorAll('.mwi-required-materials, .mwi-artisan-warning');
        existingDisplays.forEach((el) => el.remove());

        const numActions = parseInt(amount) || 0;
        const isIndeterminate = numActions <= 0;

        // Determine placeholder label for indeterminate state
        // '∞' input parses to NaN→0; explicit '0' also hits this branch
        const placeholderLabel = isNaN(parseInt(amount)) ? '∞' : '0';

        // Get action HRID from panel
        const actionHrid = this.getActionHridFromPanel(panel);
        if (!actionHrid) {
            return;
        }

        // Use shared material calculator with queue accounting (always enabled for Required Materials)
        // When indeterminate, pass 1 just to get the item list for rendering placeholders
        const materials = calculateMaterialRequirements(actionHrid, isIndeterminate ? 1 : numActions, true, {
            upgradeItemLevel: upgradeLevelForPanel(panel, resolveDetailPanel(panel).actionDetails?.upgradeItemHrid),
            loadoutId: pickedLoadoutId(panel),
        });
        if (!materials || materials.length === 0) {
            return;
        }

        // Find requirements container for regular materials
        const requiresDiv = panel.querySelector('[class*="SkillActionDetail_itemRequirements"]');
        if (!requiresDiv) {
            return;
        }

        // Warn if artisan tea is slotted but out of stock
        if (isArtisanTeaOutOfStock(actionHrid, pickedLoadoutId(panel))) {
            const warning = document.createElement('div');
            warning.className = 'mwi-artisan-warning';
            warning.style.cssText = 'color:#f0a830; font-size:11px; text-align:center; padding:3px 0 1px 0;';
            warning.textContent = '⚠ Artisan Tea out of stock — full material amounts shown';
            requiresDiv.insertAdjacentElement('afterend', warning);
        }

        // Process each material
        const children = Array.from(requiresDiv.children);
        let materialIndex = 0;

        // Separate upgrade items from regular materials
        const regularMaterials = materials.filter((m) => !m.isUpgradeItem);
        const upgradeMaterial = materials.find((m) => m.isUpgradeItem);

        // Process upgrade item first (if exists)
        if (upgradeMaterial) {
            this.processUpgradeItemWithData(panel, upgradeMaterial, isIndeterminate, placeholderLabel);
        }

        // Process regular materials
        children.forEach((child, index) => {
            if (child.className && child.className.includes('inputCount')) {
                // Found an inputCount span - the next sibling is our target container
                const targetContainer = requiresDiv.children[index + 1];
                if (!targetContainer) return;

                // Get corresponding material data
                if (materialIndex >= regularMaterials.length) return;
                const material = regularMaterials[materialIndex];

                // Wrap, never nowrap: a nowrap line sets the flex/grid item's min-content width to the whole
                // string, so the container refuses to shrink and the panel scrolls sideways. Missing amounts
                // matter, so they wrap rather than truncate.
                const displaySpan = document.createElement('span');
                displaySpan.className = 'mwi-required-materials';
                displaySpan.style.cssText = `
                    display: block;
                    font-size: 0.85em;
                    white-space: normal;
                    overflow-wrap: anywhere;
                    min-width: 0;
                    margin-top: 2px;
                `;

                // Build text with queue info
                let text;
                if (isIndeterminate) {
                    text = `Required: ${placeholderLabel}`;
                    displaySpan.style.color = '';
                } else {
                    const queuedText = material.queued > 0 ? ` (${numberFormatter(material.queued)} Q'd)` : '';
                    text = `Required: ${numberFormatter(material.required)}${queuedText}`;

                    if (material.missing > 0) {
                        const missingQueuedText =
                            material.queued > 0 ? ` (${numberFormatter(material.queued)} Q'd)` : '';
                        text += ` || Missing: ${numberFormatter(material.missing)}${missingQueuedText}`;
                        displaySpan.style.color = config.COLOR_LOSS; // Missing materials
                    } else {
                        displaySpan.style.color = config.COLOR_PROFIT; // Sufficient materials
                    }
                }

                displaySpan.textContent = text;

                targetContainer.style.minWidth = '0';

                // Append to target container
                targetContainer.appendChild(displaySpan);

                materialIndex++;
            }
        });
    }

    /**
     * Process upgrade item display with material data
     * @param {HTMLElement} panel - Action panel element
     * @param {Object} material - Material object from calculateMaterialRequirements
     */
    processUpgradeItemWithData(panel, material, isIndeterminate, placeholderLabel) {
        try {
            // Find upgrade item selector container
            const upgradeContainer = panel.querySelector('[class*="SkillActionDetail_upgradeItemSelectorInput"]');
            if (!upgradeContainer) {
                return;
            }

            // Create display element (matching style of regular materials)
            const displaySpan = document.createElement('span');
            displaySpan.className = 'mwi-required-materials';
            displaySpan.style.cssText = `
                display: block;
                font-size: 0.85em;
                white-space: normal;
                overflow-wrap: anywhere;
                min-width: 0;
                margin-top: 2px;
            `;

            // Build text with queue info
            let text;
            if (isIndeterminate) {
                text = `Required: ${placeholderLabel}`;
                displaySpan.style.color = '';
            } else {
                const queuedText = material.queued > 0 ? ` (${numberFormatter(material.queued)} Q'd)` : '';
                text = `Required: ${numberFormatter(material.required)}${queuedText}`;

                if (material.missing > 0) {
                    const missingQueuedText = material.queued > 0 ? ` (${numberFormatter(material.queued)} Q'd)` : '';
                    text += ` || Missing: ${numberFormatter(material.missing)}${missingQueuedText}`;
                    displaySpan.style.color = config.COLOR_LOSS; // Missing materials
                } else {
                    displaySpan.style.color = config.COLOR_PROFIT; // Sufficient materials
                }
            }

            displaySpan.textContent = text;

            // Insert after entire upgrade container (not inside it)
            upgradeContainer.after(displaySpan);
        } catch (error) {
            console.error('[Required Materials] Error processing upgrade item:', error);
        }
    }

    /**
     * Get action HRID from panel
     * @param {HTMLElement} panel - Action panel element
     * @returns {string|null} Action HRID or null
     */
    getActionHridFromPanel(panel) {
        return resolveDetailPanel(panel).actionHrid;
    }

    cleanup() {
        this.observers.forEach((unregister) => unregister());
        this.observers = [];
        this.processedPanels = new WeakSet();
        this.inputCleanups.forEach((release) => release?.());
        this.inputCleanups.clear();

        if (this.unsubscribeRefresh) {
            this.unsubscribeRefresh();
            this.unsubscribeRefresh = null;
        }

        clearTimeout(this.dataTimer);
        if (this.dataHandler) {
            DATA_EVENTS.forEach((event) => dataManager.off(event, this.dataHandler));
            this.dataHandler = null;
        }

        document.querySelectorAll('.mwi-required-materials, .mwi-artisan-warning').forEach((el) => el.remove());

        this.initialized = false;
    }

    disable() {
        try {
            this.cleanup();
        } catch (error) {
            console.error('[Required Materials] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const requiredMaterials = new RequiredMaterials();
export default requiredMaterials;
