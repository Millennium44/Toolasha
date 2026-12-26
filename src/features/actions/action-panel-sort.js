/**
 * Action Panel Sort Manager
 *
 * Centralized sorting logic for action panels.
 * Handles both profit-based sorting and pin priority.
 * Used by max-produceable and gathering-stats features.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import { dismissTooltips } from '../../utils/dom.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { createOwedScopes, foldWantedList } from '../../utils/owed-edits.js';

/** Settings whose value changes what a cached profitPerHour actually means */
const PRICING_VALUE_SETTING_KEYS = Object.freeze([
    'profitCalc_pricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    IRONCOW_VALUATION_SETTING,
    'profitCalc_excludeSellTax',
    'profitCalc_craftUpgradeItems',
    // The pinned page caches volume-capped rates here
    'profitCalc_liquidityShare',
]);

/** Sort modes the toolbar button cycles through; anything else stored is treated as 'default' */
export const SORT_MODES = Object.freeze(['default', 'profit', 'xp', 'coinsPerXp', 'craftable']);

/**
 * Who the pins and the sort mode belong to.
 * @returns {string} Character id, or `'default'` before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId() || 'default';
}

class ActionPanelSort {
    constructor() {
        this.panels = new Map(); // actionPanel → {actionHrid, profitPerHour, expPerHour, maxProduceable}
        this.pinnedActions = new Set(); // Set of pinned action HRIDs
        // Toggles whose save has not landed yet, per character's pin key: actionHrid -> pinned
        this._owedPins = createOwedScopes();
        this.cachedStats = {}; // actionHrid → { profitPerHour, expPerHour }
        this.sortMode = 'default'; // 'default' | 'profit' | 'xp' | 'coinsPerXp' | 'craftable'
        this.sortTimeout = null; // Debounce timer
        // The last pin was just removed: the tile it had moved to the front still has to go back
        this._unpinSortOwed = false;
        this.initialized = false;
        /** In-flight load, so concurrent callers share one read @type {Promise<void>|null} */
        this._loading = null;
        this.timerRegistry = createTimerRegistry();
        this.handlers = {};
        this.pinChangeListeners = [];
        this.sortModeListeners = [];
        // Unregister functions for the pricing-value config listeners set up in
        // initialize(); torn down in disable() so a character-switch cycle
        // (cleanup() + initialize(), same as every other feature) doesn't stack
        // a fresh copy of each on top of the last.
        this.pricingChangeUnregisters = [];
    }

    /**
     * Get character-scoped storage key for sort mode.
     * @returns {string}
     */
    _getSortStorageKey(owner = currentOwner()) {
        return `actionSortMode_${owner}`;
    }

    /**
     * Get character-scoped storage key for pinned actions.
     * @returns {string}
     */
    _getPinnedStorageKey(owner = currentOwner()) {
        return `pinnedActions_${owner}`;
    }

    /**
     * Read one character's pins and sort mode, refusing to adopt another's.
     *
     * Both keys used to be resolved separately, each at the moment its own read
     * started, and both results were adopted with no re-check. This module holds
     * its own `character_switching` / `character_initialized` listeners, and
     * `character_initialized` is a deferred fire-and-forget macrotask, so
     * neither path is serialised by the feature registry's switch chain: two of
     * these could be in flight at once. A switch inside the first read produced
     * a spliced state — one character's pins beside another's sort mode — and
     * `togglePin()` writes `pinnedActions_<current>` whole and immediately, so
     * the player's very next pin click filed the departing character's pins over
     * the arriving character's stored list.
     *
     * @param {string} owner - Whose pins and sort mode to read
     * @returns {Promise<boolean>} Whether the result was adopted
     * @private
     */
    async _loadFor(owner) {
        const pinnedData = await storage.getJSON(this._getPinnedStorageKey(owner), 'settings', []);
        const sortMode = await storage.get(this._getSortStorageKey(owner), 'settings', 'default');
        if (currentOwner() !== owner) return false;

        this.pinnedActions = new Set(pinnedData);
        // A toggle made here whose write has not landed is still this tab's view of the list
        for (const [hrid, pinned] of this._owedPins.for(this._getPinnedStorageKey(owner)).entries()) {
            if (pinned) this.pinnedActions.add(hrid);
            else this.pinnedActions.delete(hrid);
        }
        this.sortMode = SORT_MODES.includes(sortMode) ? sortMode : 'default';
        this.initialized = true;
        this._notifySortModeListeners();
        return true;
    }

    /**
     * Initialize - load pinned actions from storage
     *
     * Two features (max produceable, gathering stats) both await this, and they
     * are now started together rather than one after the other, so the second
     * caller arrives while the first is still parked on its storage read — with
     * only the `initialized` flag to guard it, both would read, both would set
     * the mode, and both would notify the listeners. The in-flight promise is
     * the guard that holds under concurrency: the second caller awaits the first
     * caller's load instead of starting its own.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.initialized) return;
        if (this._loading) return this._loading;

        this._loading = (async () => {
            await this._loadFor(currentOwner());

            // Registered whether or not the read was adopted: a refused read
            // means a switch landed inside it, and the arriving character's
            // `character_initialized` is the only thing that will load their
            // pins — it has to have something to arrive at.
            // Listen for character switch to clear character-specific data
            if (!this.handlers.characterSwitch) {
                this.handlers.characterSwitch = () => this.onCharacterSwitching();
                dataManager.on('character_switching', this.handlers.characterSwitch);
            }

            // Listen for character initialized to reload pins for the new character
            if (!this.handlers.characterInit) {
                this.handlers.characterInit = (data) => {
                    if (data?._isCharacterSwitch) this.onCharacterInitialized();
                };
                dataManager.on('character_initialized', this.handlers.characterInit);
            }

            // cachedStats holds profitPerHour figures priced under whatever mode
            // was active when each panel last redrew. A mode or tick change
            // (Settings panel, alchemy Best Items, the skill toolbar dropdowns)
            // makes every cached figure stale the same way a character switch
            // does — clear it the same way, rather than let getBestAlternativeProfitPerHour
            // (task-profit-calculator.js) mix figures priced under old and new modes.
            if (this.pricingChangeUnregisters.length === 0) {
                for (const key of PRICING_VALUE_SETTING_KEYS) {
                    this.pricingChangeUnregisters.push(
                        config.onSettingChange(key, () => {
                            this.cachedStats = {};
                        })
                    );
                }
            }
        })();

        try {
            await this._loading;
        } finally {
            this._loading = null;
        }
    }

    /**
     * Handle character switching - clear cached data only (character ID is still old)
     */
    onCharacterSwitching() {
        this.clearAllPanels();
        this.pinnedActions.clear();
        this.cachedStats = {};
        this.initialized = false;
        this._loading = null;
    }

    /**
     * Handle character initialized - reload pins for the new character
     */
    async onCharacterInitialized() {
        await this._loadFor(currentOwner());
    }

    /**
     * Disable - cleanup event listeners
     */
    disable() {
        this.clearAllPanels();
        if (this.handlers.characterSwitch) {
            dataManager.off('character_switching', this.handlers.characterSwitch);
            this.handlers.characterSwitch = null;
        }
        if (this.handlers.characterInit) {
            dataManager.off('character_initialized', this.handlers.characterInit);
            this.handlers.characterInit = null;
        }
        this.pricingChangeUnregisters.forEach((unregister) => unregister());
        this.pricingChangeUnregisters = [];
        this.initialized = false;
        this._loading = null;
    }

    /**
     * Register a panel for sorting
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {string} actionHrid - The action HRID
     * @param {number|null} profitPerHour - Profit per hour (null if not calculated yet)
     */
    registerPanel(actionPanel, actionHrid, profitPerHour = null) {
        this.panels.set(actionPanel, {
            actionHrid: actionHrid,
            profitPerHour: profitPerHour,
            expPerHour: null,
            maxProduceable: null,
        });
    }

    /**
     * Update profit for a registered panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {number|null} profitPerHour - Profit per hour
     * @param {Object} [options] - Options
     * @param {boolean} [options.excludeSellTax=false] - The figure leaves out the market tax (personal-use
     *   toggle). The panel sort follows it, but `cachedStats` is read by sale-valued consumers (task cards'
     *   opportunity cost, the pinned page), so an untaxed figure is never written there.
     * @param {number|null} [options.taxedProfitPerHour] - The sale-valued, scroll-free rate to cache instead
     *   when `excludeSellTax` or `simulated` is set; without a finite one nothing is cached.
     * @param {boolean} [options.simulated=false] - The figure assumes simulated scrolls. The panel sort follows
     *   it (it is what the tile shows), but the cache is read as real by task cards and the pinned page, so
     *   the real rate goes there, as for `excludeSellTax`.
     */
    updateProfit(
        actionPanel,
        profitPerHour,
        { excludeSellTax = false, taxedProfitPerHour = null, simulated = false } = {}
    ) {
        const data = this.panels.get(actionPanel);
        if (data) {
            data.profitPerHour = profitPerHour;
            let cachedRate = profitPerHour;
            if (excludeSellTax || simulated) {
                if (!Number.isFinite(taxedProfitPerHour)) {
                    // Unpriceable now: a rate cached earlier is stale, but the XP beside it is still good
                    const stale = this.cachedStats[data.actionHrid];
                    if (stale) {
                        delete stale.profitPerHour;
                        delete stale.liquidityChecked;
                        delete stale.liquidityLimit;
                    }
                    return;
                }
                cachedRate = taxedProfitPerHour;
            }
            if (!this.cachedStats[data.actionHrid]) this.cachedStats[data.actionHrid] = {};
            const entry = this.cachedStats[data.actionHrid];
            entry.profitPerHour = cachedRate;
            // An uncapped tile figure replaces any liquidity-capped one the pinned page left
            delete entry.liquidityChecked;
            delete entry.liquidityLimit;
        }
    }

    /**
     * Update exp/hr for a registered panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {number|null} expPerHour - Experience per hour (what the tile shows and the sort uses)
     * @param {Object} [options]
     * @param {number|null} [options.cachedExpPerHour] - The scroll-free rate to cache instead, when the
     *   tile figure assumes simulated scrolls (the cache is read as real). Absent: `expPerHour` is cached.
     */
    updateExpPerHour(actionPanel, expPerHour, options = {}) {
        const data = this.panels.get(actionPanel);
        if (data) {
            data.expPerHour = expPerHour;
            if (!this.cachedStats[data.actionHrid]) this.cachedStats[data.actionHrid] = {};
            this.cachedStats[data.actionHrid].expPerHour = Object.hasOwn(options, 'cachedExpPerHour')
                ? options.cachedExpPerHour
                : expPerHour;
        }
    }

    /**
     * Update max produceable count for a registered panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {number|null} maxProduceable - Times the action can run on the current inventory (null: no inputs to count)
     */
    updateMaxProduceable(actionPanel, maxProduceable) {
        const data = this.panels.get(actionPanel);
        if (data) {
            data.maxProduceable = maxProduceable;
        }
    }

    /**
     * Set the active sort mode
     * @param {'default'|'profit'|'xp'|'coinsPerXp'|'craftable'} mode
     */
    setSortMode(mode) {
        this.sortMode = mode;
        storage.set(this._getSortStorageKey(), mode, 'settings');
        this._notifySortModeListeners();
    }

    /**
     * Get the active sort mode
     * @returns {'default'|'profit'|'xp'|'coinsPerXp'|'craftable'}
     */
    getSortMode() {
        return this.sortMode;
    }

    /**
     * Listen for sort-mode changes.
     * @param {Function} callback - Called with the new mode
     * @returns {Function} Unregister — without one, a caller that re-registers
     *   per character switch (action-filter does) stacked a listener per cycle
     */
    onSortModeChange(callback) {
        this.sortModeListeners.push(callback);
        return () => {
            const index = this.sortModeListeners.indexOf(callback);
            if (index !== -1) this.sortModeListeners.splice(index, 1);
        };
    }

    _notifySortModeListeners() {
        // A copy, so a listener unregistering during dispatch cannot shift the
        // loop's footing
        for (const cb of [...this.sortModeListeners]) cb(this.sortMode);
    }

    /**
     * Unregister a panel (cleanup when panel removed from DOM)
     * @param {HTMLElement} actionPanel - The action panel element
     */
    unregisterPanel(actionPanel) {
        this.panels.delete(actionPanel);
    }

    /**
     * Toggle pin state for an action
     * @param {string} actionHrid - Action HRID to toggle
     * @returns {boolean} New pin state
     */
    async togglePin(actionHrid) {
        if (this.pinnedActions.has(actionHrid)) {
            this.pinnedActions.delete(actionHrid);
            if (this.pinnedActions.size === 0) this._unpinSortOwed = true;
        } else {
            this.pinnedActions.add(actionHrid);
        }

        // Save to storage
        await this._savePins(actionHrid);

        for (const cb of this.pinChangeListeners) {
            try {
                cb();
            } catch {
                /* ignore */
            }
        }

        return this.pinnedActions.has(actionHrid);
    }

    /**
     * Save this tab's pin toggles, folded into whatever the stored list holds by the time the write runs, inside
     * the write's own transaction. The list was read once, so writing the whole copy would unpin what another tab
     * (or a sync pull) pinned since, and after a read that failed it would write a list of one over every pin.
     * A toggle stays owed until a write carrying it commits, so a refused write goes out with the next.
     * @param {string} actionHrid - The action just toggled
     * @returns {Promise<void>}
     * @private
     */
    async _savePins(actionHrid) {
        const key = this._getPinnedStorageKey();
        const owed = this._owedPins.for(key);
        owed.note(actionHrid, this.pinnedActions.has(actionHrid));
        const whole = Array.from(this.pinnedActions);
        // Nothing readable to fold into: this tab's whole list goes out, never its last toggle alone
        const save = owed.take({ shape: 'array', whole, apply: foldWantedList });
        await storage.setJSON(key, whole, 'settings', true, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
        });
    }

    /**
     * Check if action is pinned
     * @param {string} actionHrid - Action HRID
     * @returns {boolean}
     */
    isPinned(actionHrid) {
        return this.pinnedActions.has(actionHrid);
    }

    onPinChange(cb) {
        this.pinChangeListeners.push(cb);
    }

    offPinChange(cb) {
        const idx = this.pinChangeListeners.indexOf(cb);
        if (idx > -1) this.pinChangeListeners.splice(idx, 1);
    }

    /**
     * Get all pinned actions
     * @returns {Set<string>}
     */
    getPinnedActions() {
        return this.pinnedActions;
    }

    /**
     * Get cached profit/xp stats for an action
     * @param {string} actionHrid - Action HRID
     * @returns {Object|null} { profitPerHour, expPerHour } or null
     */
    getCachedStats(actionHrid) {
        return this.cachedStats[actionHrid] || null;
    }

    /**
     * Clear all panel references (called during character switch to prevent memory leaks)
     */
    clearAllPanels() {
        // Clear sort timeout
        if (this.sortTimeout) {
            this.timerRegistry.cancelTimeout(this.sortTimeout);
            this.sortTimeout = null;
        }

        this.timerRegistry.clearAll();

        // Clear all panel references
        this.panels.clear();
    }

    /**
     * Trigger a debounced sort
     */
    triggerSort() {
        this.scheduleSortIfEnabled();
    }

    /**
     * Schedule a sort to run after a short delay (debounced)
     */
    scheduleSortIfEnabled() {
        const hasPinnedActions = this.pinnedActions.size > 0;

        // Only sort if a sort mode is active OR there are pinned actions
        if (this.sortMode === 'default' && !hasPinnedActions && !this._unpinSortOwed) {
            return;
        }

        // Clear existing timeout
        if (this.sortTimeout) {
            this.timerRegistry.cancelTimeout(this.sortTimeout);
        }

        // Schedule new sort after 300ms of inactivity (reduced from 500ms)
        this.sortTimeout = this.timerRegistry.scheduleTimeout(() => {
            this.sortPanelsByProfit();
            this.sortTimeout = null;
        }, 300);
    }

    /**
     * Sort action panels by the active sort mode, with pinned actions at top
     */
    sortPanelsByProfit() {
        const sortMode = this.sortMode;
        this._unpinSortOwed = false;

        // Group panels by their parent container
        const containerMap = new Map();

        // Clean up stale panels and group by container
        for (const [actionPanel, data] of this.panels.entries()) {
            const container = actionPanel.parentElement;

            // If no parent, panel is detached - clean it up
            if (!container) {
                this.panels.delete(actionPanel);
                continue;
            }

            if (!containerMap.has(container)) {
                containerMap.set(container, []);
            }

            const isPinned = this.pinnedActions.has(data.actionHrid);

            containerMap.get(container).push({
                panel: actionPanel,
                profit: data.profitPerHour ?? null,
                exp: data.expPerHour ?? null,
                maxProduceable: data.maxProduceable ?? null,
                pinned: isPinned,
                originalIndex: containerMap.get(container).length,
                actionHrid: data.actionHrid,
            });
        }

        // Dismiss any open tooltips before reordering (prevents stuck tooltips)
        // Only dismiss if a tooltip exists and its trigger is not hovered
        const openTooltip = document.querySelector('.MuiTooltip-popper');
        if (openTooltip) {
            const trigger = document.querySelector(`[aria-describedby="${openTooltip.id}"]`);
            if (!trigger || !trigger.matches(':hover')) {
                dismissTooltips();
            }
        }

        // Sort and reorder each container
        for (const [container, panels] of containerMap.entries()) {
            panels.sort((a, b) => {
                // Pinned actions always come first
                if (a.pinned && !b.pinned) return -1;
                if (!a.pinned && b.pinned) return 1;

                // Both same pin state — apply active sort mode
                return this._compareByMode(a, b, sortMode);
            });

            // Re-attaching panels counts as DOM insertions for every observer handler, so skip it
            // when the registered panels already sit at the end of the container in sorted order.
            const sortedPanels = panels.map(({ panel }) => panel);
            const trailing = Array.from(container.children).slice(-sortedPanels.length);
            if (trailing.length === sortedPanels.length && trailing.every((el, i) => el === sortedPanels[i])) {
                continue;
            }

            // Reorder DOM elements using DocumentFragment to batch reflows
            // This prevents 50 individual reflows (one per appendChild)
            const fragment = document.createDocumentFragment();
            panels.forEach(({ panel }) => {
                fragment.appendChild(panel);
            });
            container.appendChild(fragment);
        }
    }

    /**
     * Compare two panel entries by the active sort mode
     * @private
     */
    _compareByMode(a, b, sortMode) {
        if (sortMode === 'profit') {
            if (a.profit === null && b.profit === null) return 0;
            if (a.profit === null) return 1;
            if (b.profit === null) return -1;
            return b.profit - a.profit;
        }

        if (sortMode === 'xp') {
            if (a.exp === null && b.exp === null) return 0;
            if (a.exp === null) return 1;
            if (b.exp === null) return -1;
            return b.exp - a.exp;
        }

        if (sortMode === 'coinsPerXp') {
            const aRatio = a.profit !== null && a.exp ? a.profit / a.exp : null;
            const bRatio = b.profit !== null && b.exp ? b.profit / b.exp : null;
            if (aRatio === null && bRatio === null) return 0;
            if (aRatio === null) return 1;
            if (bRatio === null) return -1;
            return bRatio - aRatio;
        }

        if (sortMode === 'craftable') {
            if (a.maxProduceable === null && b.maxProduceable === null) return 0;
            if (a.maxProduceable === null) return 1;
            if (b.maxProduceable === null) return -1;
            return b.maxProduceable - a.maxProduceable;
        }

        // 'default' — sort ascending by required level, falling back to insertion order
        const aLevel = dataManager.getActionDetails(a.actionHrid)?.levelRequirement?.level ?? null;
        const bLevel = dataManager.getActionDetails(b.actionHrid)?.levelRequirement?.level ?? null;
        if (aLevel === null && bLevel === null) return a.originalIndex - b.originalIndex;
        if (aLevel === null) return 1;
        if (bLevel === null) return -1;
        if (aLevel !== bLevel) return aLevel - bLevel;
        return a.originalIndex - b.originalIndex;
    }
}

const actionPanelSort = new ActionPanelSort();

export default actionPanelSort;
