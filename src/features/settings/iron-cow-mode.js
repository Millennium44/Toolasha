/**
 * Iron Cow Mode
 * Force-disables and locks all market/profit-related settings for players
 * who have no marketplace access.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import settingsStorage from '../../core/settings-storage.js';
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
 * Snapshot entry naming the turn-on that took it, so clearing a restored snapshot cannot take one another tab has
 * since stored with the same values. Not a setting id: every reader, older builds included, passes over it.
 */
const TAKEN_BY = '_takenBy';

/**
 * The complete set of setting IDs that are force-disabled in Iron Cow mode.
 */
export const IRON_COW_SETTINGS = new Set([
    // Market UI (all market_* keys + related)
    'marketFilter',
    'marketSort',
    'fillMarketOrderPrice',
    'market_autoFillSellStrategy',
    'market_priceChecks',
    'market_skipLowSellOffers',
    'market_autoFillBuyStrategy',
    'market_autoClickMax',
    'market_instantOrderGap',
    'market_priceSlipCheck',
    'market_priceSlipPercent',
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
    // Skill-page buttons that flip the pricing, craft-upgrade and sell-tax settings Iron Cow already locks
    'actionPanel_showPricingMode',
    'actionPanel_showSellTaxToggle',
    'itemTooltip_alchemyInsteadOfBuying',
    'itemTooltip_alchemyInsteadOfSelling',
    'itemTooltip_craftInsteadOfSelling',
    'dungeonShopPlanner',
    // Inventory value display
    'invSort_netOfTax',
    // Missing materials marketplace button
    'actions_missingMaterialsButton',
    'actions_missingMaterialsButton_ignoreQueue',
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
    // Books an Iron Cow character cannot buy
    // Color settings for market-only UI elements
    'color_queueLength_known',
    'color_queueLength_estimated',
    // Opens the marketplace, or compares prices to buy at
    'inventoryDoubleClickMarket',
    'actions_arbitrageBoard',
    'market_itemFinder',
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
 * Cow valuations still feed). Later ids were unlocked by the maintainer's choice.
 */
export const IRON_COW_UNLOCKED_PRICED = new Set([
    // Half of it is the belt-scaled line values, which need no price
    'talismanTooltip',
    // Net worth tracks account progress, marketplace or not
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
    'alchemyLossCheck',
    'actions_budgetCalculator',
    'actions_costSummary',
    'actionPanel_bestCraftingPlan',
    'taskEfficiencyRating',
    'guildCreditValue',
    'houseUpgradeCosts',
    'skillingOptimizer',
    'profitCalc_liquidityCap',
    'profitCalc_liquidityCapBuying',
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
    'patchChanges',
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
    // Figures about what the character holds, makes and does, which need no marketplace
    'inv_valueBadges',
    'invCategoryTotals',
    'invWorth',
    'alchemy_profitDisplay',
    'actionPanel_showProfitDetail',
    'actionPanel_showProfitPerHour_gathering',
    'actionPanel_showProfitPerHour_production',
    'actionPanel_foragingTotal',
    'actionPanel_hideNegativeProfit',
    'itemTooltip_expectedValue',
    'expectedValue_showDrops',
    'expectedValue_respectPricingMode',
    'itemTooltip_multiActionProfit',
    'itemTooltip_prices',
    'itemTooltip_profit',
    'itemTooltip_detailedProfit',
    'actionQueue_showValue',
    'actionQueue_valueMode',
    'shopTokenValues',
    'taskProfitCalculator',
    'networkAlert',
    'color_invBadge_ask',
    'color_invBadge_bid',
    'itemTooltip_selfUseAlchemy',
    'itemTooltip_selfUseKeepChip',
    'market_showPhiloCalculator',
    'enhanceSim_planBestProtection',
    'alchemy_openBestAction',
    'actionPanel_showCraftToggle',
    'profitCalc_keyPricingMode',
    'labyrinthShopPrices',
    'guildTrialTmAbilities',
]);

/**
 * Settings the mode forced off in released builds and no longer locks. In data an older build wrote with the mode
 * on, their values are the mode's, not the player's.
 */
export const IRON_COW_RELEASED = new Set([
    'actionPanel_foragingTotal',
    'actionPanel_hideNegativeProfit',
    'actionPanel_showCraftToggle',
    'actionPanel_showProfitDetail',
    'actionPanel_showProfitPerHour_gathering',
    'actionPanel_showProfitPerHour_production',
    'actionQueue_showValue',
    'actionQueue_valueMode',
    'alchemy_openBestAction',
    'alchemy_profitDisplay',
    'color_invBadge_ask',
    'color_invBadge_bid',
    'enhanceSim_planBestProtection',
    'expectedValue_respectPricingMode',
    'expectedValue_showDrops',
    'guildTrialTmAbilities',
    'invCategoryTotals',
    'invWorth',
    'inv_valueBadges',
    'itemTooltip_detailedProfit',
    'itemTooltip_expectedValue',
    'itemTooltip_multiActionProfit',
    'itemTooltip_prices',
    'itemTooltip_profit',
    'itemTooltip_selfUseAlchemy',
    'itemTooltip_selfUseKeepChip',
    'labyrinthShopPrices',
    'market_showPhiloCalculator',
    'networkAlert',
    'networth',
    'networth_abilityBooksAsInventory',
    'networth_highEnhancementMinLevel',
    'networth_highEnhancementUseCost',
    'networth_historyChart',
    'networth_includeCowbells',
    'networth_includeGuildCredits',
    'networth_includeGuildTokens',
    'networth_includeLabyrinthTokens',
    'networth_includeTaskTokens',
    'profitCalc_keyPricingMode',
    'shopTokenValues',
    'taskProfitCalculator',
]);

/** Every setting the mode forces or has forced */
export const IRON_COW_EVER_FORCED = new Set([...IRON_COW_SETTINGS, ...IRON_COW_RELEASED]);

/**
 * When this device first gave this character its released settings back: a settings history copy from before then
 * holds the mode's values for them. Device-local, as the history is.
 * @param {string} characterId
 * @returns {string}
 */
const ownSinceKey = (characterId) => `toolasha_local_ironCowOwnSince_${characterId}`;

/**
 * @param {string} characterId
 * @returns {Promise<number|null>} Epoch ms, or null when not known
 */
export async function ironCowOwnSince(characterId) {
    const at = await storage.get?.(ownSinceKey(characterId), 'settings', null);
    return Number.isFinite(at) ? at : null;
}

/**
 * Settings to copy from another character, with the released ones as its player had them. An older build's snapshot
 * still holds their originals; with the mode on and no readable snapshot they cannot be told from the mode's, and
 * are left out of the copy.
 * @param {Object} map - The source's stored map
 * @param {{found: boolean, value: *}|null} read - `tryGet` of the source's snapshot
 * @returns {{map: Object, hold: string[]}} The map to copy, and the ids the target keeps its own values of
 */
export function ownValuesOfCopied(map, read, key) {
    const on = map[IRON_COW_ENABLED_SETTING];
    if (!(on?.isTrue ?? on?.value)) return { map, hold: [] };
    const snapshot = read?.found ? storage.parseJSON(read.value, key, null) : null;
    if (!snapshot || typeof snapshot !== 'object') return { map, hold: [...IRON_COW_RELEASED] };
    const own = { ...map };
    for (const id of IRON_COW_RELEASED) {
        const entry = map[id];
        const original = snapshot[id];
        if (!entry || !original || typeof original !== 'object') continue;
        const field = Object.hasOwn(entry, 'value') ? 'value' : 'isTrue';
        if (entry[field] === getIronCowDisabledValue(id)) own[id] = { ...entry, [field]: original.value };
    }
    return { map: own, hold: [] };
}

/**
 * Dropped from the locked set before a dropped id got its value back. Their rows have been unlocked since, so a
 * value at the forced one may be the player's own by now, and an old snapshot must not write over it.
 */
const NOT_GIVEN_BACK = new Set([
    'actionPanel_showProfitPerHour',
    'combatStats_keyPricing',
    'invBadgePrices',
    'invSort_badgesOnNone',
    'invSort_showBadges',
    'market_historyClock',
    'market_listingDateFormat',
    'market_listingTimeFormat',
    'market_showEstimatedListingAge',
    'market_showListingAge',
    'market_showTopOrderAge',
    'profitCalc_patientTick',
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

/**
 * @param {string} settingId
 * @param {*} value
 * @returns {boolean} Whether this is the value the mode forces
 */
export function isIronCowForcedValue(settingId, value) {
    return value === getIronCowDisabledValue(settingId);
}

class IronCowMode {
    /** Unsubscribers of {@link IronCowMode#_dropOnOwnChange} */
    _offOwnChange = [];

    /** Released settings the last {@link IronCowMode#enable} wrote back */
    givenBackOnEnable = [];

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
     * The originals in a snapshot already stored that were never put back.
     *
     * A snapshot is cleared when the mode goes off, so one still there while the mode is off is either a leftover
     * or the only copy of originals that were never put back. It is the second when every setting it would change
     * is still at the value the mode forces; those originals are then kept. Any other state is the player's own
     * settings, and a stale copy must not bring back what they have since changed.
     * @param {Object} current - From `_captureManaged`
     * @param {*} raw - The stored snapshot, as read
     * @returns {Object} Setting id → `{type, value}`; empty when there are none
     */
    _unrestoredOriginals(current, raw) {
        const stored = raw == null ? null : storage.parseJSON(raw, this._snapshotKey(), null);
        if (!stored || typeof stored !== 'object') return {};
        const moved = Object.keys(current).filter(
            (id) => stored[id] && typeof stored[id] === 'object' && stored[id].value !== getIronCowDisabledValue(id)
        );
        if (moved.some((id) => current[id].value !== getIronCowDisabledValue(id))) return {};
        const originals = Object.fromEntries(moved.map((id) => [id, stored[id]]));
        // A released setting's original is only there too; carried over, it is given back once the mode is on
        const released = Object.keys(stored).filter((id) => {
            const entry = config.settingsMap[id];
            if (!IRON_COW_RELEASED.has(id) || !entry || !stored[id] || typeof stored[id] !== 'object') return false;
            return stored[id].value !== getIronCowDisabledValue(id);
        });
        const forced = (id) => {
            const entry = config.settingsMap[id];
            const value = entry.type === 'checkbox' ? (entry.isTrue ?? false) : entry.value;
            return value === getIronCowDisabledValue(id);
        };
        for (const id of released.filter(forced)) originals[id] = stored[id];
        return originals;
    }

    /**
     * Whether the settings in hand can no longer be acted on for the character a change was started for: another
     * character's, emptied for a switch whose id has not moved yet, or never read.
     * @param {string} key - `_snapshotKey()` when the change started
     * @returns {boolean}
     */
    _settingsGone(key) {
        return this._snapshotKey() !== key || Boolean(config.isSettingsReloading?.());
    }

    /**
     * Enable Iron Cow mode.
     * Saves a snapshot of current values, and only once it is stored turns the mode on and force-disables every
     * affected setting. A snapshot already there is never written over unread, unless it is damaged on disk and
     * so holds nothing that could still be read.
     * @returns {Promise<boolean|null>} True when on; false when the player's settings or the snapshot could not be
     *   read or saved, and null when the character changed, or something else turned the mode on, meanwhile
     *   (nothing was forced in either case)
     */
    async enable() {
        const key = this._snapshotKey();
        // The map holds nothing, or defaults standing in for settings that could not be read
        if (config.isSettingsReloading?.()) return false;
        let written = null;
        try {
            const read = await storage.tryGet(key, 'settings');
            if (this._settingsGone(key) || this.isEnabled()) return null;
            if (!read) {
                if (!this.isSnapshotDamaged()) return false;
                // Checked again and written in one transaction, so a record that reads after all is left alone
                const put = await storage.putIfDamaged(key, 'settings', this._captureManaged());
                if (this._settingsGone(key) || this.isEnabled()) return null;
                if (!put?.written) return false;
            }
            let saved = false;
            const found = { unrestored: null, written: null };
            const takenBy = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            // The settings stay editable until the mode is on, so one changed while the snapshot was being
            // written is taken in by another
            for (let attempt = 0; attempt < 5 && !saved; attempt += 1) {
                const current = this._captureManaged();
                const outcome = await storage.update(
                    key,
                    (raw) => {
                        // Decided from the snapshot found there, not from the one the first pass wrote
                        found.unrestored ??= this._unrestoredOriginals(current, raw);
                        const snapshot = { ...current, [TAKEN_BY]: takenBy };
                        for (const [id, original] of Object.entries(found.unrestored)) {
                            if (!current[id] || current[id].value === getIronCowDisabledValue(id))
                                snapshot[id] = original;
                        }
                        found.written = snapshot;
                        return snapshot;
                    },
                    'settings'
                );
                if (this._settingsGone(key) || this.isEnabled()) return null;
                if (!outcome) return false;
                saved = JSON.stringify(this._captureManaged()) === JSON.stringify(current);
            }
            if (!saved) return false;
            written = found.written;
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
        this.givenBackOnEnable = (await this._giveBack(key, written)).restored;
        return true;
    }

    /**
     * Write back the released settings a stored snapshot still holds, and take those entries out of it.
     * @param {string} key - `_snapshotKey()` the snapshot was read under
     * @param {Object|null} stored - The stored snapshot, parsed
     * @returns {Promise<{restored: string[], dropped: string[], left: number}>} `left`: entries still in it
     */
    async _giveBack(key, stored) {
        const { held, restored } = this._restoreReleased(stored);
        if (!held.length) return { restored, dropped: [], left: 0 };
        if ((await this._dropReleased(key, stored, held)) === 'written') return { restored, dropped: held, left: 0 };
        this._dropOnOwnChange(key, stored, held);
        return { restored, dropped: [], left: held.length };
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
     * Give back the player's own values of settings the mode no longer locks: any setting a snapshot holds that
     * is not in {@link IRON_COW_SETTINGS}, so taking an id off that set needs nothing more. Only a setting still
     * at the value the mode forced is written: any other value was chosen since, and stays.
     * @param {Object|null} snapshot - The stored snapshot, parsed
     * @returns {{held: string[], restored: string[]}} The released ids the snapshot holds, and those written
     */
    _restoreReleased(snapshot) {
        const held = [];
        const restored = [];
        for (const [id, original] of Object.entries(snapshot || {})) {
            if (id === TAKEN_BY || IRON_COW_SETTINGS.has(id) || NOT_GIVEN_BACK.has(id)) continue;
            const entry = config.settingsMap[id];
            if (!original || typeof original !== 'object' || !entry) continue;
            held.push(id);
            const forced = getIronCowDisabledValue(id);
            const checkbox = entry.type === 'checkbox';
            const current = checkbox ? (entry.isTrue ?? false) : entry.value;
            if (current !== forced || original.value === forced) continue;
            if (checkbox) {
                config.setSetting(id, original.value);
            } else {
                config.setSettingValue(id, original.value);
            }
            restored.push(id);
        }
        return { held, restored };
    }

    /**
     * Take restored entries out of the snapshot, once their values are on disk. Every other entry stays, and so
     * does an entry another tab has stored since.
     * @param {string} key - `_snapshotKey()` when the change started
     * @param {Object|null} from - The snapshot restored from; null when it could not be read
     * @param {string[]} ids - The released ids it held
     * @returns {Promise<'written'|'stale'|false>} `written` when they are gone, `stale` when the stored snapshot is no
     *   longer this one, false when it could not be done
     */
    async _dropReleased(key, from, ids) {
        if (!(await this._settingsLanded(key, true))) return false;
        const outcome = await storage.update(
            key,
            (raw) => {
                const current = raw == null ? null : storage.parseJSON(raw, key, null);
                if (!current || (from && current[TAKEN_BY] !== from[TAKEN_BY])) return undefined;
                if (from === null && !ids.some((id) => id in current)) return undefined;
                const next = { ...current };
                for (const id of ids) {
                    if (from === null || JSON.stringify(next[id]) === JSON.stringify(from[id])) delete next[id];
                }
                return next;
            },
            'settings'
        );
        if (!outcome) return false;
        return outcome.written ? 'written' : 'stale';
    }

    /**
     * For entries given back but not taken out of the snapshot: once the player changes one of those settings
     * themselves, drop its entry, so a later load cannot put the old value over their choice.
     * @param {string} key - `_snapshotKey()` when the reconcile started
     * @param {Object} from - The snapshot restored from
     * @param {string[]} ids - The ids still in it
     * @returns {void}
     */
    _dropOnOwnChange(key, from, ids) {
        for (const id of ids) {
            const off = config.onSettingChange?.(id, async () => {
                // Kept on a failed write, so the next change tries again
                if (this._settingsGone(key) || (await this._dropReleased(key, from, [id]))) off?.();
            });
            if (off) this._offOwnChange.push(off);
        }
    }

    /**
     * Bring a mode switched on by an older build up to the current list. A setting added to
     * {@link IRON_COW_SETTINGS} after the mode was enabled is in no snapshot and was never
     * forced, so its row would read locked while it stays on. Record its current value — still
     * the player's own — then force the list again. Settings already snapshotted are untouched.
     * A setting removed from the list gets its snapshotted value back.
     * @returns {Promise<string[]|undefined>} The released settings written back, when any entry was dealt with
     */
    async reconcile() {
        // Waits from an earlier pass; this one sets its own
        for (const off of this._offOwnChange.splice(0)) off();
        if (!this.isEnabled()) {
            await this._markOwnSince();
            return;
        }
        const key = this._snapshotKey();
        // tryGet, not getJSON: an unreadable snapshot must not look absent, or it would be
        // rebuilt from the forced values and the player's originals lost
        const read = await storage.tryGet(key, 'settings');
        if (!read) {
            // Nothing can be given back yet, and a later load must not put an original over a choice made meanwhile
            if (!this._settingsGone(key)) this._dropOnOwnChange(key, null, [...IRON_COW_RELEASED]);
            return;
        }
        // A character switch during the read makes this the wrong character's snapshot, and a mode turned off
        // meanwhile has just restored from it
        if (this._settingsGone(key) || !this.isEnabled()) return;
        const stored = read.found ? storage.parseJSON(read.value, key, null) : null;
        const snapshot = stored && typeof stored === 'object' ? { ...stored } : {};
        const { restored, dropped, left } = await this._giveBack(key, stored);
        for (const id of dropped) delete snapshot[id];
        if (this._settingsGone(key) || !this.isEnabled()) return;
        const added = Object.fromEntries(
            Object.entries(this._captureManaged()).filter(([id]) => !Object.hasOwn(snapshot, id))
        );
        // Values given back but still in the snapshot have not landed: what a load shows next may be the mode's
        if (!Object.keys(added).length) {
            if (!left) await this._markOwnSince();
            return restored;
        }
        // Added to what is stored now, and only while that is the snapshot read above: one another tab took or
        // cleared meanwhile holds the originals, or says the mode went off there
        const outcome = await storage.update(
            key,
            (raw) => {
                const current = raw == null ? null : storage.parseJSON(raw, key, null);
                const now = current && typeof current === 'object' ? current : null;
                if (Boolean(now) !== Boolean(stored && typeof stored === 'object')) return undefined;
                if (now?.[TAKEN_BY] !== stored?.[TAKEN_BY]) return undefined;
                return { ...added, ...now };
            },
            'settings'
        );
        // Forcing a setting the stored snapshot does not hold would lose the player's value
        if (!outcome?.written) return restored;
        // The arriving character's settings are not this snapshot's; its own load reconciles them
        if (this._snapshotKey() !== key) return;
        this.reapply();
        if (!left) await this._markOwnSince();
        return restored;
    }

    /**
     * Record, once, when this character's released settings became the player's own here.
     * @returns {Promise<void>}
     */
    async _markOwnSince() {
        const cid = dataManager.getCurrentCharacterId?.();
        if (!cid || config.isSettingsReloading?.()) return;
        try {
            await storage.update?.(
                ownSinceKey(cid),
                (at) => (Number.isFinite(at) ? undefined : Date.now()),
                'settings'
            );
        } catch (error) {
            console.error('[IronCowMode] Recording the release moment failed:', error);
        }
    }

    /**
     * Disable Iron Cow mode.
     * Restores each setting to its pre-Iron-Cow value from the snapshot and turns the mode off, then clears the
     * snapshot once those settings are on disk.
     * @param {{onOff?: () => void}} [options] - `onOff`: called as soon as the mode is off and the settings are
     *   back, before the wait for them to be saved
     * @returns {Promise<boolean|null>} True when off; false when the snapshot could not be read, and null when the
     *   character changed meanwhile (nothing was changed in either case)
     */
    async disable({ onOff } = {}) {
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
        // The settings in hand are not the ones this snapshot was taken from, or there are none to restore into
        if (this._settingsGone(key)) return null;
        const snapshot = read.found ? storage.parseJSON(read.value, key, null) : null;
        // Each of these queues its own save, in this order. The mode goes off last, so a reload part-way finds it
        // still on, with the snapshot, and turning it off again restores the rest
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
            // Turned off before the reconcile gave them back: this snapshot is about to be cleared
            this._restoreReleased(snapshot);
        }
        config.setSetting(IRON_COW_ENABLED_SETTING, false);
        onOff?.();
        if (snapshot && (await this._settingsLanded(key))) {
            // null, not a delete: sync carries whole keys, so a deleted snapshot is still in the gist and a
            // sibling tab's pull would write it back. A null is a newer value the whole-key rule carries, and
            // every reader (`reconcile`, this method) treats it as absent. Only the snapshot restored from:
            // another tab may have turned the mode on again meanwhile, and stored its own.
            const restored = JSON.stringify(read.value);
            await storage.update(
                key,
                (current) => (JSON.stringify(current) === restored ? null : undefined),
                'settings'
            );
        }
        return true;
    }

    /**
     * Wait for the settings just written to reach storage, and say whether they did.
     *
     * `whenSaved` settles once every queued save has, refused ones included, and answers nothing; a refused save
     * puts its ids back among the unsaved ones first. The save asked for after it therefore carries whatever was
     * refused, and its answer is the answer for all of them.
     * @param {string} key - `_snapshotKey()` when the change started
     * @param {boolean} [on=false] - Whether the mode is meant to be on
     * @returns {Promise<boolean>} False when they were refused, or when it can no longer be told
     */
    async _settingsLanded(key, on = false) {
        // A switch drops the unsaved ids along with the map, after which a save says nothing about them. A pull
        // replaces the map too; the snapshot is then kept for nothing, which is harmless
        const map = config.settingsMap;
        const same = () => !this._settingsGone(key) && config.settingsMap === map && Boolean(this.isEnabled()) === on;
        try {
            await settingsStorage.whenSaved();
            if (!same()) return false;
            return (await config.saveSettings()) === true && same();
        } catch (error) {
            console.error('[IronCowMode] Saving the restored settings failed; keeping their snapshot:', error);
            return false;
        }
    }

    /**
     * Turn the mode off and leave every setting as the mode forced it, for a snapshot damaged on disk: without
     * this the player could never leave the mode. The snapshot is left as it is; the next turn-on replaces it.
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
