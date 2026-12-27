/**
 * Quick Input Buttons Module
 *
 * Adds quick action buttons (10, 100, 1000, Max) to action panels
 * for fast queue input without manual typing.
 *
 * Features:
 * - Preset buttons: 10, 100, 1000
 * - Max button (fills to maximum inventory amount)
 * - Works on all action panels (gathering, production, combat)
 * - Uses React's internal _valueTracker for proper state updates
 * - Auto-detects input fields and injects buttons
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import config from '../../core/config.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { parseEquipmentSpeedBonuses, debugEquipmentSpeedBonuses } from '../../utils/equipment-parser.js';
import { getDrinkConcentration } from '../../utils/tea-parser.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { panelActionContext, pickedPanelContext, watchPanelLoadout } from './panel-loadout-context.js';
import { formatPercentage, timeReadable, formatWithSeparator, formatKMB } from '../../utils/formatters.js';
import { calculateExperienceMultiplier } from '../../utils/experience-parser.js';
import { describeExperienceFactors } from '../../utils/action-experience.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { affordableActions } from '../../utils/material-calculator.js';
import {
    affordableCraftsForMode,
    artisanPerCraftUnits,
    getArtisanMaterialMode,
} from '../../utils/artisan-material-mode.js';
import { readUpgradeSlot, queuedUpgradeLevel } from '../../utils/upgrade-slot.js';
import {
    calculateExpPerHour,
    includeUpgradeCrafts,
    upgradeCraftsNote,
    calculateMultiLevelProgress,
    calculateLevelFromActions,
} from '../../utils/experience-calculator.js';
import { createCollapsibleSection } from '../../utils/ui-components.js';
import { calculateActionsPerHour, calculateEffectiveActionsPerHour } from '../../utils/profit-helpers.js';
import { getActionHridFromName, getActionHridFromFiber } from '../../utils/game-lookups.js';
import { onDetailPanel, resolveDetailPanel } from '../../utils/action-panel-helper.js';
import { MIN_ACTION_TIME_SECONDS } from '../../utils/profit-constants.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { getChosenScrolls } from './tile-scrolls.js';
import { calculateProductionProfit } from './production-profit.js';
import { maxLevel } from '../../utils/game-maximums.js';
import { SCROLL_BUFF_ITEMS, SELECTION_CHANGED_EVENT } from '../../utils/scroll-buff-values.js';
import {
    clearUnlimitedEstimateCache,
    estimateUnlimitedAction,
    formatUnlimitedTimeText,
} from './unlimited-action-estimate.js';

/** The "Do ... times" rows' container; a redraw removes it with the buttons inside, or it stays behind empty */
const QUEUE_ROWS_CLASS = 'mwi-quick-input-rows';

/**
 * Guild shrine action-speed bonus for an action type, as a fraction (0.1 = +10%).
 * The same buff calculateActionStats applies, so the displayed total matches the stats.
 * @param {string} actionType - Action type hrid
 * @returns {number} Summed flat + ratio boost
 */
function getGuildShrineSpeedBonus(actionType) {
    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionType] || [];
    return guildBuffs.reduce(
        (sum, b) => (b.typeHrid === '/buff_types/action_speed' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum),
        0
    );
}

/**
 * Paint the add-mode toggle for the state it is in.
 * @param {HTMLElement} btn - The toggle button
 * @param {boolean} active - Whether add mode is on
 * @returns {void}
 */
function applyToggleStyle(btn, active) {
    if (!btn) return;
    if (active) {
        btn.style.background = 'rgba(215, 183, 255, 0.2)';
        btn.style.color = '#d7b7ff';
        btn.style.borderColor = '#d7b7ff';
    } else {
        btn.style.background = 'transparent';
        btn.style.color = 'rgba(215, 183, 255, 0.5)';
        btn.style.borderColor = 'rgba(215, 183, 255, 0.3)';
    }
}

let _qibSpriteUrl = null;
function scrollSpriteHtml(buffTypeHrid, size = 14) {
    if (_qibSpriteUrl === null) {
        const el = document.querySelector('use[href*="items_sprite"]');
        _qibSpriteUrl = el ? el.getAttribute('href').split('#')[0] : '';
    }
    const itemSuffix = SCROLL_BUFF_ITEMS[buffTypeHrid];
    if (!_qibSpriteUrl || !itemSuffix) return '';
    return (
        `<svg width="${size}" height="${size}" style="vertical-align:middle;margin-right:3px">` +
        `<use href="${_qibSpriteUrl}#${itemSuffix}"></use></svg>`
    );
}

/**
 * Compute wall-clock seconds for a queue, accounting for efficiency gains as levels are gained.
 *
 * Delegates to the same walk the Target Level Calculator uses, rather than re-deriving it.
 * The two used to be separate implementations — one counting whole performed actions per
 * level, this one letting actions run fractional — so "To Level N: … Time" and "Total time"
 * disagreed for the very action count the calculator had just typed into the box.
 *
 * @param {number} queueCount - Number of queued actions
 * @param {Object} levelContext - From _buildLevelContext: { currentLevel, currentXP, modifiedXP, levelExperienceTable }
 * @param {number} baseEfficiency - Current efficiency percentage (e.g., 131.02)
 * @param {number} actionTime - Seconds per time-consuming action
 * @param {number} [levelEfficiencyDeficit=0] - Levels owed before level efficiency starts
 * @returns {number} Total wall-clock seconds
 */
function computeProgressiveQueueTime(queueCount, levelContext, baseEfficiency, actionTime, levelEfficiencyDeficit = 0) {
    return calculateLevelFromActions(
        levelContext.currentLevel,
        levelContext.currentXP,
        queueCount,
        baseEfficiency,
        actionTime,
        levelContext.modifiedXP,
        levelContext.levelExperienceTable,
        levelEfficiencyDeficit
    ).timeElapsed;
}

/**
 * How many queued actions fill a length of time, counting the efficiency gained from levels on the way.
 *
 * The flat rate is the answer when no level is gained; leveling up makes the run faster, so the count
 * only ever grows from there, up to the time the "Total time" line would show for it.
 *
 * @param {number} seconds - Time to fill
 * @param {Object|null} levelContext - As in computeProgressiveQueueTime; null without one
 * @param {number} baseEfficiency - Current efficiency percentage
 * @param {number} actionTime - Seconds per time-consuming action
 * @param {number} levelEfficiencyDeficit - Levels owed before level efficiency starts
 * @param {number} efficiencyMultiplier - Current queue actions per time-consuming action
 * @returns {number} Whole queue actions
 */
function actionsForSeconds(
    seconds,
    levelContext,
    baseEfficiency,
    actionTime,
    levelEfficiencyDeficit,
    efficiencyMultiplier
) {
    const flat = Math.round((seconds / actionTime) * efficiencyMultiplier);
    if (!levelContext || !(flat > 0)) return flat;
    const reached = calculateLevelFromActions(
        levelContext.currentLevel,
        levelContext.currentXP,
        flat,
        baseEfficiency,
        actionTime,
        levelContext.modifiedXP,
        levelContext.levelExperienceTable,
        levelEfficiencyDeficit
    );
    if (reached.finalLevel <= levelContext.currentLevel) return flat;

    const fits = (count) =>
        computeProgressiveQueueTime(count, levelContext, baseEfficiency, actionTime, levelEfficiencyDeficit) <= seconds;
    if (!fits(flat)) return flat;
    let low = flat;
    let high = flat * 2;
    while (fits(high)) {
        low = high;
        high *= 2;
    }
    while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (fits(middle)) low = middle;
        else high = middle;
    }
    return low;
}

/**
 * QuickInputButtons class manages quick input button injection
 */
/**
 * A collapsible section's header text, without its arrow: what identifies it across a rebuild.
 * @param {HTMLElement} section - A `.mwi-collapsible-section`
 * @returns {string} The title
 */
function sectionTitle(section) {
    const header = section.querySelector(':scope > .mwi-section-header');
    return (header?.textContent || '').replace(/^[▶▼]\s*/, '').trim();
}

/**
 * Whether a collapsible section is expanded.
 * @param {HTMLElement} section - A `.mwi-collapsible-section`
 * @returns {boolean} True when its content shows
 */
function isSectionOpen(section) {
    return section.querySelector(':scope > .mwi-section-content')?.style.display === 'block';
}

/**
 * Titles of the expanded collapsible sections in a panel.
 * @param {HTMLElement} panel - The action panel
 * @returns {Set<string>} Open section titles
 */
export function openSectionTitles(panel) {
    const titles = new Set();
    for (const section of panel.querySelectorAll('.mwi-collapsible-section')) {
        if (isSectionOpen(section)) titles.add(sectionTitle(section));
    }
    return titles;
}

/**
 * Expand the sections named in `titles` that a rebuild left closed.
 * @param {HTMLElement} panel - The action panel
 * @param {Set<string>} titles - From `openSectionTitles`
 */
export function reopenSections(panel, titles) {
    if (titles.size === 0) return;
    for (const section of panel.querySelectorAll('.mwi-collapsible-section')) {
        if (!isSectionOpen(section) && titles.has(sectionTitle(section))) {
            section.querySelector(':scope > .mwi-section-header')?.click();
        }
    }
}

