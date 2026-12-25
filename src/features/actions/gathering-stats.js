/**
 * Gathering Stats Display Module
 *
 * Shows profit/hr and exp/hr on gathering action tiles
 * (foraging, woodcutting, milking)
 */

import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import { pricesMoved } from '../../utils/price-change.js';
import marketAPI from '../../api/marketplace.js';
import actionPanelSort from './action-panel-sort.js';
import actionFilter from './action-filter.js';
import { calculateGatheringProfit } from './gathering-profit.js';
import { formatKMB } from '../../utils/formatters.js';
import { calculateExpPerHour } from '../../utils/experience-calculator.js';
import { onActionTile, resolveActionTile } from '../../utils/action-panel-helper.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { SELL_TAX_SETTING, profitTitleAttr, sellTaxMarker, sellTaxTitleAttr } from '../../utils/sell-tax-marker.js';
import { SELL_TAX_EXCLUDED_TOOLTIP } from '../../utils/profit-constants.js';
import {
    onTileScrollsChanged,
    paintTileScrollMark,
    runWithTileScrolls,
    runWithoutScrolls,
    tileScrollMarker,
} from './tile-scrolls.js';

class GatheringStats {
    constructor() {
        this.pendingFits = new WeakMap(); // displayElement → queued fit, one per tile (see fitLineFontSizes)
        this.pendingSyncs = new WeakSet(); // displayElements with a layout sync queued
        this.actionElements = new Map(); // actionPanel → {actionHrid, displayElement}
        this.unregisterObserver = null;
        this.itemsUpdatedHandler = null;
        this.actionCompletedHandler = null;
        this.consumablesUpdatedHandler = null; // Handler for tea/drink changes
        this.buffsUpdatedHandler = null; // Handler for house/seal/guild/achievement buff changes
        this.characterSwitchingHandler = null; // Handler for character switch cleanup
        this.pricesUpdatedHandler = null; // Handler for market price changes
        this.pricingModeHandler = null; // Handler for pricing mode changes
        this.profitPerHourSettingHandler = null; // Handler for the profit/hr display toggle
        this.expPerHourSettingHandler = null; // Handler for the exp/hr display toggle
        this.isInitialized = false;
        this.itemsUpdatedDebounceTimer = null; // Debounce timer for items_updated events
        this.consumablesUpdatedDebounceTimer = null; // Debounce timer for consumables_updated events
        this.indicatorUpdateDebounceTimer = null; // Debounce timer for indicator rendering
        this.DEBOUNCE_DELAY = 300; // 300ms debounce for event handlers
        this.resizeObserver = null;
        this.tabRevealObserver = null; // Watches the hidden skill tabs that hold tiles waiting to be drawn
        this.stopTileScrolls = null; // Undo for the scroll-selection listeners
        this.scrollsChangedTimer = null; // Debounce timer for scroll-selection redraws
    }

