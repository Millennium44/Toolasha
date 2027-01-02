/**
 * Alchemy Profit Display Module
 * Displays profit calculator in alchemy action detail panel
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import alchemyProfit, { readAlchemyTabType } from './alchemy-profit.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { formatWithSeparator, formatPercentage, formatLargeNumber, timeReadable } from '../../utils/formatters.js';
import { createCollapsibleSection } from '../../utils/ui-components.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { calculateExperienceMultiplier } from '../../utils/experience-parser.js';
import { describeExperienceFactors } from '../../utils/action-experience.js';
import { calculateActionsPerHour } from '../../utils/profit-helpers.js';
import { calculateMultiLevelProgress } from '../../utils/experience-calculator.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { appendCalibrationBadge } from '../../utils/calibration-badge.js';
import { describeShopValue } from '../../utils/alchemy-shop-value.js';
import { CAPE_BASE_VALUE_SETTING, describeAssumedCape } from '../../utils/untradable-cape.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { pricesMoved } from '../../utils/price-change.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { maxLevel } from '../../utils/game-maximums.js';
import {
    RETRANSMUTE_SETTING,
    retransmuteClockPlan,
    hasRetransmutableOutput,
    describeRetransmutePolicy,
} from '../../utils/retransmute-value.js';
import { buyersText, resultBacking, saleBuyers } from '../../utils/alchemy-buyers.js';
import { appendMeasuredRate } from './alchemy-measured-rate.js';
import {
    getCatalystWhatIf,
    setCatalystWhatIf,
    onCatalystWhatIfChange,
    publishCatalystWhatIfResult,
    resetCatalystWhatIf,
} from './alchemy-catalyst-whatif.js';
import {
    estimateUnlimitedAction,
    formatUnlimitedTimeText,
    formatUnlimitedProfitText,
    formatRunningActionProfitText,
    clearUnlimitedEstimateCache,
} from '../actions/unlimited-action-estimate.js';
import { netUnitPrice } from './alchemy-drop-price.js';
import { SELL_TAX_SETTING, sellTaxMarker } from '../../utils/sell-tax-marker.js';
import { SELL_TAX_EXCLUDED_TOOLTIP, SELL_TAX_EXCLUDED_WARNING } from '../../utils/profit-constants.js';

/** The catalyst each pickable choice slots, per tab (the calculator's own constants) */
const TYPE_CATALYST_HRIDS = {
    coinify: '/items/catalyst_of_coinification',
    decompose: '/items/catalyst_of_decomposition',
    transmute: '/items/catalyst_of_transmutation',
};
const PRIME_CATALYST_HRID = '/items/prime_catalyst';
/** The tabs a catalyst applies to; Unrefine takes none */
const CATALYST_TABS = Object.keys(TYPE_CATALYST_HRIDS);
/** The panel's figures follow the personal-use sell-tax switch, as the other skill pages' do */
const PANEL_TAX_OPTIONS = Object.freeze({ honorExcludeSellTax: true });

/**
 * The catalyst a what-if choice slots on a tab.
 * @param {'none'|'typeSpecific'|'prime'} choice - The picked choice
 * @param {string} actionType - The tab
 * @returns {string|null} Catalyst hrid, or null for "no catalyst"
 */
function catalystForChoice(choice, actionType) {
    if (choice === 'prime') return PRIME_CATALYST_HRID;
    if (choice === 'typeSpecific') return TYPE_CATALYST_HRIDS[actionType] || null;
    return null;
}

/**
 * Add one named part of a percentage breakdown, when it adds anything.
 * @param {HTMLElement} content - The breakdown's lines
 * @param {string} label - What the part comes from
 * @param {number|undefined} percent - The part, in percent
 * @returns {void}
 */
function appendBonusLine(content, label, percent) {
    if (!(percent > 0)) return;
    const line = document.createElement('div');
    line.style.marginLeft = '8px';
    line.textContent = `• ${label}: +${percent.toFixed(2)}%`;
    content.appendChild(line);
}

/**
 * The share of the action speed the calculator's breakdown does not name: a scroll's and the guild shrine's, which
 * it folds into the action time alone.
 * @param {{equipment?: number, tea?: number}} speedBreakdown - Named parts, as decimals
 * @param {number} actionSpeed - The whole speed bonus, as a decimal
 * @returns {number} The rest, as a decimal; 0 when rounding is all that is left
 */
function otherSpeed(speedBreakdown, actionSpeed) {
    const rest = actionSpeed - (speedBreakdown.equipment || 0) - (speedBreakdown.tea || 0);
    return rest > 0.0005 ? rest : 0;
}

class AlchemyProfitDisplay {
    constructor() {
        this.isActive = false;
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.contentObserver = null;
        this.tabObserver = null;
        this.displayElement = null;
        this.updateTimeout = null;
        this.lastFingerprint = null;
        this.isInitialized = false;
        this.timerRegistry = createTimerRegistry();
        this.equipmentChangeHandler = null;
        this.sectionExpanded = new Map(); // Persistent expand/collapse state across rebuilds
        this.cachedInputField = null; // Cache input field since it gets removed when action starts
        this.speedTimeInputListeners = null; // { field, onInput, onChange } attached to the Repeat input
        this.profitSummaryInputListeners = null; // { field, onInput, onChange } for the Profitability total
        this._alchemyTargetLevel = null;
        this.pricingUnsubscribers = []; // config listener unregister functions
        this.catalystWhatIfUnsubscribe = null;
        this.expectedValueHandler = null; // dataManager 'expected_value_initialized' listener
        this.expectedValueStart = null; // In-flight request to start the expected-value calculator
        this.marketUpdateHandler = null; // marketAPI price-update listener
        this.xpRate = null; // { value, fingerprint } drawn on the game's Experience row
    }

    /**
     * Start the expected-value calculator if its own setting left it off. Essence and crate outputs are
     * priced from its cache; without it they read as unpriced and every figure reads as a floor. The
     * calculator shares one in-flight start between callers, and a start that found no data yet is
     * retried by the next draw. The panel is not held up: it draws now and redraws on the ready event.
     */
    ensureExpectedValueStarted() {
        if (expectedValueCalculator.isInitialized || this.expectedValueStart) return;
        this.expectedValueStart = (async () => {
            try {
                await expectedValueCalculator.initialize();
            } catch (error) {
                console.error('[Alchemy Profit Display] Expected value start failed:', error);
            } finally {
                this.expectedValueStart = null;
            }
        })();
    }

    /**
     * Initialize the display system
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('alchemy_profitDisplay')) {
            return;
        }

        this.isInitialized = true;
        this.setupObserver();

        // A different what-if catalyst is a different Profitability figure. Only the
        // choice redraws: the result this display publishes must not loop back into it.
        this.catalystWhatIfUnsubscribe = onCatalystWhatIfChange((kind) => {
            if (kind !== 'choice' || !this.isActive) return;
            this.lastFingerprint = null;
            this.checkAndUpdateDisplay();
        });

        // Listen for equipment changes (alchemy allows equipment changes while panel is open)
        this.equipmentChangeHandler = (data) => {
            // Loot and consumed stacks only move inventory counts, which this display does not read. Skipped
            // only when every entry is an inventory one and no alchemy panel (or display of ours) is on screen;
            // a payload without an entry list is treated as a possible equipment change, as before
            if (
                Array.isArray(data?.endCharacterItems) &&
                data.endCharacterItems.every((entry) => entry?.itemLocationHrid === '/item_locations/inventory') &&
                !this.displayElement?.isConnected &&
                !document.querySelector('[class*="SkillActionDetail_alchemyComponent"]')
            ) {
                return;
            }
            // Clear fingerprint to force update since equipment affects calculations
            this._queueRedraw(100);
        };
        dataManager.on('items_updated', this.equipmentChangeHandler);

        // Listen for tea/drink slot changes
        this.consumablesChangeHandler = () => this._queueRedraw(300);
        dataManager.on('consumables_updated', this.consumablesChangeHandler);
        // A community, guild, house or scroll buff and a level-up move the rates with nothing on the panel changing
        dataManager.on('buffs_updated', this.consumablesChangeHandler);
        dataManager.on('skills_updated', this.consumablesChangeHandler);

        // Essence and crate outputs are priced from the expected-value cache; redraw when it fills or refills
        this.expectedValueHandler = () => {
            this.lastFingerprint = null;
            if (this.isActive) this.checkAndUpdateDisplay();
        };
        dataManager.on('expected_value_initialized', this.expectedValueHandler);

        // Every figure here is priced from the market, and the panel's own fingerprint is DOM-only: a panel
        // opened before the market data arrived (no figure, or "no market price" for an item that has one
        // now) would otherwise stay as drawn until the player touched it
        this.marketUpdateHandler = (change) => {
            if (!pricesMoved(change)) return;
            this.lastFingerprint = null;
            if (this.isActive) this.checkAndUpdateDisplay();
        };
        marketAPI.on(this.marketUpdateHandler);

        // Pricing settings: the figures and the "Pricing Mode:" line both follow
        // them, and the state fingerprint does not include them
        const onPricingChange = () => this.handlePricingChange();
        this.pricingUnsubscribers = [
            config.onSettingChange('profitCalc_pricingMode', onPricingChange),
            config.onSettingChange('profitCalc_pricingNaming', onPricingChange),
            ...PATIENT_TICK_SETTING_KEYS.map((key) => config.onSettingChange(key, onPricingChange)),
            config.onSettingChange(IRONCOW_VALUATION_SETTING, onPricingChange),
            config.onSettingChange(CAPE_BASE_VALUE_SETTING, onPricingChange),
            config.onSettingChange(SELL_TAX_SETTING, onPricingChange),
            config.onSettingsLoaded(onPricingChange),
            // The two section switches are read only when the panel is built, so a change
            // has to force a rebuild of a panel already on screen
            ...[
                'actionPanel_showSpeedTime',
                'actionPanel_showLevelProgress',
                'alchemy_catalystWhatIf',
                RETRANSMUTE_SETTING,
                'actionPanel_craftingPlanGoldPerHour',
            ].map((key) =>
                config.onSettingChange(key, () => {
                    this.lastFingerprint = null;
                    if (this.isActive) this.checkAndUpdateDisplay();
                })
            ),
        ];

        this.isActive = true;
    }

    /**
     * One rebuild for the game's updates that arrive together: a finished action sends both an items and a
     * consumables update, and a timer each rebuilt the line twice. The later of the two times wins.
     * @param {number} delayMs - How long this update waits for the panel to catch up
     * @private
     */
    _queueRedraw(delayMs) {
        const due = Date.now() + delayMs;
        if (this.redrawTimeout && this.redrawDue >= due) return;
        clearTimeout(this.redrawTimeout);
        this.redrawDue = due;
        this.redrawTimeout = setTimeout(() => {
            this.redrawTimeout = null;
            if (this.isActive) {
                this.lastFingerprint = null;
                this.checkAndUpdateDisplay();
            }
        }, delayMs);
    }

    /**
     * A pricing setting changed: relabel the mode line now, then force a rebuild
     * so the figures are recalculated under the new prices.
     */
    handlePricingChange() {
        try {
            const modeDiv = this.displayElement?.querySelector?.('[data-mwi-alchemy-pricing-mode]');
            if (modeDiv) {
                const mode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');
                modeDiv.textContent = `Pricing Mode: ${config.getPricingModeDisplayLabel(mode)}`;
            }
            this.lastFingerprint = null;
            if (this.isActive) this.checkAndUpdateDisplay();
        } catch (error) {
            console.error('[Alchemy Profit Display] Refresh after a pricing change failed:', error);
        }
    }

