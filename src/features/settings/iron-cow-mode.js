/**
 * Iron Cow Mode
 * Force-disables and locks all market/profit-related settings for players
 * who have no marketplace access.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import { settingsGroups } from '../../core/settings-schema.js';
import dataManager from '../../core/data-manager.js';
import { PRICING_MODE_SETTING } from '../../utils/pricing-side-select.js';

/**
 * The setting that turns Iron Cow mode itself on and off — distinct from
 * {@link IRON_COW_SETTINGS}, the settings the mode locks once it is on.
 * Exported so a surface that needs to notice the mode toggling (to resync a
 * disabled look, say) names the same key `isEnabled()` reads rather than a
 * second copy of the string.
 */
export const IRON_COW_ENABLED_SETTING = 'ironCow_enabled';

/**
 * The complete set of setting IDs that are force-disabled in Iron Cow mode.
 */
export const IRON_COW_SETTINGS = new Set([
    // Market UI (all market_* keys + related)
    'networkAlert',
    'marketFilter',
    'marketSort',
    'fillMarketOrderPrice',
    'market_autoFillSellStrategy',
    'market_autoFillBuyStrategy',
    'market_autoClickMax',
    'market_instantOrderGap',
    'market_quickInputButtons',
    'market_marketplaceShortcuts',
    'market_visibleItemCount',
    'market_visibleItemCountOpacity',
    'market_visibleItemCountIncludeEquipped',
    'market_showListingPrices',
    'market_tradeHistory',
    'market_tradeHistoryComparisonMode',
    'market_listingPricePrecision',
    'market_listingAge',
    'market_listingAgeFormat',
    // market_listingTimeFormat / market_listingDateFormat are deliberately absent: the
    // market_ prefix is legacy naming, and they are general date/time display preferences
    // read by formatters.js's formatDateTime, the Character Activity collector and Pop-out
    // Chat and Chat 24hr Timestamps — none of which an Iron Cow character loses access to. Leaving them out also
    // means disable() skips them in any snapshot an older build already wrote.
    'market_showOrderTotals',
    'market_showHistoryViewer',
    'market_showPhiloCalculator',
    'market_showQueueLength',
    'market_showQueueFillTime',
    'market_enhanceProfitPerHour',
    'market_enhanceProfitAllLevels',
    'market_volumeStats',
    // Buy buttons: the marketplace buttons, and the "Buy supplies" buttons that open the buying panel
    'enhanceSim_protectionMarketplaceButton',
    'labyrinthMissingSuppliesButton',
    'combatBuySuppliesButton',
    'skillingBuySuppliesButton',
    // Profit / pricing calculations
    'profitCalc_pricingMode',
    'profitCalc_patientTickBuy',
    'profitCalc_patientTickSell',
    'profitCalc_pricingNaming',
    'actionPanel_showProfitPerHour_gathering',
    'actionPanel_showProfitPerHour_production',
    'actionPanel_showProfitDetail',
    'actionPanel_foragingTotal',
    'actionPanel_hideNegativeProfit',
    // Skill-page buttons that flip the pricing, craft-upgrade and sell-tax settings Iron Cow already locks
    'actionPanel_showPricingMode',
    'actionPanel_showCraftToggle',
    'actionPanel_showSellTaxToggle',
    'actionQueue_showValue',
    'actionQueue_valueMode',
    'alchemy_profitDisplay',
    'itemTooltip_profit',
    'itemTooltip_detailedProfit',
    'itemTooltip_multiActionProfit',
    'itemTooltip_selfUseAlchemy',
    'itemTooltip_alchemyInsteadOfBuying',
    'itemTooltip_alchemyInsteadOfSelling',
    'itemTooltip_craftInsteadOfSelling',
    'itemTooltip_selfUseKeepChip',
    'taskProfitCalculator',
    'profitCalc_keyPricingMode', // Prices in tooltips / UI
    'itemTooltip_prices',
    'itemTooltip_expectedValue',
    'expectedValue_showDrops',
    'expectedValue_respectPricingMode',
    'labyrinthShopPrices',
    'shopTokenValues',
    'dungeonShopPlanner',
    // Inventory value display
    'invWorth',
    'invCategoryTotals',
    'inv_valueBadges',
    'invSort_netOfTax',
    // Net worth
    'networth',
    'networth_highEnhancementUseCost',
    'networth_highEnhancementMinLevel',
    'networth_historyChart',
    'networth_includeCowbells',
    'networth_includeTaskTokens',
    'networth_includeLabyrinthTokens',
    'networth_includeGuildTokens',
    'networth_includeGuildCredits',
    'networth_abilityBooksAsInventory',
    // Missing materials marketplace button
    'actions_missingMaterialsButton',
    'actions_missingMaterialsButton_ignoreQueue',
    'enhanceSim_planBestProtection',
    // Marketplace-screen and trading tools: they only act on the marketplace screen, on a buy or sell dialog,
    // or on your own listings, so a character with no marketplace has nothing for them to do
    'sellQueue',
    'market_multiplierButtons',
    'market_showOwnedInBuyModal',
    'market_listingRefreshNavigator',
    'market_itemHop',
    'market_tradeLedger',
    'market_staleCapital',
    'market_overbidPanel',
    'market_depthCapEnabled',
    'market_collectableListingsToTop',
    'market_bulkSellAssistant',
    'market_bulkSellTransmuteHint',
    'inventory_transmuteDots',
    'inventory_craftDots',
    'market_raiseBuyPriceToCoverQuantity',
    'market_consumableBuyOpenRecommended',
    'chestKeyMarketButton',
    'guildCreditExchangeAdvisor',
    // Color settings for market-only UI elements
    'color_invBadge_ask',
    'color_invBadge_bid',
    'color_queueLength_known',
    'color_queueLength_estimated',
]);

