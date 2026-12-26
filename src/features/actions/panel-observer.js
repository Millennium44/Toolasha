/**
 * Action Panel Observer
 *
 * Detects when action panels appear and enhances them with:
 * - Gathering profit calculations (Foraging, Woodcutting, Milking)
 * - Production profit calculations (Brewing, Cooking, Crafting, Tailoring, Cheesesmithing)
 * - Other action panel enhancements (future)
 *
 * Automatically filters out combat action panels.
 */

import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { displayEnhancementStats, getProtectionItemFromUI } from './enhancement-display.js';
import { releaseEnhancementMobileStyles } from './enhancement-mobile-layout.js';
import {
    syncExpectedActionsButton as syncExpectedButton,
    removeExpectedActionsButton as removeExpectedButton,
} from './enhance-expected-actions-button.js';
import { syncPlanSummaryBox, removePlanSummaryBox } from './plan-summary-box.js';

import { displayGatheringProfit, displayProductionProfit } from './profit-display.js';
import { getOriginalText } from '../../utils/dom.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import actionFilter from './action-filter.js';
import { initializeItemRequirementWarnings, cleanupItemRequirementWarnings } from './item-requirement-warnings.js';
import {
    getActionHridFromName,
    getItemHridFromName,
    getActionHridFromFiber,
    getItemHridFromIconHref,
    getIconHref,
} from '../../utils/game-lookups.js';
import { onActionTile, onDetailPanel } from '../../utils/action-panel-helper.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { onReservationsChanged } from '../../utils/inventory-reservations.js';
import { findEnhancingInput } from '../../utils/enhancing-inputs.js';
import { calculateEnhancementPath } from '../enhancement/tooltip-enhancement.js';

// The plan summary box follows the E button through every trigger it has: one panel, one set of watchers
function syncExpectedActionsButton(panel, itemHrid) {
    syncExpectedButton(panel, itemHrid);
    syncPlanSummaryBox(panel, itemHrid);
}

function removeExpectedActionsButton(panel) {
    removeExpectedButton(panel);
    removePlanSummaryBox(panel);
}

/**
 * Action types for gathering skills (3 skills)
 */
const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

/**
 * Action types for production skills (5 skills)
 */
const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

/**
 * Action type for enhancing
 */
const _ENHANCING_TYPE = '/action_types/enhancing';

/**
 * Debounced update tracker for enhancement calculations
 * Maps itemHrid to timeout ID
 */
const updateTimeouts = new Map();
const timerRegistry = createTimerRegistry();

/**
 * Event handler debounce timers
 */
let itemsUpdatedDebounceTimer = null;
let consumablesUpdatedDebounceTimer = null;
const DEBOUNCE_DELAY = 300; // 300ms debounce for event handlers

/**
 * Module-level observer cleanup references
 */
let unregisterHandlers = [];
const observedEnhancingPanels = new WeakSet();
const protectionPanelWatchers = new WeakMap();
let enhancingPanelWatchers = [];
let itemsUpdatedHandler = null;
let consumablesUpdatedHandler = null;
let loadoutInForceHandler = null;
let loadoutInForceDebounceTimer = null;

/**
 * Trigger debounced enhancement stats update
 * @param {HTMLElement} panel - Enhancing panel element
 * @param {string} itemHrid - Item HRID
 */
function triggerEnhancementUpdate(panel, itemHrid) {
    // Clear existing timeout for this item
    if (updateTimeouts.has(itemHrid)) {
        timerRegistry.cancelTimeout(updateTimeouts.get(itemHrid));
    }

    // Set new timeout
    const timeoutId = timerRegistry.scheduleTimeout(async () => {
        updateTimeouts.delete(itemHrid);
        if (!hasSelectedItem(panel)) forgetSelectedItem(panel);
        // The item in the panel now, not when this was scheduled: it may have been changed or taken out since
        const currentHrid = panel.dataset.mwiItemHrid || null;
        if (currentHrid) await displayEnhancementStats(panel, currentHrid);
        syncExpectedActionsButton(panel, panel.dataset.mwiItemHrid || null);
    }, 500); // Wait 500ms after last change

    updateTimeouts.set(itemHrid, timeoutId);
}