class QuickInputButtons {
    constructor() {
        this.isInitialized = false;
        this.addMode = false;
        this.unregisterObserver = null;
        this.presetHours = [0.5, 1, 2, 3, 4, 5, 6, 10, 12, 24];
        this.presetValues = [10, 100, 1000];
        this.cleanupRegistry = createCleanupRegistry();
        this._targetLevelByAction = new Map();
        /**
         * What the Target Level Calculator last wrote into each queue input, so a rebuild of the section
         * can tell a count it filled itself from one the player typed.
         * @type {WeakMap<HTMLInputElement, string>}
         */
        this._autoFilledCount = new WeakMap();
        /**
         * Release functions for what each injection wired onto a game panel, keyed by panel.
         * A panel's entry is released when it is injected again (an action switch on a reused
         * panel) or found detached at the next injection, so the registry holds the panels on
         * screen rather than every panel opened since the feature started.
         * @type {Map<HTMLElement, Function[]>}
         */
        this._panelReleases = new Map();
        /** Live add-mode toggles, so a late-arriving stored value can repaint them */
        this._addToggles = new Set();
        /** Whether the player has toggled add mode themselves this session */
        this._addModeTouched = false;
    }

    /**
     * Initialize the quick input buttons feature
     *
     * The stored add-mode flag is read *after* the observer is wired up rather
     * than before it. Awaiting that one read here was the single most expensive
     * thing in feature startup — a second of wall clock and a tenth of a
     * millisecond of it our own code — and nothing about the buttons needs it:
     * add mode is off by default, the toggle is drawn from `this.addMode`
     * whenever a panel appears, and when the read lands any toggle already on
     * screen is repainted. A player who beat the read to the toggle keeps their
     * click; the stored value does not overwrite a deliberate one.
     * @returns {void}
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        // Start observing for action panels
        this.startObserving();
        this.isInitialized = true;

        this._loadAddMode();
    }

    /**
     * Read the remembered add-mode off the critical path.
     * @returns {Promise<void>} Resolves once the value has been applied
     * @private
     */
    async _loadAddMode() {
        try {
            const stored = await storage.get('quickInput_addMode', 'settings', false);
            // A teardown or a click in the meantime wins over the stored value.
            if (!this.isInitialized || this._addModeTouched) return;
            this.addMode = stored;
            this._paintAddToggles();
        } catch (error) {
            console.error('[Quick Input Buttons] Reading the remembered add mode failed:', error);
        }
    }

    /**
     * Repaint every add-mode toggle currently on screen.
     * @returns {void}
     * @private
     */
    _paintAddToggles() {
        for (const toggle of this._addToggles) {
            if (toggle.isConnected) applyToggleStyle(toggle, this.addMode);
            else this._addToggles.delete(toggle);
        }
    }

    /**
     * Format an hours value into a compact combined label e.g. "1mo2w3d4h30m"
     * @param {number} totalHours
     * @returns {string}
     */
    _formatHoursLabel(totalHours) {
        const months = Math.floor(totalHours / 720);
        let rem = totalHours % 720;
        const weeks = Math.floor(rem / 168);
        rem %= 168;
        const days = Math.floor(rem / 24);
        rem %= 24;
        const hours = Math.floor(rem);
        const mins = Math.round((rem - hours) * 60);

        let result = '';
        if (months) result += `${months}mo`;
        if (weeks) result += `${weeks}w`;
        if (days) result += `${days}d`;
        if (hours) result += `${hours}h`;
        if (mins) result += `${mins}m`;
        return result || '0h';
    }

    /**
     * Parse a comma-separated preset string into a sorted array of positive numbers.
     * Returns defaults if the string is blank or yields no valid values.
     * Capped at 8 entries to avoid UI overflow.
     * @param {string} raw - Comma-separated string from settings
     * @param {number[]} defaults - Fallback values
     * @returns {number[]}
     */
    _parsePresets(raw, defaults) {
        if (!raw || !raw.trim()) return defaults;
        const parsed = raw
            .split(',')
            .map((s) => parseFloat(s.trim()))
            .filter((n) => isFinite(n) && n > 0);
        if (parsed.length === 0) return defaults;
        return [...new Set(parsed)].sort((a, b) => a - b).slice(0, 8);
    }

    /**
     * Create the count preset row (add-mode toggle + count buttons + Max + "times" label)
     * @param {HTMLElement} panel - Action panel element
     * @param {HTMLElement} numberInput - The queue input element
     * @param {Object} gameData - Cached game data
     * @param {Object} actionDetails - Action details object
     * @returns {DocumentFragment} Fragment containing the row elements
     */
    _createCountPresetRow(panel, numberInput, gameData, actionDetails) {
        const fragment = document.createDocumentFragment();

        const addToggle = document.createElement('button');
        addToggle.textContent = '+';
        addToggle.title = 'Toggle add mode: click to accumulate counts instead of setting them';
        addToggle.style.cssText = `
            font-size: 11px;
            font-weight: 700;
            padding: 1px 5px;
            border-radius: 4px;
            border: 1px solid rgba(215, 183, 255, 0.3);
            background: transparent;
            color: rgba(215, 183, 255, 0.5);
            cursor: pointer;
            margin-right: 4px;
            line-height: 1.4;
            transition: background 0.15s, color 0.15s, border-color 0.15s;
        `;
        applyToggleStyle(addToggle, this.addMode);
        this._addToggles.add(addToggle);
        addToggle.addEventListener('click', () => {
            // A deliberate click outranks a stored value still in flight.
            this._addModeTouched = true;
            this.addMode = !this.addMode;
            this._paintAddToggles();
            storage.set('quickInput_addMode', this.addMode, 'settings');
        });
        fragment.appendChild(addToggle);

        fragment.appendChild(document.createTextNode('Do '));

        const activePresetValues = this._parsePresets(
            config.getSettingValue('actionPanel_quickInputs_countPresets', ''),
            [10, 100, 1000]
        );
        activePresetValues.forEach((value) => {
            const button = this.createButton(formatKMB(value), () => {
                const currentInput =
                    panel.querySelector('[class*="maxActionCountInput"] input') ||
                    panel.querySelector('input[type="number"]') ||
                    numberInput;
                if (this.addMode) {
                    const current = parseInt(currentInput.value) || 0;
                    this.setInputValue(currentInput, current + value);
                } else {
                    this.setInputValue(currentInput, value);
                }
            });
            fragment.appendChild(button);
        });

        const maxButton = this.createButton('Max', () => {
            const currentInput =
                panel.querySelector('[class*="maxActionCountInput"] input') ||
                panel.querySelector('input[type="number"]') ||
                numberInput;
            const nameEl = panel.querySelector('[class*="SkillActionDetail_name"]');
            const currentName = nameEl?.textContent?.trim();
            const currentDetails =
                currentName && currentName !== actionDetails.name
                    ? this.getActionDetailsByName(currentName, gameData, panel) || actionDetails
                    : actionDetails;
            const maxValue = this.calculateMaxValue(panel, currentDetails, gameData);
            if (maxValue === '∞' || maxValue > 0) {
                this.setInputValue(currentInput, maxValue);
            }
        });
        fragment.appendChild(maxButton);

        fragment.appendChild(document.createTextNode(' times'));

        return fragment;
    }