/**
 * Settings that declare `needsPrices` in the schema but that Iron Cow mode does NOT force off.
 *
 * Not a feature list: it is the recorded decision for every priced setting outside
 * {@link IRON_COW_SETTINGS}, so a new `needsPrices` setting cannot reach Iron Cow players with nobody
 * having decided whether the mode locks it. `iron-cow-mode.test.js` fails for a flagged setting that is
 * in neither set. Moving an id into IRON_COW_SETTINGS changes what an existing Iron Cow player loses, so
 * that is the maintainer's call; the ids below are only what shipped when the flag was introduced (many
 * are marketplace-screen tools that are inert without a marketplace, some are valued trackers that Iron
 * Cow valuations still feed).
 */
export const IRON_COW_UNLOCKED_PRICED = new Set([
    'profitCalc_craftUpgradeItems',
    'itemTooltip_artisanPrices',
    'expectedValue_includeCowbells',
    'itemTooltip_enhancementPath',
    'dungeonTokenTooltips',
    'itemDictionary_transmuteRates',
    'itemDictionary_transmuteIncludeBaseRate',
    'alchemy_bestItems',
    'alchemy_transmuteHistory',
    'alchemy_coinifyHistory',
    'alchemy_decomposeHistory',
    'alchemy_actionProtection',
    'actions_budgetCalculator',
    'actions_costSummary',
    'actionPanel_bestCraftingPlan',
    'taskEfficiencyRating',
    'guildCreditValue',
    'houseUpgradeCosts',
    'skillingOptimizer',
    'profitCalc_liquidityCap',
    'offlineProgressEconomics',
    'networth_goldSources',
    'scrollPlanner',
    'skillTiles_simulatedScrolls',
    'consumables_idleLoadoutPlan',
    'teaRecommendation_xpFloor',
    'alchemy_catalystWhatIf',
    'alchemy_retransmute',
    'alchemy_bestItems_shopPrices',
    'alchemy_bestItems_volumeCap',
    'alchemy_bestItems_retransmute',
    'alchemy_bestItems_selfUse',
    'market_itemFinder',
    'actions_arbitrageBoard',
    'actions_craftEnhance',
    'itemTooltip_ownUseCompare',
    'itemTooltip_heldCraftCompare',
    'dungeonTokenTooltips_crafts',
    'upgradeAdvisor_compareRoutes',
    'enhanceSim',
    'enhanceSim_baseItemCraftingCost',
    'enhanceSim_achievement',
    'enhanceSim_blessedTea',
    'enhancementXPH',
    'goalPlanner',
    'insights_calibration',
    'insights_calibrationBadges',
    'taskRerollTracker',
    'taskRerollSpendBadge',
    'achievementFinisher',
    'lootLogDropLuck',
    'lootLogStats',
    'treasureTracker',
    'treasureTracker_popup',
    'watchlist',
    'watchlist_inventoryDots',
]);

/**
 * Returns the forced-off value for a setting when Iron Cow mode is enabled.
 * Checkboxes → false, sliders → 0, everything else → schema default.
 * @param {string} settingId
 * @returns {*}
 */
