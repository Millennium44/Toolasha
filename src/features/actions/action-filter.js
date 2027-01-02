/**
 * Action Filter Manager
 *
 * Adds a search/filter input box to action panel pages (gathering/production).
 * Filters action panels in real-time based on action name.
 * Works alongside existing sorting and hide negative profit features.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { isMobileMode } from '../../utils/mobile.js';
import {
    applyPricingSideChoice,
    createPricingSideSelect,
    PRICING_SELECT_BACKGROUND,
    PRICING_SIDE_SETTING_KEYS,
    PRICING_SIDE_TOOLTIP_SETTING_KEYS,
    syncPricingSideSelect,
} from '../../utils/pricing-side-select.js';
import { IRON_COW_ENABLED_SETTING, pricingRowsLocked } from '../settings/iron-cow-mode.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { SELL_TAX_EXCLUDED_TOOLTIP } from '../../utils/profit-constants.js';
import { TILE_SCROLLS_SETTING, listPickerScrolls, onTileScrollsChanged, setPickerScroll } from './tile-scrolls.js';
import dataManager from '../../core/data-manager.js';
import { canOpenInOptimizer, openInOptimizer, onOpenerChange } from '../../utils/optimizer-bridge.js';
import { getIconHref, getSkillHridFromIconHref } from '../../utils/game-lookups.js';
import { runningAction } from '../../utils/combat-actions.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';
import actionPanelSort from './action-panel-sort.js';
import { displayGatheringProfit, displayProductionProfit } from './profit-display.js';

/**
 * Device-local key for whether the mobile "sort/mode/craft/refresh" row was
 * left open. `toolasha_local_` keeps it out of settings sync, exports, and
 * backups (see `DEVICE_LOCAL_KEY_PREFIXES` in `core/settings-storage.js`) —
 * a phone and a desktop each remember their own collapsed/expanded state
 * instead of fighting over one synced value.
 */
// Class of the Arbitrage button (production-arbitrage-board.js OPEN_BUTTON_CLASS); named here
// rather than imported so the filter does not pull the board module in
const ARBITRAGE_OPEN_BUTTON_CLASS = 'mwi-arbitrage-open';
// The Craft & Enhance button (craft-enhance-board.js OPEN_BUTTON_CLASS) rides the same title bar
const CRAFT_ENHANCE_OPEN_BUTTON_CLASS = 'mwi-craft-enhance-open';
const TITLE_BAR_BUTTON_CLASSES = [ARBITRAGE_OPEN_BUTTON_CLASS, CRAFT_ENHANCE_OPEN_BUTTON_CLASS];
const CONTROLS_EXPANDED_KEY = 'toolasha_local_actionFilterControlsExpanded';

// Skill display names, the fallback for finding which skill a page is when its icon cannot be read
const SKILL_TITLE_NAMES = [
    'Milking',
    'Foraging',
    'Woodcutting',
    'Cheesesmithing',
    'Crafting',
    'Tailoring',
    'Cooking',
    'Brewing',
    'Alchemy',
];

/**
 * The skill a skill page's title bar belongs to: by its skill icon sprite, and only failing that by name.
 * @param {HTMLElement|null} titleElement - The page's `GatheringProductionSkillPanel_title`
 * @returns {string|null} e.g. `/skills/woodcutting`, or null
 */
function skillHridForTitle(titleElement) {
    const fromIcon = getSkillHridFromIconHref(getIconHref(titleElement, 'skills_sprite'));
    if (fromIcon) return fromIcon;
    const text = titleElement?.textContent || '';
    const name = SKILL_TITLE_NAMES.find((candidate) => text.includes(candidate));
    return name ? `/skills/${name.toLowerCase()}` : null;
}

class ActionFilter {
    constructor() {
        this.panels = new Map(); // actionPanel → {actionName, container}
        this.filterValue = ''; // Current filter text
        this.filterInput = null; // Reference to the input element
        this.sortButton = null; // Reference to the sort toggle button
        this.buyPricingSelect = null; // Reference to the Buy pricing dropdown
        this.sellPricingSelect = null; // Reference to the Sell pricing dropdown
        // True while a dropdown writes the pricing settings, so the tick
        // listeners leave the one re-render to the dropdown
        this._applyingPricingChoice = false;
        // Set while a coalesced _refreshProfitDisplays() is queued for the next
        // microtask, so a burst of setting writes in one synchronous turn (an
        // import, a reset to defaults, several onSettingChange keys firing off
        // one settings load) redraws the profit sections once instead of once
        // per key.
        this._pendingProfitRefresh = null;
        this.noResultsMessage = null; // Reference to "No matching actions" message
        this.initialized = false;
        this.timerRegistry = createTimerRegistry();
        this.filterTimeout = null;
        this.unregisterHandlers = [];
        this.currentTitleElement = null; // Track which title we're attached to
        this.refreshButton = null; // Reference to the manual price refresh button
        this._headerFit = null; // Inline styles the narrow-screen fit replaced
        this._onHeaderResize = null;
        this._headerObserver = null;
        this.optimizerButton = null; // "Open in Optimizer" on the controls row
        this._priceRefreshInFlight = false; // Guards against a second click while fetching
        this._updatePricingSelects = null;
        this._updateCraftBtn = null;
        this._updateSellTaxBtn = null;
        this._updateSortBtn = null;
        this._updateOptimizerBtn = null;
        this._updateScrollsBtn = null;
        this.scrollsButton = null; // The "Scrolls" picker button for simulated scrolls on the tiles
        this._closeScrollsMenu = null; // Closes the open picker menu, if any
        this._refreshScrollsMenu = null; // Redraws the open picker menu, if any
        // Mobile-only collapsible row — see injectFilterInput(). Desktop never
        // creates these, so they stay null there.
        this.controlsToggle = null; // The compact "show controls" button
        this.controlsWrapper = null; // Holds sort/mode/craft/refresh when collapsible
        this._controlsExpanded = false;
    }