/**
 * CSS selectors for action panel detection
 */
const SELECTORS = {
    MODAL_CONTAINER: '.Modal_modalContainer__3B80m',
    REGULAR_PANEL: 'div.SkillActionDetail_regularComponent__3oCgr',
    ENHANCING_PANEL: 'div.SkillActionDetail_enhancingComponent__17bOx',
    EXP_GAIN: 'div.SkillActionDetail_expGain__F5xHu',
    ACTION_NAME: 'div.SkillActionDetail_name__3erHV',
    DROP_TABLE: 'div.SkillActionDetail_dropTable__3ViVp',
    ENHANCING_OUTPUT: 'div.SkillActionDetail_enhancingOutput__VPHbY', // Outputs container
    ITEM_NAME: 'div.Item_name__2C42x', // Item name (without +1)
};

/**
 * Initialize action panel observer
 * Sets up MutationObserver on document.body to watch for action panels
 */
export function initActionPanelObserver() {
    initializeItemRequirementWarnings();
    setupMutationObserver();

    // Check for existing enhancing panel (may already be on page)
    checkExistingEnhancingPanel();

    // Listen for equipment and consumable changes to refresh enhancement calculator
    setupEnhancementRefreshListeners();

    // The E button follows its setting at once, on or off
    unregisterHandlers.push(
        config.onSettingChange('enhanceSim_expectedActionsButton', () => {
            document.querySelectorAll(SELECTORS.ENHANCING_PANEL).forEach((panel) => handleEnhancingPanel(panel));
        })
    );

    // The plan for an unset protection follows its setting at once, on or off
    unregisterHandlers.push(
        config.onSettingChange('enhanceSim_planBestProtection', () => {
            document.querySelectorAll(SELECTORS.ENHANCING_PANEL).forEach((panel) => handleEnhancingPanel(panel));
        })
    );

    // The protection sweep counts what reservations leave spare
    unregisterHandlers.push(onReservationsChanged(refreshEnhancementCalculator));

    // Initialize action filter
    actionFilter.initialize();
}

/**
 * Set up MutationObserver to detect action panels
 */
function setupMutationObserver() {
    const unregisterModalObserver = domObserver.onClass(
        'ActionPanelObserver-Modal',
        'Modal_modalContainer__3B80m',
        (modal) => {
            const panel = modal.querySelector(SELECTORS.REGULAR_PANEL);
            if (panel) {
                performanceMonitor.markTrigger('Action panel');
                performanceMonitor.traceAsync('Action panel', () => handleActionPanel(panel));
            }
        }
    );

    const unregisterEnhancingObserver = domObserver.onClass(
        'ActionPanelObserver-Enhancing',
        'SkillActionDetail_enhancingComponent__17bOx',
        (panel) => {
            handleEnhancingPanel(panel);
            registerEnhancingPanelWatcher(panel);
        }
    );

    // Skill action grid tiles (the clickable action tiles on gathering/production pages),
    // through the dispatcher shared with the other tile features
    const unregisterSkillActionObserver = onActionTile((context) => {
        handleSkillActionTile(context);
    });

    // Going from one action to another of the same skill keeps the open modal, so the modal observer
    // above never fires; the shared dispatcher reports the panel again instead
    const unregisterReusedPanel = onDetailPanel(({ panel, reused }) => {
        if (!reused) return;
        const regular = panel.closest(SELECTORS.REGULAR_PANEL) ?? panel.querySelector(SELECTORS.REGULAR_PANEL);
        if (!regular) return;
        // The last action's figures go at once: the new one may have none to put in their place
        panel.querySelectorAll('[data-mwi-profit-display]').forEach((section) => section.remove());
        handleActionPanel(regular);
    });

    unregisterHandlers = [
        unregisterModalObserver,
        unregisterEnhancingObserver,
        unregisterSkillActionObserver,
        unregisterReusedPanel,
    ];
}

/**
 * Set up listeners for equipment and consumable changes
 * Refreshes enhancement calculator and production/gathering profit panels when gear, teas or buffs change
 */