    /**
     * Start observing for action panels using centralized observer
     */
    startObserving() {
        // Subscribe to the shared action-panel dispatcher
        this.unregisterObserver = onDetailPanel((context) => {
            this.injectButtons(context.panel, context);
        });

        this.cleanupRegistry.registerCleanup(() => {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
        });

        // The speed and XP figures are drawn once per panel from the scroll selection, so a
        // changed selection (the action panel's scroll chips, the Loadouts popup) redraws them
        const onSelectionChanged = () => this._onScrollSelectionChanged();
        document.addEventListener(SELECTION_CHANGED_EVENT, onSelectionChanged);
        this.cleanupRegistry.registerCleanup(() => {
            document.removeEventListener(SELECTION_CHANGED_EVENT, onSelectionChanged);
        });

        // Check for existing action panels that may already be open
        const existingPanels = document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]');
        existingPanels.forEach((panel) => {
            this.injectButtons(panel);
        });
    }

    /**
     * Draw the open panels' figures again after the scroll selection changed. The profit
     * section belongs to the profit display, which redraws itself, so it is set aside while
     * this feature's own sections are rebuilt and put back after them.
     * @private
     */
    _onScrollSelectionChanged() {
        // A scroll buff changes the action time, and the memoized Repeat ∞ estimate was
        // computed without it; drop it so the rebuilt panel measures the new selection.
        clearUnlimitedEstimateCache();
        for (const panel of [...this._panelReleases.keys()]) {
            if (panel.isConnected) this._redrawPanel(panel);
        }
    }

    /**
     * Draw one panel's sections again, keeping the ones the player had open and the profit section.
     * @param {HTMLElement} panel
     * @private
     */
    _redrawPanel(panel) {
        const profitSections = [...panel.querySelectorAll('[data-mwi-profit-display]')];
        profitSections.forEach((section) => section.remove());
        // The rebuilt sections start closed; the ones the player had open open again
        const openTitles = openSectionTitles(panel);
        delete panel.dataset.mwiInjectedAction;
        this.injectButtons(panel);
        reopenSections(panel, openTitles);
        if (profitSections.length === 0) return;
        const sections = panel.querySelectorAll('.mwi-collapsible-section');
        const anchor = sections[sections.length - 1];
        for (const section of profitSections) {
            if (anchor) anchor.insertAdjacentElement('afterend', section);
            else panel.appendChild(section);
        }
    }

    /**
     * Remember a release function for something wired onto `panel`.
     * @param {HTMLElement} panel
     * @param {Function} release - An unregister function from the cleanup registry
     * @private
     */
    _trackPanelRelease(panel, release) {
        let releases = this._panelReleases.get(panel);
        if (!releases) {
            releases = [];
            this._panelReleases.set(panel, releases);
        }
        releases.push(release);
    }

    /**
     * Release everything a previous injection wired onto `panel`.
     * @param {HTMLElement} panel
     * @private
     */
    _releasePanel(panel) {
        const releases = this._panelReleases.get(panel);
        if (!releases) return;
        this._panelReleases.delete(panel);
        for (const release of releases) release();
    }

    /**
     * Release the wiring of panels the game has since removed from the page. Their
     * listeners and observers close over the detached panel, so leaving them registered
     * pinned a copy of the old panel per opening until the feature was disabled.
     * @private
     */
    _releaseDetachedPanels() {
        for (const panel of [...this._panelReleases.keys()]) {
            if (!panel.isConnected) this._releasePanel(panel);
        }
    }

    /**
     * Inject quick input buttons into action panel
     * @param {HTMLElement} panel - Action panel element
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} [context] - The panel's
     *   resolved action, when the dispatcher supplies it; resolved here otherwise
     */
    injectButtons(panel, context = resolveDetailPanel(panel)) {
        this._releaseDetachedPanels();

        let actionDetails = null;
        // While the panel is being drawn the figures just read are the current ones (and the scroll
        // simulation is armed); afterwards every press reads them again, see currentRates below
        let building = true;
        try {
            // Check if already injected for this same action
            const actionNameElement = context.nameElement;
            const currentActionName = context.actionName;
            const previousActionName = panel.dataset.mwiInjectedAction || '';

            if (panel.querySelector('.mwi-collapsible-section') || panel.querySelector('.mwi-quick-input-btn')) {
                if (currentActionName && currentActionName === previousActionName) {
                    return;
                }
                // Action changed (React reused the panel) — remove old injections
                panel.querySelectorAll('.mwi-collapsible-section').forEach((el) => el.remove());
                panel.querySelectorAll('.mwi-quick-input-btn').forEach((el) => el.remove());
                panel.querySelectorAll(`.${QUEUE_ROWS_CLASS}`).forEach((el) => el.remove());
            }

            // From here this is a fresh injection for this panel: let go of whatever the
            // previous one wired (its closures belong to the old action).
            this._releasePanel(panel);

            // Find the queue input field - prioritize maxActionCountInput container
            // to avoid matching other number inputs (e.g., crafting plan gold/hr input)
            let numberInput = null;
            const maxInputContainer = panel.querySelector('[class*="maxActionCountInput"]');
            if (maxInputContainer) {
                numberInput = maxInputContainer.querySelector('input');
            }
            if (!numberInput) {
                numberInput = panel.querySelector('input[type="number"]');
            }
            if (!numberInput) {
                // This is a panel type that doesn't have queue inputs (Enhancing, Alchemy, etc.)
                // Skip silently - not an error, just not applicable
                return;
            }

            // Cache game data once for all method calls
            const gameData = dataManager.getInitClientData();
            if (!gameData) {
                console.warn('[Quick Input Buttons] No game data available');
                return;
            }

            // Get action details for time-based calculations
            if (!actionNameElement) {
                console.warn('[Quick Input Buttons] No action name element found');
                return;
            }

            const actionName = currentActionName;
            // Include hrid in the details object for task detection
            actionDetails = context.actionDetails ? { ...context.actionDetails, hrid: context.actionHrid } : null;
            if (!actionDetails) {
                console.warn('[Quick Input Buttons] No action details found for:', actionName);
                return;
            }

            // Stamp panel so we can detect when React swaps the action content
            panel.dataset.mwiInjectedAction = actionName;

            // Check if this action has normal XP gain (skip speed section for combat)
            const experienceGain = actionDetails.experienceGain;
            const hasNormalXP = experienceGain && experienceGain.skillHrid && experienceGain.value > 0;

            // Arm scroll simulation for this action type
            dataManager.setScrollSimulation(actionDetails.type, getChosenScrolls(actionDetails.type));

            // Calculate action duration and efficiency
            // One atomic equipment+drinks context for the whole panel, so speed, efficiency and the
            // displayed breakdown never mix worn gear with saved-loadout drinks (or vice versa).
            // The loadout picked in the game's Loadout picker decides which gear these figures are for
            const actionContext = panelActionContext(panel, actionDetails.type);
            const { actionTime, totalEfficiency, efficiencyBreakdown } = this.calculateActionMetrics(
                actionDetails,
                gameData,
                actionContext
            );
            const efficiencyMultiplier = 1 + totalEfficiency / 100;
            // Level efficiency is clamped at zero, so while the effective level is still below
            // the effective requirement (Action Level teas raise it; the panel is also readable
            // for actions above the player's level) the first levels of a grind buy no efficiency.
            const levelEfficiencyDeficit = Math.max(
                0,
                (efficiencyBreakdown?.effectiveRequirement ?? 0) - (efficiencyBreakdown?.effectiveLevel ?? 0)
            );
            let levelContext = null;

            // The panel is drawn once per action and stays open while levels are gained, teas run
            // out and buffs end, so what a press writes into the queue box is worked out then
            const currentRates = () =>
                building
                    ? { actionTime, totalEfficiency, efficiencyMultiplier, levelEfficiencyDeficit, levelContext }
                    : this._readRates(actionDetails, gameData, panel);

            // Find the container to insert after (same as original MWI Tools)
            const inputContainer = numberInput.parentNode.parentNode.parentNode;
            if (!inputContainer) {
                return;
            }

            // Get equipment details for display
            const equipment = actionContext.equipment;
            const itemDetailMap = gameData.itemDetailMap || {};

            // Calculate speed breakdown
            const baseTime = actionDetails.baseTimeCost / 1e9;
            const equipmentSpeedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap);
            const personalSpeedBonus = dataManager.getPersonalBuffFlatBoost(
                actionDetails.type,
                '/buff_types/action_speed'
            );
            const guildSpeedBonus = getGuildShrineSpeedBonus(actionDetails.type);
            const speedBonus = equipmentSpeedBonus + personalSpeedBonus + guildSpeedBonus;

            let speedSection = null;

            if (hasNormalXP) {
                levelContext = this._buildLevelContext(actionDetails, gameData, actionContext);

                const speedContent = document.createElement('div');
                speedContent.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.9em;
                line-height: 1.6;
            `;

                const speedLines = [];

                // Check if task speed applies (need to calculate before display)
                const isTaskAction = actionDetails.hrid && dataManager.isTaskAction(actionDetails.hrid);
                const taskSpeedBonus = isTaskAction ? dataManager.getTaskSpeedBonus() : 0;

                // Calculate intermediate time (after equipment speed, before task speed)
                const timeAfterEquipment = baseTime / (1 + speedBonus);
                const displayTimeAfterEquipment = Math.max(MIN_ACTION_TIME_SECONDS, timeAfterEquipment);
                const equipmentClampSuffix =
                    timeAfterEquipment < MIN_ACTION_TIME_SECONDS ? ` (${timeAfterEquipment.toFixed(2)}s)` : '';

                speedLines.push(
                    `Base: ${baseTime.toFixed(2)}s → ${displayTimeAfterEquipment.toFixed(2)}s${equipmentClampSuffix}`
                );
                if (speedBonus > 0) {
                    speedLines.push(
                        `Speed: +${formatPercentage(speedBonus, 1)} | ${calculateActionsPerHour(timeAfterEquipment).toFixed(0)}/hr`
                    );
                } else {
                    speedLines.push(`${calculateActionsPerHour(timeAfterEquipment).toFixed(0)}/hr`);
                }

                // Add speed breakdown
                const speedBreakdown = this.calculateSpeedBreakdown(
                    actionDetails,
                    equipment,
                    itemDetailMap,
                    actionContext.drinks
                );
                if (speedBreakdown.total > 0) {
                    // Equipment and tools (combined from debugEquipmentSpeedBonuses)
                    for (const item of speedBreakdown.equipmentAndTools) {
                        const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
                        const detailText =
                            item.enhancementBonus > 0
                                ? ` (${formatPercentage(item.baseBonus, 1)} + ${formatPercentage(item.enhancementBonus * item.enhancementLevel, 1)})`
                                : '';
                        speedLines.push(
                            `  - ${item.itemName}${enhText}: +${formatPercentage(item.scaledBonus, 1)}${detailText}`
                        );
                    }

                    // Consumables
                    for (const item of speedBreakdown.consumables) {
                        const detailText =
                            item.drinkConcentration > 0
                                ? ` (${item.baseSpeed.toFixed(2)}% × ${(1 + item.drinkConcentration / 100).toFixed(2)})`
                                : '';
                        speedLines.push(`  - ${item.name}: +${item.speed.toFixed(2)}%${detailText}`);
                    }

                    // Personal buff (Scroll of Action Speed)
                    if (personalSpeedBonus > 0) {
                        const simSprite = dataManager.isBuffBeingSimulated(
                            actionDetails.type,
                            '/buff_types/action_speed'
                        )
                            ? scrollSpriteHtml('/buff_types/action_speed')
                            : '';
                        speedLines.push(
                            `  - ${simSprite}Scroll of Action Speed: +${formatPercentage(personalSpeedBonus, 1)}`
                        );
                    }
                    if (speedBreakdown.guild > 0) {
                        speedLines.push(`  - Guild Shrine: +${speedBreakdown.guild.toFixed(1)}%`);
                    }
                }

                // Task Speed section (multiplicative, separate from equipment speed)
                if (isTaskAction && taskSpeedBonus > 0) {
                    speedLines.push(''); // Empty line separator
                    speedLines.push(
                        `<span style="font-weight: 500;">Task Speed (multiplicative): +${taskSpeedBonus.toFixed(2)}%</span>`
                    );
                    speedLines.push(
                        `${displayTimeAfterEquipment.toFixed(2)}s${equipmentClampSuffix} → ${actionTime.toFixed(2)}s | ${calculateActionsPerHour(actionTime).toFixed(0)}/hr`
                    );

                    // Find equipped task badge for details
                    const trinketSlot = equipment.get('/item_locations/trinket');
                    if (trinketSlot && trinketSlot.itemHrid) {
                        const itemDetails = itemDetailMap[trinketSlot.itemHrid];
                        if (itemDetails) {
                            const enhText = trinketSlot.enhancementLevel > 0 ? ` +${trinketSlot.enhancementLevel}` : '';

                            // Calculate breakdown
                            const { base: baseTaskSpeed, enhancement: enhancementTotal } =
                                dataManager.getTaskSpeedParts(itemDetails, trinketSlot.enhancementLevel || 0);

                            const detailText =
                                enhancementTotal > 0
                                    ? ` (${(baseTaskSpeed * 100).toFixed(2)}% + ${(enhancementTotal * 100).toFixed(2)}%)`
                                    : '';

                            speedLines.push(
                                `  - ${itemDetails.name}${enhText}: +${taskSpeedBonus.toFixed(2)}%${detailText}`
                            );
                        }
                    }
                }

                // Add Efficiency breakdown
                speedLines.push(''); // Empty line
                speedLines.push(
                    `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">Efficiency: +${totalEfficiency.toFixed(2)}% → Output: ×${efficiencyMultiplier.toFixed(2)} (${Math.round(calculateActionsPerHour(actionTime) * efficiencyMultiplier)}/hr)</span>`
                );

                // Detailed efficiency breakdown
                if (
                    efficiencyBreakdown.levelEfficiency > 0 ||
                    (efficiencyBreakdown.actionLevelBreakdown && efficiencyBreakdown.actionLevelBreakdown.length > 0)
                ) {
                    // Calculate raw level delta (before any Action Level bonuses)
                    const rawLevelDelta = efficiencyBreakdown.skillLevel - efficiencyBreakdown.baseRequirement;

                    // Show final level efficiency
                    speedLines.push(`  - Level: +${efficiencyBreakdown.levelEfficiency.toFixed(2)}%`);

                    // Show raw level delta (what you'd get without Action Level bonuses)
                    speedLines.push(
                        `    - Raw level delta: +${rawLevelDelta.toFixed(2)}% (${efficiencyBreakdown.skillLevel} - ${efficiencyBreakdown.baseRequirement} base requirement)`
                    );

                    // Show Action Level bonus teas that reduce level efficiency
                    if (
                        efficiencyBreakdown.actionLevelBreakdown &&
                        efficiencyBreakdown.actionLevelBreakdown.length > 0
                    ) {
                        for (const tea of efficiencyBreakdown.actionLevelBreakdown) {
                            // Calculate impact: base tea effect reduces efficiency
                            const baseTeaImpact = -tea.baseActionLevel;
                            speedLines.push(
                                `    - ${tea.name} impact: ${baseTeaImpact.toFixed(2)}% (raises requirement)`
                            );

                            // Show DC contribution as additional reduction if > 0
                            if (tea.dcContribution > 0) {
                                const dcImpact = -tea.dcContribution;
                                speedLines.push(`      - Drink Concentration: ${dcImpact.toFixed(2)}%`);
                            }
                        }
                    }
                }
                if (efficiencyBreakdown.houseEfficiency > 0) {
                    // Get house room name
                    const houseRoomName = this.getHouseRoomName(actionDetails.type);
                    speedLines.push(
                        `  - House: +${efficiencyBreakdown.houseEfficiency.toFixed(2)}% (${houseRoomName})`
                    );
                }
                if (efficiencyBreakdown.equipmentEfficiency > 0) {
                    speedLines.push(`  - Equipment: +${efficiencyBreakdown.equipmentEfficiency.toFixed(2)}%`);
                }
                if (efficiencyBreakdown.achievementEfficiency > 0) {
                    speedLines.push(`  - Achievement: +${efficiencyBreakdown.achievementEfficiency.toFixed(2)}%`);
                }
                // Break out individual teas - show BASE efficiency on main line, DC as sub-line
                if (efficiencyBreakdown.teaBreakdown && efficiencyBreakdown.teaBreakdown.length > 0) {
                    for (const tea of efficiencyBreakdown.teaBreakdown) {
                        // Show BASE efficiency (without DC scaling) on main line
                        speedLines.push(`  - ${tea.name}: +${tea.baseEfficiency.toFixed(2)}%`);
                        // Show DC contribution as sub-line if > 0
                        if (tea.dcContribution > 0) {
                            speedLines.push(`    - Drink Concentration: +${tea.dcContribution.toFixed(2)}%`);
                        }
                    }
                }
                if (efficiencyBreakdown.communityEfficiency > 0) {
                    const communityBuffLevel = dataManager.getCommunityBuffLevel(
                        '/community_buff_types/production_efficiency'
                    );
                    speedLines.push(
                        `  - Community: +${efficiencyBreakdown.communityEfficiency.toFixed(2)}% (Production Efficiency T${communityBuffLevel})`
                    );
                }
                if (efficiencyBreakdown.personalEfficiency > 0) {
                    const simSprite = dataManager.isBuffBeingSimulated(actionDetails.type, '/buff_types/efficiency')
                        ? scrollSpriteHtml('/buff_types/efficiency')
                        : '';
                    speedLines.push(`  - ${simSprite}Scroll: +${efficiencyBreakdown.personalEfficiency.toFixed(2)}%`);
                }
                if (efficiencyBreakdown.guildEfficiency > 0) {
                    speedLines.push(`  - Guild Shrine: +${efficiencyBreakdown.guildEfficiency.toFixed(2)}%`);
                }

                // Total time (dynamic)
                const totalTimeLine = document.createElement('div');
                totalTimeLine.style.cssText = `
                color: var(--text-color-main, ${config.COLOR_INFO});
                font-weight: 500;
                margin-top: 4px;
            `;

                const computeTotalSeconds = (queueCount) => {
                    const rates = currentRates();
                    return rates.levelContext
                        ? computeProgressiveQueueTime(
                              queueCount,
                              rates.levelContext,
                              rates.totalEfficiency,
                              rates.actionTime,
                              rates.levelEfficiencyDeficit
                          )
                        : Math.ceil(queueCount / rates.efficiencyMultiplier) * rates.actionTime;
                };

                // An unlimited Repeat is bounded by what the player is holding, and the queue
                // row for this very action already says so. Ask the same calculator rather than
                // printing ∞ at someone who can see the finite answer one click later.
                const unlimitedTimeText = () =>
                    actionDetails.hrid
                        ? formatUnlimitedTimeText(
                              estimateUnlimitedAction({
                                  actionHrid: actionDetails.hrid,
                                  actionContext: panelActionContext(panel, actionDetails.type),
                                  loadoutId: pickedPanelContext(panel, actionDetails.type)?.loadoutId,
                              })
                          )
                        : null;

                const updateTotalTime = () => {
                    const inputValue = numberInput.value;

                    if (inputValue === '∞') {
                        const bounded = unlimitedTimeText();
                        totalTimeLine.textContent = bounded ? `Total time: ${bounded}` : 'Total time: ∞';
                        return;
                    }

                    const queueCount = parseInt(inputValue) || 0;
                    if (queueCount > 0) {
                        const totalSeconds = computeTotalSeconds(queueCount);
                        totalTimeLine.textContent = `Total time: ${timeReadable(totalSeconds)}`;
                    } else {
                        totalTimeLine.textContent = 'Total time: 0s';
                    }
                };

                speedLines.push(''); // Empty line before total time
                speedContent.innerHTML = speedLines.join('<br>');
                speedContent.appendChild(totalTimeLine);

                // Initial update
                updateTotalTime();

                // Create initial summary for Action Speed & Time
                const actionsPerHourWithEfficiency = Math.round(
                    calculateEffectiveActionsPerHour(calculateActionsPerHour(actionTime), efficiencyMultiplier)
                );
                const initialSummary = `${actionsPerHourWithEfficiency}/hr | Total time: 0s`;

                speedSection = createCollapsibleSection(
                    '⏱',
                    'Action Speed & Time',
                    initialSummary,
                    speedContent,
                    false // Collapsed by default
                );

                // Get the summary div to update it dynamically
                const speedSummaryDiv = speedSection.querySelector('.mwi-section-header + div');

                // Enhanced updateTotalTime to also update the summary
                const enhancedUpdateTotalTime = () => {
                    updateTotalTime();

                    // Update summary when collapsed
                    if (speedSummaryDiv) {
                        // The rate beside the total comes from the same figures as the total
                        const rates = currentRates();
                        const perHour = Math.round(
                            calculateEffectiveActionsPerHour(
                                calculateActionsPerHour(rates.actionTime),
                                rates.efficiencyMultiplier
                            )
                        );
                        const inputValue = numberInput.value;
                        if (inputValue === '∞') {
                            const bounded = unlimitedTimeText();
                            speedSummaryDiv.textContent = `${perHour}/hr | Total time: ${bounded || '∞'}`;
                        } else {
                            const queueCount = parseInt(inputValue) || 0;
                            if (queueCount > 0) {
                                const totalSeconds = computeTotalSeconds(queueCount);
                                speedSummaryDiv.textContent = `${perHour}/hr | Total time: ${timeReadable(totalSeconds)}`;
                            } else {
                                speedSummaryDiv.textContent = `${perHour}/hr | Total time: 0s`;
                            }
                        }
                    }
                };

                // Watch for input changes. Everything here closes over this panel, so it is
                // tracked per panel and released when the panel is re-injected or goes away.
                const track = (release) => this._trackPanelRelease(panel, release);
                track(
                    this.cleanupRegistry.registerCleanup(
                        createMutationWatcher(numberInput, () => enhancedUpdateTotalTime(), {
                            attributes: true,
                            attributeFilter: ['value'],
                        })
                    )
                );

                // One pending refresh per panel: a click reschedules it rather than registering
                // a new timeout per click for the rest of the session.
                let clickTimeout = null;
                const updateOnClick = () => {
                    clearTimeout(clickTimeout);
                    clickTimeout = setTimeout(() => {
                        clickTimeout = null;
                        enhancedUpdateTotalTime();
                    }, 50);
                };
                track(this.cleanupRegistry.registerCleanup(() => clearTimeout(clickTimeout)));
                track(this.cleanupRegistry.registerListener(numberInput, 'input', enhancedUpdateTotalTime));
                track(this.cleanupRegistry.registerListener(numberInput, 'change', enhancedUpdateTotalTime));
                track(this.cleanupRegistry.registerListener(panel, 'click', updateOnClick));

                // Initial update with enhanced version
                enhancedUpdateTotalTime();
            } // End hasNormalXP check - speedSection only created for non-combat

            const levelProgressSection = this.createLevelProgressSection(
                actionDetails,
                actionTime,
                gameData,
                numberInput,
                totalEfficiency,
                levelContext,
                levelEfficiencyDeficit,
                panel,
                currentRates
            );

            // The button rows are their own setting ('actionPanel_totalTime_quickInputs') —
            // the registry now also starts this module for Speed/Time or Level Progress
            // alone, so building this section must not assume the buttons are wanted.
            const showQuickInputs = config.getSetting('actionPanel_totalTime_quickInputs');
            let queueContent = null;

            if (showQuickInputs && hasNormalXP) {
                queueContent = document.createElement('div');
                queueContent.style.cssText = `
                    color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                    font-size: 0.9em;
                    margin-top: 8px;
                    margin-bottom: 8px;
                `;

                // FIRST ROW: Time-based buttons (hours)
                queueContent.appendChild(document.createTextNode('Do '));

                const activePresetHours = this._parsePresets(
                    config.getSettingValue('actionPanel_quickInputs_hourPresets', ''),
                    [0.5, 1, 2, 3, 4, 5, 6, 10, 12, 24]
                );
                activePresetHours.forEach((hours) => {
                    const button = this.createButton(this._formatHoursLabel(hours), () => {
                        // How many actions fit in X hours?
                        // With efficiency, queued actions complete more quickly
                        // Time (seconds) = hours × 3600
                        // Time-consuming actions = Time / actionTime
                        // Queue count (actions) = Time-consuming actions × efficiencyMultiplier
                        // Round to whole number (input doesn't accept decimals); levels gained on the way add to it
                        const totalSeconds = hours * 60 * 60;
                        const rates = currentRates();
                        const actionCount = actionsForSeconds(
                            totalSeconds,
                            rates.levelContext,
                            rates.totalEfficiency,
                            rates.actionTime,
                            rates.levelEfficiencyDeficit,
                            rates.efficiencyMultiplier
                        );
                        this.setInputValue(numberInput, actionCount);
                    });
                    queueContent.appendChild(button);
                });

                queueContent.appendChild(document.createTextNode(' '));
                queueContent.appendChild(document.createElement('div')); // Line break

                // SECOND ROW: Count-based buttons (times)
                queueContent.appendChild(this._createCountPresetRow(panel, numberInput, gameData, actionDetails));
            } else if (showQuickInputs) {
                // Combat: count presets only (no hour-based buttons)
                queueContent = document.createElement('div');
                queueContent.style.cssText = `
                    color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                    font-size: 0.9em;
                    margin-top: 8px;
                    margin-bottom: 8px;
                `;
                queueContent.appendChild(this._createCountPresetRow(panel, numberInput, gameData, actionDetails));
            }

            // Insert sections into DOM
            const hideSpeedTime = !config.getSetting('actionPanel_showSpeedTime');
            const hideLevelProgress = !config.getSetting('actionPanel_showLevelProgress');

            let lastInserted = inputContainer;

            if (queueContent) {
                queueContent.classList.add(QUEUE_ROWS_CLASS);
                inputContainer.insertAdjacentElement('afterend', queueContent);
                lastInserted = queueContent;
            }

            if (speedSection && !hideSpeedTime) {
                lastInserted.insertAdjacentElement('afterend', speedSection);
                lastInserted = speedSection;
            }

            if (levelProgressSection && !hideLevelProgress) {
                lastInserted.insertAdjacentElement('afterend', levelProgressSection);
            }

            // Merge top and bottom into a single scrolling unit.
            // The game splits the panel into a scrollable top (SkillActionDetail_content)
            // and a fixed bottom (SkillActionDetail_actionContainer). We unify them by:
            // 1. Removing the top section's independent scroll
            // 2. Removing our previous bottom-only scroll constraint
            // 3. Constraining the parent (regularComponent) as the single scroll container
            const actionContainer = inputContainer.parentElement;
            const regularComponent = actionContainer?.closest('[class*="SkillActionDetail_regularComponent"]');
            if (actionContainer && regularComponent) {
                const contentEl = regularComponent.querySelector('[class*="SkillActionDetail_content"]');
                if (contentEl) {
                    contentEl.style.overflow = 'visible';
                }
                actionContainer.style.maxHeight = '';
                actionContainer.style.overflowY = '';
                const maxH = Math.max(300, Math.floor(window.innerHeight * 0.96 - 20));
                regularComponent.style.maxHeight = maxH + 'px';
                regularComponent.style.overflowY = 'auto';
            }

            this._trackPanelRelease(
                panel,
                this.cleanupRegistry.registerCleanup(watchPanelLoadout(panel, () => this._redrawPanel(panel)))
            );
        } catch (error) {
            console.error('[Toolasha] Error injecting quick input buttons:', error);
        } finally {
            building = false;
            // Clear scroll simulation regardless of success/failure
            if (actionDetails?.type) dataManager.clearScrollSimulation(actionDetails.type);
        }
    }

    /**
     * The action's speed, efficiency and level position as they are now, with the chosen scrolls.
     * @param {Object} actionDetails - Action details, with its hrid
     * @param {Object} gameData - Cached game data
     * @returns {{actionTime: number, totalEfficiency: number, efficiencyMultiplier: number,
     *   levelEfficiencyDeficit: number, levelContext: Object|null}}
     * @private
     */
    _readRates(actionDetails, gameData, panel = null) {
        // A profit section awaiting its figures may hold a simulation of its own; it goes back after
        const armed = dataManager.scrollSimulationByActionType?.[actionDetails.type];
        dataManager.setScrollSimulation(actionDetails.type, getChosenScrolls(actionDetails.type));
        try {
            const context = panelActionContext(panel, actionDetails.type);
            const { actionTime, totalEfficiency, efficiencyBreakdown } = this.calculateActionMetrics(
                actionDetails,
                gameData,
                context
            );
            return {
                actionTime,
                totalEfficiency,
                efficiencyMultiplier: 1 + totalEfficiency / 100,
                levelEfficiencyDeficit: Math.max(
                    0,
                    (efficiencyBreakdown?.effectiveRequirement ?? 0) - (efficiencyBreakdown?.effectiveLevel ?? 0)
                ),
                levelContext: this._buildLevelContext(actionDetails, gameData, context),
            };
        } finally {
            if (armed) dataManager.setScrollSimulation(actionDetails.type, armed);
            else dataManager.clearScrollSimulation(actionDetails.type);
        }
    }

    /**
     * Disable quick input buttons and cleanup observers/listeners
     */
    disable() {
        try {
            this.cleanupRegistry.cleanupAll();
            this._panelReleases.clear();
            this._addToggles.clear();
            document.querySelectorAll('.mwi-collapsible-section').forEach((section) => section.remove());
            document.querySelectorAll('.mwi-quick-input-btn').forEach((button) => button.remove());
            document.querySelectorAll(`.${QUEUE_ROWS_CLASS}`).forEach((rows) => rows.remove());
            document.querySelectorAll('[class*="SkillActionDetail_regularComponent"]').forEach((el) => {
                el.style.maxHeight = '';
                el.style.overflowY = '';
                const content = el.querySelector('[class*="SkillActionDetail_content"]');
                if (content) content.style.overflow = '';
            });
            this.isInitialized = false;
        } catch (error) {
            console.error('[Quick Input Buttons] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Get action details by name
     * @param {string} actionName - Display name of the action
     * @param {Object} gameData - Cached game data from dataManager
     * @param {HTMLElement} [panel] - Detail modal, whose props name the action in any game language
     * @returns {Object|null} Action details or null if not found
     */
    getActionDetailsByName(actionName, gameData, panel = null) {
        // Name first: the fiber lookup walks the whole React tree, and resolves a translated name
        const hrid = getActionHridFromName(actionName) || (panel && getActionHridFromFiber(panel));
        if (!hrid) {
            return null;
        }

        const details = gameData?.actionDetailMap?.[hrid];
        if (!details) {
            return null;
        }

        // Include hrid in returned object for task detection
        return { ...details, hrid };
    }

    /**
     * Calculate action time and efficiency for current character state
     * Uses shared calculator with community buffs and detailed breakdown
     * @param {Object} actionDetails - Action details from game data
     * @param {Object} gameData - Cached game data from dataManager
     * @param {{equipment: Map, drinks: Array}} [actionContext] - Atomic equipment+drinks context;
     *   resolved from the action type when omitted
     * @returns {Object} {actionTime, totalEfficiency, efficiencyBreakdown}
     */
    calculateActionMetrics(actionDetails, gameData, actionContext = resolveActionContext(actionDetails.type)) {
        const equipment = actionContext.equipment;
        const skills = dataManager.getSkills();
        const itemDetailMap = gameData?.itemDetailMap || {};

        // Use shared calculator with community buffs and breakdown
        const stats = calculateActionStats(actionDetails, {
            skills,
            equipment,
            actionContext,
            itemDetailMap,
            actionHrid: actionDetails.hrid, // Pass action HRID for task detection
            includeCommunityBuff: true,
            includeBreakdown: true,
        });

        if (!stats) {
            // Fallback values
            return {
                actionTime: 1,
                totalEfficiency: 0,
                efficiencyBreakdown: {
                    levelEfficiency: 0,
                    houseEfficiency: 0,
                    equipmentEfficiency: 0,
                    teaEfficiency: 0,
                    teaBreakdown: [],
                    communityEfficiency: 0,
                    achievementEfficiency: 0,
                    skillLevel: 1,
                    baseRequirement: 1,
                    actionLevelBonus: 0,
                    actionLevelBreakdown: [],
                    effectiveRequirement: 1,
                },
            };
        }

        return stats;
    }

    /**
     * Get house room name for an action type
     * @param {string} actionType - Action type HRID
     * @returns {string} House room name with level
     */
    getHouseRoomName(actionType) {
        const houseRooms = dataManager.getHouseRooms();
        const roomMapping = {
            '/action_types/cheesesmithing': '/house_rooms/forge',
            '/action_types/cooking': '/house_rooms/kitchen',
            '/action_types/crafting': '/house_rooms/workshop',
            '/action_types/foraging': '/house_rooms/garden',
            '/action_types/milking': '/house_rooms/dairy_barn',
            '/action_types/tailoring': '/house_rooms/sewing_parlor',
            '/action_types/woodcutting': '/house_rooms/log_shed',
            '/action_types/brewing': '/house_rooms/brewery',
        };

        const roomHrid = roomMapping[actionType];
        if (!roomHrid) return 'Unknown Room';

        const room = houseRooms.get(roomHrid);
        const roomName = roomHrid
            .split('/')
            .pop()
            .split('_')
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' ');
        const level = room?.level || 0;

        return `${roomName} level ${level}`;
    }

    /**
     * Calculate speed breakdown from all sources
     * @param {Object} actionData - Action data
     * @param {Map} equipment - Equipment map
     * @param {Object} itemDetailMap - Item detail map from game data
     * @param {Array} [drinks] - Active drinks; current drink slots when omitted
     * @returns {Object} Speed breakdown by source
     */
    calculateSpeedBreakdown(actionData, equipment, itemDetailMap, drinks) {
        const breakdown = {
            equipmentAndTools: [],
            consumables: [],
            total: 0,
        };

        // Get all equipment speed bonuses using the existing parser
        const allSpeedBonuses = debugEquipmentSpeedBonuses(equipment, itemDetailMap);

        // Determine which speed types are relevant for this action
        const actionType = actionData.type;
        const skillName = actionType.replace('/action_types/', '');
        const skillSpecificSpeed = skillName + 'Speed';

        // Filter for relevant speeds (skill-specific or generic skillingSpeed)
        const relevantSpeeds = allSpeedBonuses.filter((item) => {
            return item.speedType === skillSpecificSpeed || item.speedType === 'skillingSpeed';
        });

        // Add to breakdown
        for (const item of relevantSpeeds) {
            breakdown.equipmentAndTools.push(item);
            breakdown.total += item.scaledBonus * 100; // Convert to percentage
        }

        // Consumables (teas)
        const consumableSpeed = this.getConsumableSpeed(actionData, equipment, itemDetailMap, drinks);
        breakdown.consumables = consumableSpeed;
        breakdown.total += consumableSpeed.reduce((sum, c) => sum + c.speed, 0);

        // Guild shrine action speed
        const guildSpeed = getGuildShrineSpeedBonus(actionData.type) * 100;
        if (guildSpeed > 0) {
            breakdown.guild = guildSpeed;
            breakdown.total += guildSpeed;
        }

        return breakdown;
    }

    /**
     * Get consumable speed bonuses (Enhancing Teas only)
     * @param {Object} actionData - Action data
     * @param {Map} equipment - Equipment map
     * @param {Object} itemDetailMap - Item detail map
     * @param {Array} [drinks] - Active drinks; current drink slots when omitted
     * @returns {Array} Consumable speed info
     */
    getConsumableSpeed(actionData, equipment, itemDetailMap, drinks) {
        const actionType = actionData.type;
        const drinkSlots = drinks ?? dataManager.getActionDrinkSlots(actionType);
        if (!drinkSlots || drinkSlots.length === 0) return [];

        const consumables = [];

        // Only Enhancing is relevant (all actions except combat)
        if (actionType === '/action_types/combat') {
            return consumables;
        }

        // Get drink concentration using existing utility
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);

        // Check drink slots for Enhancing Teas
        const enhancingTeas = {
            '/items/enhancing_tea': { name: 'Enhancing Tea', baseSpeed: 0.02 },
            '/items/super_enhancing_tea': { name: 'Super Enhancing Tea', baseSpeed: 0.04 },
            '/items/ultra_enhancing_tea': { name: 'Ultra Enhancing Tea', baseSpeed: 0.06 },
        };

        for (const drink of drinkSlots) {
            if (!drink || !drink.itemHrid) continue;

            const teaInfo = enhancingTeas[drink.itemHrid];
            if (teaInfo) {
                const scaledSpeed = teaInfo.baseSpeed * (1 + drinkConcentration);
                consumables.push({
                    name: teaInfo.name,
                    baseSpeed: teaInfo.baseSpeed * 100,
                    drinkConcentration: drinkConcentration * 100,
                    speed: scaledSpeed * 100,
                });
            }
        }

        return consumables;
    }

    /**
     * Create a quick input button
     * @param {string} label - Button label
     * @param {Function} onClick - Click handler
     * @returns {HTMLElement} Button element
     */
    createButton(label, onClick) {
        const button = document.createElement('button');
        button.textContent = label;
        button.className = 'mwi-quick-input-btn';
        button.style.cssText = `
            background-color: white;
            color: black;
            padding: 1px 6px;
            margin: 1px;
            border: 1px solid #ccc;
            border-radius: 3px;
            cursor: pointer;
            font-size: 0.9em;
        `;

        // Hover effect
        button.addEventListener('mouseenter', () => {
            button.style.backgroundColor = '#f0f0f0';
        });
        button.addEventListener('mouseleave', () => {
            button.style.backgroundColor = 'white';
        });

        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            onClick();
        });

        return button;
    }

    /**
     * Set input value using React utility
     * @param {HTMLInputElement} input - Number input element
     * @param {number} value - Value to set
     * @param {Object} [options] - {focus} — false for a fill driven by another input the player
     *   is still using: moving focus off a held spinner arrow stops its hold-to-repeat
     */
    setInputValue(input, value, { focus = true } = {}) {
        setReactInputValue(input, value, { focus });
    }

    /**
     * Calculate maximum possible value based on inventory
     * @param {HTMLElement} panel - Action panel element
     * @param {Object} actionDetails - Action details from game data
     * @param {Object} gameData - Cached game data from dataManager
     * @returns {number|string} Maximum value (number for production, '∞' for gathering)
     */
    calculateMaxValue(panel, actionDetails, gameData) {
        try {
            // Gathering actions (no materials needed) - return infinity symbol
            if (!actionDetails.inputItems && !actionDetails.upgradeItemHrid) {
                return '∞';
            }

            // Production actions - calculate based on available materials
            const inventory = dataManager.getInventory();
            if (!inventory) {
                return 0; // No inventory data available
            }

            // Get Artisan Tea reduction if active. resolveActionContext drops a drink that is
            // slotted but out of stock and no longer buffed, matching the Missing Materials panel.
            const itemDetailMap = gameData?.itemDetailMap || {};
            const { equipment, drinks: activeDrinks } = panelActionContext(panel, actionDetails.type);
            // Invigoration (talisman): the reduction is the weighted mix of its two outcomes
            const artisanBonus = artisanBonusFor({
                equipment,
                drinks: activeDrinks,
                itemDetailMap,
                actionType: actionDetails.type,
            });

            // Check regular input items (materials like lumber, etc.). An input that is ALSO
            // the upgrade item (every advanced+ charm reuses its own lower tier as the upgrade
            // slot) is billed once here — the artisan-reduced input count plus the unreduced +1
            // for the upgrade slot — rather than as two independent constraints against the same
            // stock, which let the less-restrictive of the two hide the real per-action cost.
            // Only +0 copies in the bag are spendable: the character item list also carries
            // equipped gear, and an enhanced copy is never drawn as an input or upgrade.
            const spendableCount = (itemHrid, level = 0) =>
                inventory.reduce(
                    (total, item) =>
                        item.itemHrid === itemHrid &&
                        item.itemLocationHrid === '/item_locations/inventory' &&
                        (Number(item.enhancementLevel) || 0) === level
                            ? total + (item.count || 0)
                            : total,
                    0
                );

            // The upgrade slot draws from the stack it shows: one item at one enhancement level.
            // An empty slot affords nothing, as in the game; one the panel does not show (or
            // names some other item) leaves the +0 stack, which is what an unread slot means.
            let upgradeLevel = 0;
            if (actionDetails.upgradeItemHrid) {
                const slot = readUpgradeSlot(panel);
                if (slot.present && slot.itemHrid === null) return 0;
                if (slot.present && slot.itemHrid === actionDetails.upgradeItemHrid) upgradeLevel = slot.level;
            }

            // The Artisan requirement mode the player chose sizes the run as Missing Materials does:
            // worst-case bills each craft's rounded-up input, so Max never promises a craft the bag cannot finish.
            const maxActions = affordableCraftsForMode(getArtisanMaterialMode(), (worstCase) => {
                let limit = Infinity;
                let upgradeAccountedFor = false;
                if (actionDetails.inputItems && actionDetails.inputItems.length > 0) {
                    for (const input of actionDetails.inputItems) {
                        const availableAmount = spendableCount(input.itemHrid);
                        const baseRequirement = input.count;

                        // Every completion, efficiency repeats included, consumes a full set of
                        // inputs, and the Max field counts completions
                        let materialsPerAction = artisanPerCraftUnits(baseRequirement, artisanBonus, worstCase);
                        if (actionDetails.upgradeItemHrid === input.itemHrid && upgradeLevel === 0) {
                            materialsPerAction += 1;
                            upgradeAccountedFor = true;
                        }

                        if (materialsPerAction > 0) {
                            // Not a plain floor: IEEE division under-reads exact multiples
                            // of a fractional artisan-reduced cost (8880 / 8.88 → 999.999…)
                            const possibleActions = affordableActions(availableAmount, materialsPerAction);
                            limit = Math.min(limit, possibleActions);
                        }
                    }
                }

                // Check upgrade item (e.g., Crimson Staff → Azure Staff) — skipped when it was
                // already folded into an input's per-action cost above.
                if (actionDetails.upgradeItemHrid && !upgradeAccountedFor) {
                    // The stack the slot shows; upgrade items are NOT affected by Artisan Tea
                    const availableAmount = spendableCount(actionDetails.upgradeItemHrid, upgradeLevel);
                    const possibleActions = affordableActions(availableAmount, 1);
                    limit = Math.min(limit, possibleActions);
                }

                return limit;
            });

            // If we couldn't calculate (no materials found), return 0
            if (maxActions === Infinity) {
                return 0;
            }

            return maxActions;
        } catch (error) {
            console.error('[Toolasha] Error calculating max value:', error);
            return 0; // Nothing is filled: any other number would be one the player never asked for
        }
    }

    /**
     * Get character skill level for a skill type
     * @param {Array} skills - Character skills array
     * @param {string} skillType - Skill type HRID (e.g., "/action_types/cheesesmithing")
     * @returns {number} Skill level
     */
    getSkillLevel(skills, skillType) {
        // The game's special actions (party ready) have no skill: nothing to look up, nothing to report
        if (skillType === '/action_types/special') return 1;
        // Map action type to skill HRID
        const skillHrid = skillType.replace('/action_types/', '/skills/');
        const skill = skills.find((s) => s.skillHrid === skillHrid);
        if (!skill) {
            console.error(`[QuickInputButtons] Skill not found: ${skillHrid}`);
        }
        return skill?.level || 1;
    }

    /**
     * Build the level context object needed for level progress display and progressive time estimation.
     * Returns null if the action has no XP gain, the player is at max level, or required data is missing.
     * @param {Object} actionDetails
     * @param {Object} gameData
     * @returns {Object|null}
     */
    _buildLevelContext(actionDetails, gameData, actionContext = null) {
        const experienceGain = actionDetails.experienceGain;
        if (!experienceGain || !experienceGain.skillHrid || experienceGain.value <= 0) {
            return null;
        }

        const skillHrid = experienceGain.skillHrid;
        const skills = dataManager.getSkills();
        if (!skills) return null;

        const skill = skills.find((s) => s.skillHrid === skillHrid);
        if (!skill) return null;

        const levelExperienceTable = gameData?.levelExperienceTable;
        if (!levelExperienceTable) return null;

        const currentLevel = skill.level;
        const currentXP = skill.experience || 0;

        if (!levelExperienceTable[currentLevel + 1]) return null; // max level

        const xpData = calculateExperienceMultiplier(skillHrid, actionDetails.type, actionContext);
        const baseXP = experienceGain.value;
        const modifiedXP = baseXP * xpData.totalMultiplier;

        return { skillHrid, skill, currentLevel, currentXP, levelExperienceTable, xpData, baseXP, modifiedXP };
    }

    /**
     * The XP/hour of this action when the profit section crafts its upgrade item too. The section's own figures stay
     * the action's alone: a queue of it runs only the last craft, on upgrade items already in the bag.
     * @param {string} actionHrid
     * @param {Object} expData - The action's own rate
     * @returns {Promise<Object>} `expData` itself when the upgrade item is not crafted
     * @private
     */
    async _readUpgradeCrafts(actionHrid, expData, actionContext = null) {
        // The same call the profit section makes, so the two agree on whether the item is crafted. Its arithmetic is
        // done before the first await, so the panel's armed scrolls are in it.
        const profitData = await calculateProductionProfit(actionHrid, {
            upgradeItemLevel: queuedUpgradeLevel(actionHrid),
            ...(actionContext ? { actionContext } : {}),
        });
        return includeUpgradeCrafts(expData, profitData);
    }

    /**
     * Fill in, or take out, the line {@link _readUpgradeCrafts} is about.
     * @param {HTMLElement|null} line
     * @param {Promise<Object>} crafting
     * @private
     */
    async _showUpgradeCraftsXp(line, crafting) {
        try {
            const experience = await crafting;
            const note = upgradeCraftsNote(experience);
            if (note) {
                line.textContent =
                    `With the upgrade item crafted: ${formatWithSeparator(experience.expPerHour)} XP/hour | ` +
                    `${formatWithSeparator(experience.expPerHour * 24)} XP/day`;
                line.title = `${note} The figures above are for this action alone, as the queue runs it.`;
                return;
            }
        } catch (error) {
            console.error('[Quick Input Buttons] Working out the XP with the upgrade item crafted failed:', error);
        }
        line?.remove();
    }

    /**
     * Create level progress section
     * @param {Object} actionDetails - Action details from game data
     * @param {number} actionTime - Time per action in seconds
     * @param {Object} gameData - Cached game data from dataManager
     * @param {HTMLInputElement} numberInput - Queue input element
     * @param {number} totalEfficiency - Current efficiency percentage
     * @param {Object|null} levelContext - Pre-computed from _buildLevelContext; null returns null
     * @param {number} [levelEfficiencyDeficit=0] - Levels owed before level efficiency starts
     * @param {HTMLElement|null} [panel=null] - The panel the queue input belongs to; its listeners
     *   on the game's input are released with the panel's other wiring
     * @param {Function|null} [currentRates=null] - The rates as they are now (see `_readRates`), read when
     *   the target level or the queue count changes; without it the drawn figures are used
     * @returns {HTMLElement|null} Level progress section or null if not applicable
     */
    createLevelProgressSection(
        actionDetails,
        actionTime,
        gameData,
        numberInput,
        totalEfficiency,
        levelContext,
        levelEfficiencyDeficit = 0,
        panel = null,
        currentRates = null
    ) {
        try {
            if (!levelContext) {
                return null;
            }

            const { currentLevel, currentXP, levelExperienceTable, xpData, baseXP, modifiedXP } = levelContext;
            const nextLevel = currentLevel + 1;
            const xpForNextLevel = levelExperienceTable[nextLevel];

            // Calculate progress (XP gained this level / XP needed for this level)
            const xpForCurrentLevel = levelExperienceTable[currentLevel] || 0;
            const xpGainedThisLevel = currentXP - xpForCurrentLevel;
            const xpNeededThisLevel = xpForNextLevel - xpForCurrentLevel;
            const progressPercent = (xpGainedThisLevel / xpNeededThisLevel) * 100;
            const xpNeeded = xpForNextLevel - currentXP;

            // Calculate actions and time needed (using modified XP)
            const actionsNeeded = Math.ceil(xpNeeded / modifiedXP);

            // Calculate rates using shared utility (includes efficiency)
            const actionContext = pickedPanelContext(panel, actionDetails.type)?.context ?? null;
            const expData = calculateExpPerHour(actionDetails.hrid, actionContext, { taskSpeed: true });
            const xpPerHour =
                expData?.expPerHour || (actionsNeeded > 0 ? calculateActionsPerHour(actionTime) * modifiedXP : 0);
            const xpPerDay = xpPerHour * 24;

            // Create content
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

            // Action details
            lines.push(
                `XP per action: ${formatWithSeparator(baseXP.toFixed(2))} base → ${formatWithSeparator(modifiedXP.toFixed(2))} (×${xpData.totalMultiplier.toFixed(2)})`
            );

            // Epiphany (talisman): a chance of double XP, already inside the multiplier above
            if (xpData.epiphany > 0) {
                lines.push(`  Epiphany (talisman): x${(1 + xpData.epiphany).toFixed(4)} on the total (expected)`);
            }

            // XP breakdown (if any bonuses exist)
            if (xpData.totalWisdom > 0 || xpData.charmExperience > 0) {
                lines.push(`  Total XP Bonus: +${xpData.bonusPercent.toFixed(2)}%`);
                const experienceFactors = describeExperienceFactors(xpData);
                if (experienceFactors) lines.push(`    ${experienceFactors}`);

                // List all sources that contribute

                // Equipment skill-specific XP (e.g., Celestial Shears foragingExperience)
                if (xpData.charmBreakdown && xpData.charmBreakdown.length > 0) {
                    for (const item of xpData.charmBreakdown) {
                        const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
                        lines.push(`    • ${item.name}${enhText}: +${item.value.toFixed(2)}%`);
                    }
                }

                // Equipment wisdom (e.g., Necklace Of Wisdom, Philosopher's Necklace skillingExperience)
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

                // Personal buff (Scroll of Wisdom)
                if (xpData.breakdown.personalWisdom > 0) {
                    const simSprite = dataManager.isBuffBeingSimulated(actionDetails.type, '/buff_types/wisdom')
                        ? scrollSpriteHtml('/buff_types/wisdom')
                        : '';
                    lines.push(`    • ${simSprite}Scroll of Wisdom: +${xpData.breakdown.personalWisdom.toFixed(2)}%`);
                }
                if (xpData.breakdown.guildWisdom > 0) {
                    lines.push(`    • Guild Shrine: +${xpData.breakdown.guildWisdom.toFixed(2)}%`);
                }
            }

            lines.push('');

            // Single level progress (always shown)
            const singleLevel = calculateMultiLevelProgress(
                currentLevel,
                currentXP,
                nextLevel,
                totalEfficiency,
                actionTime,
                modifiedXP,
                levelExperienceTable,
                levelEfficiencyDeficit
            );

            lines.push(
                `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">To Level ${nextLevel}:</span>`
            );
            lines.push(`  Actions: ${formatWithSeparator(singleLevel.actionsNeeded)}`);
            lines.push(`  Time: ${timeReadable(singleLevel.timeNeeded)}`);

            lines.push('');

            // Multi-level calculator (interactive section)
            const savedTargetLevel = this._targetLevelByAction.get(actionDetails.hrid);
            const initialTargetLevel =
                savedTargetLevel && savedTargetLevel > currentLevel ? savedTargetLevel : nextLevel;
            lines.push(
                `<span style="font-weight: 500; color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});">Target Level Calculator:</span>`
            );
            lines.push(`<div style="margin-top: 4px;">
                <span>To level </span>
                <input
                    type="number"
                    id="mwi-target-level-input"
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

            // Dynamic result line (will be updated by JS)
            lines.push(`<div id="mwi-target-level-result" style="margin-top: 4px; margin-left: 8px;">
                ${formatWithSeparator(singleLevel.actionsNeeded)} actions | ${timeReadable(singleLevel.timeNeeded)}
            </div>`);

            lines.push('');
            lines.push(
                `XP/hour: ${formatWithSeparator(Math.round(xpPerHour))} | XP/day: ${formatWithSeparator(Math.round(xpPerDay))}`
            );
            // Started here, while the panel's scrolls are armed; its line is filled in once the result is back
            const crafting =
                expData && actionDetails.upgradeItemHrid
                    ? this._readUpgradeCrafts(actionDetails.hrid, expData, actionContext)
                    : null;
            if (crafting) lines.push('<div class="mwi-upgrade-crafts-xp"></div>');

            content.innerHTML = lines.join('<br>');
            if (crafting) this._showUpgradeCraftsXp(content.querySelector('.mwi-upgrade-crafts-xp'), crafting);

            // Set up event listeners for interactive calculator
            const targetLevelInput = content.querySelector('#mwi-target-level-input');
            const targetLevelResult = content.querySelector('#mwi-target-level-result');

            // `restoring`: the section was rebuilt (a scroll chip changed, the panel redrew) and is showing the
            // saved target again. That is not the player asking for a fill, so a count they typed stays; the box
            // is filled only when it is empty or still holds what this calculator wrote last.
            const drawnRates = { actionTime, totalEfficiency, levelEfficiencyDeficit, levelContext };

            const updateTargetLevel = (restoring = false) => {
                const targetLevel = parseInt(targetLevelInput.value);
                this._targetLevelByAction.set(actionDetails.hrid, targetLevel);

                // XP, level and rates as they are now, not as they were when the panel was drawn
                const rates = currentRates ? currentRates() : drawnRates;
                const now = rates.levelContext;

                if (now && targetLevel > now.currentLevel && targetLevel <= maxLevel()) {
                    const result = calculateMultiLevelProgress(
                        now.currentLevel,
                        now.currentXP,
                        targetLevel,
                        rates.totalEfficiency,
                        rates.actionTime,
                        now.modifiedXP,
                        now.levelExperienceTable,
                        rates.levelEfficiencyDeficit
                    );

                    targetLevelResult.innerHTML = `
                        ${formatWithSeparator(result.actionsNeeded)} actions | ${timeReadable(result.timeNeeded)}
                    `;
                    targetLevelResult.style.color = `var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY})`;

                    // Auto-fill the queue input without taking focus from the target input
                    const typed = String(numberInput.value ?? '').trim();
                    const mayFill =
                        !restoring ||
                        typed === '' ||
                        Number(typed) === 0 ||
                        typed === this._autoFilledCount.get(numberInput);
                    if (mayFill) {
                        this.setInputValue(numberInput, result.actionsNeeded, { focus: false });
                        this._autoFilledCount.set(numberInput, String(result.actionsNeeded));
                    }
                } else {
                    targetLevelResult.textContent = 'Invalid level';
                    targetLevelResult.style.color = 'var(--color-error, #ff4444)';
                }
            };

            targetLevelInput.addEventListener('input', () => updateTargetLevel());
            targetLevelInput.addEventListener('change', () => updateTargetLevel());

            // The other way round: a quantity typed into the queue input shows
            // the level it would reach. This never writes targetLevelInput, so
            // the two listeners cannot feed each other
            const updateFromQuantity = () => {
                const actionCount = parseInt(numberInput.value, 10);
                if (!actionCount || actionCount <= 0) return;

                const rates = currentRates ? currentRates() : drawnRates;
                const now = rates.levelContext;
                if (!now) return;
                const result = calculateLevelFromActions(
                    now.currentLevel,
                    now.currentXP,
                    actionCount,
                    rates.totalEfficiency,
                    rates.actionTime,
                    now.modifiedXP,
                    now.levelExperienceTable,
                    rates.levelEfficiencyDeficit
                );

                targetLevelResult.innerHTML = `
                    ${formatWithSeparator(actionCount)} actions → Level ${result.finalLevel} (${result.percentToNext.toFixed(2)}% to next) | ${timeReadable(result.timeElapsed)}
                `;
                targetLevelResult.style.color = `var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY})`;
            };
            // numberInput is the game's own input, which outlives this section when the panel is
            // reused for another action, so these go through the registry and are released with
            // the panel rather than stacking one stale pair per action switch.
            if (panel) {
                this._trackPanelRelease(
                    panel,
                    this.cleanupRegistry.registerListener(numberInput, 'input', updateFromQuantity)
                );
                this._trackPanelRelease(
                    panel,
                    this.cleanupRegistry.registerListener(numberInput, 'change', updateFromQuantity)
                );
            } else {
                numberInput.addEventListener('input', updateFromQuantity);
                numberInput.addEventListener('change', updateFromQuantity);
            }

            // If restoring a saved target level, compute and display the result immediately
            if (initialTargetLevel !== nextLevel) {
                updateTargetLevel(true);
            }

            // Create summary for collapsed view (time to next level)
            const summary = `${timeReadable(singleLevel.timeNeeded)} to Level ${nextLevel}`;

            // Create collapsible section
            return createCollapsibleSection(
                '📈',
                'Level Progress',
                summary,
                content,
                false // Collapsed by default
            );
        } catch (error) {
            console.error('[Toolasha] Error creating level progress section:', error);
            return null;
        }
    }
}

const quickInputButtons = new QuickInputButtons();

export default quickInputButtons;