    /**
     * Initialize the gathering stats display
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (
            !config.getSetting('actionPanel_showProfitPerHour_gathering') &&
            !config.getSetting('actionPanel_showExpPerHour_gathering') &&
            !config.getSetting('actionPanel_hideNegativeProfit')
        ) {
            // Hiding negative-profit tiles needs the figures even with both lines off
            return;
        }

        this.isInitialized = true;

        // Initialize shared sort manager.
        //
        // `isInitialized` is set *before* this await (which reads the pins and
        // sort mode out of IndexedDB), so a `character_switching` teardown
        // landing inside it never made the re-initialise early-return. The
        // resumed tail instead ran on top of a `disable()` that had already
        // nulled the handler fields and dropped the tile observer, and re-stored
        // its own into them — leaving the previous `items_updated`,
        // `consumables_updated`, `character_switching` and setting listeners and
        // the previous `onActionTile` observer live with no handle left to
        // unregister them. One leak per switch, each one a full profit/exp
        // recompute and a DOM pass over every visible tile on every inventory
        // change.
        const ticket = captureOwner(this);
        await actionPanelSort.initialize();
        // Guards the whole resumed tail — the observer and every listener below.
        if (!stillOurs(ticket)) return;

        this.setupObserver();

        // Store handler references for cleanup with debouncing
        this.itemsUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllStats();
            }, this.DEBOUNCE_DELAY);
        };
        this.consumablesUpdatedHandler = () => {
            clearTimeout(this.consumablesUpdatedDebounceTimer);
            this.consumablesUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllStats();
            }, this.DEBOUNCE_DELAY);
        };

        // House upgrades, seals, guild and achievement buffs change the figures; share the consumables timer
        this.buffsUpdatedHandler = () => {
            clearTimeout(this.consumablesUpdatedDebounceTimer);
            this.consumablesUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllStats();
            }, this.DEBOUNCE_DELAY);
        };

        this.characterSwitchingHandler = () => {
            this.clearAllReferences();
        };
        // A price refresh or a newly read order book changes profit/hr and the sort; share the items timer
        this.pricesUpdatedHandler = (change) => {
            if (pricesMoved(change)) this.itemsUpdatedHandler();
        };
        marketAPI.on?.(this.pricesUpdatedHandler);

        // Event-driven updates (no polling needed)
        dataManager.on('items_updated', this.itemsUpdatedHandler);
        dataManager.on('consumables_updated', this.consumablesUpdatedHandler);
        dataManager.on('buffs_updated', this.buffsUpdatedHandler);
        dataManager.on('character_switching', this.characterSwitchingHandler);

        this.pricingModeHandler = () => {
            this.updateAllStats();
        };
        config.onSettingChange('profitCalc_pricingMode', this.pricingModeHandler);
        for (const key of [...PATIENT_TICK_SETTING_KEYS, IRONCOW_VALUATION_SETTING, SELL_TAX_SETTING]) {
            config.onSettingChange(key, this.pricingModeHandler);
        }

        this.profitPerHourSettingHandler = () => this.updateAllStats();
        this.expPerHourSettingHandler = () => this.updateAllStats();
        config.onSettingChange('actionPanel_showProfitPerHour_gathering', this.profitPerHourSettingHandler);
        config.onSettingChange('actionPanel_showExpPerHour_gathering', this.expPerHourSettingHandler);
        config.onSettingChange('actionPanel_hideNegativeProfit', this.profitPerHourSettingHandler);

        // The chosen scrolls (chips, Defaults, Loadouts, saved selections loading), the tile setting and the
        // simulation switch all change what the tiles show. One redraw per burst.
        this.stopTileScrolls = onTileScrollsChanged(() => {
            clearTimeout(this.scrollsChangedTimer);
            this.scrollsChangedTimer = setTimeout(() => {
                this.scrollsChangedTimer = null;
                this.updateAllStats();
            }, 50);
        });
    }

    /**
     * Setup DOM observer to watch for action panels
     */
    setupObserver() {
        // Watch for skill action panels (in skill screen, not detail modal)
        this.unregisterObserver = onActionTile((context) => {
            this.injectGatheringStats(context.panel, context);
        });

        // Check for existing action panels that may already be open
        const existingPanels = document.querySelectorAll('[class*="SkillAction_skillAction"]');
        existingPanels.forEach((panel) => {
            this.injectGatheringStats(panel);
        });
    }

    /**
     * Inject gathering stats display into an action panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} [context] - The tile's
     *   resolved action, when the dispatcher supplies it; resolved here otherwise
     */
    injectGatheringStats(actionPanel, context = resolveActionTile(actionPanel)) {
        const { actionHrid, actionDetails } = context;

        if (!actionHrid) {
            return;
        }

        // Only show for gathering actions (no inputItems)
        const gatheringTypes = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];
        if (!actionDetails || !gatheringTypes.includes(actionDetails.type)) {
            return;
        }

        // Check if already injected
        const existingDisplay = actionPanel.querySelector('.mwi-gathering-stats');
        if (existingDisplay) {
            // If the panel is already registered in our Map, it's being re-added by a
            // sort reorder (DocumentFragment move) — not genuine navigation. Skip
            // updateStats and triggerSort to avoid the sort→observer→triggerSort loop.
            if (this.actionElements.has(actionPanel)) {
                return;
            }

            // Re-register existing display (DOM elements may be reused across navigation).
            // Use skipRender so we don't wipe innerHTML (which would erase the emoji
            // set by addBestActionIndicators and cause a visible blink).
            this.actionElements.set(actionPanel, {
                actionHrid: actionHrid,
                displayElement: existingDisplay,
            });
            (async () => {
                try {
                    await this.updateStats(actionPanel, { skipRender: true });
                    this.scheduleIndicatorUpdate();
                } catch (error) {
                    console.error('[GatheringStats] Failed to update stats:', error);
                }
            })();
            // Register with shared sort manager
            actionPanelSort.registerPanel(actionPanel, actionHrid);
            if (existingDisplay) {
                this.scheduleStatsLayoutSync(actionPanel, existingDisplay);
                this.getResizeObserver().observe(existingDisplay);
            }
            // Trigger sort
            actionPanelSort.triggerSort();
            return;
        }