function setupEnhancementRefreshListeners() {
    // Listen for equipment changes (equipping/unequipping items) with debouncing
    if (!itemsUpdatedHandler) {
        itemsUpdatedHandler = () => {
            clearTimeout(itemsUpdatedDebounceTimer);
            itemsUpdatedDebounceTimer = setTimeout(() => {
                refreshEnhancementCalculator();
                refreshProfitPanel();
            }, DEBOUNCE_DELAY);
        };
        dataManager.on('items_updated', itemsUpdatedHandler);
        // House rooms, community, guild, achievement and seal buffs change the figures with no item moving
        dataManager.on('buffs_updated', itemsUpdatedHandler);
    }

    // Listen for consumable changes (drinking teas) with debouncing
    if (!consumablesUpdatedHandler) {
        consumablesUpdatedHandler = () => {
            clearTimeout(consumablesUpdatedDebounceTimer);
            consumablesUpdatedDebounceTimer = setTimeout(() => {
                refreshEnhancementCalculator();
                refreshProfitPanel();
            }, DEBOUNCE_DELAY);
        };
        dataManager.on('consumables_updated', consumablesUpdatedHandler);
    }

    // The gear in force follows the running action's loadout, and a talisman is worn without any equipment change:
    // starting an enhance on "No Loadout" puts the worn talismans (Conservation) in force with no items_updated
    if (!loadoutInForceHandler) {
        loadoutInForceHandler = () => {
            clearTimeout(loadoutInForceDebounceTimer);
            loadoutInForceDebounceTimer = setTimeout(refreshEnhancementCalculator, DEBOUNCE_DELAY);
        };
        dataManager.on('actions_updated', loadoutInForceHandler);
        dataManager.on('talismans_updated', loadoutInForceHandler);
    }
}

/**
 * Refresh enhancement calculator if panel is currently visible
 */
function refreshEnhancementCalculator() {
    const panel = document.querySelector(SELECTORS.ENHANCING_PANEL);
    if (!panel) return; // Not on enhancing panel, skip

    const itemHrid = panel.dataset.mwiItemHrid;
    if (!itemHrid) return; // No item detected yet, skip

    // Trigger debounced update
    triggerEnhancementUpdate(panel, itemHrid);
}

/**
 * Refresh production/gathering profit panel if currently visible in a modal
 */
function refreshProfitPanel() {
    const modal = document.querySelector(SELECTORS.MODAL_CONTAINER);
    if (!modal) return;

    const panel = modal.querySelector(SELECTORS.REGULAR_PANEL);
    if (!panel) return;

    handleActionPanel(panel);
}

/**
 * Check for existing enhancing panel on page load
 * The enhancing panel may already exist when MWI Tools initializes
 */
function checkExistingEnhancingPanel() {
    // @run-at document-start: an enhancing panel rendered before the shared observer attaches to
    // document.body is invisible to the class watcher, so the catch-up scan waits for the
    // observer's actual-ready signal (immediate if it is already attached), then lets the page
    // settle before scanning.
    const unregisterReady = domObserver.onReady('ActionPanelObserver-EnhancingCatchUp', () => {
        timerRegistry.scheduleTimeout(() => {
            const existingPanel = document.querySelector(SELECTORS.ENHANCING_PANEL);
            if (existingPanel) {
                handleEnhancingPanel(existingPanel);
                registerEnhancingPanelWatcher(existingPanel);
            }
        }, 500);
    });
    unregisterHandlers.push(unregisterReady);
}

/**
 * Register a mutation watcher for enhancing panels
 * @param {HTMLElement} panel - Enhancing panel element
 */
function registerEnhancingPanelWatcher(panel) {
    if (!panel || observedEnhancingPanels.has(panel)) {
        return;
    }

    const unwatch = createMutationWatcher(
        panel,
        (mutations) => {
            handleEnhancingPanelMutations(panel, mutations);
        },
        {
            childList: true,
            subtree: true,
            attributes: true,
            attributeOldValue: true,
            characterData: true,
        }
    );

    observedEnhancingPanels.add(panel);
    enhancingPanelWatchers.push(() => {
        unwatch();
        // React can keep the same panel node across a disable/re-enable cycle. The old watcher
        // was disconnected above, so its identity latch must be released with it.
        observedEnhancingPanels.delete(panel);
    });
}

