/**
 * Output Totals Display Module
 *
 * Shows total expected outputs below per-action outputs when user enters
 * a quantity in the action input box.
 *
 * Example:
 * - Game shows: "Outputs: 1.3 - 3.9 Flax"
 * - User enters: 100 actions
 * - Module shows: "130.0 - 390.0" below the per-action output
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    findActionInput,
    attachInputListeners,
    performInitialUpdate,
    onDetailPanel,
    resolveDetailPanel,
    PANEL_SELECTOR,
} from '../../utils/action-panel-helper.js';
import { calculateExperienceMultiplier } from '../../utils/experience-parser.js';
import { pickedPanelContext, watchPanelLoadout } from './panel-loadout-context.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';

/** Data whose change moves the totals with the input left alone (gear, teas, house and buffs) */
const DATA_EVENTS = ['items_updated', 'consumables_updated', 'buffs_updated'];
const DATA_DEBOUNCE_MS = 300;
const FOLLOWS_PICK = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
].map((skill) => `/action_types/${skill}`);

/** @returns {string} A total to one decimal, as outputs, essences and XP read */
const formatTotal = (value) => value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** @returns {string} A rare total: two significant digits below 1, so a tiny chance does not read 0.0 */
const formatRareTotal = (value) =>
    value >= 1 || value === 0 ? formatTotal(value) : value.toLocaleString(undefined, { maximumSignificantDigits: 2 });

/** @returns {string[]} The item hrid of every item icon in an element */
const iconHrids = (element) =>
    Array.from(element.querySelectorAll('use'), (use) => itemHridFromIcon(use.closest('svg').parentElement)).filter(
        Boolean
    );

class OutputTotals {
    constructor() {
        this.observedInputs = new Map(); // input element → cleanup function
        this.unregisterObserver = null;
        this.dataHandler = null;
        this.dataTimer = null;
        this.isInitialized = false;
    }

    /**
     * Initialize the output totals display
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('actionPanel_outputTotals')) {
            return;
        }

        this.isInitialized = true;
        this.setupObserver();

        // Debounced, so the game has redrawn its per-action figures before they are multiplied
        this.dataHandler = () => {
            clearTimeout(this.dataTimer);
            this.dataTimer = setTimeout(() => {
                for (const input of this.observedInputs.keys()) {
                    const panel = input.isConnected ? input.closest(PANEL_SELECTOR) : null;
                    if (panel) this.redrawInPlace(panel, input);
                }
            }, DATA_DEBOUNCE_MS);
        };
        DATA_EVENTS.forEach((event) => dataManager.on(event, this.dataHandler));
    }

    /**
     * Redraw the totals without moving the page. They are removed, the panel is measured without them, and they
     * go back in: a dialog scrolled near its end would be pulled up by their height on every finished action.
     * @param {HTMLElement} panel - The action detail panel element
     * @param {HTMLInputElement} input - The action count input
     */
    redrawInPlace(panel, input) {
        const { minHeight } = panel.style;
        panel.style.minHeight = `${panel.offsetHeight}px`;
        try {
            this.updateOutputTotals(panel, input);
        } finally {
            panel.style.minHeight = minHeight;
        }
    }