function getIronCowDisabledValue(settingId) {
    for (const group of Object.values(settingsGroups)) {
        const def = group.settings[settingId];
        if (!def) continue;
        const type = def.type || 'checkbox';
        if (type === 'checkbox') return false;
        if (type === 'slider') return 0;
        // A select whose default is not its off value has to say which value is
        // off, or Iron Cow would "disable" it into a display that is still on —
        // the merged listing-age row defaults to showing the order book
        if (def.offValue !== undefined) return def.offValue;
        return def.default ?? ''; // select / number / color → schema default
    }
    return false;
}

class IronCowMode {
    /**
     * Per-character snapshot storage key.
     * @returns {string}
     */
    _snapshotKey() {
        const cid = dataManager.getCurrentCharacterId?.();
        return cid ? `toolasha_ironCowSnapshot_${cid}` : 'toolasha_ironCowSnapshot';
    }

    /**
     * Whether Iron Cow mode is currently enabled.
     * @returns {boolean}
     */
    isEnabled() {
        return config.getSetting(IRON_COW_ENABLED_SETTING);
    }

    /**
     * The current value of every setting the mode manages, as the snapshot stores it.
     * @returns {Object} Setting id → `{type, value}`
     */
    _captureManaged() {
        const snapshot = {};
        for (const id of IRON_COW_SETTINGS) {
            const entry = config.settingsMap[id];
            if (!entry) continue;
            snapshot[id] =
                entry.type === 'checkbox'
                    ? { type: 'checkbox', value: entry.isTrue ?? false }
                    : { type: entry.type, value: entry.value };
        }
        return snapshot;
    }

    /**
     * Whether this character's snapshot is damaged on disk, as opposed to a read that failed for now.
     * Meaningful after a read of it failed: that read is what storage learns it from.
     * @returns {boolean}
     */
    isSnapshotDamaged() {
        const key = this._snapshotKey();
        return storage.damagedRecords().some((record) => record.store === 'settings' && record.key === key);
    }

    /**
     * Enable Iron Cow mode.
     * Saves a snapshot of current values, and only once it is stored turns the mode on and force-disables every
     * affected setting. A snapshot already there that cannot be read is never written over.
     * @returns {Promise<boolean|null>} True when on; false when the snapshot could not be read or saved, and null
     *   when the character changed meanwhile (nothing was changed in either case)
     */
    async enable() {
        const key = this._snapshotKey();
        // 1. Save snapshot of current values before forcing them off
        try {
            if (!(await storage.tryGet(key, 'settings'))) return false;
            let saved = false;
            // The settings stay editable until the mode is on, so one changed while the snapshot was being
            // written is taken in by another
            for (let attempt = 0; attempt < 5 && !saved; attempt += 1) {
                if (this._snapshotKey() !== key) return null;
                const snapshot = this._captureManaged();
                if ((await storage.setJSON(key, snapshot, 'settings', true)) === false) return false;
                saved = JSON.stringify(this._captureManaged()) === JSON.stringify(snapshot);
            }
            if (this._snapshotKey() !== key) return null;
            if (!saved) return false;
        } catch (error) {
            console.error('[IronCowMode] Saving the snapshot failed:', error);
            return false;
        }

        // 2. Force-disable each setting (fires onSettingChange callbacks automatically)
        config.setSetting(IRON_COW_ENABLED_SETTING, true);
        for (const id of IRON_COW_SETTINGS) {
            const entry = config.settingsMap[id];
            if (!entry) continue;
            const val = getIronCowDisabledValue(id);
            if (entry.type === 'checkbox') {
                config.setSetting(id, val);
            } else {
                config.setSettingValue(id, val);
            }
        }
        return true;
    }

    /**
     * Re-force every managed setting without touching the snapshot.
     *
     * For after a preset/All Off/Restore writes stored values while the mode
     * is on. Calling {@link enable} here instead would re-snapshot the
     * already-forced values and lose the user's real pre-Iron-Cow settings.
     */
    reapply() {
        if (!this.isEnabled()) return;
        for (const id of IRON_COW_SETTINGS) {
            const entry = config.settingsMap[id];
            if (!entry) continue;
            const val = getIronCowDisabledValue(id);
            if (entry.type === 'checkbox') {
                config.setSetting(id, val);
            } else {
                config.setSettingValue(id, val);
            }
        }
    }