/**
 * Handle mutations within an enhancing panel
 * @param {HTMLElement} panel - Enhancing panel element
 * @param {MutationRecord[]} mutations - Mutation records
 */
function handleEnhancingPanelMutations(panel, mutations) {
    for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
            if (mutation.attributeName === 'value' && mutation.target.tagName === 'INPUT') {
                const itemHrid = panel.dataset.mwiItemHrid;
                if (itemHrid) {
                    triggerEnhancementUpdate(panel, itemHrid);
                }
            }

            if (mutation.attributeName === 'href' && mutation.target.tagName === 'use') {
                handleEnhancingPanel(panel);
            }
        }

        // Between two items without artwork only the text of the name changes
        if (mutation.type === 'characterData') {
            const name = mutation.target.parentElement;
            if (name?.matches(SELECTORS.ITEM_NAME) && name.closest(SELECTORS.ENHANCING_OUTPUT)) {
                handleEnhancingPanel(panel);
            }
        }

        if (mutation.type === 'childList') {
            mutation.addedNodes.forEach((addedNode) => {
                if (addedNode.nodeType !== Node.ELEMENT_NODE) return;

                if (
                    addedNode.classList?.contains('SkillActionDetail_enhancingOutput__VPHbY') ||
                    (addedNode.querySelector && addedNode.querySelector(SELECTORS.ENHANCING_OUTPUT))
                ) {
                    handleEnhancingPanel(panel);
                }

                if (
                    addedNode.classList?.contains('SkillActionDetail_item__2vEAz') ||
                    addedNode.classList?.contains('Item_name__2C42x')
                ) {
                    handleEnhancingPanel(panel);
                }

                if (
                    addedNode.matches?.('[class*="protectionItemInputContainer"]') ||
                    addedNode.querySelector?.('[class*="protectionItemInputContainer"]')
                ) {
                    handleEnhancingPanel(panel);
                }

                if (addedNode.tagName === 'INPUT' && (addedNode.type === 'number' || addedNode.type === 'text')) {
                    const itemHrid = panel.dataset.mwiItemHrid;
                    if (itemHrid) {
                        addInputListener(addedNode, panel, itemHrid);
                    }
                }
            });
        }
    }
}

/**
 * Handle skill action tile appearance (the clickable tiles on gathering/production pages)
 * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} context - The tile and its title
 */
function handleSkillActionTile({ panel: actionTile, nameElement, actionDetails }) {
    if (!actionTile) return;

    // The tile's name, as the filter matches it
    if (!nameElement) {
        return;
    }

    const actionName = nameElement.textContent.trim();

    if (!actionName) {
        return;
    }

    // Register tile with action filter
    // The action type comes from the resolved action (not the page's displayed text, which a Chinese client
    // translates), so the filter's header controls know which skill page this is
    actionFilter.registerPanel(actionTile, actionName, actionDetails?.type ?? null);
}

/**
 * Handle action panel appearance (gathering/crafting/production)
 * @param {HTMLElement} panel - Action panel element
 */
async function handleActionPanel(panel) {
    if (!panel) return;

    // Filter out combat action panels (they don't have XP gain display)
    const expGainElement = panel.querySelector(SELECTORS.EXP_GAIN);
    if (!expGainElement) {
        return; // Combat panel, skip
    }

    // Get action name
    const actionNameElement = panel.querySelector(SELECTORS.ACTION_NAME);
    if (!actionNameElement) {
        return;
    }

    const actionName = getOriginalText(actionNameElement);
    // The detail modal draws no hrid-keyed icon of its own; its component props name the action
    // whatever the game language, so the translated text is only the fallback.
    // Name first: an exact English match costs nothing, and the fiber lookup walks the whole React
    // tree, which this path runs on every action panel opened. The fiber resolves a translated name.
    const actionHrid = getActionHridFromName(actionName) || getActionHridFromFiber(panel);

    if (!actionHrid) {
        return;
    }

    const gameData = dataManager.getInitClientData();
    const actionDetail = gameData.actionDetailMap[actionHrid];
    if (!actionDetail) {
        return;
    }

    // Check if this is a gathering action
    if (GATHERING_TYPES.includes(actionDetail.type)) {
        const dropTableElement = panel.querySelector(SELECTORS.DROP_TABLE);
        if (dropTableElement) {
            await displayGatheringProfit(panel, actionHrid, SELECTORS.DROP_TABLE);
        }
    }

    // Check if this is a production action
    if (PRODUCTION_TYPES.includes(actionDetail.type)) {
        await displayProductionProfit(panel, actionHrid, SELECTORS.DROP_TABLE);
    }

    performanceMonitor.markDrawn('Action panel');
}