    /**
     * Initialize - set up DOM observers
     */
    async initialize() {
        if (this.initialized) return;

        // Observe for skill page title bars
        const unregisterTitleObserver = domObserver.onClass(
            'ActionFilter-Title',
            'GatheringProductionSkillPanel_title__3VihQ',
            (titleElement) => {
                this.injectFilterInput(titleElement);
            }
        );

        this.unregisterHandlers.push(unregisterTitleObserver);

        // The auto-fill settings move only the dropdowns' tooltips: no price or
        // mode label they show ever changes, so there is nothing here to redraw.
        for (const key of PRICING_SIDE_TOOLTIP_SETTING_KEYS) {
            this.unregisterHandlers.push(
                config.onSettingChange(key, () => {
                    if (this._updatePricingSelects) this._updatePricingSelects();
                })
            );
        }
        // Mode, naming, and both patient ticks all feed the dropdowns AND the
        // profit sections (which draw the same mode label via
        // getPricingModeDisplayLabel). Each can change from the Settings panel,
        // the alchemy Best Items header, or a dropdown on this toolbar itself —
        // wherever it changes, resync the dropdowns and queue one coalesced
        // refresh. A dropdown's own write goes through choosePricingSide below,
        // which already refreshes once for the whole choice, so it is skipped here.
        for (const key of PRICING_SIDE_SETTING_KEYS) {
            this.unregisterHandlers.push(
                config.onSettingChange(key, () => {
                    if (this._updatePricingSelects) this._updatePricingSelects();
                    if (this._applyingPricingChoice) return;
                    this._scheduleProfitRefresh();
                })
            );
        }
        this.unregisterHandlers.push(
            config.onSettingChange('profitCalc_craftUpgradeItems', () => {
                if (this._updateCraftBtn) this._updateCraftBtn();
            })
        );

        // Personal-use sell-tax exclusion: the profit sections and tiles redraw, and the button (if
        // shown) follows a change made from the Settings panel.
        this.unregisterHandlers.push(
            config.onSettingChange('profitCalc_excludeSellTax', () => {
                if (this._updateSellTaxBtn) this._updateSellTaxBtn();
                this._scheduleProfitRefresh();
            })
        );

        // Iron Cow valuation option: only read on an Iron Cow character, but
        // when it changes the profit sections must re-price the same as a
        // mode or tick change would. No dropdown shows this choice, so unlike
        // the loop above there is nothing to resync — just the refresh.
        this.unregisterHandlers.push(
            config.onSettingChange(IRONCOW_VALUATION_SETTING, () => {
                this._scheduleProfitRefresh();
            })
        );

        // Gates the multi-outcome foraging total in profit-display.js — flipping it has to
        // redraw the gathering profit sections the same as a pricing change would.
        this.unregisterHandlers.push(
            config.onSettingChange('actionPanel_foragingTotal', () => {
                this._scheduleProfitRefresh();
            })
        );

        // Iron Cow Mode locks pricing, so the dropdowns are not offered while it is on
        for (const key of [IRON_COW_ENABLED_SETTING, 'actionPanel_showPricingMode']) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this._syncPricingVisibility()));
        }

        // A character switch reloads settings with an empty previous map, so the
        // per-key change callbacks above never fire — the pricing dropdowns, the craft button and
        // the profit sections they drive would keep the previous character's
        // pricing mode. This channel fires whenever settings finish loading, so
        // Action Filter — which panel-observer.js's cleanup() tears down and
        // re-initializes on every character switch, like every other feature —
        // resyncs even though its own per-key listeners above went quiet.
        // Ported from upstream Celasha/Toolasha#630.
        this.unregisterHandlers.push(
            config.onSettingsLoaded(() => {
                if (this._updateScrollsBtn) this._updateScrollsBtn();
                if (this._updatePricingSelects) this._updatePricingSelects();
                // A page can be drawn before this character's settings land
                this._syncPricingVisibility();
                if (this._updateCraftBtn) this._updateCraftBtn();
                if (this._updateSellTaxBtn) this._updateSellTaxBtn();
                this._scheduleProfitRefresh();
            })
        );

        // The "Scrolls" button shows only while there are scrolls chosen for this skill, so it follows the
        // selection, the simulation switch and the tile setting
        this.unregisterHandlers.push(
            onTileScrollsChanged(() => {
                if (this._updateScrollsBtn) this._updateScrollsBtn();
            })
        );

        // The Optimizer restarts on its own schedule (setting flipped, character switched)
        this.unregisterHandlers.push(
            onOpenerChange(() => {
                if (this._updateOptimizerBtn) this._updateOptimizerBtn();
            })
        );
        this.unregisterHandlers.push(
            config.onSettingChange('skillingOptimizer', () => {
                if (this._updateOptimizerBtn) this._updateOptimizerBtn();
            })
        );

        this.unregisterHandlers.push(
            actionPanelSort.onSortModeChange(() => {
                if (this._updateSortBtn) this._updateSortBtn();
            })
        );

        this.initialized = true;
    }

    /**
     * Inject filter input into the title bar
     * @param {HTMLElement} titleElement - The h1 title element
     */
    injectFilterInput(titleElement) {
        // If this is a different title than we're currently attached to, clean up the old one first
        if (this.currentTitleElement && this.currentTitleElement !== titleElement) {
            this.clearFilter();
        }

        // Check if we already injected into THIS specific title
        if (titleElement.querySelector('#mwi-action-filter')) {
            return;
        }

        // Track the new title element
        this.currentTitleElement = titleElement;

        // Reset UI refs for new page (panels are NOT cleared — they may have been
        // registered before this title appeared in the same mutation batch)
        this.filterValue = '';
        this.filterInput = null;
        this.sortButton = null;
        this.buyPricingSelect = null;
        this.sellPricingSelect = null;
        this.refreshButton = null;
        this.optimizerButton = null;
        this.noResultsMessage = null;
        this.controlsToggle = null;
        this.controlsWrapper = null;
        this._controlsExpanded = false;

        // The h1 has display: block from game CSS, need to override it
        const anyVisible =
            config.getSetting('actionPanel_showFilter') ||
            config.getSetting('actionPanel_showSort') ||
            config.getSetting('actionPanel_showPricingMode') ||
            config.getSetting('actionPanel_showCraftToggle') ||
            config.getSetting('actionPanel_showSellTaxToggle') ||
            this._profitPerHourVisible();

        if (anyVisible) {
            titleElement.style.setProperty('display', 'flex', 'important');
            titleElement.style.alignItems = 'center';
            titleElement.style.gap = '15px';
            titleElement.style.flexWrap = 'wrap';
        }

        // Create input element (match game's input style)
        const input = document.createElement('input');
        input.id = 'mwi-action-filter';
        input.type = 'text';
        input.placeholder = 'Filter actions...';
        input.className = 'MuiInputBase-input'; // Use game's input class
        input.style.padding = '8px 12px';
        input.style.fontSize = '14px';
        input.style.border = '1px solid rgba(255, 255, 255, 0.23)';
        input.style.borderRadius = '4px';
        input.style.backgroundColor = 'transparent';
        input.style.color = 'inherit';
        input.style.width = '200px';
        input.style.fontFamily = 'inherit';
        input.style.flexShrink = '0'; // Don't shrink the input

        // Add focus styles
        input.addEventListener('focus', () => {
            input.style.borderColor = config.COLOR_ACCENT;
            input.style.outline = 'none';
        });

        input.addEventListener('blur', () => {
            input.style.borderColor = 'rgba(255, 255, 255, 0.23)';
        });

        // Add input listener with debouncing
        input.addEventListener('input', (e) => {
            this.handleFilterInput(e.target.value);
        });

        // Insert at the beginning of the title element (before the skill name div)
        titleElement.insertBefore(input, titleElement.firstChild);

        // Store reference
        this.filterInput = input;

        if (!config.getSetting('actionPanel_showFilter')) {
            input.style.display = 'none';
        }

        // Mobile mode: the sort/mode/craft/refresh buttons collapse behind one
        // compact toggle on the filter input's row instead of eating two more
        // full-width rows above the action list. Desktop is untouched — no
        // wrapper, no toggle, buttons attach straight to the title bar exactly
        // as before.
        // No point collapsing an empty row behind a toggle: if the user has
        // switched off sort, pricing mode, craft, and profit/hr (which is what
        // gates the refresh button), there is nothing for the toggle to reveal.
        const hasControlsToShow =
            config.getSetting('actionPanel_showSort') ||
            config.getSetting('actionPanel_showPricingMode') ||
            config.getSetting('actionPanel_showCraftToggle') ||
            config.getSetting('actionPanel_showSellTaxToggle') ||
            this._profitPerHourVisible();
        const mobile = isMobileMode() && hasControlsToShow;
        // Where the four control buttons get attached: the title bar directly
        // on desktop (unchanged), or a collapsible wrapper on mobile.
        let controlsHost = null;

        if (mobile) {
            const toggle = document.createElement('button');
            toggle.id = 'mwi-action-controls-toggle';
            toggle.type = 'button';
            toggle.textContent = '⋯';
            toggle.title = 'Show sort, pricing mode, craft, and price-refresh controls';
            toggle.setAttribute('aria-label', 'Show sort, pricing mode, craft, and price-refresh controls');
            toggle.setAttribute('aria-expanded', 'false');
            toggle.setAttribute('aria-controls', 'mwi-action-controls');
            toggle.style.cssText = `
                padding: 8px 12px;
                font-size: 14px;
                border: 1px solid rgba(255, 255, 255, 0.23);
                border-radius: 4px;
                background: transparent;
                cursor: pointer;
                font-family: inherit;
                flex-shrink: 0;
            `;
            toggle.addEventListener('click', () => {
                const next = !this._controlsExpanded;
                this._applyControlsExpanded(next);
                storage.set(CONTROLS_EXPANDED_KEY, next, 'settings').catch((error) => {
                    console.error('[ActionFilter] Failed to save whether the mobile controls row was open:', error);
                });
            });
            input.insertAdjacentElement('afterend', toggle);
            this.controlsToggle = toggle;

            const wrapper = document.createElement('div');
            wrapper.id = 'mwi-action-controls';
            wrapper.style.cssText = `
                display: none;
                flex-direction: row;
                flex-wrap: wrap;
                gap: 15px;
                width: 100%;
            `;
            toggle.insertAdjacentElement('afterend', wrapper);
            this.controlsWrapper = wrapper;
            controlsHost = wrapper;

            // The Arbitrage button may have been injected first, onto the title
            // bar; fold it into the row so it does not sit alone under it. (When
            // it injects later it finds this wrapper itself.)
            for (const buttonClass of TITLE_BAR_BUTTON_CLASSES) {
                const titleBarButton = titleElement.querySelector(`:scope > .${buttonClass}`);
                if (titleBarButton) wrapper.appendChild(titleBarButton);
            }

            // Collapsed until proven otherwise — a device that never stored a
            // preference (or storage that cannot be read) gets the compact
            // single-row default the mobile layout exists for.
            this._controlsExpanded = false;
            storage
                .get(CONTROLS_EXPANDED_KEY, 'settings', false)
                .then((expanded) => {
                    // The page may have navigated away, or the filter been torn
                    // down/rebuilt, while this read was in flight — only apply it
                    // to the wrapper it was read for.
                    if (this.controlsWrapper !== wrapper || !expanded) return;
                    this._applyControlsExpanded(true);
                })
                .catch((error) => {
                    console.error('[ActionFilter] Failed to read whether the mobile controls row was open:', error);
                });
        }

        // Create sort toggle button
        const SORT_MODES = ['default', 'profit', 'xp', 'coinsPerXp', 'craftable'];
        const SORT_LABELS = {
            default: 'Sort: Default',
            profit: 'Sort: Profit',
            xp: 'Sort: XP',
            coinsPerXp: 'Sort: Profit/XP',
            craftable: 'Sort: Craftable',
        };
        const sortBtn = document.createElement('button');
        sortBtn.id = 'mwi-action-sort-toggle';
        const updateSortBtn = () => {
            const mode = actionPanelSort.getSortMode();
            sortBtn.textContent = SORT_LABELS[mode] || 'Sort: Default';
            const isActive = mode !== 'default';
            sortBtn.style.borderColor = isActive ? config.COLOR_ACCENT : 'rgba(255, 255, 255, 0.23)';
            sortBtn.style.color = isActive ? config.COLOR_ACCENT : 'inherit';
        };
        sortBtn.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        updateSortBtn();
        this._updateSortBtn = updateSortBtn;
        sortBtn.addEventListener('click', () => {
            const current = actionPanelSort.getSortMode();
            const nextIndex = (SORT_MODES.indexOf(current) + 1) % SORT_MODES.length;
            actionPanelSort.setSortMode(SORT_MODES[nextIndex]);
            updateSortBtn();
            actionPanelSort.sortPanelsByProfit();
        });
        if (controlsHost) {
            controlsHost.appendChild(sortBtn);
        } else {
            input.insertAdjacentElement('afterend', sortBtn);
        }
        this.sortButton = sortBtn;

        if (!config.getSetting('actionPanel_showSort')) {
            sortBtn.style.display = 'none';
        }

        // Buy / Sell pricing dropdowns. The pricing mode is a buy side and a sell
        // side, and each side's patient tick rides on it; the dropdowns write
        // those settings and hold no state of their own.
        const pricingSelectCss = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background-color: ${PRICING_SELECT_BACKGROUND};
            color: inherit;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        const choosePricingSide = (side) => async (choice) => {
            if (pricingRowsLocked()) return;
            // Each setting written fires its listeners, and the tick listeners
            // re-render the profit sections: hold those off and refresh once
            this._applyingPricingChoice = true;
            try {
                applyPricingSideChoice(side, choice);
            } finally {
                this._applyingPricingChoice = false;
            }
            if (this._updatePricingSelects) this._updatePricingSelects();
            await this._refreshProfitDisplays();
        };
        const buySelect = createPricingSideSelect('buy', {
            cssText: pricingSelectCss,
            onChoose: choosePricingSide('buy'),
        });
        buySelect.id = 'mwi-action-pricing-buy';
        const sellSelect = createPricingSideSelect('sell', {
            cssText: pricingSelectCss,
            onChoose: choosePricingSide('sell'),
        });
        sellSelect.id = 'mwi-action-pricing-sell';
        this._updatePricingSelects = () => {
            syncPricingSideSelect(buySelect);
            syncPricingSideSelect(sellSelect);
        };
        if (controlsHost) {
            controlsHost.appendChild(buySelect);
            controlsHost.appendChild(sellSelect);
        } else {
            sortBtn.insertAdjacentElement('afterend', buySelect);
            buySelect.insertAdjacentElement('afterend', sellSelect);
        }
        this.buyPricingSelect = buySelect;
        this.sellPricingSelect = sellSelect;

        this._syncPricingVisibility();

        // Create craft toggle button
        const craftBtn = document.createElement('button');
        craftBtn.id = 'mwi-action-craft-toggle';
        craftBtn.title =
            'When on, uses crafting cost for upgrade items if cheaper than market, and includes crafting time in profit/hr';
        const updateCraftBtn = () => {
            const enabled = config.getSetting('profitCalc_craftUpgradeItems');
            craftBtn.textContent = enabled ? 'Craft: On' : 'Craft: Off';
        };
        craftBtn.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        updateCraftBtn();
        this._updateCraftBtn = updateCraftBtn;
        craftBtn.addEventListener('click', async () => {
            const current = config.getSetting('profitCalc_craftUpgradeItems');
            config.setSetting('profitCalc_craftUpgradeItems', !current);
            updateCraftBtn();
            await this._refreshProfitDisplays();
        });
        if (controlsHost) {
            controlsHost.appendChild(craftBtn);
        } else {
            sellSelect.insertAdjacentElement('afterend', craftBtn);
        }
        this.craftButton = craftBtn;

        if (!config.getSetting('actionPanel_showCraftToggle')) {
            craftBtn.style.display = 'none';
        }

        // "Open in Optimizer": jumps to the character panel's Optimizer tab on this skill. Beside the
        // other controls (behind the phone's collapsed row), and shown only while the Optimizer is
        // running and has a view for this page's skill.
        const optimizerBtn = document.createElement('button');
        optimizerBtn.id = 'mwi-action-open-optimizer';
        optimizerBtn.type = 'button';
        optimizerBtn.textContent = 'Open in Optimizer';
        optimizerBtn.title = "Open this skill in the character panel's Optimizer tab";
        optimizerBtn.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            color: inherit;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        optimizerBtn.addEventListener('click', async () => {
            const skillHrid = skillHridForTitle(titleElement);
            if (!canOpenInOptimizer(skillHrid)) return;
            // The skill's running action if it is one of this skill's, else the Optimizer picks its first
            const running = runningAction(dataManager.getCurrentActions?.() ?? []);
            const actionHrid = running?.actionHrid?.startsWith(`/actions/${skillHrid.slice('/skills/'.length)}/`)
                ? running.actionHrid
                : null;
            try {
                await openInOptimizer(skillHrid, actionHrid);
            } catch (error) {
                console.error('[ActionFilter] Could not open the Optimizer:', error);
            }
        });
        this._updateOptimizerBtn = () => {
            const show = config.getSetting('skillingOptimizer') && canOpenInOptimizer(skillHridForTitle(titleElement));
            optimizerBtn.style.display = show ? '' : 'none';
        };
        this._updateOptimizerBtn();
        if (controlsHost) {
            controlsHost.appendChild(optimizerBtn);
        } else {
            (this.craftButton || sellSelect).insertAdjacentElement('afterend', optimizerBtn);
        }
        this.optimizerButton = optimizerBtn;

        // Manual price refresh. Prices come out of a 15-minute cache, so the
        // profit/hr numbers on every tile can be up to that stale; the only way
        // to freshen them used to be opening the marketplace once per item.
        // This pulls the whole feed once and re-renders every tile on the page.
        const refreshBtn = document.createElement('button');
        refreshBtn.id = 'mwi-action-price-refresh';
        refreshBtn.textContent = 'Refresh Prices';
        refreshBtn.title = 'Fetch fresh market prices now and update the profit/hr figures on every action here';
        refreshBtn.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        refreshBtn.addEventListener('click', async () => {
            await this.refreshPrices();
        });
        if (controlsHost) {
            controlsHost.appendChild(refreshBtn);
        } else {
            craftBtn.insertAdjacentElement('afterend', refreshBtn);
        }
        this.refreshButton = refreshBtn;

        // Simulated scrolls on the tiles. Shown only while the simulation is on and at least one scroll is
        // chosen for this skill (otherwise there is nothing for it to apply). The skill is the one the tiles
        // resolved to, not the page's displayed text.
        const scrollsBtn = document.createElement('button');
        scrollsBtn.id = 'mwi-action-scrolls-toggle';
        scrollsBtn.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        scrollsBtn.setAttribute('aria-haspopup', 'true');
        scrollsBtn.setAttribute('aria-expanded', 'false');
        this._updateScrollsBtn = () => {
            // Shown whenever the simulation is on and the skill is known: the picker is how scrolls get chosen
            const type = this._currentActionType();
            const shown = Boolean(config.getSetting('simulateScrollEffects')) && Boolean(type);
            scrollsBtn.style.display = shown ? '' : 'none';
            if (!shown) {
                this._closeScrollsMenu?.();
                return;
            }
            const on = Boolean(config.getSetting(TILE_SCROLLS_SETTING));
            const names = listPickerScrolls(type)
                .filter((s) => s.checked)
                .map((s) => s.name)
                .join(', ');
            scrollsBtn.textContent = on ? '📜 Scrolls: On ▾' : 'Scrolls: Off ▾';
            this._refreshScrollsMenu?.();
            scrollsBtn.style.borderColor = on ? config.COLOR_ACCENT : 'rgba(255, 255, 255, 0.23)';
            scrollsBtn.style.color = on ? config.COLOR_ACCENT : 'inherit';
            scrollsBtn.title =
                (names ? `Scrolls chosen for this skill: ${names}. ` : 'No scrolls chosen for this skill yet. ') +
                (on
                    ? 'The tiles assume the chosen scrolls (they are not active in the game).'
                    : 'The tiles show the real figures.') +
                ' Click to choose scrolls or turn this on or off.';
        };
        scrollsBtn.addEventListener('click', () => {
            if (this._closeScrollsMenu) this._closeScrollsMenu();
            else this._openScrollsMenu(scrollsBtn);
        });
        if (controlsHost) {
            controlsHost.appendChild(scrollsBtn);
        } else {
            refreshBtn.insertAdjacentElement('afterend', scrollsBtn);
        }
        this.scrollsButton = scrollsBtn;
        this._updateScrollsBtn();

        // Sell-tax exclusion toggle (personal-use production). Opt-in, so it is only created when
        // its setting is on; the setting it flips is separate and also lives in the Settings panel.
        if (config.getSetting('actionPanel_showSellTaxToggle')) {
            const sellTaxBtn = document.createElement('button');
            sellTaxBtn.id = 'mwi-action-sell-tax-toggle';
            const updateSellTaxBtn = () => {
                const excluded = config.getSetting('profitCalc_excludeSellTax');
                sellTaxBtn.textContent = excluded ? '⚠ Tax: Off' : 'Tax: On';
                sellTaxBtn.title = excluded
                    ? SELL_TAX_EXCLUDED_TOOLTIP
                    : 'Sell tax is included in profit figures (accurate if you plan to sell your output). Click to exclude it when producing for personal use.';
                sellTaxBtn.style.color = excluded ? config.COLOR_WARNING : '';
                sellTaxBtn.style.borderColor = excluded ? config.COLOR_WARNING : 'rgba(255, 255, 255, 0.23)';
            };
            sellTaxBtn.style.cssText = `
                padding: 8px 12px;
                font-size: 14px;
                border: 1px solid rgba(255, 255, 255, 0.23);
                border-radius: 4px;
                background: transparent;
                cursor: pointer;
                font-family: inherit;
                flex-shrink: 0;
            `;
            updateSellTaxBtn();
            this._updateSellTaxBtn = updateSellTaxBtn;
            // The setting-change handler above refreshes the profit sections and the label
            sellTaxBtn.addEventListener('click', () => {
                config.setSetting('profitCalc_excludeSellTax', !config.getSetting('profitCalc_excludeSellTax'));
                updateSellTaxBtn();
            });
            if (controlsHost) {
                controlsHost.appendChild(sellTaxBtn);
            } else {
                (this.scrollsButton || refreshBtn).insertAdjacentElement('afterend', sellTaxBtn);
            }
            this.sellTaxButton = sellTaxBtn;
        }

        // Only useful where profit/hr is actually drawn — no separate setting.
        if (!this._profitPerHourVisible()) {
            refreshBtn.style.display = 'none';
        }

        // Find the container for action panels to inject "No results" message
        this.setupNoResultsMessage(titleElement);

        // A narrow screen: the row can be wider than the page, which pushes the skill title off the edge
        this._fitHeaderRow(titleElement, input);
        this._onHeaderResize = () => this._fitHeaderRow(titleElement, input);
        window.addEventListener('resize', this._onHeaderResize);
        const refit = () => {
            if (this.currentTitleElement === titleElement) this._fitHeaderRow(titleElement, input);
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refit);
        // Controls Toolasha adds later (refresh, scrolls once profit data loads) change the row's width.
        // Only child additions and removals are watched, never styles, so the fit itself cannot retrigger it.
        this._headerObserver?.disconnect();
        if (typeof MutationObserver === 'function') {
            this._headerObserver = new MutationObserver(() => {
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refit);
                else refit();
            });
            this._headerObserver.observe(titleElement, { childList: true, subtree: true });
        }
    }

    /**
     * Let the filter input fill the row's free width, but only while the title row actually overflows.
     * Measured rather than keyed to mobile mode, so a narrow desktop window is fixed too and a row that
     * fits (any desktop) is never touched. The inline styles it replaces are kept and put back by
     * _restoreHeaderRow (on a re-measure, clearFilter and cleanup).
     * @param {HTMLElement} titleElement - The title row
     * @param {HTMLInputElement} input - Our filter input
     */
    _fitHeaderRow(titleElement, input) {
        this._restoreHeaderRow();
        if (!titleElement.isConnected || titleElement.scrollWidth <= titleElement.clientWidth) return;
        const row = titleElement.style;
        this._headerFit = {
            titleElement,
            input,
            row: {
                gap: row.gap,
                width: row.width,
                marginLeft: row.marginLeft,
                marginRight: row.marginRight,
                alignSelf: row.alignSelf,
            },
            input_: { flex: input.style.flex, width: input.style.width, minWidth: input.style.minWidth },
        };
        // The input takes whatever the row has left. The row stops 26px short of the page because the
        // game's guide "?" is absolutely positioned at the row's width, just outside its right edge
        row.gap = '10px';
        row.width = 'calc(100% - 26px)';
        row.marginLeft = '0';
        row.marginRight = 'auto';
        row.alignSelf = 'flex-start';
        input.style.flex = '1 1 0';
        input.style.width = '0';
        input.style.minWidth = '0';
    }

    /** Put back the inline styles _fitHeaderRow replaced, if it replaced any. */
    _restoreHeaderRow() {
        const fit = this._headerFit;
        if (!fit) return;
        Object.assign(fit.titleElement.style, fit.row);
        Object.assign(fit.input.style, fit.input_);
        this._headerFit = null;
    }

    /**
     * Open the scroll picker under its button: the tile switch and one checkbox per scroll this skill can use.
     * Ticking edits the selection the chips edit (through the simulator), so the chips, the tiles and Defaults
     * stay one piece of state. Closes on outside click, Escape and when the page is torn down.
     * @param {HTMLElement} anchor - The Scrolls button
     */
    _openScrollsMenu(anchor) {
        const type = this._currentActionType();
        if (!type) return;
        const menu = document.createElement('div');
        menu.id = 'mwi-action-scrolls-menu';
        menu.setAttribute('role', 'group');
        menu.setAttribute('aria-label', 'Simulated scrolls');
        menu.style.cssText = `
            position: fixed;
            z-index: 100000;
            box-sizing: border-box;
            max-width: calc(100vw - 16px);
            max-height: calc(100vh - 16px);
            overflow-y: auto;
            padding: 8px 10px;
            background: #1b1b2b;
            color: #e7e7f0;
            border: 1px solid ${config.COLOR_ACCENT};
            border-radius: 6px;
            font-size: 14px;
            line-height: 1.5;
        `;
        const row = (inputEl, text) => {
            const label = document.createElement('label');
            label.style.cssText = 'display:flex;align-items:center;gap:8px;min-height:32px;cursor:pointer;';
            label.appendChild(inputEl);
            const span = document.createElement('span');
            span.textContent = text;
            label.appendChild(span);
            return { label, span };
        };
        let stopFollow = null;
        const place = () => {
            stopFollow?.();
            const rect = anchor.getBoundingClientRect();
            const width = menu.offsetWidth;
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
            menu.style.left = `${left}px`;
            menu.style.top = `${rect.bottom + 4}px`;
            stopFollow = followAnchorOnScroll(menu, anchor);
        };
        const paint = () => {
            const focused = menu.contains(document.activeElement) ? document.activeElement.dataset.key : null;
            menu.textContent = '';
            const useBox = document.createElement('input');
            useBox.type = 'checkbox';
            useBox.dataset.key = 'use';
            useBox.checked = Boolean(config.getSetting(TILE_SCROLLS_SETTING));
            useBox.addEventListener('change', () => config.setSetting(TILE_SCROLLS_SETTING, useBox.checked));
            const use = row(useBox, 'Use on tiles');
            use.label.title = 'Make the tile figures (Profit/hr, Exp/hr, Eff. XP/hr) assume the ticked scrolls.';
            menu.appendChild(use.label);
            const rule = document.createElement('div');
            rule.style.cssText = 'border-top:1px solid rgba(255,255,255,0.2);margin:4px 0;';
            menu.appendChild(rule);
            const scrolls = listPickerScrolls(type);
            for (const scroll of scrolls) {
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.dataset.key = scroll.buff;
                box.dataset.buff = scroll.buff;
                box.checked = scroll.checked;
                box.addEventListener('change', () => {
                    setPickerScroll(type, scroll.buff, box.checked).catch((error) => {
                        console.error('[ActionFilter] Choosing a scroll failed:', error);
                    });
                });
                const count = scroll.owned === null ? '' : ` ×${formatWithSeparator(scroll.owned)}`;
                const item = row(box, `${scroll.name}${count}`);
                item.label.title = 'Simulated only: the scroll is not used. This is the same choice as the chips.';
                menu.appendChild(item.label);
            }
            if (focused) menu.querySelector(`input[data-key="${CSS.escape(focused)}"]`)?.focus();
            place();
        };
        const onPointerDown = (event) => {
            if (!menu.contains(event.target) && !anchor.contains(event.target)) this._closeScrollsMenu?.();
        };
        const onKeyDown = (event) => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                this._closeScrollsMenu?.();
                anchor.focus();
            }
        };
        document.body.appendChild(menu);
        paint();
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', place);
        anchor.setAttribute('aria-expanded', 'true');
        this._refreshScrollsMenu = paint;
        this._closeScrollsMenu = () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', place);
            stopFollow?.();
            menu.remove();
            anchor.setAttribute('aria-expanded', 'false');
            this._closeScrollsMenu = null;
            this._refreshScrollsMenu = null;
        };
        menu.querySelector('input')?.focus();
    }

    /**
     * The action type of the skill page the tiles belong to: the first registered tile still on the page
     * that resolved to an action.
     * @returns {string|null}
     */
    _currentActionType() {
        for (const [panel, data] of this.panels) {
            if (data.actionTypeHrid && panel.isConnected) return data.actionTypeHrid;
        }
        return null;
    }

    /**
     * Whether profit/hr is shown on any action tile, gathering or production.
     * The refresh button only appears when there is something for it to update.
     * @returns {boolean} True if either profit/hr display setting is enabled
     */
    _profitPerHourVisible() {
        return (
            config.getSetting('actionPanel_showProfitPerHour_gathering') ||
            config.getSetting('actionPanel_showProfitPerHour_production')
        );
    }

    /**
     * Show or hide the mobile controls row and reflect the state on the toggle
     * button. UI only — callers that mean to persist the change also write
     * `CONTROLS_EXPANDED_KEY` (the toggle's click handler does; the storage
     * read-back in `injectFilterInput` deliberately does not, since applying a
     * value just read from storage is not a new preference to save).
     * @param {boolean} expanded - Whether the row should be visible
     */
    _applyControlsExpanded(expanded) {
        this._controlsExpanded = expanded;
        if (this.controlsWrapper) {
            this.controlsWrapper.style.display = expanded ? 'flex' : 'none';
        }
        if (this.controlsToggle) {
            this.controlsToggle.setAttribute('aria-expanded', String(expanded));
            this.controlsToggle.style.borderColor = expanded ? config.COLOR_ACCENT : 'rgba(255, 255, 255, 0.23)';
            this.controlsToggle.style.color = expanded ? config.COLOR_ACCENT : 'inherit';
        }
    }

    /**
     * Force a fresh marketplace pull and re-render every profit section on the
     * page. User-initiated only — this deliberately bypasses the price cache and
     * adds no automatic polling of its own.
     * @returns {Promise<boolean>} True if the prices were refreshed
     */
    async refreshPrices() {
        // A second click while the first fetch is still running is a no-op. The
        // button is disabled too, but tests and stray programmatic clicks are not.
        if (this._priceRefreshInFlight) return false;
        this._priceRefreshInFlight = true;

        const btn = this.refreshButton;
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Refreshing...';
            btn.style.opacity = '0.6';
            btn.style.cursor = 'default';
        }

        let ok = false;
        try {
            await marketAPI.fetch(true);
            await this._refreshProfitDisplays();
            ok = true;
        } catch (error) {
            console.error('[ActionFilter] Failed to refresh market prices:', error);
        } finally {
            this._priceRefreshInFlight = false;
            // Re-read the reference: the page may have been torn down mid-fetch,
            // in which case clearFilter() already dropped the button.
            const current = this.refreshButton;
            if (current) {
                current.disabled = false;
                current.textContent = ok ? 'Refresh Prices' : 'Refresh Failed';
                current.style.opacity = '1';
                current.style.cursor = 'pointer';
            }
        }

        return ok;
    }

    /**
     * Set up "No matching actions" message container
     * @param {HTMLElement} titleElement - The h1 title element
     */
    setupNoResultsMessage(titleElement) {
        // Walk up the DOM to find the skill panel container
        let container = titleElement.parentElement;
        let depth = 0;
        const maxDepth = 3;

        while (container && depth < maxDepth) {
            // Look for the container that holds action panels
            const actionPanels = container.querySelectorAll('.SkillActionDetail_regularComponent__3oCgr');
            if (actionPanels.length > 0) {
                // Found the container, create message element
                const message = document.createElement('div');
                message.id = 'mwi-action-filter-no-results';
                message.style.display = 'none';
                message.style.textAlign = 'center';
                message.style.padding = '40px 20px';
                message.style.color = 'rgba(255, 255, 255, 0.6)';
                message.style.fontSize = '16px';
                message.textContent = 'No matching actions';

                // Insert after the title
                titleElement.parentElement.insertBefore(message, titleElement.nextSibling);
                this.noResultsMessage = message;
                break;
            }

            container = container.parentElement;
            depth++;
        }
    }

    /**
     * Handle filter input with debouncing
     * @param {string} value - Filter text
     */
    handleFilterInput(value) {
        // Clear existing timeout
        if (this.filterTimeout) {
            this.timerRegistry.cancelTimeout(this.filterTimeout);
        }

        // Schedule filter update after 300ms of inactivity
        this.filterTimeout = this.timerRegistry.scheduleTimeout(() => {
            this.filterValue = value.toLowerCase().trim();
            this.applyFilter();
            this.filterTimeout = null;
        }, 300);
    }

    /**
     * Register a panel for filtering
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {string} actionName - The action/item name
     */
    registerPanel(actionPanel, actionName, actionTypeHrid = null) {
        // The tile class this registers from (SkillAction_skillAction__.../panel-observer.js) is
        // generic and reused outside filterable skill pages (e.g. Combat Zones). If the title bar
        // we attached the filter to has since been removed from the DOM without a new filterable
        // title appearing to replace it (i.e. we navigated to a non-filterable page), the tracked
        // filterValue is stale and must not be applied to whatever tile is registering now.
        if (this.currentTitleElement && !this.currentTitleElement.isConnected) {
            this.clearFilter();
            this.currentTitleElement = null;
        }

        // Store the container for later "no results" check
        const container = actionPanel.parentElement;

        this.panels.set(actionPanel, {
            actionName: actionName.toLowerCase(),
            container: container,
            actionTypeHrid,
        });
        // The skill page is known once a tile has resolved
        if (this._updateScrollsBtn) this._updateScrollsBtn();

        // Apply current filter if one is active
        if (this.filterValue) {
            this.applyFilterToPanel(actionPanel);
            if (actionPanel.dataset.mwiFilterHidden === 'true') {
                actionPanel.style.display = 'none';
            }
        }
    }

    /**
     * Unregister a panel (cleanup when panel removed from DOM)
     * @param {HTMLElement} actionPanel - The action panel element
     */
    unregisterPanel(actionPanel) {
        this.panels.delete(actionPanel);
    }

    /**
     * Apply filter to a specific panel
     * @param {HTMLElement} actionPanel - The action panel element
     */
    applyFilterToPanel(actionPanel) {
        const data = this.panels.get(actionPanel);
        if (!data) return;

        // If no filter, show the panel
        if (!this.filterValue) {
            actionPanel.dataset.mwiFilterHidden = 'false';
            return;
        }

        // Check if action name matches filter
        const matches = data.actionName.includes(this.filterValue);
        actionPanel.dataset.mwiFilterHidden = matches ? 'false' : 'true';
    }

    /**
     * Apply filter to all registered panels
     */
    applyFilter() {
        let totalPanels = 0;
        let visiblePanels = 0;
        const containerMap = new Map(); // Track panels per container

        // Apply filter to each panel
        for (const [actionPanel, data] of this.panels.entries()) {
            // Clean up detached panels
            if (!actionPanel.parentElement) {
                this.panels.delete(actionPanel);
                continue;
            }

            totalPanels++;

            // Track container
            if (!containerMap.has(data.container)) {
                containerMap.set(data.container, { total: 0, visible: 0 });
            }
            const containerStats = containerMap.get(data.container);
            containerStats.total++;

            // Apply filter
            this.applyFilterToPanel(actionPanel);

            // Check if panel should be visible
            const isFilterHidden = actionPanel.dataset.mwiFilterHidden === 'true';

            // A tile hidden for negative profit matches the text but is not on screen
            if (!isFilterHidden && actionPanel.dataset.mwiProfitHidden !== 'true') {
                visiblePanels++;
                containerStats.visible++;
            }

            // Apply display directly — don't rely on other features to read the data attribute
            if (isFilterHidden) {
                actionPanel.style.display = 'none';
            } else if (actionPanel.style.display === 'none' && actionPanel.dataset.mwiProfitHidden !== 'true') {
                actionPanel.style.display = '';
            }
        }

        // Show/hide "No matching actions" message
        if (this.noResultsMessage) {
            if (this.filterValue && visiblePanels === 0 && totalPanels > 0) {
                this.noResultsMessage.style.display = 'block';
            } else {
                this.noResultsMessage.style.display = 'none';
            }
        }
    }

    /**
     * Check if a panel is hidden by the filter
     * @param {HTMLElement} actionPanel - The action panel element
     * @returns {boolean} True if panel is hidden by filter
     */
    isFilterHidden(actionPanel) {
        return actionPanel.dataset.mwiFilterHidden === 'true';
    }

    /**
     * Clear filter and reset state
     */
    clearFilter() {
        // Text still waiting out the debounce belongs to the box being cleared
        if (this.filterTimeout) {
            this.timerRegistry.cancelTimeout(this.filterTimeout);
            this.filterTimeout = null;
        }

        // Clear input value
        if (this.filterInput) {
            this.filterInput.value = '';
        }

        // Reset filter value
        this.filterValue = '';

        // Reset filter attributes on still-attached panels; purge detached ones
        for (const [actionPanel] of this.panels.entries()) {
            if (!actionPanel.parentElement) {
                this.panels.delete(actionPanel);
            } else {
                actionPanel.dataset.mwiFilterHidden = 'false';
            }
        }

        // Hide "No results" message
        if (this.noResultsMessage) {
            this.noResultsMessage.style.display = 'none';
        }

        // Remove injected input
        if (this.filterInput && this.filterInput.parentElement) {
            this.filterInput.remove();
            this.filterInput = null;
        }

        if (this.sortButton && this.sortButton.parentElement) {
            this.sortButton.remove();
            this.sortButton = null;
        }

        if (this.buyPricingSelect && this.buyPricingSelect.parentElement) {
            this.buyPricingSelect.remove();
            this.buyPricingSelect = null;
        }

        if (this.sellPricingSelect && this.sellPricingSelect.parentElement) {
            this.sellPricingSelect.remove();
            this.sellPricingSelect = null;
        }

        if (this.craftButton && this.craftButton.parentElement) {
            this.craftButton.remove();
            this.craftButton = null;
        }

        if (this.optimizerButton && this.optimizerButton.parentElement) {
            this.optimizerButton.remove();
        }
        this.optimizerButton = null;
        this._updateOptimizerBtn = null;

        if (this.refreshButton && this.refreshButton.parentElement) {
            this.refreshButton.remove();
            this.refreshButton = null;
        }

        this._restoreHeaderRow();
        this._headerObserver?.disconnect();
        this._headerObserver = null;
        if (this._onHeaderResize) window.removeEventListener('resize', this._onHeaderResize);
        this._onHeaderResize = null;

        this._closeScrollsMenu?.();
        if (this.scrollsButton && this.scrollsButton.parentElement) {
            this.scrollsButton.remove();
        }
        this.scrollsButton = null;

        if (this.sellTaxButton && this.sellTaxButton.parentElement) {
            this.sellTaxButton.remove();
        }
        this.sellTaxButton = null;

        // Mobile-only wrapper/toggle (see injectFilterInput) — no-op on desktop,
        // where these are never created.
        if (this.controlsWrapper && this.controlsWrapper.parentElement) {
            // Hand the Arbitrage button back to the title bar: it belongs to the
            // other feature and nothing re-injects it when only this row goes.
            for (const buttonClass of TITLE_BAR_BUTTON_CLASSES) {
                const titleBarButton = this.controlsWrapper.querySelector(`.${buttonClass}`);
                if (titleBarButton) this.controlsWrapper.parentElement.appendChild(titleBarButton);
            }
            this.controlsWrapper.remove();
        }
        this.controlsWrapper = null;

        if (this.controlsToggle && this.controlsToggle.parentElement) {
            this.controlsToggle.remove();
        }
        this.controlsToggle = null;
        this._controlsExpanded = false;

        this._updatePricingSelects = null;
        this._updateCraftBtn = null;
        this._updateSellTaxBtn = null;
        this._updateSortBtn = null;
        this._updateScrollsBtn = null;

        if (this.noResultsMessage && this.noResultsMessage.parentElement) {
            this.noResultsMessage.remove();
            this.noResultsMessage = null;
        }
    }

    /**
     * Get the current skill name from the tracked title element
     * @returns {string|null} Skill name (e.g., "Foraging", "Woodcutting", "Cooking") or null
     */
    getCurrentSkillName() {
        if (!this.currentTitleElement) {
            return null;
        }

        // The title element contains multiple children:
        // - Our injected filter input
        // - In mobile mode, the collapsible controls wrapper (also a <div>,
        //   and never the skill name — skipped by id like the input)
        // - A div with the skill name text
        // Find the div that contains the skill name (not ours)
        for (const child of this.currentTitleElement.children) {
            if (child.id === 'mwi-action-filter' || child.id === 'mwi-action-controls') continue;
            if (child.tagName === 'DIV' && child.textContent) {
                return child.textContent.trim();
            }
        }

        // Fallback: try to get text content minus input value
        const text = this.currentTitleElement.textContent.trim();
        if (this.filterInput && this.filterInput.value) {
            return text.replace(this.filterInput.value, '').trim();
        }

        return text || null;
    }

    /**
     * Show the Buy and Sell dropdowns only where their setting asks and pricing is the player's to choose.
     * @returns {void}
     */
    _syncPricingVisibility() {
        const shown = config.getSetting('actionPanel_showPricingMode') && !pricingRowsLocked();
        for (const select of [this.buyPricingSelect, this.sellPricingSelect]) {
            if (select) select.style.display = shown ? '' : 'none';
        }
    }

    /**
     * Queue one {@link _refreshProfitDisplays} for the next microtask, folding
     * in every call made before that microtask runs. A settings import, a reset
     * to defaults, or a character-switch settings load can change several of
     * the keys above in one synchronous pass; without this each key's listener
     * would re-render the same sections again.
     * @returns {Promise<void>} Resolves once the coalesced refresh has run
     */
    _scheduleProfitRefresh() {
        if (!this._pendingProfitRefresh) {
            this._pendingProfitRefresh = Promise.resolve()
                .then(() => this._refreshProfitDisplays())
                .finally(() => {
                    this._pendingProfitRefresh = null;
                });
        }
        return this._pendingProfitRefresh;
    }

    /**
     * Re-render all visible profit sections using the current pricing mode.
     * Called after a pricing dropdown writes the pricing settings.
     */
    async _refreshProfitDisplays() {
        const DROP_TABLE_SELECTOR = 'div.SkillActionDetail_dropTable__3ViVp';

        // Snapshot before any re-rendering removes/replaces sections
        const toRefresh = [];
        document.querySelectorAll('[data-mwi-action-hrid]').forEach((section) => {
            const panel = section.closest('div.SkillActionDetail_regularComponent__3oCgr');
            const actionHrid = section.dataset.mwiActionHrid;
            const actionType = section.dataset.mwiActionType;
            if (panel && actionHrid && actionType) {
                toRefresh.push({ panel, actionHrid, actionType });
            }
        });

        for (const { panel, actionHrid, actionType } of toRefresh) {
            if (!document.body.contains(panel)) continue;
            if (actionType === 'gathering') {
                await displayGatheringProfit(panel, actionHrid, DROP_TABLE_SELECTOR);
            } else if (actionType === 'production') {
                await displayProductionProfit(panel, actionHrid, DROP_TABLE_SELECTOR);
            }
        }
    }

    /**
     * Cleanup function for disabling filter
     */
    cleanup() {
        // Clear timeout
        if (this.filterTimeout) {
            this.timerRegistry.cancelTimeout(this.filterTimeout);
            this.filterTimeout = null;
        }

        this.timerRegistry.clearAll();

        // Unregister observers
        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];

        // A queued coalesced refresh still resolves (it holds no handle to
        // cancel), but nothing here awaits it after cleanup, and a fresh
        // initialize() starts this flag over.
        this._pendingProfitRefresh = null;

        // Clear filter
        this.clearFilter();
        this.panels.clear();

        this.initialized = false;
    }
}

const actionFilter = new ActionFilter();

export default actionFilter;