    /**
     * Setup DOM observer to watch for action detail panels
     */
    setupObserver() {
        // Watch for action detail panels appearing
        // The game shows action details when you click an action
        this.unregisterObserver = onDetailPanel((context) => {
            this.attachToActionPanel(context.panel);
        });

        // A panel already open when this starts (switched back on mid-session)
        // never dispatches to a new subscriber, so attach to it directly
        document
            .querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]')
            .forEach((panel) => this.attachToActionPanel(panel));
    }

    /**
     * Attach input listener to an action panel
     * @param {HTMLElement} detailPanel - The action detail panel element
     */
    attachToActionPanel(detailPanel) {
        // Prune entries whose inputs were unmounted so detached panels can be garbage collected
        for (const [input, cleanup] of this.observedInputs) {
            if (!input.isConnected) {
                cleanup();
                this.observedInputs.delete(input);
            }
        }

        // Find the input box using utility
        const inputBox = findActionInput(detailPanel);
        if (!inputBox) {
            return;
        }

        // Avoid duplicate observers; a panel the game switched to another action still needs its totals redrawn
        if (this.observedInputs.has(inputBox)) {
            this.updateOutputTotals(detailPanel, inputBox);
            return;
        }

        // Attach input listeners using utility
        const cleanup = attachInputListeners(detailPanel, inputBox, (_value) => {
            this.updateOutputTotals(detailPanel, inputBox);
        });

        const releasePick = watchPanelLoadout(detailPanel, () => this.redrawInPlace(detailPanel, inputBox));

        // Store cleanup function
        this.observedInputs.set(inputBox, () => {
            cleanup?.();
            releasePick();
        });

        // Initial update if there's already a value
        performInitialUpdate(inputBox, () => {
            this.updateOutputTotals(detailPanel, inputBox);
        });
    }

    /**
     * Extract alchemy success rate from the detail panel DOM.
     * @param {HTMLElement} detailPanel - The action detail panel
     * @returns {number} Success rate as decimal (0-1), or 1 if not an alchemy action
     */
    getSuccessRate(detailPanel) {
        const el = detailPanel.querySelector(
            '[class*="SkillActionDetail_successRate"] [class*="SkillActionDetail_value"]'
        );
        if (!el) return 1;
        // Grouped and decimal-pointed by the game's current locale — a
        // hardcoded `[\d,.]+` plus an unconditional comma→period swap read
        // "1,234%" (a grouped number, unrealistic here but not impossible) as
        // 1.234%, and got a comma-decimal locale's "7,29%" right only by luck.
        const match = el.textContent.trim().match(new RegExp(`(${gameDigitsSource({ grouping: false })})%`));
        if (!match) return 1;
        const rate = parseGameNumber(match[1]);
        return Number.isFinite(rate) ? rate / 100 : 1;
    }

    /**
     * Update output totals based on input value
     * @param {HTMLElement} detailPanel - The action detail panel
     * @param {HTMLInputElement} inputBox - The action count input
     */
    updateOutputTotals(detailPanel, inputBox) {
        // The game's own Repeat box runs parseInt on what is typed ("10k" is 10, "2.5" is 2, "1e3" is 1), so
        // a parseFloat here showed totals for a count the game would never run
        const amount = parseInt(inputBox.value, 10);

        // Remove existing totals (cloned outputs and XP)
        detailPanel.querySelectorAll('.mwi-output-total').forEach((el) => el.remove());

        // Determine display state: real number, ∞, or 0
        const isIndeterminate = isNaN(amount) || amount <= 0;
        // '∞' parses to NaN; explicit '0' parses to 0 — show matching placeholder
        const placeholderLabel = isNaN(amount) ? '∞' : '0.0';

        // Get alchemy success rate (1.0 for non-alchemy actions)
        const successRate = this.getSuccessRate(detailPanel);

        // Find main drop container
        let dropTable = detailPanel.querySelector('[class*="SkillActionDetail_dropTable"]');
        if (!dropTable) return;

        const outputItems = detailPanel.querySelector('[class*="SkillActionDetail_outputItems"]');
        if (outputItems) dropTable = outputItems;

        // Track processed containers to avoid duplicates
        const processedContainers = new Set();

        // Process main outputs (affected by success rate)
        this.processDropContainer(dropTable, amount, isIndeterminate, placeholderLabel, successRate);
        processedContainers.add(dropTable);

        // Process Essences and Rares - find all dropTable containers
        // Note: essences and rares are NOT affected by success rate (drop on every action)
        const allDropTables = detailPanel.querySelectorAll('[class*="SkillActionDetail_dropTable"]');
        const actionHrid = this.getActionHridFromPanel(detailPanel);
        const rareHrids = new Set(
            (dataManager.getActionDetails(actionHrid)?.rareDropTable || []).map((drop) => drop.itemHrid)
        );
        const rareContainers = [];

        allDropTables.forEach((container) => {
            if (processedContainers.has(container)) {
                return;
            }

            // Check for essences: by the drop's icon, which every game language shares, or the English word. An
            // essence can drop far above the rare cutoff below, so a translated client would get no total for it
            if (this.holdsEssence(container) || container.innerText.toLowerCase().includes('essence')) {
                this.processDropContainer(container, amount, isIndeterminate, placeholderLabel);
                processedContainers.add(container);
                return;
            }

            // Rares: a table holding only the action's rare drops (the level-100 actions open above 5%), or,
            // where the action cannot be told, one whose first chance is under 5%
            const hrids = iconHrids(container);
            let isRare =
                !container.contains(dropTable) && hrids.length > 0 && hrids.every((hrid) => rareHrids.has(hrid));
            if (!isRare && container.innerText.includes('%')) {
                const percentageMatch = container.innerText.match(
                    new RegExp(`(${gameDigitsSource({ grouping: false })})%`)
                );
                isRare = Boolean(percentageMatch && parseGameNumber(percentageMatch[1]) < 5);
            }
            if (isRare) {
                this.processDropContainer(container, amount, isIndeterminate, placeholderLabel, 1, formatRareTotal);
                processedContainers.add(container);
                rareContainers.push(container);
            }
        });

        if (!isIndeterminate) this.addRareToOutputTotals(dropTable, rareContainers);

        // Process XP element
        this.processXpElement(detailPanel, amount, isIndeterminate, placeholderLabel);
    }

    /**
     * Where one item is both an output and a rare drop (Eternal Milk from Eternal Holy Cow), add the rare total
     * to the output's: "150.0" then "+ 5.8 (155.8)" on a second line, so the narrow column does not widen.
     * @param {HTMLElement} outputContainer - Main output container
     * @param {HTMLElement[]} rareContainers - Rare drop containers
     */
    addRareToOutputTotals(outputContainer, rareContainers) {
        const rareTotals = new Map();
        for (const container of rareContainers) {
            for (const clone of container.querySelectorAll('.mwi-output-total[data-item-hrid]')) {
                const { itemHrid, total } = clone.dataset;
                rareTotals.set(itemHrid, (rareTotals.get(itemHrid) || 0) + Number(total));
            }
        }

        for (const clone of outputContainer.querySelectorAll('.mwi-output-total[data-item-hrid]')) {
            const rare = rareTotals.get(clone.dataset.itemHrid);
            if (!rare) continue;
            const sum = Number(clone.dataset.total) + rare;
            clone.style.whiteSpace = 'pre-line';
            clone.title = 'Output total, then + rare drop total (both together)';
            clone.textContent = `${clone.textContent}\n+ ${formatRareTotal(rare)} (${formatTotal(sum)})`;
        }
    }

    /**
     * @param {HTMLElement} container - A drop table container
     * @returns {boolean} Whether any item icon in it is an essence
     */
    holdsEssence(container) {
        return Array.from(container.querySelectorAll('use')).some((use) => {
            const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
            return href.includes('items_sprite') && href.endsWith('_essence');
        });
    }

    /**
     * Process drop container (matches MWIT-E implementation)
     * @param {HTMLElement} container - The drop table container
     * @param {number} amount - Number of actions
     * @param {boolean} isIndeterminate - Whether the amount is indeterminate
     * @param {string} placeholderLabel - Placeholder text for indeterminate
     * @param {number} [successRate=1] - Success rate multiplier for main outputs
     * @param {(value: number) => string} [format] - How a total reads
     */
    processDropContainer(container, amount, isIndeterminate, placeholderLabel, successRate = 1, format = formatTotal) {
        if (!container) return;

        const children = Array.from(container.children);

        children.forEach((child) => {
            // Skip if this child already has a total next to it
            if (child.nextSibling?.classList?.contains('mwi-output-total')) {
                return;
            }

            // Check if this child has multiple drop elements
            const hasDropElements =
                child.children.length > 1 && child.querySelector('[class*="SkillActionDetail_drop"]');

            if (hasDropElements) {
                // Process multiple drop elements (typical for outputs/essences/rares)
                const dropElements = child.querySelectorAll('[class*="SkillActionDetail_drop"]');
                dropElements.forEach((dropEl) => {
                    // Skip if this drop element already has a total
                    if (dropEl.nextSibling?.classList?.contains('mwi-output-total')) {
                        return;
                    }
                    const clone = this.processChildElement(
                        dropEl,
                        amount,
                        isIndeterminate,
                        placeholderLabel,
                        successRate,
                        format
                    );
                    if (clone) {
                        dropEl.after(clone);
                    }
                });
            } else {
                // Process single element
                const clone = this.processChildElement(
                    child,
                    amount,
                    isIndeterminate,
                    placeholderLabel,
                    successRate,
                    format
                );
                if (clone) {
                    child.parentNode.insertBefore(clone, child.nextSibling);
                }
            }
        });
    }

    /**
     * Process a single child element and return clone with calculated total
     * @param {HTMLElement} child - The child element to process
     * @param {number} amount - Number of actions
     * @param {boolean} isIndeterminate - Whether the amount is indeterminate
     * @param {string} placeholderLabel - Placeholder text for indeterminate
     * @param {number} [successRate=1] - Success rate multiplier
     * @param {(value: number) => string} [format] - How a total reads
     * @returns {HTMLElement|null} Clone element or null
     */
    processChildElement(child, amount, isIndeterminate, placeholderLabel, successRate = 1, format = formatTotal) {
        // Look for output element (first child with numbers or ranges)
        const hasRange = child.children[0]?.innerText?.includes('-');
        const hasNumbers = child.children[0]?.innerText?.match(/[\d.]+/);

        const outputElement = hasRange || hasNumbers ? child.children[0] : null;

        if (!outputElement) return null;

        // Extract drop rate from the child's text
        const dropRateText = child.innerText;
        const rateMatch = dropRateText.match(new RegExp(`~?(${gameDigitsSource({ grouping: false })})%`));
        const dropRate = rateMatch ? parseGameNumber(rateMatch[1]) / 100 : 1; // Default to 100%

        // Create styled clone (same as MWIT-E)
        const clone = outputElement.cloneNode(true);
        clone.classList.add('mwi-output-total');

        const color = config.COLOR_TEXT_SECONDARY;

        clone.style.cssText = `
            color: ${color};
            font-weight: 600;
            margin-top: 2px;
        `;

        if (isIndeterminate) {
            clone.innerText = placeholderLabel;
            return clone;
        }

        // Parse output values: one value, or a range such as "1.3 - 4"
        const [min, max] = outputElement.innerText.split('-').map((part) => parseGameNumber(part.trim()));
        const scale = amount * dropRate * successRate;
        const total = (max === undefined ? min : (min + max) / 2) * scale;

        clone.innerText =
            max === undefined ? format(total) : `${format(min * scale)} - ${format(max * scale)} (${format(total)})`;

        // What `addRareToOutputTotals` adds up: the item and its expected (average) total
        const itemHrid = itemHridFromIcon(child);
        if (itemHrid) {
            clone.dataset.itemHrid = itemHrid;
            clone.dataset.total = String(total);
        }

        return clone;
    }

    /**
     * Extract action HRID from detail panel
     * @param {HTMLElement} detailPanel - The action detail panel element
     * @returns {string|null} Action HRID or null
     */
    getActionHridFromPanel(detailPanel) {
        return resolveDetailPanel(detailPanel).actionHrid;
    }

    /**
     * Process XP element and display total XP
     * @param {HTMLElement} detailPanel - The action detail panel
     * @param {number} amount - Number of actions
     */
    processXpElement(detailPanel, amount, isIndeterminate, placeholderLabel) {
        // Find XP element
        const xpElement = detailPanel.querySelector('[class*="SkillActionDetail_expGain"]');
        if (!xpElement) {
            return;
        }

        // Get action HRID
        const actionHrid = this.getActionHridFromPanel(detailPanel);
        if (!actionHrid) {
            return;
        }

        const actionDetails = dataManager.getActionDetails(actionHrid);
        if (!actionDetails || !actionDetails.experienceGain) {
            return;
        }

        // Create clone for total display
        const clone = xpElement.cloneNode(true);
        clone.classList.add('mwi-output-total');

        // Apply secondary color for XP
        clone.style.cssText = `
            color: ${config.COLOR_TEXT_SECONDARY};
            font-weight: 600;
            margin-top: 2px;
        `;

        if (isIndeterminate) {
            clone.childNodes[0].textContent = placeholderLabel;
        } else {
            // Calculate experience multiplier (Wisdom + Charm Experience)
            const skillHrid = actionDetails.experienceGain.skillHrid;
            // The panel's picked loadout; alchemy and enhancing panels keep the skill default, as their own figures do
            const picked = FOLLOWS_PICK.includes(actionDetails.type)
                ? pickedPanelContext(detailPanel, actionDetails.type)
                : null;
            const xpData = calculateExperienceMultiplier(skillHrid, actionDetails.type, picked?.context ?? null);

            const baseXP = actionDetails.experienceGain.value;
            const modifiedXP = baseXP * xpData.totalMultiplier;
            const totalXP = modifiedXP * amount;

            // Set total XP text (formatted with 1 decimal place and thousand separators)
            clone.childNodes[0].textContent = totalXP.toLocaleString(undefined, {
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
            });
        }

        // Insert after original XP element
        xpElement.parentNode.insertBefore(clone, xpElement.nextSibling);
    }

    /**
     * Disable the output totals display
     */
    disable() {
        try {
            clearTimeout(this.dataTimer);
            if (this.dataHandler) {
                DATA_EVENTS.forEach((event) => dataManager.off(event, this.dataHandler));
                this.dataHandler = null;
            }

            // Clean up all input observers
            for (const cleanup of this.observedInputs.values()) {
                cleanup();
            }
            this.observedInputs.clear();

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            // Remove all injected elements
            document.querySelectorAll('.mwi-output-total').forEach((el) => el.remove());

            this.isInitialized = false;
        } catch (error) {
            console.error('[Output Totals] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const outputTotals = new OutputTotals();

export default outputTotals;