        // Create display element
        const display = document.createElement('div');
        display.className = 'mwi-gathering-stats';
        display.style.cssText = `
            position: absolute;
            top: 100%;
            left: 0;
            right: 0;
            font-size: 11px;
            padding: 4px 8px;
            text-align: center;
            background: rgba(0, 0, 0, 0.7);
            border-top: 1px solid var(--border-color, ${config.COLOR_BORDER});
            z-index: 10;
            line-height: 1.3;
            overflow: hidden;
        `;

        // Make sure the action panel has relative positioning and extra bottom margin
        if (actionPanel.style.position !== 'relative' && actionPanel.style.position !== 'absolute') {
            actionPanel.style.position = 'relative';
        }
        actionPanel.style.alignSelf = 'flex-start';
        actionPanel.style.overflow = 'visible';

        // Append directly to action panel with absolute positioning
        actionPanel.appendChild(display);

        this.scheduleStatsLayoutSync(actionPanel, display);
        this.getResizeObserver().observe(display);

        // Store reference
        this.actionElements.set(actionPanel, {
            actionHrid: actionHrid,
            displayElement: display,
        });

        // Register with shared sort manager
        actionPanelSort.registerPanel(actionPanel, actionHrid);

        (async () => {
            try {
                await this.updateStats(actionPanel);
                this.scheduleIndicatorUpdate();
            } catch (error) {
                console.error('[GatheringStats] Failed to update stats:', error);
            }
        })();