    /**
     * Setup DOM observer to watch for alchemy panel
     */
    setupObserver() {
        // Observer for alchemy component appearing
        this.unregisterObserver = domObserver.onClass(
            'AlchemyProfitDisplay',
            'SkillActionDetail_alchemyComponent',
            (alchemyComponent) => {
                this.checkAndUpdateDisplay();
                // Setup content observer when alchemy component appears
                this.setupContentObserver(alchemyComponent);
            }
        );

        // @run-at document-start: a panel rendered before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterReady = domObserver.onReady('AlchemyProfitDisplayCatchUp', () => {
            const existingComponent = document.querySelector('[class*="SkillActionDetail_alchemyComponent"]');
            if (existingComponent) {
                this.checkAndUpdateDisplay();
                this.setupContentObserver(existingComponent);
            }
        });
    }

    /**
     * Setup observer for content changes within alchemy component
     * Watches for tab switches and item selection changes
     * @param {HTMLElement} alchemyComponent - The alchemy component container
     */
    setupContentObserver(alchemyComponent) {
        // Don't create duplicate observers
        if (this.contentObserver) {
            this.contentObserver.disconnect();
        }
        if (this.tabObserver) {
            this.tabObserver.disconnect();
        }

        // Debounce timer for update calls
        let debounceTimer = null;

        const triggerUpdate = () => {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
            }
            debounceTimer = setTimeout(() => {
                this.checkAndUpdateDisplay();
            }, 50);
        };

        // Observer for tab switches - observe the tab container separately
        const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
        if (tabContainer) {
            this.tabObserver = new MutationObserver((mutations) => {
                for (const mutation of mutations) {
                    if (mutation.type === 'attributes' && mutation.attributeName === 'aria-selected') {
                        if (mutation.target.getAttribute('aria-selected') === 'true') {
                            triggerUpdate();
                            return;
                        }
                    }
                }
            });

            this.tabObserver.observe(tabContainer, {
                attributes: true,
                attributeFilter: ['aria-selected'],
                subtree: true,
            });
        }

        const itemAreas = ['SkillActionDetail_itemRequirements', 'SkillActionDetail_primaryItemSelectorContainer'];
        const isItemArea = (node) =>
            typeof node?.className === 'string' && itemAreas.some((name) => node.className.includes(name));

        // Observer for content changes (item selection)
        this.contentObserver = new MutationObserver((mutations) => {
            // The game can redraw the Experience row, or change the item, with no rebuild due yet
            if (this.xpRate) this.renderXpRate();
            for (const mutation of mutations) {
                // Taking the item out of the slot only removes nodes: no section is added and no href changes
                if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
                    let el = mutation.target;
                    while (el && el !== alchemyComponent && !isItemArea(el)) el = el.parentElement;
                    if (isItemArea(el) || Array.from(mutation.removedNodes).some(isItemArea)) {
                        triggerUpdate();
                        return;
                    }
                }

                // Watch for childList changes (sections being added/removed)
                if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
                    // Trigger when mutation happens inside the catalyst container
                    // (React replaces ItemSelector nodes when catalyst is selected/cleared)
                    let el = mutation.target;
                    while (el && el !== alchemyComponent) {
                        if (typeof el.className === 'string' && el.className.includes('catalystItemInputContainer')) {
                            triggerUpdate();
                            break;
                        }
                        el = el.parentElement;
                    }

                    for (const node of mutation.addedNodes) {
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            const className = node.className || '';
                            if (
                                typeof className === 'string' &&
                                (className.includes('SkillActionDetail_itemRequirements') ||
                                    className.includes('SkillActionDetail_alchemyOutput') ||
                                    className.includes('SkillActionDetail_primaryItemSelectorContainer') ||
                                    className.includes('SkillActionDetail_instructions'))
                            ) {
                                triggerUpdate();
                                return;
                            }
                        }
                    }
                }

                // Watch for attribute changes (SVG href changes when item selected)
                if (mutation.type === 'attributes') {
                    const target = mutation.target;
                    if (
                        target.tagName === 'use' &&
                        (mutation.attributeName === 'href' || mutation.attributeName === 'xlink:href')
                    ) {
                        triggerUpdate();
                        return;
                    }
                }
            }
        });

        // Observe the alchemy component for content changes
        this.contentObserver.observe(alchemyComponent, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href', 'xlink:href'],
        });
    }

    /**
     * Check DOM state and update display accordingly
     * Pattern from enhancement-ui.js
     */
    checkAndUpdateDisplay() {
        // Query current DOM state
        const alchemyComponent = document.querySelector('[class*="SkillActionDetail_alchemyComponent"]');
        const instructionsEl = document.querySelector('[class*="SkillActionDetail_instructions"]');
        const infoContainer = document.querySelector('[class*="SkillActionDetail_info"]');

        // Determine if display should be shown
        // Show if: alchemy component exists AND instructions NOT present AND info container exists
        const shouldShow = alchemyComponent && !instructionsEl && infoContainer;

        // isConnected, not parentNode: a display left on the game's detached old panel (back from the
        // marketplace) still has a parent, so a parentNode test treats it as live and never redraws
        if (shouldShow && (!this.displayElement || !this.displayElement.isConnected)) {
            // Should show but doesn't exist - create it
            this.handleAlchemyPanelUpdate(alchemyComponent);
        } else if (!shouldShow && (this.displayElement || this.xpRate)) {
            // Shouldn't show but exists (on the page or stranded on a dead panel) - remove it
            this.removeDisplay();
        } else if (shouldShow && this.displayElement?.isConnected) {
            // Should show and exists - check if state changed
            const fingerprint = this._fingerprint();
            if (fingerprint !== this.lastFingerprint) {
                this.handleAlchemyPanelUpdate(alchemyComponent);
            }
        }
        if (this.xpRate) this.renderXpRate();
    }

    /**
     * Handle alchemy panel update
     * @param {HTMLElement} alchemyComponent - Alchemy component container
     */
    handleAlchemyPanelUpdate(alchemyComponent) {
        // Get info container
        const infoContainer = alchemyComponent.querySelector('[class*="SkillActionDetail_info"]');
        if (!infoContainer) {
            this.removeDisplay();
            return;
        }

        // Check if state has changed
        const fingerprint = this._fingerprint();
        // isConnected, not parentNode: a rebuilt panel (e.g. back from the marketplace) leaves the old
        // display attached to the detached old panel, which still has a parent but is not on the page
        if (fingerprint === this.lastFingerprint && this.displayElement?.isConnected) {
            return; // No change, display still valid
        }
        this.lastFingerprint = fingerprint;

        // Debounce updates
        if (this.updateTimeout) {
            this.timerRegistry.cancelTimeout(this.updateTimeout);
        }

        this.updateTimeout = this.timerRegistry.scheduleTimeout(() => {
            this.updateDisplay(infoContainer);
        }, 100);
    }

    /**
     * The panel's visible state plus the what-if catalyst: every input that changes
     * what this display draws. The choice is not on the panel, so the panel's own
     * fingerprint cannot see it.
     * @returns {string}
     */
    _fingerprint() {
        return `${alchemyProfit.getStateFingerprint()}|whatif:${this._activeWhatIfChoice() ?? 'equipped'}`;
    }

    /**
     * The what-if choice in force: null when the picker is switched off.
     * @returns {'none'|'typeSpecific'|'prime'|null}
     */
    _activeWhatIfChoice() {
        return config.getSetting('alchemy_catalystWhatIf') ? getCatalystWhatIf() : null;
    }

    /**
     * Profitability for the what-if catalyst, beside the equipped figure.
     *
     * The calculator's forced-catalyst path (`catalystChoice`) is the live setup in
     * every other respect — live drinks, live gear — with the catalyst slot replaced.
     *
     * @param {string|null} actionType - The tab
     * @param {string|null} itemHrid - The selected item
     * @param {number} enhancementLevel - Its enhancement level
     * @param {Object} equippedData - The equipped figure
     * @returns {{choice: string, catalystHrid: string|null, data: Object|null, sameAsEquipped: boolean}|null}
     *   null when no what-if applies; `data` null when the pick cannot be priced
     */
    _computeWhatIf(actionType, itemHrid, enhancementLevel, equippedData) {
        const choice = this._activeWhatIfChoice();
        if (!choice || !CATALYST_TABS.includes(actionType) || !itemHrid || !equippedData) return null;

        const catalystHrid = catalystForChoice(choice, actionType);
        const equippedHrid = equippedData.catalystCost?.itemHrid || null;
        if (catalystHrid === equippedHrid) {
            return { choice, catalystHrid, data: null, sameAsEquipped: true };
        }

        let data = null;
        if (actionType === 'coinify') {
            data = alchemyProfitCalculator.calculateCoinifyProfit(
                itemHrid,
                enhancementLevel,
                true,
                null,
                null,
                choice,
                null,
                PANEL_TAX_OPTIONS
            );
        } else if (actionType === 'decompose') {
            data = alchemyProfitCalculator.calculateDecomposeProfit(
                itemHrid,
                enhancementLevel,
                true,
                null,
                null,
                choice,
                null,
                PANEL_TAX_OPTIONS
            );
        } else if (actionType === 'transmute') {
            data = alchemyProfitCalculator.calculateTransmuteProfit(
                itemHrid,
                true,
                null,
                choice,
                null,
                enhancementLevel,
                null,
                PANEL_TAX_OPTIONS
            );
        }
        return { choice, catalystHrid, data: data || null, sameAsEquipped: false };
    }

    /**
     * Update or create profit display
     * @param {HTMLElement} infoContainer - Info container to append display to
     */
    async updateDisplay(infoContainer) {
        try {
            const containerWasLive = infoContainer.isConnected;

            this.ensureExpectedValueStarted();

            // Get current action HRID to determine action type
            const actionHrid = alchemyProfit.getCurrentActionHrid();

            let profitData = null;

            // Check alchemy action type by examining the drops and requirements
            const drops = await alchemyProfit.extractDrops(actionHrid);
            const requirements = await alchemyProfit.extractRequirements();

            // The extraction awaits per item. If the game rebuilt the panel meanwhile, this container is
            // dead: drawing into it would remove the live display and strand a new one off the page.
            // The rebuild's own pass redraws.
            if (containerWasLive && !infoContainer.isConnected) return;

            // Determine action type from DOM tab state (primary) or actionHrid (fallback).
            // Tab detection is preferred because getCurrentActionHrid() returns ANY running
            // alchemy action across all slots, which may differ from the tab being viewed.
            let isCoinify = false;
            let isTransmute = false;
            let isDecompose = false;
            // Unrefine has its own tab and its own calculator; without this flag the tab fell
            // through to the decompose branch and priced the refined item as a decompose
            let isUnrefine = false;

            // The selected tab's position identifies it on any client language; the English
            // label match below is only the fallback when the strip cannot be read by position
            const positionTab = readAlchemyTabType();
            const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
            const selectedTab = tabContainer?.querySelector('[role="tab"][aria-selected="true"]');
            const tabText = selectedTab?.textContent?.trim()?.toLowerCase() || '';

            if (positionTab === 'unrefine' || (!positionTab && tabText.includes('unrefine'))) {
                isUnrefine = true;
            } else if (positionTab === 'coinify' || (!positionTab && tabText.includes('coinify'))) {
                isCoinify = true;
            } else if (positionTab === 'transmute' || (!positionTab && tabText.includes('transmute'))) {
                isTransmute = true;
            } else if (positionTab === 'decompose' || (!positionTab && tabText.includes('decompose'))) {
                isDecompose = true;
            } else if (actionHrid) {
                isCoinify = actionHrid === '/actions/alchemy/coinify';
                isTransmute = actionHrid === '/actions/alchemy/transmute';
                isDecompose = actionHrid === '/actions/alchemy/decompose';
                isUnrefine = actionHrid === '/actions/alchemy/unrefine';
            } else {
                // Final fallback: use drop/item data heuristics
                isCoinify = drops.length > 0 && drops[0].itemHrid === '/items/coin';
                if (!isCoinify && requirements && requirements.length > 0) {
                    const reqItemHrid = requirements[0].itemHrid;
                    const reqItemDetails = dataManager.getItemDetails(reqItemHrid);
                    const hasDecompose =
                        Array.isArray(reqItemDetails?.alchemyDetail?.decomposeItems) &&
                        reqItemDetails.alchemyDetail.decomposeItems.length > 0;
                    const hasTransmute = !!reqItemDetails?.alchemyDetail?.transmuteDropTable;
                    if (hasDecompose && !hasTransmute) {
                        isDecompose = true;
                    } else if (hasTransmute) {
                        isTransmute = true;
                    } else if (hasDecompose) {
                        isDecompose = true;
                    }
                }
            }

            if (isUnrefine) {
                if (requirements && requirements.length > 0) {
                    const itemHrid = requirements[0].itemHrid;
                    const enhancementLevel = requirements[0].enhancementLevel || 0;
                    profitData = alchemyProfitCalculator.calculateUnrefineProfit(
                        itemHrid,
                        enhancementLevel,
                        true,
                        null,
                        null,
                        PANEL_TAX_OPTIONS
                    );
                }
            } else if (isCoinify) {
                // Use unified calculator for coinify
                if (requirements && requirements.length > 0) {
                    const itemHrid = requirements[0].itemHrid;
                    const enhancementLevel = requirements[0].enhancementLevel || 0;

                    // Call unified calculator
                    profitData = alchemyProfitCalculator.calculateCoinifyProfit(
                        itemHrid,
                        enhancementLevel,
                        true,
                        null,
                        null,
                        null,
                        null,
                        PANEL_TAX_OPTIONS
                    );
                }
            } else if (isTransmute) {
                // Use unified calculator for transmute
                if (requirements && requirements.length > 0) {
                    const itemHrid = requirements[0].itemHrid;
                    const enhancementLevel = requirements[0].enhancementLevel || 0;

                    // Call unified calculator
                    profitData = alchemyProfitCalculator.calculateTransmuteProfit(
                        itemHrid,
                        true,
                        null,
                        null,
                        null,
                        enhancementLevel,
                        null,
                        PANEL_TAX_OPTIONS
                    );
                }
            } else if ((isDecompose || (!isCoinify && !isTransmute)) && requirements && requirements.length > 0) {
                // Use unified calculator for decompose
                const itemHrid = requirements[0].itemHrid;
                const enhancementLevel = requirements[0].enhancementLevel || 0;

                // Call unified calculator
                profitData = alchemyProfitCalculator.calculateDecomposeProfit(
                    itemHrid,
                    enhancementLevel,
                    true,
                    null,
                    null,
                    null,
                    null,
                    PANEL_TAX_OPTIONS
                );
            }

            if (!profitData) {
                const requirement = requirements?.[0];
                const enhancementLevel = requirement?.enhancementLevel || 0;
                const hasSameItemReturn = dataManager
                    .getItemDetails(requirement?.itemHrid)
                    ?.alchemyDetail?.transmuteDropTable?.some((drop) => drop.itemHrid === requirement?.itemHrid);

                const unpricedTab = isUnrefine
                    ? 'unrefine'
                    : isCoinify
                      ? 'coinify'
                      : isTransmute
                        ? 'transmute'
                        : 'decompose';

                if (
                    isTransmute &&
                    enhancementLevel > 0 &&
                    hasSameItemReturn &&
                    config.getSetting('actionPanel_showProfitDetail')
                ) {
                    this.removeDisplay();
                    const unavailable = document.createElement('div');
                    unavailable.className = 'mwi-alchemy-profit-unavailable';
                    unavailable.dataset.mwiProfitDisplay = 'true';
                    unavailable.textContent = 'Profit unavailable: the enhancement level of returned items is unknown.';
                    infoContainer.appendChild(unavailable);
                    this.displayElement = unavailable;
                } else {
                    const unpricedName = config.getSetting('actionPanel_showProfitDetail')
                        ? this._unpricedItemName(requirement, unpricedTab)
                        : null;
                    this.removeDisplay();
                    if (unpricedName) {
                        // A missing price is never silent: say why there is no figure
                        const unavailable = document.createElement('div');
                        unavailable.className = 'mwi-alchemy-profit-unavailable';
                        unavailable.dataset.mwiProfitDisplay = 'true';
                        unavailable.textContent = `Profitability unavailable: no market price for ${unpricedName}.`;
                        infoContainer.appendChild(unavailable);
                        this.displayElement = unavailable;
                    }
                }
                // Success rate and speed need no price, so the XP rate still shows
                if (requirement?.itemHrid && unpricedTab !== 'unrefine') {
                    this._showXpRate(unpricedTab, requirement.itemHrid, () =>
                        alchemyProfitCalculator.calculateAlchemyMetrics(unpricedTab, requirement.itemHrid, true)
                    );
                }
                publishCatalystWhatIfResult(null);
                return;
            }

            // Determine action type string for XP calculation
            let actionType = null;
            if (isCoinify) actionType = 'coinify';
            else if (isDecompose) actionType = 'decompose';
            else if (isTransmute) actionType = 'transmute';
            else if (isUnrefine) actionType = 'unrefine';

            // Get item HRID from requirements
            const itemHrid = requirements && requirements.length > 0 ? requirements[0].itemHrid : null;

            // The enhancement level rides along because it is part of what
            // distinguishes one recorded success rate from another: a +5 item
            // and a +0 item are the same hrid and not the same combination
            const inputEnhancement = requirements?.length ? requirements[0].enhancementLevel || 0 : 0;

            // The what-if replaces the Profitability figure only; every other section keeps
            // describing the setup the game will actually run
            const whatIf = this._computeWhatIf(actionType, itemHrid, inputEnhancement, profitData);
            publishCatalystWhatIfResult(
                whatIf?.data && whatIf.catalystHrid
                    ? {
                          itemHrid,
                          actionType,
                          catalystHrid: whatIf.catalystHrid,
                          successRate: whatIf.data.successRate,
                          keptShare: whatIf.data.conservation,
                      }
                    : null
            );

            // Always recreate display (complex collapsible structure makes refresh difficult)
            this.createDisplay(infoContainer, profitData, actionType, itemHrid, inputEnhancement, whatIf);
            // The running setup's figures, never the what-if's
            this._showXpRate(actionType, itemHrid, () => profitData);
        } catch (error) {
            console.error('[AlchemyProfitDisplay] Failed to update display:', error);
            publishCatalystWhatIfResult(null);
            this.removeDisplay();
        }
    }

    /**
     * Create a collapsible section that persists its expanded state across display rebuilds.
     * Uses this.sectionExpanded as the source of truth so concurrent rebuilds always
     * create sections in the correct state without any save/restore timing issues.
     * @param {string} icon - Icon/emoji (or empty string)
     * @param {string} title - Section title
     * @param {string|null} summary - Collapsed summary text
     * @param {HTMLElement} content - Content element
     * @param {boolean} defaultOpen - Initial state if not yet tracked
     * @param {number} indent - Indentation level
     * @returns {HTMLElement} Section element
     */
    createTrackedCollapsible(icon, title, summary, content, defaultOpen = false, indent = 0) {
        // Strip dynamic values after ':' to get a stable persistence key across rebuilds.
        // "Normal Drops: 55.1K/hr (4 items)" → "Normal Drops"
        // "📊 Detailed Breakdown" → "📊 Detailed Breakdown" (no colon, unchanged)
        const key = (icon ? `${icon} ${title}` : title).replace(/:.+$/, '').trim();
        const isOpen = this.sectionExpanded.has(key) ? this.sectionExpanded.get(key) : defaultOpen;
        const section = createCollapsibleSection(icon, title, summary, content, isOpen, indent);

        // Track clicks so this.sectionExpanded stays current for future rebuilds.
        // createCollapsibleSection's own listener runs first (toggles display), then ours reads the result.
        const header = section.querySelector('.mwi-section-header');
        header.addEventListener('click', () => {
            const contentEl = section.querySelector('.mwi-section-content');
            this.sectionExpanded.set(key, contentEl.style.display === 'block');
        });

        return section;
    }

    /**
     * What this exact item, catalyst and enhancement level has actually done,
     * beside the rate the panel is forecasting.
     *
     * Display-only. The forecast above it, and every figure computed from it,
     * are untouched — see `alchemy-measured-rate.js` for why substituting the
     * measurement into the arithmetic would be a feedback loop rather than a
     * correction.
     *
     * @param {HTMLElement|null} line - Where the line goes
     * @param {Object} profitData - The forecast being shown
     * @param {string|null} actionType - `coinify` | `decompose` | `transmute`
     * @param {string|null} itemHrid - The input item
     * @param {number} enhancementLevel - Its enhancement level
     * @private
     */
    _addMeasuredRate(line, profitData, actionType, itemHrid, enhancementLevel) {
        if (!line || !actionType || !itemHrid) return;
        appendMeasuredRate(
            line,
            actionType,
            {
                inputItemHrid: itemHrid,
                catalystHrid: profitData?.catalystCost?.itemHrid || null,
                enhancementLevel: Number(enhancementLevel) || 0,
            },
            { predicted: profitData?.successRate }
        );
    }

    /**
     * The extra line under Net Profit for a Transmute: what it earns per hour of the clock when the outputs worth more
     * transmuted again than sold are retransmuted. Only drawn when that beats the plain transmute and prints a figure
     * other than Net Profit's; with no gold rate set, a short note says so for an item whose outputs can be transmuted
     * at all.
     * @param {Object} profitData - The forecast being shown (the what-if's when one is)
     * @param {Object|null} whatIf - From `_computeWhatIf`; its catalyst choice is the setup the figure is worked under
     * @returns {HTMLElement|null}
     */
    buildRetransmuteLine(profitData, whatIf) {
        if (!config.getSetting(RETRANSMUTE_SETTING)) return null;
        const choice = whatIf?.data ? whatIf.choice : null;
        // Retransmuting weighs selling an output against transmuting it again, so it starts from what the
        // plain transmute earns by selling: under the personal-use switch the shown figure is untaxed, and
        // the same setup is worked again at the sale value for this line
        const saleData = profitData?.excludeSellTax
            ? alchemyProfitCalculator.calculateTransmuteProfit(
                  profitData.itemHrid,
                  true,
                  null,
                  choice,
                  null,
                  profitData.enhancementLevel || 0
              )
            : profitData;
        if (!saleData) return null;
        const result = retransmuteClockPlan(saleData, { useLiveSetup: true, catalystChoice: choice });
        const line = document.createElement('div');
        line.setAttribute('data-mwi-retransmute', result.status);
        line.style.cssText = 'margin-bottom: 8px;';
        if (result.status === 'noGoldRate') {
            if (!hasRetransmutableOutput(profitData.itemHrid)) return null;
            line.style.cssText += 'color: #888; font-size: 0.85em;';
            line.textContent = 'Retransmute figure: set your gold rate in Settings to see it.';
            return line;
        }
        if (result.status !== 'ok' || !result.differs || !Number.isFinite(result.clockPerHour)) return null;
        const perHour = formatLargeNumber(Math.round(result.clockPerHour));
        if (perHour === formatLargeNumber(Math.round(profitData.profitPerHour))) return null;
        const color = result.clockPerHour >= 0 ? '#4ade80' : config.getSetting('color_loss') || '#f87171';
        line.style.cssText += `color: ${color}; font-weight: 500;`;
        line.textContent = `With retransmuting: ${result.partial ? '≥' : ''}${perHour}/hr`;
        line.title = describeRetransmutePolicy(result);
        return line;
    }

    /**
     * Create profit display element with detailed breakdown
     * @param {HTMLElement} container - Container to append to
     * @param {Object} equippedData - Profit for the equipped setup, from the calculator
     * @param {string} actionType - Alchemy action type ('coinify', 'decompose', or 'transmute')
     * @param {string} itemHrid - Item HRID being processed
     * @param {number} [enhancementLevel] - The input item's enhancement level
     * @param {Object|null} [whatIf] - From `_computeWhatIf`; its `data`, when present, is what the
     *   Profitability section shows, while Action Speed & Time, Level Progress and the Repeat
     *   estimate keep the equipped figure
     */
    createDisplay(container, equippedData, actionType, itemHrid, enhancementLevel = 0, whatIf = null) {
        const profitData = whatIf?.data || equippedData;
        const whatIfShown = Boolean(whatIf?.data);
        // Remove any existing display
        this.removeDisplay();

        // A rebuild is the signal that something the panel depends on moved — often the bag
        // itself — so the memoized unlimited estimate is dropped here rather than aged out.
        // Typing in the Repeat box does not rebuild, which is what keeps keystrokes free.
        clearUnlimitedEstimateCache();

        // Check global hide setting
        if (!config.getSetting('actionPanel_showProfitDetail')) {
            return;
        }

        // Validate required data
        if (
            !profitData ||
            !profitData.dropRevenues ||
            !profitData.requirementCosts ||
            !profitData.catalystCost ||
            !profitData.consumableCosts
        ) {
            console.error('[AlchemyProfitDisplay] Missing required profit data fields:', profitData);
            return;
        }

        // Extract summary values
        const profit = Math.round(profitData.profitPerHour);
        const profitPerDay = Math.round(profitData.profitPerDay);
        const revenue = Math.round(profitData.revenuePerHour);
        const costs = Math.round(
            profitData.materialCostPerHour + profitData.catalystCostPerHour + profitData.totalTeaCostPerHour
        );
        // A drink nobody prices is charged at 0, so the costs are short and the profit is a ceiling
        const unpricedDrinks = profitData.consumableCosts.filter((drink) => drink.missingPrice);
        // At the asking price a sale may have no buyer: the figure stands, and one short note says so
        const buyersNote = buyersText(resultBacking(profitData, saleBuyers()));
        const baseSummary =
            `${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day` +
            (buyersNote ? ` (${buyersNote})` : '') +
            (unpricedDrinks.length > 0 ? ' ⚠ a tea has no price' : '') +
            (whatIfShown ? ' ⚠ what-if' : '') +
            // The headline carries its own caveat, as the other skill pages' does: the warning is inside
            (profitData.excludeSellTax ? ' (no sell tax)' : '');

        const detailsContent = document.createElement('div');

        // Revenue Section
        const revenueDiv = document.createElement('div');
        revenueDiv.innerHTML = `<div style="font-weight: 500; color: var(--text-color-primary, #fff); margin-bottom: 4px;">Revenue: ${formatLargeNumber(revenue)}/hr</div>`;

        // An output the market cannot price is dropped from the revenue entirely,
        // so every figure above it — revenue, profit per hour, profit per day — is
        // an understatement. Say which item, rather than letting a partial total
        // read as a complete one.
        const unpriced = Array.isArray(profitData.unpricedOutputs) ? profitData.unpricedOutputs : [];
        if (unpriced.length > 0) {
            const names = unpriced.map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid).join(', ');
            const note = document.createElement('div');
            note.style.cssText = 'margin-left: 8px; opacity: 0.7;';
            note.textContent = `• No market price for ${names} — revenue and profit are understated.`;
            revenueDiv.appendChild(note);
        }

        // A shop-valued output is priced, but not by the market: say where its figure came from
        const shopValued = Array.isArray(profitData.shopValuedOutputs) ? profitData.shopValuedOutputs : [];
        for (const entry of shopValued) {
            const name = dataManager.getItemDetails(entry.itemHrid)?.name || entry.itemHrid;
            const note = document.createElement('div');
            note.style.cssText = 'margin-left: 8px; opacity: 0.7;';
            note.textContent = `• ${name}: ${describeShopValue(entry, (n) => formatLargeNumber(Math.round(n)))}`;
            revenueDiv.appendChild(note);
        }

        // An untradable cape has no market: its figure is an assumption, so say so
        const assumedCapes = Array.isArray(profitData.assumedCapes) ? profitData.assumedCapes : [];
        for (const entry of assumedCapes) {
            const name = dataManager.getItemDetails(entry.itemHrid)?.name || entry.itemHrid;
            const note = document.createElement('div');
            note.style.cssText = 'margin-left: 8px; opacity: 0.7;';
            note.textContent = `• ${describeAssumedCape(entry, name, (n) => formatLargeNumber(Math.round(n)))}`;
            revenueDiv.appendChild(note);
        }

        // Split drops into normal, essence, and rare
        const normalDrops = profitData.dropRevenues.filter((drop) => !drop.isEssence && !drop.isRare);
        const essenceDrops = profitData.dropRevenues.filter((drop) => drop.isEssence);
        const rareDrops = profitData.dropRevenues.filter((drop) => drop.isRare);

        // Normal Drops subsection
        if (normalDrops.length > 0) {
            const normalDropsContent = document.createElement('div');
            let normalDropsRevenue = 0;

            for (const drop of normalDrops) {
                const itemDetails = dataManager.getItemDetails(drop.itemHrid);
                const itemName = itemDetails?.name || drop.itemHrid;
                const decimals = 2; // Always use 2 decimals
                const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);

                const dropsDisplay =
                    drop.dropsPerHour >= 10000
                        ? formatLargeNumber(Math.round(drop.dropsPerHour))
                        : drop.dropsPerHour.toFixed(decimals);

                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                if (drop.isSelfReturn) {
                    line.style.textDecoration = 'line-through';
                    line.style.opacity = '0.6';
                }
                line.textContent = `• ${itemName}: ${dropsDisplay}/hr (${dropRatePct} × ${formatPercentage(profitData.successRate, 1)} success) @ ${formatWithSeparator(Math.round(netUnitPrice(drop)))} → ${formatLargeNumber(Math.round(drop.revenuePerHour))}/hr`;
                normalDropsContent.appendChild(line);

                normalDropsRevenue += drop.revenuePerHour;
            }

            const normalDropsSection = this.createTrackedCollapsible(
                '',
                `Normal Drops: ${formatLargeNumber(Math.round(normalDropsRevenue))}/hr (${normalDrops.length} item${normalDrops.length !== 1 ? 's' : ''})`,
                null,
                normalDropsContent,
                false,
                1
            );
            revenueDiv.appendChild(normalDropsSection);
        }

        // Essence Drops subsection
        if (essenceDrops.length > 0) {
            const essenceContent = document.createElement('div');
            let essenceRevenue = 0;

            for (const drop of essenceDrops) {
                const itemDetails = dataManager.getItemDetails(drop.itemHrid);
                const itemName = itemDetails?.name || drop.itemHrid;
                const decimals = 2; // Always use 2 decimals
                const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);

                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• ${itemName}: ${drop.dropsPerHour.toFixed(decimals)}/hr (${dropRatePct}, not affected by success rate) @ ${formatWithSeparator(Math.round(netUnitPrice(drop)))} → ${formatLargeNumber(Math.round(drop.revenuePerHour))}/hr`;
                essenceContent.appendChild(line);

                essenceRevenue += drop.revenuePerHour;
            }

            const essenceSection = this.createTrackedCollapsible(
                '',
                `Essence Drops: ${formatLargeNumber(Math.round(essenceRevenue))}/hr (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''})`,
                null,
                essenceContent,
                false,
                1
            );
            revenueDiv.appendChild(essenceSection);
        }

        // Rare Drops subsection
        if (rareDrops.length > 0) {
            const rareContent = document.createElement('div');
            let rareRevenue = 0;

            for (const drop of rareDrops) {
                const itemDetails = dataManager.getItemDetails(drop.itemHrid);
                const itemName = itemDetails?.name || drop.itemHrid;
                const decimals = drop.dropsPerHour < 1 ? 2 : 1;
                // The calculator's dropRate already carries rare find, so the table's own rate is worked back out
                const rareFindTotal = profitData.rareFindBreakdown?.total || 0;
                const baseDropRate = drop.effectiveDropRate / (1 + rareFindTotal / 100);
                const baseDropRatePct = formatPercentage(baseDropRate, baseDropRate < 0.01 ? 3 : 2);
                const effectiveDropRatePct = formatPercentage(
                    drop.effectiveDropRate,
                    drop.effectiveDropRate < 0.01 ? 3 : 2
                );

                const line = document.createElement('div');
                line.style.marginLeft = '8px';

                // Show both base and effective drop rate (not affected by success rate)
                if (rareFindTotal > 0) {
                    const rareFindBonus = `+${rareFindTotal.toFixed(2)}%`;
                    line.textContent = `• ${itemName}: ${drop.dropsPerHour.toFixed(decimals)}/hr (${baseDropRatePct} base × ${rareFindBonus} rare find = ${effectiveDropRatePct}, not affected by success rate) @ ${formatWithSeparator(Math.round(netUnitPrice(drop)))} → ${formatLargeNumber(Math.round(drop.revenuePerHour))}/hr`;
                } else {
                    line.textContent = `• ${itemName}: ${drop.dropsPerHour.toFixed(decimals)}/hr (${baseDropRatePct}, not affected by success rate) @ ${formatWithSeparator(Math.round(netUnitPrice(drop)))} → ${formatLargeNumber(Math.round(drop.revenuePerHour))}/hr`;
                }

                rareContent.appendChild(line);

                rareRevenue += drop.revenuePerHour;
            }

            const rareSection = this.createTrackedCollapsible(
                '',
                `Rare Drops: ${formatLargeNumber(Math.round(rareRevenue))}/hr (${rareDrops.length} item${rareDrops.length !== 1 ? 's' : ''})`,
                null,
                rareContent,
                false,
                1
            );
            revenueDiv.appendChild(rareSection);
        }

        // Costs Section
        const costsDiv = document.createElement('div');
        costsDiv.innerHTML = `<div style="font-weight: 500; color: var(--text-color-primary, #fff); margin-top: 12px; margin-bottom: 4px;">Costs: ${formatLargeNumber(costs)}/hr</div>`;
        if (unpricedDrinks.length > 0) {
            const names = unpricedDrinks
                .map((drink) => dataManager.getItemDetails(drink.itemHrid)?.name || drink.itemHrid)
                .join(', ');
            const note = document.createElement('div');
            note.style.cssText = 'margin-left: 8px; opacity: 0.7;';
            note.textContent = `• No market price for ${names} — costs are understated and profit is overstated.`;
            costsDiv.appendChild(note);
        }

        // Material Costs subsection (consumed on ALL attempts)
        if (profitData.requirementCosts && profitData.requirementCosts.length > 0) {
            const materialCostsContent = document.createElement('div');
            for (const material of profitData.requirementCosts) {
                const itemDetails = dataManager.getItemDetails(material.itemHrid);
                const itemName = itemDetails?.name || material.itemHrid;
                const amountPerHour = material.count * profitData.actionsPerHour;

                const line = document.createElement('div');
                line.style.marginLeft = '8px';

                // Show enhancement level if > 0
                const enhText = material.enhancementLevel > 0 ? ` +${material.enhancementLevel}` : '';

                // Format amount per hour
                const formattedAmount =
                    amountPerHour >= 10000
                        ? formatLargeNumber(amountPerHour)
                        : formatWithSeparator(amountPerHour.toFixed(2));

                // Show decomposition value if enhanced
                if (material.enhancementLevel > 0 && material.decompositionValuePerHour > 0) {
                    const netCostPerHour = material.costPerHour - material.decompositionValuePerHour;
                    line.textContent = `• ${itemName}${enhText}: ${formattedAmount}/hr @ ${formatWithSeparator(Math.round(material.price))} → ${formatLargeNumber(Math.round(material.costPerHour))}/hr (recovers ${formatLargeNumber(Math.round(material.decompositionValuePerHour))}/hr, net ${formatLargeNumber(Math.round(netCostPerHour))}/hr)`;
                } else {
                    line.textContent = `• ${itemName}${enhText}: ${formattedAmount}/hr (consumed on all attempts) @ ${formatWithSeparator(Math.round(material.price))} → ${formatLargeNumber(Math.round(material.costPerHour))}/hr`;
                }

                materialCostsContent.appendChild(line);
            }

            const materialCostsSection = this.createTrackedCollapsible(
                '',
                `Material Costs: ${formatLargeNumber(Math.round(profitData.materialCostPerHour))}/hr (${profitData.requirementCosts.length} material${profitData.requirementCosts.length !== 1 ? 's' : ''})`,
                null,
                materialCostsContent,
                false,
                1
            );
            costsDiv.appendChild(materialCostsSection);
        }

        // Catalyst Cost subsection (consumed only on success)
        if (profitData.catalystCost && profitData.catalystCost.itemHrid) {
            const catalystContent = document.createElement('div');
            const itemDetails = dataManager.getItemDetails(profitData.catalystCost.itemHrid);
            const itemName = itemDetails?.name || profitData.catalystCost.itemHrid;

            // Calculate catalysts per hour (only consumed on success, less the share Conservation keeps), the same
            // count the cost per hour below is charged on
            const kept = Math.min(1, Math.max(0, Number(profitData.conservation) || 0));
            const catalystsPerHour = profitData.actionsPerHour * profitData.successRate * (1 - kept);

            // Format catalyst amount
            const formattedCatalystAmount =
                catalystsPerHour >= 10000
                    ? formatLargeNumber(catalystsPerHour)
                    : formatWithSeparator(catalystsPerHour.toFixed(2));

            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            line.textContent = `• ${itemName}: ${formattedCatalystAmount}/hr (consumed only on success, ${formatPercentage(profitData.successRate, 2)}${kept > 0 ? `, ${formatPercentage(kept, 2)} kept` : ''}) @ ${formatWithSeparator(Math.round(profitData.catalystCost.price))} → ${formatLargeNumber(Math.round(profitData.catalystCost.costPerHour))}/hr`;
            catalystContent.appendChild(line);

            const catalystSection = this.createTrackedCollapsible(
                '',
                `Catalyst Cost: ${formatLargeNumber(Math.round(profitData.catalystCost.costPerHour))}/hr`,
                null,
                catalystContent,
                false,
                1
            );
            costsDiv.appendChild(catalystSection);
        }

        // Drink Costs subsection
        if (profitData.consumableCosts && profitData.consumableCosts.length > 0) {
            const drinkCostsContent = document.createElement('div');
            for (const drink of profitData.consumableCosts) {
                const itemDetails = dataManager.getItemDetails(drink.itemHrid);
                const itemName = itemDetails?.name || drink.itemHrid;

                // Format drinks per hour
                const formattedDrinkAmount =
                    drink.drinksPerHour >= 10000
                        ? formatLargeNumber(drink.drinksPerHour)
                        : formatWithSeparator(drink.drinksPerHour.toFixed(2));

                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = drink.missingPrice
                    ? `• ${itemName}: ${formattedDrinkAmount}/hr, no market price, not counted`
                    : `• ${itemName}: ${formattedDrinkAmount}/hr @ ${formatWithSeparator(Math.round(drink.price))} → ${formatLargeNumber(Math.round(drink.costPerHour))}/hr`;
                drinkCostsContent.appendChild(line);
            }

            const drinkCount = profitData.consumableCosts.length;
            const drinkCostsSection = this.createTrackedCollapsible(
                '',
                `Drink Costs: ${formatLargeNumber(Math.round(profitData.totalTeaCostPerHour))}/hr (${drinkCount} drink${drinkCount !== 1 ? 's' : ''})`,
                null,
                drinkCostsContent,
                false,
                1
            );
            costsDiv.appendChild(drinkCostsSection);
        }

        // Modifiers Section
        const modifiersDiv = document.createElement('div');
        modifiersDiv.style.cssText = `
            margin-top: 12px;
        `;

        // Main modifiers header
        const modifiersHeader = document.createElement('div');
        modifiersHeader.style.cssText = 'font-weight: 500; color: var(--text-color-primary, #fff); margin-bottom: 4px;';
        modifiersHeader.textContent = 'Modifiers:';
        modifiersDiv.appendChild(modifiersHeader);

        // Success Rate breakdown
        if (profitData.successRateBreakdown) {
            const successBreakdown = profitData.successRateBreakdown;
            const successContent = document.createElement('div');

            // Base success rate (from player level vs recipe requirement)
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            line.textContent = `• Base Success Rate: ${formatPercentage(successBreakdown.base, 1)}`;
            successContent.appendChild(line);

            // Tea bonus (from Catalytic Tea)
            if (successBreakdown.tea > 0) {
                const teaLine = document.createElement('div');
                teaLine.style.marginLeft = '8px';
                teaLine.textContent = `• Tea Bonus: +${formatPercentage(successBreakdown.tea, 1)} (multiplicative)`;
                successContent.appendChild(teaLine);
            }

            if (successBreakdown.catalyst > 0) {
                const catalystLine = document.createElement('div');
                catalystLine.style.marginLeft = '8px';
                catalystLine.textContent = `• Catalyst Bonus: +${formatPercentage(successBreakdown.catalyst, 1)} (multiplicative)`;
                successContent.appendChild(catalystLine);
            }

            if (successBreakdown.levelPenalty < 0) {
                const penaltyLine = document.createElement('div');
                penaltyLine.style.marginLeft = '8px';
                penaltyLine.textContent = `• Below Item Level: -${formatPercentage(-successBreakdown.levelPenalty, 1)} (multiplicative)`;
                successContent.appendChild(penaltyLine);
            }

            const successSection = this.createTrackedCollapsible(
                '',
                `Success Rate: ${formatPercentage(profitData.successRate, 1)}`,
                null,
                successContent,
                false,
                1
            );
            this._addMeasuredRate(successContent, profitData, actionType, itemHrid, enhancementLevel);
            modifiersDiv.appendChild(successSection);
        } else {
            // Fallback if breakdown not available
            const successRateLine = document.createElement('div');
            successRateLine.style.marginLeft = '8px';
            successRateLine.textContent = `• Success Rate: ${formatPercentage(profitData.successRate, 1)}`;
            this._addMeasuredRate(successRateLine, profitData, actionType, itemHrid, enhancementLevel);
            modifiersDiv.appendChild(successRateLine);
        }

        // Efficiency breakdown
        if (profitData.efficiencyBreakdown) {
            const effBreakdown = profitData.efficiencyBreakdown;
            const effContent = document.createElement('div');

            if (effBreakdown.levelEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• Level Bonus: +${effBreakdown.levelEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            if (effBreakdown.houseEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• House Bonus: +${effBreakdown.houseEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            if (effBreakdown.teaEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• Tea Bonus: +${effBreakdown.teaEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            if (effBreakdown.equipmentEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• Equipment Bonus: +${effBreakdown.equipmentEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            if (effBreakdown.communityEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• Community Buff: +${effBreakdown.communityEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            if (effBreakdown.achievementEfficiency > 0) {
                const line = document.createElement('div');
                line.style.marginLeft = '8px';
                line.textContent = `• Achievement Bonus: +${effBreakdown.achievementEfficiency.toFixed(2)}%`;
                effContent.appendChild(line);
            }

            appendBonusLine(effContent, 'Scroll', effBreakdown.personalEfficiency);
            appendBonusLine(effContent, 'Guild Shrine', effBreakdown.guildEfficiency);

            const effSection = this.createTrackedCollapsible(
                '',
                `Efficiency: +${formatPercentage(profitData.efficiency, 1)}`,
                null,
                effContent,
                false,
                1
            );
            modifiersDiv.appendChild(effSection);
        }

        // Action Speed breakdown
        if (profitData.actionSpeedBreakdown) {
            const speedBreakdown = profitData.actionSpeedBreakdown;
            const baseActionTime = 20; // Alchemy base time is 20 seconds
            const actionSpeed = baseActionTime / profitData.actionTime - 1;

            if (actionSpeed > 0) {
                const speedContent = document.createElement('div');

                if (speedBreakdown.equipment > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• Equipment Bonus: +${formatPercentage(speedBreakdown.equipment, 1)}`;
                    speedContent.appendChild(line);
                }

                if (speedBreakdown.tea > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• Tea Bonus: +${formatPercentage(speedBreakdown.tea, 1)}`;
                    speedContent.appendChild(line);
                }

                appendBonusLine(speedContent, 'Scroll and Guild Shrine', otherSpeed(speedBreakdown, actionSpeed) * 100);

                const speedSection = this.createTrackedCollapsible(
                    '',
                    `Action Speed: +${formatPercentage(actionSpeed, 1)}`,
                    null,
                    speedContent,
                    false,
                    1
                );
                modifiersDiv.appendChild(speedSection);
            }
        }

        // Rare Find breakdown
        if (profitData.rareFindBreakdown) {
            const rareBreakdown = profitData.rareFindBreakdown;

            if (rareBreakdown.total > 0) {
                const rareContent = document.createElement('div');

                if (rareBreakdown.equipment > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• Equipment Bonus: +${rareBreakdown.equipment.toFixed(2)}%`;
                    rareContent.appendChild(line);
                }

                if (rareBreakdown.house > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• House Bonus: +${rareBreakdown.house.toFixed(2)}%`;
                    rareContent.appendChild(line);
                }

                if (rareBreakdown.achievement > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• Achievement Bonus: +${rareBreakdown.achievement.toFixed(2)}%`;
                    rareContent.appendChild(line);
                }

                appendBonusLine(rareContent, 'Scroll', rareBreakdown.personal);
                appendBonusLine(rareContent, 'Guild Shrine', rareBreakdown.guild);

                const rareSection = this.createTrackedCollapsible(
                    '',
                    `Rare Find: +${rareBreakdown.total.toFixed(2)}%`,
                    null,
                    rareContent,
                    false,
                    1
                );
                modifiersDiv.appendChild(rareSection);
            }
        }

        // Essence Find breakdown
        if (profitData.essenceFindBreakdown) {
            const essenceBreakdown = profitData.essenceFindBreakdown;

            if (essenceBreakdown.total > 0) {
                const essenceContent = document.createElement('div');

                if (essenceBreakdown.equipment > 0) {
                    const line = document.createElement('div');
                    line.style.marginLeft = '8px';
                    line.textContent = `• Equipment Bonus: +${essenceBreakdown.equipment.toFixed(2)}%`;
                    essenceContent.appendChild(line);
                }

                appendBonusLine(essenceContent, 'Guild Shrine', essenceBreakdown.guild);

                const essenceSection = this.createTrackedCollapsible(
                    '',
                    `Essence Find: +${essenceBreakdown.total.toFixed(2)}%`,
                    null,
                    essenceContent,
                    false,
                    1
                );
                modifiersDiv.appendChild(essenceSection);
            }
        }

        // Assemble Detailed Breakdown
        detailsContent.appendChild(revenueDiv);
        detailsContent.appendChild(costsDiv);
        detailsContent.appendChild(modifiersDiv);

        // Create "Detailed Breakdown" collapsible
        const topLevelContent = document.createElement('div');
        if (profitData.excludeSellTax) {
            const warning = document.createElement('div');
            warning.className = 'mwi-sell-tax-excluded-warning';
            warning.style.cssText = `color: ${config.COLOR_WARNING}; font-size: 0.85em; margin-bottom: 8px;`;
            warning.textContent = SELL_TAX_EXCLUDED_WARNING;
            topLevelContent.appendChild(warning);
        }
        if (config.getSetting('alchemy_catalystWhatIf') && CATALYST_TABS.includes(actionType)) {
            topLevelContent.appendChild(this.buildCatalystPicker(actionType, getCatalystWhatIf()));
            const note = this.buildWhatIfNote(whatIf);
            if (note) topLevelContent.appendChild(note);
        }
        const actionsLine = document.createElement('div');
        actionsLine.style.marginBottom = '4px';
        actionsLine.textContent = `Actions: ${profitData.actionsPerHour.toFixed(2)}/hr | Success Rate: ${formatPercentage(profitData.successRate, 2)}`;
        topLevelContent.appendChild(actionsLine);

        // Add Net Profit line at top level (always visible when Profitability is expanded)
        const profitColor = profit >= 0 ? '#4ade80' : config.getSetting('color_loss') || '#f87171';
        const netProfitLine = document.createElement('div');
        netProfitLine.style.cssText = `
            font-weight: 500;
            color: ${profitColor};
            margin-bottom: 8px;
        `;
        netProfitLine.textContent = `Net Profit: ${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day${sellTaxMarker(profitData.excludeSellTax)}`;
        if (profitData.excludeSellTax) netProfitLine.title = SELL_TAX_EXCLUDED_TOOLTIP;
        // How the alchemy forecast has fared against finished runs, when measured
        appendCalibrationBadge(netProfitLine, 'alchemy', { actionHrid: `/actions/alchemy/${actionType}` });
        topLevelContent.appendChild(netProfitLine);
        const retransmuteLine = actionType === 'transmute' ? this.buildRetransmuteLine(profitData, whatIf) : null;
        if (retransmuteLine) topLevelContent.appendChild(retransmuteLine);

        // Add pricing mode label
        const pricingMode = profitData.pricingMode || 'hybrid';
        const modeLabel = config.getPricingModeDisplayLabel(pricingMode);

        const modeDiv = document.createElement('div');
        modeDiv.style.cssText = `
            margin-bottom: 8px;
            color: #888;
            font-size: 0.85em;
        `;
        modeDiv.setAttribute('data-mwi-alchemy-pricing-mode', 'true');
        modeDiv.textContent = `Pricing Mode: ${modeLabel}`;
        topLevelContent.appendChild(modeDiv);

        const detailedBreakdownSection = this.createTrackedCollapsible(
            '📊',
            'Detailed Breakdown',
            null,
            detailsContent,
            false,
            0
        );

        topLevelContent.appendChild(detailedBreakdownSection);

        // Find the Repeat input field for dynamic updates — resolved before the Profitability
        // section is built so its "Total profit" line and the Action Speed & Time section below
        // it share the one estimateSpec, and so price the very same unlimited Repeat estimate.
        const alchemyComponent = document.querySelector('[class*="SkillActionDetail_alchemyComponent"]');
        const inputContainer = alchemyComponent?.querySelector('[class*="maxActionCountInput"]');
        const inputField = inputContainer?.querySelector('input');

        // Cache the input field if available (it gets removed when action starts)
        if (inputField) {
            this.cachedInputField = inputField;
        }

        // Use cached input field if current one is not available
        const effectiveInputField = inputField || this.cachedInputField;

        // What the panel knows about the action being looked at, so an unlimited Repeat can be
        // costed against the bag by the same calculator the queue row uses.
        // The equipped catalyst: an unlimited Repeat stops when the bag runs out of what the
        // game will actually consume, whatever the what-if assumes
        const estimateSpec = actionType
            ? {
                  actionHrid: `/actions/alchemy/${actionType}`,
                  itemHrid,
                  enhancementLevel,
                  catalystHrid: equippedData?.catalystCost?.itemHrid || null,
              }
            : null;

        // Create main profit section
        // No hardcoded "| Total profit: 0" placeholder: whether the clause appears at all, and
        // what it says, is decided below once we know whether there is a Repeat input to read
        // or a running action to price instead.
        const profitSection = this.createTrackedCollapsible(
            '💰',
            'Profitability',
            baseSummary,
            topLevelContent,
            false,
            0
        );
        profitSection.id = 'mwi-alchemy-profit';
        profitSection.classList.add('mwi-alchemy-profit');
        profitSection.setAttribute('data-mwi-profit-display', 'true');

        // Append to container
        container.appendChild(profitSection);

        // An unlimited Repeat is not actually unlimited: it stops when the materials do, and
        // the shared estimate already says exactly when. Price that many actions through this
        // action's own per-action profit so the Profitability total and the Action Speed & Time
        // total below it never disagree about the bound.
        const alchemyTotalsForCount = (count) => ({
            totalProfit:
                count *
                (profitData.profitPerAction ??
                    (profitData.actionsPerHour ? profitData.profitPerHour / profitData.actionsPerHour : 0)),
        });

        const profitSummaryDiv = profitSection.querySelector('.mwi-section-header + div');
        if (effectiveInputField && profitSummaryDiv) {
            const updateProfitSummary = () => {
                const inputValue = effectiveInputField.value;

                // An empty box is "nothing entered yet", not "zero requested" — the literal
                // digit '0' still falls through to the genuine-zero branch below.
                if (inputValue.trim() === '') {
                    profitSummaryDiv.textContent = baseSummary;
                    return;
                }

                if (inputValue === '∞') {
                    const text = formatUnlimitedProfitText(
                        estimateUnlimitedAction(estimateSpec),
                        alchemyTotalsForCount
                    );
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${text}`;
                    return;
                }

                const repeatCount = parseInt(inputValue) || 0;
                if (repeatCount > 0) {
                    const totalProfit = Math.round(alchemyTotalsForCount(repeatCount).totalProfit);
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${formatLargeNumber(totalProfit)}`;
                } else {
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: 0`;
                }
            };

            updateProfitSummary();

            // Remove the previous rebuild's listeners first — the input element is reused
            // across rebuilds via this.cachedInputField.
            this.removeProfitSummaryInputListeners();
            const onInput = () => updateProfitSummary();
            const onChange = () => updateProfitSummary();
            effectiveInputField.addEventListener('input', onInput);
            effectiveInputField.addEventListener('change', onChange);
            this.profitSummaryInputListeners = { field: effectiveInputField, onInput, onChange };
        } else if (profitSummaryDiv) {
            // The Current Action tab: no Repeat box exists and none was cached from an earlier
            // configure-tab visit this session, but the action actually running (Stop button,
            // not a configure form) still has a real answer when its own queue entry names one.
            const text = estimateSpec ? formatRunningActionProfitText(estimateSpec, alchemyTotalsForCount) : null;
            profitSummaryDiv.textContent = text !== null ? `${baseSummary} | Total profit: ${text}` : baseSummary;
        }

        // Create Action Speed & Time section (after profitability)
        if (
            config.getSetting('actionPanel_showSpeedTime') &&
            effectiveInputField &&
            equippedData.actionTime &&
            equippedData.efficiencyBreakdown
        ) {
            const speedTimeSection = this.createActionSpeedTimeSection(equippedData, effectiveInputField, estimateSpec);
            if (speedTimeSection) {
                speedTimeSection.id = 'mwi-alchemy-speed-time';
                speedTimeSection.classList.add('mwi-alchemy-speed-time');
                speedTimeSection.setAttribute('data-mwi-profit-display', 'true');
                container.appendChild(speedTimeSection);
            }
        }

        // Create Level Progress section (after action speed)
        if (config.getSetting('actionPanel_showLevelProgress') && actionType && itemHrid) {
            const levelProgressSection = this.createLevelProgressSection(
                actionType,
                itemHrid,
                equippedData,
                effectiveInputField
            );
            if (levelProgressSection) {
                levelProgressSection.id = 'mwi-alchemy-level-progress';
                levelProgressSection.classList.add('mwi-alchemy-level-progress');
                levelProgressSection.setAttribute('data-mwi-profit-display', 'true');
                container.appendChild(levelProgressSection);
            }
        }

        this.displayElement = profitSection;
    }

    /**
     * The catalyst what-if picker at the top of Profitability: Equipped (no what-if),
     * None, the tab's type catalyst, Prime.
     * @param {string} actionType - The tab
     * @param {'none'|'typeSpecific'|'prime'|null} choice - The current choice
     * @returns {HTMLElement}
     */
    buildCatalystPicker(actionType, choice) {
        const row = document.createElement('div');
        row.className = 'mwi-alchemy-catalyst-whatif';
        row.style.cssText = 'display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-bottom: 6px;';

        const label = document.createElement('span');
        label.style.cssText = 'color: #888; font-size: 0.85em; margin-right: 2px;';
        label.textContent = 'Catalyst what-if:';
        row.appendChild(label);

        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop().replace(/_/g, ' ');
        const options = [
            { value: null, text: 'Equipped' },
            { value: 'none', text: 'None' },
            { value: 'typeSpecific', text: nameOf(TYPE_CATALYST_HRIDS[actionType]) },
            { value: 'prime', text: nameOf(PRIME_CATALYST_HRID) },
        ];
        for (const option of options) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.mwiCatalystChoice = option.value ?? 'equipped';
            button.textContent = option.text;
            const active = option.value === choice;
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
            button.style.cssText = `
                padding: 2px 8px;
                font-size: 0.85em;
                border-radius: 4px;
                cursor: pointer;
                color: #fff;
                border: 1px solid ${active ? 'rgba(91, 141, 239, 0.9)' : 'rgba(255, 255, 255, 0.2)'};
                background: ${active ? 'rgba(91, 141, 239, 0.35)' : 'transparent'};
            `;
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                setCatalystWhatIf(option.value);
            });
            row.appendChild(button);
        }
        return row;
    }

    /**
     * What the what-if is doing to the figures below it, or null when nothing.
     * @param {Object|null} whatIf - From `_computeWhatIf`
     * @returns {HTMLElement|null}
     */
    buildWhatIfNote(whatIf) {
        if (!whatIf || whatIf.sameAsEquipped) return null;
        const note = document.createElement('div');
        note.className = 'mwi-alchemy-catalyst-whatif-note';
        note.style.cssText = 'color: #fbbf24; font-size: 0.85em; margin-bottom: 6px;';
        const name = whatIf.catalystHrid
            ? dataManager.getItemDetails(whatIf.catalystHrid)?.name || whatIf.catalystHrid
            : null;

        if (!whatIf.data) {
            note.textContent = `⚠ What-if unavailable: ${name || 'this choice'} has no market price. The figures below are for your equipped catalyst.`;
            return note;
        }

        const owned = whatIf.catalystHrid
            ? (dataManager.getInventory?.() || [])
                  .filter(
                      (item) =>
                          item.itemHrid === whatIf.catalystHrid &&
                          !(item.enhancementLevel > 0) &&
                          (!item.itemLocationHrid || item.itemLocationHrid === '/item_locations/inventory')
                  )
                  .reduce((sum, item) => sum + (item.count || 0), 0)
            : null;
        const assumed = name ? `${name} slotted` : 'no catalyst';
        const stock = owned === 0 ? ` You have no ${name}.` : '';
        note.textContent = `⚠ What-if: these figures assume ${assumed}, not your equipped catalyst.${stock} Pick Equipped to go back.`;
        return note;
    }

    /**
     * Calculate alchemy base XP based on action type and item level
     *
     * Unrefine shares Decompose's 1.4× multiplier (the game's AlchemyExpMultiplierMap gives
     * both the same value) — see `alchemy-rankings.js`'s copy of this formula for the fuller note.
     *
     * @param {string} actionType - 'coinify', 'decompose', 'transmute', or 'unrefine'
     * @param {number} itemLevel - Item level from itemDetailMap
     * @returns {number} Base XP before wisdom multiplier
     */
    getAlchemyBaseXP(actionType, itemLevel) {
        switch (actionType) {
            case 'coinify':
                return itemLevel + 10;
            case 'decompose':
            case 'unrefine':
                return itemLevel * 1.4 + 14;
            case 'transmute':
                return itemLevel * 1.6 + 16;
            default:
                return 0;
        }
    }

    /**
     * Calculate expected XP per action accounting for success rate and wisdom
     * @param {string} actionType - Alchemy action type
     * @param {string} itemHrid - Item HRID
     * @param {number} successRate - Success rate (0-1)
     * @returns {number} Expected XP per action
     */
    calculateAlchemyXPPerAction(actionType, itemHrid, successRate) {
        const gameData = dataManager.getInitClientData();
        if (!gameData || !itemHrid) return 0;

        const itemDetails = gameData.itemDetailMap?.[itemHrid];
        if (!itemDetails) return 0;

        const baseXP = this.getAlchemyBaseXP(actionType, itemDetails.itemLevel || 0);
        if (baseXP === 0) return 0;

        // Calculate wisdom multiplier
        const xpData = calculateExperienceMultiplier('/skills/alchemy', '/action_types/alchemy');
        const wisdomMultiplier = xpData.totalMultiplier;

        // Calculate expected XP with success/failure rates
        const successXP = baseXP * wisdomMultiplier;
        const failureXP = successXP * 0.1; // Failed actions give 10% XP

        // Expected value = (success rate × full XP) + (failure rate × 10% XP)
        return successRate * successXP + (1 - successRate) * failureXP;
    }

    /**
     * Expected alchemy XP per hour: the one figure behind Level Progress and the Experience row.
     * @param {string} actionType - Alchemy action type
     * @param {string} itemHrid - Item HRID
     * @param {Object} data - `successRate` with `actionTime` and `efficiency`, or with `actionsPerHour`
     * @returns {number} XP per hour, 0 when it cannot be worked out
     */
    calculateAlchemyXpPerHour(actionType, itemHrid, data) {
        if (!actionType || !itemHrid || !data) return 0;
        const xpPerAction = this.calculateAlchemyXPPerAction(actionType, itemHrid, data.successRate);
        const actionsPerHour =
            data.actionTime > 0
                ? calculateActionsPerHour(data.actionTime) * (1 + (data.efficiency || 0))
                : data.actionsPerHour;
        const xpPerHour = actionsPerHour * xpPerAction;
        return Number.isFinite(xpPerHour) && xpPerHour > 0 ? xpPerHour : 0;
    }

    /**
     * Work out the Experience row's rate for what is on screen and draw it. A failure costs only the rate.
     * @param {string} actionType - Alchemy action type
     * @param {string} itemHrid - Item HRID
     * @param {Function} readData - Returns the figures for {@link calculateAlchemyXpPerHour}
     * @private
     */
    _showXpRate(actionType, itemHrid, readData) {
        try {
            const value = this.calculateAlchemyXpPerHour(actionType, itemHrid, readData());
            this.xpRate = value > 0 ? { value, fingerprint: this._fingerprint() } : null;
            this.renderXpRate();
        } catch (error) {
            console.error('[AlchemyProfitDisplay] Failed to show the XP rate:', error);
            this.removeXpRate();
        }
    }

    /**
     * Keep exactly one XP/hr span on the game's Experience row, or none once the panel has moved on from what
     * the figure was worked out for. Safe to call from a mutation observer: nothing is written when nothing
     * changed.
     */
    renderXpRate() {
        const rows = document
            .querySelector('[class*="SkillActionDetail_alchemyComponent"]')
            ?.querySelectorAll('[class*="SkillActionDetail_expOnSuccess"]');
        const show =
            rows?.length === 1 &&
            config.getSetting('actionPanel_showLevelProgress') &&
            this.xpRate?.fingerprint === this._fingerprint();
        const row = show ? rows[0] : null;

        let span = null;
        for (const node of document.querySelectorAll('[data-mwi-alchemy-xp-rate]')) {
            if (!span && row && node.parentElement === row) span = node;
            else node.remove();
        }
        if (!row) return;

        const rounded = Math.round(this.xpRate.value);
        const text = ` · ${formatLargeNumber(rounded, 1)} XP/hr`;
        if (!span) {
            span = document.createElement('span');
            span.setAttribute('data-mwi-alchemy-xp-rate', 'true');
            span.style.cssText = `color: ${config.COLOR_XP_RATE}; white-space: nowrap;`;
        }
        if (span.textContent !== text) {
            span.textContent = text;
            span.title = `Expected XP per hour: ${formatWithSeparator(rounded)}`;
        }
        if (span.parentElement !== row) row.appendChild(span);
    }

    /** Forget the XP rate and take its span off the page */
    removeXpRate() {
        this.xpRate = null;
        document.querySelectorAll('[data-mwi-alchemy-xp-rate]').forEach((node) => node.remove());
    }

    /**
     * Create Action Speed & Time section
     * @param {Object} profitData - Profit data with action time and efficiency
     * @param {HTMLInputElement} inputField - Repeat input field
     * @param {Object|null} [estimateSpec] - { actionHrid, itemHrid, enhancementLevel, catalystHrid }
     *      describing the action on screen, so a Repeat of ∞ can be costed against the bag by
     *      the same calculator the queue row uses. Omit it and ∞ stays ∞.
     * @returns {HTMLElement|null} Action Speed & Time section element
     */
    createActionSpeedTimeSection(profitData, inputField, estimateSpec = null) {
        try {
            const actionTime = profitData.actionTime;
            const actionsPerHourBase = calculateActionsPerHour(actionTime); // Base without efficiency
            const efficiencyMultiplier = 1 + profitData.efficiency; // efficiency is already decimal (0.933 = 93.3%)
            const effectiveActionsPerHour = Math.round(actionsPerHourBase * efficiencyMultiplier);

            const content = document.createElement('div');
            content.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.9em;
                line-height: 1.6;
            `;

            const lines = [];

            // Base time and speed
            const baseTime = 20;
            lines.push(`Base: ${baseTime.toFixed(2)}s → ${actionTime.toFixed(2)}s`);

            // Always show actions/hr
            lines.push(`${calculateActionsPerHour(actionTime).toFixed(0)}/hr`);

            // Speed breakdown (if any bonuses exist)
            const speedBonus = baseTime / actionTime - 1;
            if (profitData.actionSpeedBreakdown && speedBonus > 0.0005) {
                lines.push(`Speed: +${formatPercentage(speedBonus, 1)}`);

                // Show detailed equipment breakdown if available
                const speedBreakdown = profitData.actionSpeedBreakdown;
                if (speedBreakdown.equipmentDetails && speedBreakdown.equipmentDetails.length > 0) {
                    for (const item of speedBreakdown.equipmentDetails) {
                        const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
                        lines.push(`  - ${item.name}${enhText}: +${formatPercentage(item.speedBonus, 1)}`);
                    }
                } else if (speedBreakdown.equipment > 0) {
                    // Fallback to total if details not available
                    lines.push(`  - Equipment: +${formatPercentage(speedBreakdown.equipment, 1)}`);
                }

                // Show tea speed if available
                if (speedBreakdown.teaDetails && speedBreakdown.teaDetails.length > 0) {
                    for (const tea of speedBreakdown.teaDetails) {
                        lines.push(`  - ${tea.name}: +${formatPercentage(tea.speedBonus, 1)}`);
                    }
                } else if (speedBreakdown.tea > 0) {
                    // Fallback to total if details not available
                    lines.push(`  - Tea: +${formatPercentage(speedBreakdown.tea, 1)}`);
                }
                const rest = otherSpeed(speedBreakdown, speedBonus);
                if (rest > 0) lines.push(`  - Scroll and Guild Shrine: +${formatPercentage(rest, 1)}`);
            }

            // Efficiency breakdown
            lines.push('');
            lines.push(
                `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">Efficiency: +${(profitData.efficiency * 100).toFixed(2)}% → Output: ×${efficiencyMultiplier.toFixed(2)} (${effectiveActionsPerHour}/hr)</span>`
            );

            const effBreakdown = profitData.efficiencyBreakdown;
            if (effBreakdown.levelEfficiency > 0) {
                lines.push(`  - Level: +${effBreakdown.levelEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.houseEfficiency > 0) {
                lines.push(`  - House: +${effBreakdown.houseEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.equipmentEfficiency > 0) {
                lines.push(`  - Equipment: +${effBreakdown.equipmentEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.teaEfficiency > 0) {
                lines.push(`  - Tea: +${effBreakdown.teaEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.achievementEfficiency > 0) {
                lines.push(`  - Achievement: +${effBreakdown.achievementEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.communityEfficiency > 0) {
                lines.push(`  - Community: +${effBreakdown.communityEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.personalEfficiency > 0) {
                lines.push(`  - Scroll: +${effBreakdown.personalEfficiency.toFixed(2)}%`);
            }
            if (effBreakdown.guildEfficiency > 0) {
                lines.push(`  - Guild Shrine: +${effBreakdown.guildEfficiency.toFixed(2)}%`);
            }

            // Total time (dynamic)
            const totalTimeLine = document.createElement('div');
            totalTimeLine.style.cssText = `
                color: var(--text-color-main, ${config.COLOR_INFO});
                font-weight: 500;
                margin-top: 4px;
            `;

            // An unlimited Repeat is bounded by what the player is holding, and the queue row
            // for this very action already says so. Ask the same calculator rather than
            // printing ∞ at someone who can see the finite answer one click later.
            const unlimitedTimeText = () => {
                if (!estimateSpec) return null;
                return formatUnlimitedTimeText(estimateUnlimitedAction(estimateSpec));
            };

            const updateTotalTime = () => {
                const inputValue = inputField.value;

                if (inputValue === '∞') {
                    const bounded = unlimitedTimeText();
                    totalTimeLine.textContent = bounded ? `Total time: ${bounded}` : 'Total time: ∞';
                    return;
                }

                const repeatCount = parseInt(inputValue) || 0;
                if (repeatCount > 0) {
                    const baseActionsNeeded = Math.ceil(repeatCount / efficiencyMultiplier);
                    const totalSeconds = baseActionsNeeded * actionTime;
                    totalTimeLine.textContent = `Total time: ${timeReadable(totalSeconds)}`;
                } else {
                    totalTimeLine.textContent = 'Total time: 0s';
                }
            };

            lines.push('');
            content.innerHTML = lines.join('<br>');
            content.appendChild(totalTimeLine);

            // Initial update
            updateTotalTime();

            // Create summary for collapsed view (dynamic based on input)
            const getSummary = () => {
                const inputValue = inputField.value;
                if (inputValue === '∞') {
                    const bounded = unlimitedTimeText();
                    return `${effectiveActionsPerHour}/hr | Total time: ${bounded || '∞'}`;
                }
                const repeatCount = parseInt(inputValue) || 0;
                if (repeatCount > 0) {
                    const baseActionsNeeded = Math.ceil(repeatCount / efficiencyMultiplier);
                    const totalSeconds = baseActionsNeeded * actionTime;
                    return `${effectiveActionsPerHour}/hr | Total time: ${timeReadable(totalSeconds)}`;
                }
                return `${effectiveActionsPerHour}/hr | Total time: 0s`;
            };

            const section = this.createTrackedCollapsible('⏱', 'Action Speed & Time', getSummary(), content, false);
            const summaryDiv = section.querySelector('.mwi-section-header + div');

            // Watch for input changes — remove the previous rebuild's listeners first,
            // since the input element is reused across rebuilds via this.cachedInputField
            this.removeSpeedTimeInputListeners();
            const updateOnInput = () => {
                updateTotalTime();
                if (summaryDiv) summaryDiv.textContent = getSummary();
            };
            const updateOnChange = updateOnInput;
            inputField.addEventListener('input', updateOnInput);
            inputField.addEventListener('change', updateOnChange);
            this.speedTimeInputListeners = { field: inputField, onInput: updateOnInput, onChange: updateOnChange };

            return section;
        } catch (error) {
            console.error('[AlchemyProfitDisplay] Error creating action speed/time section:', error);
            return null;
        }
    }

    /**
     * Create Level Progress section
     * @param {string} actionType - Alchemy action type
     * @param {string} itemHrid - Item HRID being processed
     * @param {Object} profitData - Profit data
     * @param {HTMLInputElement} [repeatInput] - Repeat input to fill when the target level is edited
     * @returns {HTMLElement|null} Level Progress section element
     */
    createLevelProgressSection(actionType, itemHrid, profitData, repeatInput) {
        try {
            const gameData = dataManager.getInitClientData();
            if (!gameData) return null;

            const skills = dataManager.getSkills();
            if (!skills) return null;

            const alchemySkill = skills.find((s) => s.skillHrid === '/skills/alchemy');
            if (!alchemySkill) return null;

            const levelExperienceTable = gameData.levelExperienceTable;
            if (!levelExperienceTable) return null;

            const currentLevel = alchemySkill.level;
            const currentXP = alchemySkill.experience || 0;
            const nextLevel = currentLevel + 1;
            const xpForNextLevel = levelExperienceTable[nextLevel];

            if (!xpForNextLevel) {
                // Max level reached
                return null;
            }

            // Calculate XP per action
            const xpPerAction = this.calculateAlchemyXPPerAction(actionType, itemHrid, profitData.successRate);
            if (xpPerAction === 0) return null;

            // Calculate progress
            const xpForCurrentLevel = levelExperienceTable[currentLevel] || 0;
            const xpGainedThisLevel = currentXP - xpForCurrentLevel;
            const xpNeededThisLevel = xpForNextLevel - xpForCurrentLevel;
            const progressPercent = (xpGainedThisLevel / xpNeededThisLevel) * 100;
            const xpNeeded = xpForNextLevel - currentXP;

            // Calculate actions and time needed
            const actionsNeeded = Math.ceil(xpNeeded / xpPerAction);
            const actionTime = profitData.actionTime;
            const efficiencyMultiplier = 1 + profitData.efficiency; // efficiency is already decimal
            const baseActionsNeeded = Math.ceil(actionsNeeded / efficiencyMultiplier);
            const timeNeeded = baseActionsNeeded * actionTime;

            // Calculate rates
            const xpPerHour = this.calculateAlchemyXpPerHour(actionType, itemHrid, profitData);
            const xpPerDay = xpPerHour * 24;

            const content = document.createElement('div');
            content.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.9em;
                line-height: 1.6;
            `;

            const lines = [];

            // Current level and progress
            lines.push(`Current: Level ${currentLevel} | ${progressPercent.toFixed(2)}% to Level ${nextLevel}`);
            lines.push('');

            // Calculate XP breakdown
            const itemDetails = gameData.itemDetailMap?.[itemHrid];
            const itemLevel = itemDetails?.itemLevel || 0;
            const baseXP = this.getAlchemyBaseXP(actionType, itemLevel);
            const xpData = calculateExperienceMultiplier('/skills/alchemy', '/action_types/alchemy');
            const wisdomMultiplier = xpData.totalMultiplier;

            // Show base → modified XP with multiplier
            const modifiedXPSuccess = baseXP * wisdomMultiplier;
            lines.push(
                `XP per action: ${formatWithSeparator(baseXP.toFixed(2))} base → ${formatWithSeparator(modifiedXPSuccess.toFixed(2))} (×${wisdomMultiplier.toFixed(3)})`
            );

            // Show success rate impact on XP
            if (profitData.successRate < 1) {
                lines.push(
                    `  Expected XP: ${formatWithSeparator(xpPerAction.toFixed(2))} (${formatPercentage(profitData.successRate, 2)} success, 10% XP on fail)`
                );
            }

            // Epiphany (talisman): a chance of double XP, already inside the multiplier above
            if (xpData.epiphany > 0) {
                lines.push(`  Epiphany (talisman): x${(1 + xpData.epiphany).toFixed(4)} on the total (expected)`);
            }

            // XP breakdown (if any bonuses exist)
            if (xpData.totalWisdom > 0 || xpData.charmExperience > 0) {
                lines.push(`  Total XP Bonus: +${xpData.bonusPercent.toFixed(2)}%`);
                const experienceFactors = describeExperienceFactors(xpData);
                if (experienceFactors) lines.push(`    ${experienceFactors}`);

                // Equipment skill-specific XP (e.g., alchemy-specific equipment)
                if (xpData.charmBreakdown && xpData.charmBreakdown.length > 0) {
                    for (const item of xpData.charmBreakdown) {
                        const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
                        lines.push(`    • ${item.name}${enhText}: +${item.value.toFixed(2)}%`);
                    }
                }

                // Equipment wisdom (e.g., Necklace Of Wisdom, Philosopher's Necklace)
                if (xpData.wisdomBreakdown && xpData.wisdomBreakdown.length > 0) {
                    for (const item of xpData.wisdomBreakdown) {
                        const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
                        lines.push(`    • ${item.name}${enhText}: +${item.value.toFixed(2)}%`);
                    }
                }

                // House rooms
                if (xpData.breakdown.houseWisdom > 0) {
                    lines.push(`    • House Rooms: +${xpData.breakdown.houseWisdom.toFixed(2)}%`);
                }

                // Community buff
                if (xpData.breakdown.communityWisdom > 0) {
                    lines.push(`    • Community Buff: +${xpData.breakdown.communityWisdom.toFixed(2)}%`);
                }

                // Tea/Coffee
                if (xpData.breakdown.consumableWisdom > 0) {
                    lines.push(`    • Wisdom Tea: +${xpData.breakdown.consumableWisdom.toFixed(2)}%`);
                }

                // Achievement wisdom
                if (xpData.breakdown.achievementWisdom > 0) {
                    lines.push(`    • Achievement: +${xpData.breakdown.achievementWisdom.toFixed(2)}%`);
                }

                // MooPass wisdom
                if (xpData.breakdown.mooPassWisdom > 0) {
                    lines.push(`    • MooPass: +${xpData.breakdown.mooPassWisdom.toFixed(2)}%`);
                }
            }

            lines.push('');

            // To next level
            lines.push(
                `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">To Level ${nextLevel}:</span>`
            );
            lines.push(`  Actions: ${formatWithSeparator(actionsNeeded)}`);
            lines.push(`  Time: ${timeReadable(timeNeeded)}`);

            lines.push('');

            // Target level calculator
            const savedTarget = this._alchemyTargetLevel;
            const initialTargetLevel = savedTarget && savedTarget > currentLevel ? savedTarget : nextLevel;
            lines.push(
                `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">Target Level Calculator:</span>`
            );
            lines.push(`<div style="margin-top: 4px;">
                <span>To level </span>
                <input
                    type="number"
                    id="mwi-alchemy-target-level-input"
                    value="${initialTargetLevel}"
                    min="${nextLevel}"
                    max="${maxLevel()}"
                    style="
                        width: 50px;
                        padding: 2px 4px;
                        background: var(--background-secondary, #2a2a2a);
                        color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});
                        border: 1px solid var(--border-color, ${config.COLOR_BORDER});
                        border-radius: 3px;
                        font-size: 0.9em;
                    "
                >
                <span>:</span>
            </div>`);
            lines.push(`<div id="mwi-alchemy-target-level-result" style="margin-top: 4px; margin-left: 8px;">
                ${formatWithSeparator(actionsNeeded)} actions | ${timeReadable(timeNeeded)}
            </div>`);

            lines.push('');
            lines.push(
                `XP/hour: ${formatWithSeparator(Math.round(xpPerHour))} | XP/day: ${formatWithSeparator(Math.round(xpPerDay))}`
            );

            content.innerHTML = lines.join('<br>');

            // Set up event listener for target level calculator
            const targetLevelInput = content.querySelector('#mwi-alchemy-target-level-input');
            const targetLevelResult = content.querySelector('#mwi-alchemy-target-level-result');
            const baseEfficiency = profitData.efficiency * 100; // efficiency is decimal, convert to %

            const updateTargetLevel = (fillRepeat = false) => {
                const targetLevelValue = parseInt(targetLevelInput.value);
                this._alchemyTargetLevel = targetLevelValue;
                if (targetLevelValue > currentLevel && targetLevelValue <= maxLevel()) {
                    const result = calculateMultiLevelProgress(
                        currentLevel,
                        currentXP,
                        targetLevelValue,
                        baseEfficiency,
                        actionTime,
                        xpPerAction,
                        levelExperienceTable
                    );
                    targetLevelResult.innerHTML = `${formatWithSeparator(result.actionsNeeded)} actions | ${timeReadable(result.timeNeeded)}`;
                    targetLevelResult.style.color = `var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY})`;

                    // Only on user edits: a rebuild restoring a saved target must not overwrite a typed
                    // repeat count. No focus steal - the player is still typing in the target box.
                    if (fillRepeat && repeatInput) {
                        setReactInputValue(repeatInput, result.actionsNeeded, { focus: false });
                    }
                } else {
                    targetLevelResult.textContent = 'Invalid level';
                    targetLevelResult.style.color = 'var(--color-error, #ff4444)';
                }
            };

            targetLevelInput.addEventListener('input', () => updateTargetLevel(true));
            targetLevelInput.addEventListener('change', () => updateTargetLevel(true));

            if (initialTargetLevel !== nextLevel) {
                updateTargetLevel();
            }

            // Create summary for collapsed view
            const summary = `${timeReadable(timeNeeded)} to Level ${nextLevel}`;

            return this.createTrackedCollapsible('📈', 'Level Progress', summary, content, false);
        } catch (error) {
            console.error('[AlchemyProfitDisplay] Error creating level progress section:', error);
            return null;
        }
    }

    /**
     * Remove the Repeat input listeners attached by createActionSpeedTimeSection
     */
    removeSpeedTimeInputListeners() {
        if (this.speedTimeInputListeners) {
            const { field, onInput, onChange } = this.speedTimeInputListeners;
            field.removeEventListener('input', onInput);
            field.removeEventListener('change', onChange);
            this.speedTimeInputListeners = null;
        }
    }

    /**
     * Remove the Repeat input listeners attached to the Profitability section's total-profit line
     */
    removeProfitSummaryInputListeners() {
        if (this.profitSummaryInputListeners) {
            const { field, onInput, onChange } = this.profitSummaryInputListeners;
            field.removeEventListener('input', onInput);
            field.removeEventListener('change', onChange);
            this.profitSummaryInputListeners = null;
        }
    }

    /**
     * The item whose missing price leaves the panel without a figure: the input, the slotted catalyst, or
     * either side of an Unrefine.
     * @param {{itemHrid: string, enhancementLevel?: number}|undefined} requirement - The panel's input
     * @param {'coinify'|'decompose'|'transmute'|'unrefine'} actionType - The tab
     * @returns {string|null} Its name, or null when a price is not the reason (or prices are not loaded)
     */
    _unpricedItemName(requirement, actionType) {
        if (!requirement?.itemHrid || !marketAPI.isLoaded()) return null;
        if (!dataManager.getItemDetails(requirement.itemHrid)) return null;
        const unpriced = alchemyProfitCalculator.unpricedLiveItem(
            requirement.itemHrid,
            requirement.enhancementLevel || 0,
            actionType
        );
        if (!unpriced) return null;
        const name = dataManager.getItemDetails(unpriced.itemHrid)?.name || unpriced.itemHrid;
        return unpriced.enhancementLevel > 0 ? `${name} +${unpriced.enhancementLevel}` : name;
    }

    /**
     * Remove profit display
     */
    removeDisplay() {
        // The Repeat input outlives the display (it is reused across rebuilds), so listeners that
        // write into the removed sections must go with them
        this.removeSpeedTimeInputListeners();
        this.removeProfitSummaryInputListeners();

        // Remove profitability section
        if (this.displayElement && this.displayElement.parentNode) {
            this.displayElement.remove();
        }
        this.displayElement = null;
        this.removeXpRate();

        // Remove Action Speed & Time section
        const speedTimeSection = document.getElementById('mwi-alchemy-speed-time');
        if (speedTimeSection && speedTimeSection.parentNode) {
            speedTimeSection.remove();
        }

        // Remove Level Progress section
        const levelProgressSection = document.getElementById('mwi-alchemy-level-progress');
        if (levelProgressSection && levelProgressSection.parentNode) {
            levelProgressSection.remove();
        }

        // Don't clear lastFingerprint here - we need to track state across recreations
    }

    /**
     * Disable the display
     */
    disable() {
        try {
            for (const unsubscribe of this.pricingUnsubscribers) {
                if (typeof unsubscribe === 'function') unsubscribe();
            }
            this.pricingUnsubscribers = [];

            if (this.updateTimeout) {
                clearTimeout(this.updateTimeout);
                this.updateTimeout = null;
            }

            if (this.redrawTimeout) {
                clearTimeout(this.redrawTimeout);
                this.redrawTimeout = null;
            }

            if (this.equipmentChangeHandler) {
                dataManager.off('items_updated', this.equipmentChangeHandler);
                this.equipmentChangeHandler = null;
            }

            if (this.consumablesChangeHandler) {
                dataManager.off('consumables_updated', this.consumablesChangeHandler);
                dataManager.off('buffs_updated', this.consumablesChangeHandler);
                dataManager.off('skills_updated', this.consumablesChangeHandler);
                this.consumablesChangeHandler = null;
            }

            if (this.expectedValueHandler) {
                dataManager.off('expected_value_initialized', this.expectedValueHandler);
                this.expectedValueHandler = null;
            }

            if (this.marketUpdateHandler) {
                marketAPI.off(this.marketUpdateHandler);
                this.marketUpdateHandler = null;
            }

            if (this.contentObserver) {
                this.contentObserver.disconnect();
                this.contentObserver = null;
            }

            if (this.tabObserver) {
                this.tabObserver.disconnect();
                this.tabObserver = null;
            }

            this.timerRegistry.clearAll();

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }

            if (this.catalystWhatIfUnsubscribe) {
                this.catalystWhatIfUnsubscribe();
                this.catalystWhatIfUnsubscribe = null;
            }
            // A what-if does not outlive the display that shows it
            resetCatalystWhatIf();

            this.removeSpeedTimeInputListeners();
            this.removeProfitSummaryInputListeners();
            this.removeDisplay();
            this.lastFingerprint = null; // Clear fingerprint on disable
            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Alchemy Profit Display] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const alchemyProfitDisplay = new AlchemyProfitDisplay();

export default alchemyProfitDisplay;