    /**
     * Bring a mode switched on by an older build up to the current list. A setting added to
     * {@link IRON_COW_SETTINGS} after the mode was enabled is in no snapshot and was never
     * forced, so its row would read locked while it stays on. Record its current value — still
     * the player's own — then force the list again. Settings already snapshotted are untouched.
     * @returns {Promise<void>}
     */
    async reconcile() {
        if (!this.isEnabled()) return;
        const key = this._snapshotKey();
        // tryGet, not getJSON: an unreadable snapshot must not look absent, or it would be
        // rebuilt from the forced values and the player's originals lost
        const read = await storage.tryGet(key, 'settings');
        if (!read) return;
        // A character switch during the read makes this the wrong character's snapshot
        if (this._snapshotKey() !== key) return;
        const stored = read.found ? storage.parseJSON(read.value, key, null) : null;
        const snapshot = stored && typeof stored === 'object' ? { ...stored } : {};
        let added = false;
        for (const id of IRON_COW_SETTINGS) {
            if (Object.prototype.hasOwnProperty.call(snapshot, id)) continue;
            const entry = config.settingsMap[id];
            if (!entry) continue;
            snapshot[id] =
                entry.type === 'checkbox'
                    ? { type: 'checkbox', value: entry.isTrue ?? false }
                    : { type: entry.type, value: entry.value };
            added = true;
        }
        if (!added) return;
        // Forcing a setting the stored snapshot does not hold would lose the player's value
        if ((await storage.setJSON(key, snapshot, 'settings', true)) === false) return;
        // The arriving character's settings are not this snapshot's; its own load reconciles them
        if (this._snapshotKey() !== key) return;
        this.reapply();
    }

    /**
     * Disable Iron Cow mode.
     * Turns the mode off and restores each setting to its pre-Iron-Cow value from the snapshot.
     * @returns {Promise<boolean|null>} True when off; false when the snapshot could not be read, and null when the
     *   character changed meanwhile (nothing was changed in either case)
     */
    async disable() {
        // The key is decided once, synchronously, before the first await.
        // `_snapshotKey()` reads the *current* character, and this method spans
        // two storage round-trips — a character switch landing between them (the
        // player toggles the mode off just as the switch goes through) would
        // otherwise have the delete below aimed at the arriving character's
        // snapshot while the departing character's is left orphaned. Same
        // capture-before-await discipline as `dungeon-tracker.js`'s scoped
        // writes.
        const key = this._snapshotKey();
        // tryGet, not getJSON: a snapshot that could not be read must not look absent, or the mode would go off
        // with every setting left forced
        const read = await storage.tryGet(key, 'settings');
        if (!read) return false;
        // The settings in hand are the arriving character's now, and this snapshot is not theirs
        if (this._snapshotKey() !== key) return null;
        const snapshot = read.found ? storage.parseJSON(read.value, key, null) : null;
        // Off and restored with no await between, so nothing sees the mode off over forced settings
        config.setSetting(IRON_COW_ENABLED_SETTING, false);
        if (snapshot) {
            for (const [id, entry] of Object.entries(snapshot)) {
                if (!IRON_COW_SETTINGS.has(id)) continue;
                const configEntry = config.settingsMap[id];
                if (!configEntry) continue;
                if (entry.type === 'checkbox') {
                    config.setSetting(id, entry.value);
                } else {
                    config.setSettingValue(id, entry.value);
                }
            }
            // null, not a delete: sync carries whole keys, so a deleted snapshot is still in the gist and a
            // sibling tab's pull would write it back. A null is a newer value the whole-key rule carries, and
            // every reader (`reconcile`, this method) treats it as absent. Only when there was one to clear.
            await storage.set(key, null, 'settings', true);
        }
        return true;
    }

    /**
     * Turn the mode off and leave every setting as the mode forced it, for a snapshot damaged on disk: without
     * this the player could never leave the mode. The snapshot is left alone; a sync repair may still bring it back.
     * @returns {boolean} Whether the mode was turned off
     */
    disableWithoutRestoring() {
        if (!this.isSnapshotDamaged()) return false;
        config.setSetting(IRON_COW_ENABLED_SETTING, false);
        return true;
    }
}

const ironCowMode = new IronCowMode();
export default ironCowMode;

/**
 * Whether Iron Cow mode currently owns the pricing settings, so a `pricingSide`
 * dropdown (Settings, What's New, or anywhere else one is built with
 * {@link createPricingSideSelect}) must neither respond nor write. The mode
 * locks the keys behind the rows — `profitCalc_pricingMode` and the per-side
 * patient ticks — which is where the question has to be asked: a `pricingSide`
 * row has an id of its own that is never in {@link IRON_COW_SETTINGS}.
 *
 * Exposed here, the module that owns both the lock state and the set it is
 * keyed against, so every surface that builds a pricing dropdown asks the same
 * question instead of each re-deriving it.
 * @returns {boolean} True while the mode holds the pricing settings
 */
export function pricingRowsLocked() {
    return ironCowMode.isEnabled() && IRON_COW_SETTINGS.has(PRICING_MODE_SETTING);
}