/**
 * Find and cache the Current Action tab button
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {HTMLButtonElement|null} Current Action tab button or null
 */
function getCurrentActionTabButton(panel) {
    // Check if we already cached it
    if (panel._cachedCurrentActionTab) {
        return panel._cachedCurrentActionTab;
    }

    // Walk up the DOM to find tab buttons (only once)
    let current = panel;
    let depth = 0;
    const maxDepth = 5;

    while (current && depth < maxDepth) {
        const buttons = Array.from(current.querySelectorAll('button[role="tab"]'));
        const currentActionTab = buttons.find((btn) => btn.textContent.trim() === 'Current Action');

        if (currentActionTab) {
            // Cache it on the panel for future lookups
            panel._cachedCurrentActionTab = currentActionTab;
            return currentActionTab;
        }

        current = current.parentElement;
        depth++;
    }

    return null;
}

/**
 * Check if we're on the "Enhance" tab (not "Current Action" tab)
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {boolean} True if on Enhance tab
 */
function isEnhanceTabActive(panel) {
    // Get cached tab button (DOM query happens only once per panel)
    const currentActionTab = getCurrentActionTabButton(panel);

    if (!currentActionTab) {
        // No Current Action tab found, show calculator
        return true;
    }

    // Fast checks: just 3 property accesses (no DOM queries)
    if (currentActionTab.getAttribute('aria-selected') === 'true') {
        return false; // Current Action is active
    }

    if (currentActionTab.classList.contains('Mui-selected')) {
        return false;
    }

    if (currentActionTab.getAttribute('tabindex') === '0') {
        return false;
    }

    // Enhance tab is active
    return true;
}

/**
 * Fill the Protect From Level input with the optimal value for the current item and target level.
 * @param {HTMLElement} panel
 * @param {string} itemHrid
 */