        // Trigger sort
        actionPanelSort.triggerSort();
    }

    /**
     * Update stats display for a single action panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {Object} [options] - Optional flags
     * @param {boolean} [options.skipRender=false] - Skip DOM rendering
     */
    async updateStats(actionPanel, options = {}) {
        const data = this.actionElements.get(actionPanel);

        if (!data) {
            return;
        }

        const { skipRender = false } = options;

        // The tile's figures, with the chosen scrolls applied when the tiles use them. Both calculators
        // do their arithmetic before their first await, so the armed span ends before anything else runs.
        const actionType = dataManager.getActionDetails(data.actionHrid)?.type;
        const { result: started, simulated } = runWithTileScrolls(actionType, () => ({
            profit: calculateGatheringProfit(data.actionHrid),
            exp: calculateExpPerHour(data.actionHrid),
        }));
        const profitData = await started.profit;
        const profitPerHour = profitData?.profitPerHour || null;
        const hasMissingPrices = profitData?.hasMissingPrices || false;
        const excludeSellTax = profitData?.excludeSellTax || false;
        const isSimulated = simulated.length > 0;
        // The shared sort cache holds sale-valued, scroll-free rates (task cards and the pinned page read
        // it), so the toggle's untaxed tile figure and a scroll-assuming one each need a real taxed twin.
        // Only paid for while one of them is on.
        let taxedProfitPerHour = null;
        if (excludeSellTax || isSimulated) {
            const taxed = await runWithoutScrolls(actionType, () =>
                calculateGatheringProfit(data.actionHrid, { keepSellTax: true })
            );
            taxedProfitPerHour = taxed?.hasMissingPrices ? null : (taxed?.profitPerHour ?? null);
        }

        // Exp/hr, shared utility
        const expPerHour = started.exp?.expPerHour || null;
        let realExpPerHour = expPerHour;
        if (isSimulated) {
            realExpPerHour =
                runWithoutScrolls(actionType, () => calculateExpPerHour(data.actionHrid))?.expPerHour || null;
        }

        // Store profit value for sorting and update shared sort manager
        data.profitPerHour = profitPerHour;
        data.excludeSellTax = excludeSellTax;
        data.expPerHour = expPerHour;
        data.hasMissingPrices = hasMissingPrices;
        data.simulatedScrolls = simulated;
        actionPanelSort.updateProfit(actionPanel, hasMissingPrices ? null : profitPerHour, {
            excludeSellTax,
            taxedProfitPerHour,
            simulated: isSimulated,
        });
        actionPanelSort.updateExpPerHour(
            actionPanel,
            expPerHour,
            isSimulated ? { cachedExpPerHour: realExpPerHour } : {}
        );
        paintTileScrollMark(data.displayElement, simulated);

        // Check if we should hide actions with negative profit (unless pinned)
        const hideNegativeProfit = config.getSetting('actionPanel_hideNegativeProfit');
        const isPinned = actionPanelSort.isPinned(data.actionHrid);
        const isFilterHidden = actionFilter.isFilterHidden(actionPanel);

        if (hideNegativeProfit && !hasMissingPrices && profitPerHour !== null && profitPerHour < 0 && !isPinned) {
            // Hide the entire action panel. Marked, so the text filter does not bring it back
            actionPanel.dataset.mwiProfitHidden = 'true';
            actionPanel.style.display = 'none';
            return;
        }
        delete actionPanel.dataset.mwiProfitHidden;
        if (isFilterHidden) {
            // Hide the panel if filter doesn't match
            actionPanel.style.display = 'none';
            return;
        } else {
            // Show the action panel (in case it was previously hidden)
            actionPanel.style.display = '';
        }

        if (skipRender) {
            return;
        }

        this.renderIndicators(actionPanel, data);
    }

    /**
     * Update all stats
     */
    async updateAllStats() {
        // Clean up stale references and update valid ones
        const updatePromises = [];
        for (const actionPanel of [...this.actionElements.keys()]) {
            if (document.body.contains(actionPanel)) {
                // skipRender: bulk updates go through addBestActionIndicators
                // which updates spans in-place — avoids double render + flash.
                updatePromises.push(this.updateStats(actionPanel, { skipRender: true }));
            } else {
                // Panel no longer in DOM - remove injected elements BEFORE deleting from Map
                const data = this.actionElements.get(actionPanel);
                if (data && data.displayElement) {
                    data.displayElement.innerHTML = ''; // Clear innerHTML to break references
                    data.displayElement.remove();
                    data.displayElement = null; // Null out reference for GC
                }
                this.actionElements.delete(actionPanel);
                actionPanelSort.unregisterPanel(actionPanel);
            }
        }

        // Wait for all updates to complete
        await Promise.all(updatePromises);

        // Re-render the stat text on each panel (skipRender only updated data, not DOM)
        let replacedLines = false;
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (document.body.contains(actionPanel) && data.displayElement) {
                if (this.renderIndicators(actionPanel, data)) replacedLines = true;
            }
        }

        // Lines that were showing get their marks and blended Eff. XP back in the same task, never a paint
        // without them; first draws are batched as before
        if (replacedLines) {
            clearTimeout(this.indicatorUpdateDebounceTimer);
            this.addBestActionIndicators();
        } else {
            this.scheduleIndicatorUpdate();
        }

        // Trigger sort via shared manager
        actionPanelSort.triggerSort();

        this.syncAllStatsLayouts();
    }

    /**
     * Debounce indicator rendering to batch panel updates
     */
    scheduleIndicatorUpdate() {
        clearTimeout(this.indicatorUpdateDebounceTimer);
        this.indicatorUpdateDebounceTimer = setTimeout(() => {
            this.addBestActionIndicators();
        }, this.DEBOUNCE_DELAY);
    }

    /**
     * Find best actions and add visual indicators
     */
    addBestActionIndicators() {
        let bestProfit = null;
        let bestProfitExp = null;
        let bestProfitHrid = null;
        let bestExp = null;
        let bestOverall = null;
        let bestProfitPanels = [];
        let bestExpPanels = [];
        let bestOverallPanels = [];

        // First pass: find the best values
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }
            // No figures yet: undefined would take the best place and no tile would be marked
            if (!('profitPerHour' in data)) continue;

            const { profitPerHour, expPerHour, hasMissingPrices } = data;

            // Skip actions with missing prices for profit comparison
            if (!hasMissingPrices && profitPerHour !== null) {
                if (bestProfit === null || profitPerHour > bestProfit) {
                    bestProfit = profitPerHour;
                    bestProfitExp = expPerHour;
                    bestProfitHrid = data.actionHrid;
                    bestProfitPanels = [actionPanel];
                } else if (profitPerHour === bestProfit) {
                    bestProfitPanels.push(actionPanel);
                }
            }

            // Find best exp/hr
            if (expPerHour !== null && expPerHour > 0) {
                if (bestExp === null || expPerHour > bestExp) {
                    bestExp = expPerHour;
                    bestExpPanels = [actionPanel];
                } else if (expPerHour === bestExp) {
                    bestExpPanels.push(actionPanel);
                }
            }
        }

        // Second pass: compute gold-neutral effective XP/hr and find best overall
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }
            // No figures yet: undefined would take the best place and no tile would be marked
            if (!('profitPerHour' in data)) continue;

            const { profitPerHour, expPerHour, hasMissingPrices } = data;
            if (hasMissingPrices || profitPerHour === null || expPerHour === null || expPerHour <= 0) {
                data.effectiveXpPerHour = null;
                continue;
            }

            let effectiveXp;
            if (profitPerHour >= 0) {
                effectiveXp = expPerHour;
            } else if (bestProfit > 0) {
                const loss = Math.abs(profitPerHour);
                const recoveryRatio = loss / bestProfit;
                effectiveXp = (expPerHour + recoveryRatio * (bestProfitExp || 0)) / (1 + recoveryRatio);
            } else {
                // No profitable action to recover the loss with: there is no gold-neutral figure,
                // and the one from an earlier pass is no longer true
                data.effectiveXpPerHour = null;
                continue;
            }

            data.effectiveXpPerHour = effectiveXp;

            if (bestOverall === null || effectiveXp > bestOverall) {
                bestOverall = effectiveXp;
                bestOverallPanels = [actionPanel];
            } else if (effectiveXp === bestOverall) {
                bestOverallPanels.push(actionPanel);
            }
        }

        // Third pass: update emoji indicators and effective XP display in-place.
        // Avoids rewriting innerHTML (which would cause a flash + re-size).
        const EMOJIS = [' 💰', ' 🧠', ' 🏆'];
        const stripEmoji = (text) => {
            let t = text;
            for (const e of EMOJIS) t = t.replace(e, '');
            return t;
        };

        const bestProfitName = bestProfitHrid
            ? dataManager.getActionDetails(bestProfitHrid)?.name || bestProfitHrid
            : null;

        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }

            const isBestProfit = bestProfitPanels.includes(actionPanel);
            const isBestExp = bestExpPanels.includes(actionPanel);
            const isBestOverall = bestOverallPanels.includes(actionPanel);

            // A tile in a hidden tab still counts towards the best above; it is drawn when the tab is shown
            if (this.deferWhileHidden(actionPanel, data)) continue;

            const profitSpan = data.displayElement.querySelector('[data-stat="profit"]');
            if (profitSpan) {
                profitSpan.textContent = stripEmoji(profitSpan.textContent) + (isBestProfit ? ' 💰' : '');
            }

            const expSpan = data.displayElement.querySelector('[data-stat="exp"]');
            if (expSpan) {
                expSpan.textContent = stripEmoji(expSpan.textContent) + (isBestExp ? ' 🧠' : '');
            }

            const overallSpan = data.displayElement.querySelector('[data-stat="overall"]');
            if (overallSpan) {
                const effXp = data.effectiveXpPerHour;
                const label = data.hasMissingPrices
                    ? 'Eff. XP/hr: -- ⚠'
                    : effXp != null
                      ? `Eff. XP/hr: ${formatKMB(effXp)}`
                      : `Eff. XP/hr: ${formatKMB(data.expPerHour)}`;
                overallSpan.textContent =
                    label +
                    sellTaxMarker(data.excludeSellTax) +
                    tileScrollMarker(data.simulatedScrolls) +
                    (isBestOverall ? ' 🏆' : '');

                if (data.profitPerHour < 0 && bestProfit > 0 && effXp != null) {
                    const loss = Math.abs(data.profitPerHour);
                    const ratio = loss / bestProfit;
                    overallSpan.title =
                        `Gold-neutral XP rate\n` +
                        `This action: ${formatKMB(data.expPerHour)} XP/hr, -${formatKMB(loss)}/hr\n` +
                        `Recovery: ${bestProfitName} (+${formatKMB(bestProfit)}/hr, ${formatKMB(bestProfitExp || 0)} XP/hr)\n` +
                        `Ratio: ${ratio.toFixed(2)}hr recovery per 1hr action\n` +
                        `Blended: (${formatKMB(data.expPerHour)} + ${ratio.toFixed(2)} × ${formatKMB(bestProfitExp || 0)}) / ${(1 + ratio).toFixed(2)} = ${formatKMB(effXp)}`;
                } else {
                    overallSpan.title = '';
                }
                // The ratio and the ranking are built from untaxed profit under the toggle
                if (data.excludeSellTax) {
                    overallSpan.title = overallSpan.title
                        ? `${overallSpan.title}
${SELL_TAX_EXCLUDED_TOOLTIP}`
                        : SELL_TAX_EXCLUDED_TOOLTIP;
                }
            }

            // Re-fit font sizes now that emoji may have changed span widths.
            this.fitLineFontSizes(actionPanel, data.displayElement);
        }
    }

    /**
     * Render stat lines into the display element and size them to fit.
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {Object} data - Stored action data
     * @returns {boolean|undefined} True when lines already showing were replaced
     */
    renderIndicators(actionPanel, data) {
        if (this.deferWhileHidden(actionPanel, data)) return;
        data.stale = false;

        const { profitPerHour, expPerHour, hasMissingPrices, excludeSellTax } = data;
        const scrollMark = tileScrollMarker(data.simulatedScrolls);
        const showProfit = config.getSetting('actionPanel_showProfitPerHour_gathering');
        const showExp = config.getSetting('actionPanel_showExpPerHour_gathering');
        let html = '';

        if (showProfit && hasMissingPrices) {
            html += '<div class="mwi-action-stat-line" style="white-space: nowrap;">';
            html += '<span data-stat="profit" style="color: #aaa;">Profit/hr: -- ⚠</span></div>';
        } else if (showProfit && profitPerHour !== null) {
            const profitColor = profitPerHour >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
            const profitSign = profitPerHour >= 0 ? '' : '-';
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span data-stat="profit"${profitTitleAttr(excludeSellTax)} style="color: ${profitColor};">Profit/hr: ${profitSign}${formatKMB(Math.abs(profitPerHour))}${sellTaxMarker(excludeSellTax)}${scrollMark}</span></div>`;
        }

        if (showExp && expPerHour !== null && expPerHour > 0) {
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span data-stat="exp" style="color: #fff;">Exp/hr: ${formatKMB(expPerHour)}${scrollMark}</span></div>`;
        }

        if (
            showProfit &&
            !hasMissingPrices &&
            showExp &&
            profitPerHour !== null &&
            expPerHour !== null &&
            expPerHour > 0
        ) {
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span data-stat="overall"${sellTaxTitleAttr(excludeSellTax)} style="color: #fff;">Eff. XP/hr: ${formatKMB(expPerHour)}${sellTaxMarker(excludeSellTax)}${scrollMark}</span></div>`;
        }

        paintTileScrollMark(data.displayElement, data.simulatedScrolls);
        // Unchanged lines keep their elements, with the marks, the blended Eff. XP and the font fit on them
        if (data.lastHtml === html && data.displayElement.firstElementChild) return;
        data.lastHtml = html;
        const showing =
            Boolean(data.displayElement.firstElementChild) && data.displayElement.style.visibility !== 'hidden';
        data.displayElement.innerHTML = html;
        if (!html) {
            data.displayElement.style.display = 'none';
            this.syncStatsLayout(actionPanel, data.displayElement);
            return;
        }
        data.displayElement.style.display = 'block';
        // Only a first draw hides until sized: lines already showing are never blanked by a redraw
        if (!showing) data.displayElement.style.visibility = 'hidden';
        this.fitLineFontSizes(actionPanel, data.displayElement);
        return showing;
    }

    /**
     * Put off drawing a tile that sits in a hidden tab: its figures are kept, and the tab is watched so the
     * tile is drawn when it is shown. Asked of the class on the tab, so no layout is read.
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {Object} data - Stored action data
     * @returns {boolean} True when the tile is hidden and must not be drawn now
     */
    deferWhileHidden(actionPanel, data) {
        const hiddenTab = actionPanel.closest('[class*="TabPanel_hidden"]');
        if (!hiddenTab) return false;
        data.stale = true;
        if (!this.tabRevealObserver) {
            this.tabRevealObserver = new MutationObserver((mutations) => this.drawRevealedTiles(mutations));
        }
        this.tabRevealObserver.observe(hiddenTab, { attributes: true, attributeFilter: ['class'] });
        return true;
    }

    /**
     * Draw the tiles of a tab that has just been shown. Runs from the MutationObserver, so before the next
     * paint: the tab never appears with the figures or the best marks it was hidden with.
     * @param {MutationRecord[]} mutations - Class changes on watched tabs
     */
    drawRevealedTiles(mutations) {
        const shown = mutations
            .map((mutation) => mutation.target)
            .filter((tab) => !tab.matches('[class*="TabPanel_hidden"]'));
        if (!shown.length) return;

        let drew = false;
        for (const [actionPanel, data] of this.actionElements.entries()) {
            // `profitPerHour` is absent until the tile's first figures are in; that update draws it
            if (!data.stale || !data.displayElement || !('profitPerHour' in data)) continue;
            if (!shown.some((tab) => tab.contains(actionPanel))) continue;
            this.renderIndicators(actionPanel, data);
            drew = true;
        }
        // Now, not on the debounce: the freshly drawn Eff. XP line and the marks come from this pass
        if (drew) this.addBestActionIndicators();
    }

    /**
     * Fit each stat line to the action panel width
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {HTMLElement} displayElement - Stats container
     */
    fitLineFontSizes(actionPanel, displayElement, retries = 4) {
        // One pending fit per tile. Every price or inventory update asks for a fit of every tile, and a
        // hidden tab runs no animation frames, so without this each update queued another frame per tile
        // and a tab left in the background for hours ran them all at once when it came back.
        const queued = this.pendingFits.get(displayElement);
        if (queued) {
            queued.actionPanel = actionPanel;
            queued.retries = Math.max(queued.retries, retries);
            return;
        }
        const job = { actionPanel, retries };
        this.pendingFits.set(displayElement, job);
        requestAnimationFrame(() => {
            this.pendingFits.delete(displayElement);
            this.fitLineFontSizesNow(job.actionPanel, displayElement, job.retries);
        });
    }

    /**
     * The fit itself, run from the frame {@link fitLineFontSizes} queued
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {HTMLElement} displayElement - Stats container
     * @param {number} retries - Zero-width retries left
     */
    fitLineFontSizesNow(actionPanel, displayElement, retries) {
        // A tile that is gone or hidden (negative profit, the filter) has no width to fit to: waiting
        // for one only spent four retries per update. It is fitted again when it is drawn again.
        if (!actionPanel.isConnected || actionPanel.style.display === 'none') {
            displayElement.style.visibility = '';
            return;
        }
        const panelWidth = actionPanel.getBoundingClientRect().width;
        const fallbackWidth = displayElement.getBoundingClientRect().width;
        const rawWidth = panelWidth || fallbackWidth;
        const availableWidth = Math.max(0, rawWidth - 16);
        if (!availableWidth) {
            // Shown unsized while waiting: four retries are a quarter of a second of blank tile otherwise
            displayElement.style.visibility = '';
            if (retries > 0) {
                setTimeout(() => this.fitLineFontSizes(actionPanel, displayElement, retries - 1), 60);
            }
            return;
        }

        const baseFontSize = 11;
        const minFontSize = 5;
        const lines = displayElement.querySelectorAll('.mwi-action-stat-line');

        lines.forEach((line) => {
            const textSpan = line.querySelector('span');
            if (!textSpan) {
                return;
            }

            textSpan.style.setProperty('display', 'inline-block');
            textSpan.style.setProperty('transform-origin', 'left center');
            textSpan.style.setProperty('transform', 'scaleX(1)');

            let fontSize = baseFontSize;
            textSpan.style.setProperty('font-size', `${fontSize}px`, 'important');
            let textWidth = textSpan.getBoundingClientRect().width;
            let iterations = 0;

            while (textWidth > availableWidth && fontSize > minFontSize && iterations < 20) {
                fontSize -= 1;
                textSpan.style.setProperty('font-size', `${fontSize}px`, 'important');
                textWidth = textSpan.getBoundingClientRect().width;
                iterations += 1;
            }

            if (textWidth > availableWidth) {
                const scaleX = Math.max(0.6, availableWidth / textWidth);
                textSpan.style.setProperty('transform', `scaleX(${scaleX})`);
            }
        });

        // Reveal now that sizing is complete.
        displayElement.style.visibility = '';

        this.syncStatsLayout(actionPanel, displayElement);
        this.scheduleStatsLayoutSync(actionPanel, displayElement);
    }

    getResizeObserver() {
        if (!this.resizeObserver) {
            this.resizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    const displayElement = entry.target;
                    const actionPanel = displayElement.parentElement;
                    if (actionPanel) {
                        this.syncStatsLayout(actionPanel, displayElement);
                        this.scheduleStatsLayoutSync(actionPanel, displayElement);
                    }
                }
            });
        }
        return this.resizeObserver;
    }

    syncStatsLayout(actionPanel, displayElement) {
        if (!actionPanel || !displayElement) return;
        if (!document.body.contains(actionPanel) || !document.body.contains(displayElement)) return;

        actionPanel.style.alignSelf = 'flex-start';
        actionPanel.style.overflow = 'visible';

        if (actionPanel.style.position !== 'relative' && actionPanel.style.position !== 'absolute') {
            actionPanel.style.position = 'relative';
        }

        if (displayElement.style.display === 'none') {
            actionPanel.style.marginBottom = '';
            return;
        }

        const height = Math.ceil(displayElement.getBoundingClientRect().height || displayElement.offsetHeight || 0);

        if (height > 0) {
            actionPanel.style.marginBottom = `${height}px`;
        }
    }

    scheduleStatsLayoutSync(actionPanel, displayElement) {
        // One pending sync per tile, for the same reason as fitLineFontSizes
        if (this.pendingSyncs.has(displayElement)) return;
        this.pendingSyncs.add(displayElement);
        requestAnimationFrame(() => {
            this.pendingSyncs.delete(displayElement);
            this.syncStatsLayout(actionPanel, displayElement);
            requestAnimationFrame(() => {
                this.syncStatsLayout(actionPanel, displayElement);
            });
        });
    }

    syncAllStatsLayouts() {
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) continue;
            this.scheduleStatsLayoutSync(actionPanel, data.displayElement);
        }
    }

    /**
     * Clear all DOM references to prevent memory leaks during character switch
     */
    clearAllReferences() {
        clearTimeout(this.indicatorUpdateDebounceTimer);
        this.indicatorUpdateDebounceTimer = null;

        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
        this.tabRevealObserver?.disconnect();
        this.tabRevealObserver = null;

        // CRITICAL: Remove injected DOM elements BEFORE clearing Maps
        // This prevents detached SVG elements from accumulating
        // Note: .remove() is safe to call even if element is already detached
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (data.displayElement) {
                data.displayElement.innerHTML = ''; // Clear innerHTML to break event listener references
                data.displayElement.remove();
                data.displayElement = null; // Null out reference for GC
            }
            actionPanel.style.marginBottom = '';
            actionPanel.style.overflow = '';
            // Only this module's panels: the sort manager is shared with max-produceable, whose
            // production tiles must stay registered while it runs. The manager clears every panel
            // on a character switch itself.
            actionPanelSort.unregisterPanel(actionPanel);
        }

        // Clear all action element references (prevents detached DOM memory leak)
        this.actionElements.clear();
    }

    /**
     * Disable the gathering stats display
     */
    disable() {
        noteTeardown(this);
        try {
            // Clear debounce timers
            clearTimeout(this.itemsUpdatedDebounceTimer);
            clearTimeout(this.actionCompletedDebounceTimer);
            clearTimeout(this.consumablesUpdatedDebounceTimer);
            clearTimeout(this.indicatorUpdateDebounceTimer);
            this.itemsUpdatedDebounceTimer = null;
            this.actionCompletedDebounceTimer = null;
            this.consumablesUpdatedDebounceTimer = null;
            this.indicatorUpdateDebounceTimer = null;
            clearTimeout(this.scrollsChangedTimer);
            this.scrollsChangedTimer = null;
            if (this.stopTileScrolls) {
                this.stopTileScrolls();
                this.stopTileScrolls = null;
            }

            if (this.itemsUpdatedHandler) {
                dataManager.off('items_updated', this.itemsUpdatedHandler);
                this.itemsUpdatedHandler = null;
            }

            if (this.consumablesUpdatedHandler) {
                dataManager.off('consumables_updated', this.consumablesUpdatedHandler);
                this.consumablesUpdatedHandler = null;
            }
            if (this.buffsUpdatedHandler) {
                dataManager.off('buffs_updated', this.buffsUpdatedHandler);
                this.buffsUpdatedHandler = null;
            }
            if (this.pricesUpdatedHandler) {
                marketAPI.off?.(this.pricesUpdatedHandler);
                this.pricesUpdatedHandler = null;
            }
            if (this.characterSwitchingHandler) {
                dataManager.off('character_switching', this.characterSwitchingHandler);
                this.characterSwitchingHandler = null;
            }

            if (this.pricingModeHandler) {
                config.offSettingChange('profitCalc_pricingMode', this.pricingModeHandler);
                for (const key of [...PATIENT_TICK_SETTING_KEYS, IRONCOW_VALUATION_SETTING, SELL_TAX_SETTING]) {
                    config.offSettingChange(key, this.pricingModeHandler);
                }
                this.pricingModeHandler = null;
            }

            if (this.profitPerHourSettingHandler) {
                config.offSettingChange('actionPanel_showProfitPerHour_gathering', this.profitPerHourSettingHandler);
                config.offSettingChange('actionPanel_hideNegativeProfit', this.profitPerHourSettingHandler);
                this.profitPerHourSettingHandler = null;
            }

            if (this.expPerHourSettingHandler) {
                config.offSettingChange('actionPanel_showExpPerHour_gathering', this.expPerHourSettingHandler);
                this.expPerHourSettingHandler = null;
            }

            // Tiles this module hid for negative profit come back (a tile the filter hides stays hidden)
            for (const panel of this.actionElements.keys()) {
                delete panel.dataset.mwiProfitHidden;
                if (panel.style.display === 'none' && !actionFilter.isFilterHidden(panel)) panel.style.display = '';
            }

            // Clear all DOM references
            this.clearAllReferences();

            // Remove DOM observer
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            // Remove all injected elements
            document.querySelectorAll('.mwi-gathering-stats').forEach((el) => el.remove());
            this.actionElements.clear();

            this.isInitialized = false;
        } catch (error) {
            console.error('[Gathering Stats] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const gatheringStats = new GatheringStats();

export default gatheringStats;