function autoFillProtectFrom(panel, itemHrid) {
    const protectionItemHrid = getProtectionItemFromUI(panel);
    if (!protectionItemHrid) return;

    const targetInput = findEnhancingInput(panel, 'target');
    const targetLevel = targetInput ? parseInt(targetInput.value, 10) : 0;
    if (!targetLevel || targetLevel < 1) return;

    const params = getEnhancingParams();
    const pathResult = calculateEnhancementPath(itemHrid, targetLevel, params);
    if (!pathResult?.optimalStrategy) return;

    const optimalProtectFrom = pathResult.optimalStrategy.protectFrom;

    const protectInput = findEnhancingInput(panel, 'protectFrom');
    if (!protectInput) return;

    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    if (protectInput.value === optimalProtectFrom.toString()) return;
    nativeSetter.call(protectInput, optimalProtectFrom.toString());
    protectInput.dispatchEvent(new Event('input', { bubbles: true }));
    protectInput.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Watch the protection item slot for changes and auto-fill protect-from level.
 * @param {HTMLElement} panel
 */
function setupProtectionSlotObserver(panel) {
    // Inventory-opened enhancement panels can render the protection slot on a later pass. Only
    // latch after the watcher is actually attached so the panel mutation path can retry setup.
    const protectionContainer = panel.querySelector('[class*="protectionItemInputContainer"]');
    const existing = protectionPanelWatchers.get(panel);
    if (existing?.container === protectionContainer) return;
    // React can replace the slot inside the same panel. Disconnect the watcher attached to the
    // detached slot before following the new node.
    existing?.cleanup();
    if (!protectionContainer) return;
    panel.dataset.mwiProtectObserverAdded = 'true';

    let debounceTimer = null;
    let cleaned = false;
    const unwatch = createMutationWatcher(
        protectionContainer,
        (mutations) => {
            // Text alone changes when the item's count ticks down as well, which is not another item: redrawing for
            // it would also autofill over a Protect From the player typed. Only the name or the level counts
            const isTextOnly = mutations?.length > 0 && mutations.every((m) => m.type === 'characterData');
            if (
                isTextOnly &&
                !mutations.some((m) =>
                    m.target.parentElement?.matches('[class*="Item_name"], [class*="Item_enhancementLevel"]')
                )
            ) {
                return;
            }
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                // Whatever the autofill setting says: an item put in or taken out of the slot (a
                // Philosopher's Mirror in particular) changes whether the E button has an answer
                syncExpectedActionsButton(panel, panel.dataset.mwiItemHrid || null);
                if (panel.dataset.mwiItemHrid) {
                    // The Costs table reads the slot when it draws, and the autofill below returns early on
                    // an emptied slot (or writes nothing when the value already matches), so nothing else
                    // redraws it: a removed protection item kept its column. The game also mounts the
                    // Protect From input only while the slot is full, so it can be new here
                    setupInputObservers(panel, panel.dataset.mwiItemHrid);
                    triggerEnhancementUpdate(panel, panel.dataset.mwiItemHrid);
                }
                if (panel.dataset.mwiItemHrid && config.getSetting('enhanceSim_autoProtectFrom')) {
                    // The panel node and protection slot are reused when the selected item
                    // changes. Resolve the current item at callback time, not attach time.
                    autoFillProtectFrom(panel, panel.dataset.mwiItemHrid);
                }
            }, 300);
        },
        { childList: true, subtree: true, attributes: true, characterData: true }
    );
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(debounceTimer);
        unwatch();
        if (protectionPanelWatchers.get(panel)?.cleanup === cleanup) {
            protectionPanelWatchers.delete(panel);
            delete panel.dataset.mwiProtectObserverAdded;
        }
    };
    protectionPanelWatchers.set(panel, { container: protectionContainer, cleanup });
    enhancingPanelWatchers.push(cleanup);
}

/**
 * Whether an enhancing panel's slot holds an item. An item the game has no artwork for yet is drawn as its name
 * alone, so a name counts as much as an icon.
 * @param {HTMLElement} panel - Enhancing panel
 * @returns {boolean} False when the slot is empty
 */
function hasSelectedItem(panel) {
    const output = panel.querySelector(SELECTORS.ENHANCING_OUTPUT);
    if (!output) return false;
    if (output.querySelector('svg[role="img"], img')) return true;
    return Boolean(output.querySelector(SELECTORS.ITEM_NAME)?.textContent.trim());
}

/**
 * Forget the item an enhancing panel held, or the next inventory or action message would draw the
 * calculator for it again.
 * @param {HTMLElement} panel - Enhancing panel whose slot is empty
 */
function forgetSelectedItem(panel) {
    panel.querySelector('#mwi-enhancement-stats')?.remove();
    delete panel.dataset.mwiItemHrid;
}

/**
 * Handle enhancing panel appearance
 * @param {HTMLElement} panel - Enhancing panel element
 */
async function handleEnhancingPanel(panel) {
    if (!panel) return;

    // Set up tab click listeners (only once per panel)
    if (!panel.dataset.mwiTabListenersAdded) {
        setupTabClickListeners(panel);
        panel.dataset.mwiTabListenersAdded = 'true';
    }

    // Only show calculator on "Enhance" tab, not "Current Action" tab
    if (!isEnhanceTabActive(panel)) {
        // Remove calculator if it exists
        const existingDisplay = panel.querySelector('#mwi-enhancement-stats');
        if (existingDisplay) {
            existingDisplay.remove();
        }
        // The Repeat count is read-only on the Current Action tab
        removeExpectedActionsButton(panel);
        return;
    }

    // With no item selected the game drops the outputs section, or leaves it without an item
    const outputsSection = panel.querySelector(SELECTORS.ENHANCING_OUTPUT);
    if (!hasSelectedItem(panel)) {
        forgetSelectedItem(panel);
        // No item: the E button stays, disabled, and says so
        syncExpectedActionsButton(panel, null);
        return;
    }

    // Get the item name from the Item_name element (without +1)
    const itemNameElement = outputsSection.querySelector(SELECTORS.ITEM_NAME);
    if (!itemNameElement) {
        return;
    }

    const itemName = itemNameElement.textContent.trim();

    if (!itemName) {
        return;
    }

    // The item's icon sprite names it whatever the game language; the translated text is the fallback
    const gameData = dataManager.getInitClientData();
    const itemHrid =
        getItemHridFromIconHref(getIconHref(outputsSection, 'items_sprite')) || getItemHridFromName(itemName);

    if (!itemHrid) {
        // Another item is in the slot now, so the last one's calculator must not stay up for it
        forgetSelectedItem(panel);
        syncExpectedActionsButton(panel, null);
        return;
    }

    // Get item details
    const itemDetails = gameData.itemDetailMap[itemHrid];
    if (!itemDetails) return;

    // Store itemHrid on panel for later reference (when new inputs are added)
    panel.dataset.mwiItemHrid = itemHrid;

    // The E button needs no prices and no calculator display, so it follows the panel on its own
    syncExpectedActionsButton(panel, itemHrid);

    // Auto-fill target level if configured and not yet applied for this item
    if (panel.dataset.mwiAutoTargetFilledFor !== itemHrid) {
        const autoTargetLevel = config.getSettingValue('enhanceSim_autoTargetLevel', 0);
        if (autoTargetLevel >= 1 && autoTargetLevel <= 20) {
            {
                const input = findEnhancingInput(panel, 'target');
                if (input) {
                    const nativeSetter = Object.getOwnPropertyDescriptor(
                        window.HTMLInputElement.prototype,
                        'value'
                    ).set;
                    nativeSetter.call(input, autoTargetLevel.toString());
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                }
            }
        }
        panel.dataset.mwiAutoTargetFilledFor = itemHrid;
    }

    // Set up protection slot observer (checks setting internally on each change)
    setupProtectionSlotObserver(panel);

    // Auto-fill optimal protect-from level on initial load if setting is enabled
    if (config.getSetting('enhanceSim_autoProtectFrom')) {
        autoFillProtectFrom(panel, itemHrid);
    }

    // Double-check tab state right before rendering (safety check for race conditions)
    if (!isEnhanceTabActive(panel)) {
        // Current Action tab became active during processing, don't render
        return;
    }

    // Display enhancement stats using the item HRID directly
    await displayEnhancementStats(panel, itemHrid);

    // Set up observers for Target Level and Protect From Level inputs
    setupInputObservers(panel, itemHrid);

    // Re-trigger auto-fill when target level changes (handles race where target level loads after initial auto-fill)
    if (!panel.dataset.mwiAutoProtectTargetListenerAdded) {
        panel.dataset.mwiAutoProtectTargetListenerAdded = 'true';
        const targetInput = findEnhancingInput(panel, 'target');
        if (targetInput) {
            targetInput.addEventListener('change', () => {
                if (panel.dataset.mwiItemHrid && config.getSetting('enhanceSim_autoProtectFrom')) {
                    autoFillProtectFrom(panel, panel.dataset.mwiItemHrid);
                }
            });
        }
    }
}

/**
 * Set up click listeners on tab buttons to show/hide calculator
 * @param {HTMLElement} panel - Enhancing panel element
 */
function setupTabClickListeners(panel) {
    // Walk up the DOM to find tab buttons
    let current = panel;
    let depth = 0;
    const maxDepth = 5;

    let tabButtons = [];

    while (current && depth < maxDepth) {
        const buttons = Array.from(current.querySelectorAll('button[role="tab"]'));
        const foundTabs = buttons.filter((btn) => {
            const text = btn.textContent.trim();
            return text === 'Enhance' || text === 'Current Action';
        });

        if (foundTabs.length === 2) {
            tabButtons = foundTabs;
            break;
        }

        current = current.parentElement;
        depth++;
    }

    if (tabButtons.length !== 2) {
        return; // Can't find tabs, skip listener setup
    }

    // Add click listeners to both tabs
    tabButtons.forEach((button) => {
        button.addEventListener('click', async () => {
            // Small delay to let the tab change take effect
            timerRegistry.scheduleTimeout(async () => {
                const isEnhanceActive = isEnhanceTabActive(panel);
                const existingDisplay = panel.querySelector('#mwi-enhancement-stats');

                if (!isEnhanceActive) {
                    // Current Action tab clicked - remove calculator
                    if (existingDisplay) {
                        existingDisplay.remove();
                    }
                    removeExpectedActionsButton(panel);
                } else {
                    // Enhance tab clicked - show calculator if item is selected. Redrawn even when one is still
                    // up: it may have been drawn from the Current Action tab, without this tab's slot and fields
                    const itemHrid = panel.dataset.mwiItemHrid;
                    if (itemHrid) {
                        await displayEnhancementStats(panel, itemHrid);
                    }
                    syncExpectedActionsButton(panel, itemHrid || null);
                }
            }, 100);
        });
    });
}

/**
 * Add input listener to a single input element
 * @param {HTMLInputElement} input - Input element
 * @param {HTMLElement} panel - Enhancing panel element
 * @param {string} itemHrid - Item HRID
 */
function addInputListener(input, panel, itemHrid) {
    // Guard against duplicate listeners — handleEnhancingPanel re-runs against React-reused inputs
    if (input.dataset.mwiEnhInputListenerAdded) return;
    input.dataset.mwiEnhInputListenerAdded = 'true';

    // Handler that triggers the shared debounced update.
    // Read the item HRID at event time — the enhance target can change after attach.
    const handleInputChange = () => {
        triggerEnhancementUpdate(panel, panel.dataset.mwiItemHrid || itemHrid);
    };

    // Add change listeners
    input.addEventListener('input', handleInputChange);
    input.addEventListener('change', handleInputChange);

    // Track for removal on disable
    enhancingPanelWatchers.push(() => {
        input.removeEventListener('input', handleInputChange);
        input.removeEventListener('change', handleInputChange);
        delete input.dataset.mwiEnhInputListenerAdded;
    });
}

/**
 * Set up observers for Target Level and Protect From Level inputs
 * Re-calculates enhancement stats when user changes these values
 * @param {HTMLElement} panel - Enhancing panel element
 * @param {string} itemHrid - Item HRID
 */
function setupInputObservers(panel, itemHrid) {
    // Find all input elements in the panel
    const inputs = panel.querySelectorAll('input[type="number"], input[type="text"]');

    // Add listeners to all existing inputs
    inputs.forEach((input) => {
        addInputListener(input, panel, itemHrid);
    });
}

/**
 * Cleanup function for disabling panel observer
 * Disconnects MutationObserver and clears pending timeouts
 */
export function disablePanelObserver() {
    cleanupItemRequirementWarnings();
    // Unregister dom observers
    unregisterHandlers.forEach((unregister) => unregister());
    unregisterHandlers = [];

    document.querySelectorAll('.mwi-expected-actions-btn, #mwi-plan-summary-box').forEach((el) => el.remove());

    // Clear enhancing panel watchers
    enhancingPanelWatchers.forEach((unwatch) => unwatch());
    enhancingPanelWatchers = [];

    // Clear all pending debounced updates
    for (const timeoutId of updateTimeouts.values()) {
        clearTimeout(timeoutId);
    }
    updateTimeouts.clear();

    timerRegistry.clearAll();

    // Remove dataManager event listeners
    if (itemsUpdatedHandler) {
        dataManager.off('items_updated', itemsUpdatedHandler);
        dataManager.off('buffs_updated', itemsUpdatedHandler);
        itemsUpdatedHandler = null;
    }
    if (consumablesUpdatedHandler) {
        dataManager.off('consumables_updated', consumablesUpdatedHandler);
        consumablesUpdatedHandler = null;
    }
    if (loadoutInForceHandler) {
        dataManager.off('actions_updated', loadoutInForceHandler);
        dataManager.off('talismans_updated', loadoutInForceHandler);
        loadoutInForceHandler = null;
    }
    clearTimeout(loadoutInForceDebounceTimer);

    // The calculator's phone-layout stylesheet goes with the calculator
    releaseEnhancementMobileStyles();

    // Cleanup action filter
    actionFilter.cleanup();
}
