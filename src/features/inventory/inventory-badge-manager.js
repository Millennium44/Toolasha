/**
 * Inventory Badge Manager
 * Centralized management for all inventory item badges
 * Prevents race conditions with React re-renders by coordinating all badge rendering
 */

import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { calculateEnhancementPath } from '../enhancement/tooltip-enhancement.js';
import networthCache from '../networth/networth-cache.js';
import {
    benchParamsFor,
    usablePath,
    pathPartial,
    isCacheableEnhancementCost,
} from '../networth/enhancement-cost-rules.js';
import { networthBaseValue } from '../networth/networth-calculator.js';
import { validateNetworthCache } from '../networth/networth-cache-validation.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { describeChestValue } from '../../utils/chest-value-minimum.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { getKeyUnitCost } from '../../utils/key-cost.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { yieldToEventLoop } from '../../utils/background-work.js';
import { ironCowBook, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { officialValueOverride } from '../../utils/official-value-override.js';
import { reconcileBook } from '../../utils/market-values.js';
import { pricingStamp } from '../../utils/enhancement-input-pricing.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import {
    calculateDungeonTokenValue,
    calculateLabyrinthItemValue,
    DUNGEON_TOKEN_HRIDS,
    LABYRINTH_VALUED_HRIDS,
} from '../../utils/token-valuation.js';
import { buildGoldPerCredit } from '../../utils/guild-credit-pricing.js';
import { GUILD_CREDIT_HRIDS } from '../../utils/guild-credit-hrids.js';
import { isOfficialValueSource } from '../../utils/guild-credit-networth-side.js';

// How long the per-item pricing loop may run before handing the thread back.
// High-enhancement equipment runs calculateEnhancementPath (100+ ms per +20
// piece with a cold cache), so a large enhanced inventory would otherwise price
// every item in one uninterrupted macrotask — a ~1.2s main-thread freeze during
// startup. 8ms keeps a frame's worth of work per slice.
const RENDER_TIME_BUDGET_MS = 8;

/**
 * How long a pass's prices are trusted for tiles it priced, when nothing it was priced from has
 * moved since (see `_pricingFingerprint`). A backstop for any input the fingerprint does not see:
 * past it, the next pass prices every tile again, as every pass used to.
 */
const PRICED_TILE_REUSE_MS = 30_000;

/**
 * Wait after the game draws item tiles before pricing them, so a pass another trigger makes for them
 * in that time is not repeated.
 */
const NEW_TILES_DELAY_MS = 300;

/**
 * A promise together with the functions that settle it — for handing a pending result to a
 * caller from code that cannot itself `await` the work that will eventually produce it. Used by
 * `renderAllBadges()` to share one outcome across every caller that coalesces into the same
 * queued rerun, so none of them resolves before that rerun actually finishes.
 * @returns {{promise: Promise<void>, resolve: Function, reject: Function}}
 */
function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/**
 * Write one tile dataset field only when its text would change. Every write is a DOM attribute
 * mutation every page observer is handed, and a pass over an unchanged inventory used to rewrite
 * all of them (five per tile, plus a delete and re-add of `expectPrice`).
 * @param {HTMLElement} el - Item tile
 * @param {string} key - Dataset key
 * @param {number|string} value - Value, stored as its string the way a dataset assignment does
 */
function setTileData(el, key, value) {
    const text = String(value);
    if (el.dataset[key] !== text) el.dataset[key] = text;
}

/**
 * How many items a tile stands for. From 100K the game shortens the text and rounds it down to a whole
 * unit (857,771 reads "857K", 10,849,311 reads "10M"), so a shortened figure takes the stack's own count when
 * that count is less than one unit above it.
 * @param {string} text - The tile's count text
 * @param {number|undefined} held - Count of the inventory stack with the tile's item and level
 * @returns {number}
 */
export function tileCount(text, held) {
    const shown = parseItemCount(text, 0);
    const suffix = String(text || '').match(/[kmbt]/i)?.[0];
    if (!suffix || !Number.isFinite(held)) return shown;
    return held >= shown && held < shown + parseItemCount(`1${suffix}`, 0) ? held : shown;
}

/**
 * InventoryBadgeManager class manages all inventory item badges from multiple features
 */
class InventoryBadgeManager {
    constructor() {
        this.providers = new Map(); // name -> { renderFn, priority }
        this.currentInventoryElem = null;
        this.unregisterHandlers = [];
        this.repricedListeners = new Set(); // Run after a forced reprice, or newly drawn tiles, have rendered
        this.isInitialized = false;
        this.processedItems = new WeakSet(); // Track processed item containers
        this.isCalculating = false; // Guard flag to prevent recursive calls
        this.lastCalculationTime = 0; // Timestamp of last calculation
        this.CALCULATION_COOLDOWN = 250; // 250ms minimum between calculations
        this.isRendering = false; // Guard flag for renderAllBadges
        // A renderAllBadges() call that arrived while one was already in flight — the in-flight
        // pass finishes (or gives up) whatever it started with, then runs once more against the
        // *current* tiles instead of the request being silently dropped. See renderAllBadges.
        this.rerenderRequested = false;
        // The shared deferred every caller coalesced into the current queued rerun is waiting on
        // — created by the first of them, settled once that rerun actually finishes. See
        // renderAllBadges.
        this._rerenderDeferred = null;
        this.lastRenderTime = 0; // Timestamp of last render
        this.RENDER_COOLDOWN = 100; // 100ms minimum between render calls
        this.inventoryLookupCache = null; // Cached inventory lookup map
        this.inventoryLookupCacheTime = 0; // Timestamp when cache was built
        this.INVENTORY_CACHE_TTL = 500; // 500ms cache lifetime
        this.nameToHridMap = null; // Reverse lookup: item name -> HRID (built once, lazy)
        // Tiles the last passes priced, with what each tile showed then (see `_tileSignature`). A pass
        // whose inputs match the last completed one's skips a tile that still shows the same thing:
        // an items_updated is followed by a custom-tabs layout pass, the sort, the badge prices and
        // the category totals each asking for a pass, and an item popper asks twice (open and close).
        this._pricedTiles = new WeakMap();
        /** {fingerprint, at} of the last completed pricing pass, or null */
        this._lastPricing = null;
        // Bumped by the events that move a tile's price without the market's priceVersion moving
        this._itemsVersion = 0; // items_updated (the lookup cache below is keyed on it as well)
        this._repriceEpoch = 0; // a forced reprice: value source, game value map, pricing settings
        this._settingsEpoch = 0; // any setting at all
        this._watchingSettings = false;
        // A chest tile was priced while expected values were still being worked out
        this._pricedWithoutEv = false;
    }

    /**
     * Initialize badge manager
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Watch for inventory panel
        const unregister = domObserver.onClass('InventoryBadgeManager', 'Inventory_items', (elem) => {
            this.currentInventoryElem = elem;
        });
        this.unregisterHandlers.push(unregister);

        // Tiles the game draws inside an inventory that stays mounted: a category unfolded, the filter box
        // cleared. Nothing else announces them, and they stayed unpriced, unbadged and out of the sort until
        // the inventory next changed. Skipped when another pass has priced them by the time this runs.
        let newTilesTimer = null;
        const renderNewTiles = async () => {
            // A pass under way is usually pricing them: look again once it is over
            if (this.isRendering) {
                newTilesTimer = setTimeout(renderNewTiles, NEW_TILES_DELAY_MS);
                return;
            }
            newTilesTimer = null;
            const unpriced = '[class*="Item_itemContainer"]:not([data-ask-value])';
            if (this.providers.size === 0 || !this.currentInventoryElem?.querySelector(unpriced)) return;
            // Another pass may have run since these tiles were drawn without seeing them, and nothing asks
            // again: the cooldowns must not drop this request
            this.lastCalculationTime = 0;
            this.lastRenderTime = 0;
            try {
                await this.renderAllBadges();
            } catch (error) {
                console.error('[InventoryBadgeManager] Render of newly drawn tiles failed:', error);
                return;
            }
            this._notifyRepriced();
        };
        this.unregisterHandlers.push(
            domObserver.onClass('InventoryBadgeManagerTiles', 'Item_itemContainer', (tile) => {
                if (newTilesTimer !== null || !this.currentInventoryElem?.contains(tile)) return;
                newTilesTimer = setTimeout(renderNewTiles, NEW_TILES_DELAY_MS);
            })
        );
        this.unregisterHandlers.push(() => {
            clearTimeout(newTilesTimer);
            newTilesTimer = null;
        });

        // Check if inventory is already open. @run-at document-start: an inventory rendered
        // before the shared observer attaches to document.body is invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        // A provider can already be registered: a settings load starts the price badges ahead of this
        // manager, their first request finds no inventory here and is dropped, so it is made now.
        this.unregisterHandlers.push(
            domObserver.onReady('InventoryBadgeManagerCatchUp', () => {
                const existingInv = document.querySelector('[class*="Inventory_items"]');
                if (existingInv && !this.currentInventoryElem) {
                    this.currentInventoryElem = existingInv;
                    renderNewTiles();
                }
            })
        );

        // Watch for MuiTooltip-popperInteractive closing (item click popup) and re-render badges.
        // When an inventory item is clicked, the game shows an interactive popper.
        // When that popper closes, React may have re-rendered the item container, wiping badges.
        // One pending render serves an open and a close that land together. The render re-badges the
        // tiles React rebuilt; their prices are reused when nothing they are priced from has moved.
        let popperTimer = null;
        // The render runs 50 ms after the LAST event: a close that lands after an open must not be
        // rendered before React has rebuilt the tiles, or the render wipes badges it cannot redraw
        const schedulePopperRender = () => {
            if (popperTimer !== null) clearTimeout(popperTimer);
            popperTimer = setTimeout(() => {
                popperTimer = null;
                this.renderAllBadges();
            }, 50);
        };
        const unwatchPopper = createMutationWatcher(
            document.body,
            (mutations) => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (node.nodeType !== Node.ELEMENT_NODE) continue;
                        if (node.classList?.contains('MuiTooltip-popperInteractive')) {
                            schedulePopperRender();
                            return;
                        }
                    }
                    for (const node of mutation.removedNodes) {
                        if (node.nodeType !== Node.ELEMENT_NODE) continue;
                        if (node.classList?.contains('MuiTooltip-popperInteractive')) {
                            schedulePopperRender();
                            return;
                        }
                    }
                }
            },
            { childList: true }
        );
        this.unregisterHandlers.push(unwatchPopper);
        this.unregisterHandlers.push(() => {
            clearTimeout(popperTimer);
            popperTimer = null;
        });

        // What a tile's price is read from besides the market and the tile itself (see
        // _pricingFingerprint): the inventory, and every setting
        const onItemsUpdated = () => {
            this._itemsVersion += 1;
        };
        dataManager.on('items_updated', onItemsUpdated);
        this.unregisterHandlers.push(() => dataManager.off('items_updated', onItemsUpdated));
        if (typeof config.onAnySettingChange === 'function') {
            const offSettings = config.onAnySettingChange(() => {
                this._settingsEpoch += 1;
            });
            this._watchingSettings = true;
            this.unregisterHandlers.push(() => {
                offSettings?.();
                this._watchingSettings = false;
            });
        }
        // A settings load (a sync pull, an import, a copy from another character, the mirror restore)
        // swaps the whole map without firing the any-setting channel
        if (typeof config.onSettingsLoaded === 'function') {
            const offLoaded = config.onSettingsLoaded(() => {
                this._settingsEpoch += 1;
            });
            this.unregisterHandlers.push(() => {
                if (typeof offLoaded === 'function') offLoaded();
            });
        }
        // The value source decides how +13 and above equipment is priced, and the game's value map
        // (hourly, on its own message) feeds it in official-value mode and fills empty or stale books in
        // order-book mode. Either change must reprice every tile rather than wait for the next inventory
        // event. market-values.js swaps its cache on that message at import, so it has run by now.
        const reprice = async (why) => {
            this._repriceEpoch += 1;
            this.invalidateCache();
            this.lastCalculationTime = 0;
            this.lastRenderTime = 0;
            try {
                await this.renderAllBadges();
            } catch (error) {
                console.error(`[InventoryBadgeManager] Re-render after ${why} failed:`, error);
                return;
            }
            // Tiles now carry the new values; anything ordered or totalled by them redoes its pass
            this._notifyRepriced();
        };
        this.unregisterHandlers.push(
            config.onSettingChange('networth_valueSource', () => reprice('value source change'))
        );
        // Dungeon token values read these: the pricing side, whether the expected-value setting
        // respects it, and the patient ticks
        for (const key of [
            'profitCalc_pricingMode',
            'expectedValue_respectPricingMode',
            // A chest tile is its contents less the key, priced this way
            'profitCalc_keyPricingMode',
            // How an iron cow's items are valued
            'profitCalc_ironCowValuation',
            // Token values (and every other market-priced tile) are taken net of tax under this one
            'invSort_netOfTax',
            // Guild credit tiles are valued only while this is on
            'networth_includeGuildCredits',
            // Labyrinth token and seal tiles are valued only while this is on
            'networth_includeLabyrinthTokens',
            // Task Crystal tiles likewise
            'networth_includeTaskTokens',
            ...PATIENT_TICK_SETTING_KEYS,
        ]) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => reprice('token pricing setting change')));
        }
        const onMarketValues = () => reprice('game value refresh');
        dataManager.on('market_item_values_updated', onMarketValues);
        this.unregisterHandlers.push(() => dataManager.off('market_item_values_updated', onMarketValues));
        // The calculator can finish after the first tiles are drawn, and a chest priced meanwhile would
        // keep no value until something else moved
        const onExpectedValues = () => {
            if (!this._pricedWithoutEv) return;
            this._pricedWithoutEv = false;
            reprice('expected values ready');
        };
        dataManager.on('expected_value_initialized', onExpectedValues);
        this.unregisterHandlers.push(() => dataManager.off('expected_value_initialized', onExpectedValues));
    }

    /**
     * Run the callbacks registered through {@link onRepriced}.
     * @private
     */
    _notifyRepriced() {
        for (const listener of [...this.repricedListeners]) {
            try {
                listener();
            } catch (error) {
                console.error('[InventoryBadgeManager] Repriced listener failed:', error);
            }
        }
    }

    /**
     * Run a callback after a forced reprice (value source change, game value refresh), or the pricing of
     * tiles the game drew in an open inventory, has rendered.
     * @param {Function} listener
     * @returns {Function} Unsubscribe
     */
    onRepriced(listener) {
        this.repricedListeners.add(listener);
        return () => this.repricedListeners.delete(listener);
    }

    /**
     * Register a badge provider
     * @param {string} name - Unique provider name
     * @param {Function} renderFn - Function(itemElem) that renders badges for an item
     * @param {number} priority - Render order (lower = earlier, default 100)
     */
    registerProvider(name, renderFn, priority = 100) {
        this.providers.set(name, { renderFn, priority });

        // Clear processed tracking when new provider registers
        // This ensures items get re-rendered with all providers
        this.clearProcessedTracking();
    }

    /**
     * Unregister a badge provider
     * @param {string} name - Provider name
     */
    unregisterProvider(name) {
        this.providers.delete(name);
    }

    /**
     * Clear processed tracking (forces re-render on next pass)
     */
    clearProcessedTracking() {
        this.processedItems = new WeakSet();
    }

    /**
     * Forget the inventory lookup after an items_updated, and nothing else. A tile whose stack changed
     * is repriced by the next pass, which also drops that tile's processed mark; a tile whose stack did
     * not keeps its badges, which a full invalidateCache() redrew for every tile on every update.
     */
    invalidateInventoryLookup() {
        this.inventoryLookupCache = null;
        this.inventoryLookupCacheTime = 0;
    }

    /**
     * Invalidate caches so next renderAllBadges() uses fresh data.
     * Call this when inventory contents change (items_updated events).
     */
    invalidateCache() {
        this.inventoryLookupCache = null;
        this.inventoryLookupCacheTime = 0;
        this.clearProcessedTracking();
    }

    /**
     * Render all badges on all items from all providers.
     *
     * A call that arrives while a render is already in flight used to just return — silently, as
     * if the work were done. Live symptom (Codex P1): switch native tabs while the initial render
     * is still pricing the previous tab's tiles, and this early return means the switch's own
     * request never runs at all. The original render keeps iterating item containers it captured
     * before the switch, which the game's own re-render has by then removed from the document, so
     * it prices detached tiles nobody can see; the new tab's tiles are never priced by anyone,
     * and stay unbadged/unsorted until some unrelated later event happens to trigger a refresh.
     *
     * A request that arrives mid-render is not dropped: it sets `rerenderRequested`, and the
     * in-flight render (once it finishes — or, from the caller's side, gives up on via
     * `withBoundedWait`) runs once more against `this.currentInventoryElem`'s *current* children,
     * which is whichever tab is showing by the time it actually runs. Bounded and not a busy loop:
     * `_runRenderAllBadges` only re-enters itself once per request that arrived during its own
     * run, so the chain's length tracks real requests, not how long a render happens to take.
     *
     * Codex P1 (round two): that first fix still resolved a coalesced caller's own promise right
     * away, before the rerun it asked for had run at all — Inventory Sort's background price
     * refresh awaits this call and reapplies tile order once it resolves, so a caller who
     * coalesced into a queued rerun would get an "it's done" signal, and correct the order from
     * *stale* data, before the rerun had priced anything. Every caller that coalesces into the
     * same queued rerun now shares one promise (`_rerenderDeferred`), settled only once that
     * rerun itself completes.
     */
    async renderAllBadges() {
        if (!this.currentInventoryElem) return;

        // Queue a request that lands during an in-flight render before the cooldown can drop it:
        // the cooldown is measured from that render's start, so a request in its first moments
        // (e.g. the popper-close refresh after React replaces a tile) would otherwise be lost.
        // Prevent concurrent renders. Checked (and `lastRenderTime` advanced) only
        // once a render is actually about to start: a call that bails here because
        // another render is already running must not consume the cooldown, or a
        // burst of triggers arriving while a render is in flight (each one moving
        // `lastRenderTime` forward without rendering anything) pushes every
        // request that follows outside the window too — including the one after
        // the in-flight render finishes, which then has to wait out a cooldown
        // measured from a render that never happened.
        if (this.isRendering) {
            this.rerenderRequested = true;
            if (!this._rerenderDeferred) {
                this._rerenderDeferred = createDeferred();
            }
            return this._rerenderDeferred.promise;
        }

        // Cooldown check for renderAllBadges
        const now = Date.now();
        const timeSinceLastRender = now - this.lastRenderTime;
        if (timeSinceLastRender < this.RENDER_COOLDOWN) {
            return;
        }

        await this._runRenderAllBadges();
    }

    /**
     * The guarded body of `renderAllBadges()`, including its own coalesced rerun. Bypasses the
     * cooldown/isRendering checks in the public method on purpose: a rerun exists specifically to
     * correct a render that already ran (or gave up) while stale, so it must not be blocked by
     * the same gate that a fresh, unrelated call is subject to.
     * @param {boolean} [force] - Passed through to `calculatePricesForAllItems` — see there.
     * @private
     */
    async _runRenderAllBadges(force = false) {
        this.lastRenderTime = Date.now();
        this.isRendering = true;

        // Recorded rather than left to propagate through the `finally` below (Codex P2): letting
        // it propagate straight out skipped the `rerenderRequested` drain entirely, so a request
        // that had coalesced while this pass was failing would be lost along with the error.
        let renderError = null;
        try {
            // Calculate prices for all items
            await this.calculatePricesForAllItems(force);

            const itemElems = this.currentInventoryElem.querySelectorAll('[class*="Item_itemContainer"]');

            // Sort providers by priority
            const sortedProviders = Array.from(this.providers.entries()).sort((a, b) => a[1].priority - b[1].priority);

            for (const itemElem of itemElems) {
                // Check if already processed AND badges still exist
                // React can destroy inner content while keeping container reference
                // Skip only if processed AND badges still exist
                if (this.processedItems.has(itemElem) && this.itemHasBadges(itemElem)) {
                    continue;
                }

                // Call each provider's render function for this item
                for (const [name, { renderFn }] of sortedProviders) {
                    try {
                        renderFn(itemElem);
                    } catch (error) {
                        console.error(`[InventoryBadgeManager] Error in provider "${name}":`, error);
                    }
                }

                // Mark as processed
                this.processedItems.add(itemElem);
            }
        } catch (error) {
            renderError = error;
        } finally {
            // Clear rendering guard even on error so later renders are not blocked forever
            this.isRendering = false;
        }

        if (this.rerenderRequested) {
            this.rerenderRequested = false;
            // Claimed before recursing: a request that coalesces into a *further* rerun (arriving
            // while this one runs) creates its own fresh deferred, and must not settle this one.
            const deferred = this._rerenderDeferred;
            this._rerenderDeferred = null;
            try {
                // Bypasses the calculation cooldown too (Codex P2): this rerun exists to price
                // tiles a render that just finished never got to, and a cooldown measured from
                // that same render would otherwise silently skip it.
                await this._runRenderAllBadges(true);
                deferred?.resolve();
            } catch (rerunError) {
                deferred?.reject(rerunError);
                // The original pass's own failure, if it had one, still takes priority below —
                // this rerun's failure only needs to reach whoever was waiting on it specifically.
                if (!renderError) throw rerunError;
            }
        }

        if (renderError) throw renderError;
    }

    /**
     * Calculate prices for all items in inventory.
     * @param {boolean} [force] - Skip the calculation cooldown. Used only by the coalesced rerun
     *   in `_runRenderAllBadges`: that rerun exists specifically to price tiles a render that
     *   finished (or gave up) moments ago never got to, so a cooldown measured from that same
     *   moment would otherwise silently skip it — see Codex P2 on PR 204. `isCalculating` is
     *   still checked either way, so two calculations never run concurrently.
     */
    async calculatePricesForAllItems(force = false) {
        if (!this.currentInventoryElem) return;

        // Prevent recursive calls
        if (this.isCalculating) {
            return;
        }

        // Cooldown check - prevent spamming during rapid events
        const now = Date.now();
        const timeSinceLastCalc = now - this.lastCalculationTime;
        if (!force && timeSinceLastCalc < this.CALCULATION_COOLDOWN) {
            return;
        }
        this.lastCalculationTime = now;

        this.isCalculating = true;

        try {
            const inventoryElem = this.currentInventoryElem;

            // Build inventory cache once if expired or missing (500ms TTL)
            let inventory = null;
            let inventoryLookup = null;

            const cacheAge = now - this.inventoryLookupCacheTime;
            // Never across an items_updated: a layout pass reacting to one can run before anything
            // has called invalidateCache(), and would match tiles against the old counts
            if (
                this.inventoryLookupCache &&
                cacheAge < this.INVENTORY_CACHE_TTL &&
                this.inventoryLookupCache.itemsVersion === this._itemsVersion
            ) {
                // Use cached data
                inventory = this.inventoryLookupCache.inventory;
                inventoryLookup = this.inventoryLookupCache.lookup;
            } else {
                // Rebuild cache
                inventory = dataManager.getInventory();
                if (inventory) {
                    inventoryLookup = new Map();
                    for (const item of inventory) {
                        if (item.itemLocationHrid === '/item_locations/inventory') {
                            const key = `${item.itemHrid}|${item.count}|${item.enhancementLevel || 0}`;
                            inventoryLookup.set(key, item);
                            inventoryLookup.set(`${item.itemHrid}@${item.enhancementLevel || 0}`, item);
                        }
                    }
                    // Store in cache
                    this.inventoryLookupCache = {
                        inventory,
                        lookup: inventoryLookup,
                        itemsVersion: this._itemsVersion,
                    };
                    this.inventoryLookupCacheTime = now;
                }
            }

            // One context for the whole pass, shared by every category: the batch price lookup and
            // the per-item cost memos are the same for every grid, and a stack shown twice (or two
            // tiles of one +N piece) is priced once.
            const pass = this.createPricingPass(inventory);

            // Read before any pricing, so an input that moves mid-pass leaves this pass's tiles
            // unmatched by the next one
            const fingerprint = this._pricingFingerprint();
            const previous = this._lastPricing;
            pass.reuseTiles =
                fingerprint !== null &&
                previous?.fingerprint === fingerprint &&
                now - previous.at < PRICED_TILE_REUSE_MS;
            this._lastPricing = null;

            // Process each category
            for (const categoryDiv of inventoryElem.children) {
                const itemElems = categoryDiv.querySelectorAll('[class*="Item_itemContainer"]');
                await this.calculateItemPrices(itemElems, inventory, inventoryLookup, pass);
            }
            // A pass that threw never gets here, so the next one prices everything
            // A reused tile is as old as the pass that priced it, so the backstop runs from there
            if (fingerprint !== null && pass.priced === true) {
                this._lastPricing = { fingerprint, at: pass.reuseTiles ? previous.at : now };
            }
        } finally {
            // Clear guard even on error so later calculations are not blocked forever
            this.isCalculating = false;
        }
    }

    /**
     * Everything a tile's price is read from besides the tile itself, or null when some part of
     * it cannot be watched (then nothing is reused). The market's price version covers every
     * order-book patch, snapshot and custom price edit; the settings epoch every pricing setting;
     * the reprice epoch the game's value map and the value source; and the expected-value generation
     * the container values. The inventory is not in it: a tile reads only its own stack, so each
     * tile is matched against its exact inventory count instead (see calculateItemPrices).
     * @returns {string|null}
     * @private
     */
    _pricingFingerprint() {
        if (!this._watchingSettings || !Number.isFinite(marketAPI.priceVersion)) return null;
        let context = '';
        try {
            context = typeof networthCache.contextKey === 'function' ? networthCache.contextKey() : 'none';
        } catch {
            return null;
        }
        return [
            marketAPI.priceVersion,
            marketAPI.liveSourced === true,
            this._repriceEpoch,
            this._settingsEpoch,
            expectedValueCalculator.generation,
            expectedValueCalculator.isInitialized === true,
            dataManager.getCurrentCharacterId?.() ?? '',
            dataManager.getBuffStateVersion?.() ?? '',
            // The character and enhancing bench the +N costs are priced on
            context,
            // The pricing modes, the base-item crafting and cape settings, the custom prices and the
            // game's value map, which move without an any-setting change or a market notification
            pricingStamp(),
            // How a +N piece is valued
            config.getSettingValue?.('networth_highEnhancementUseCost') ?? '',
            config.getSettingValue?.('networth_highEnhancementMinLevel') ?? '',
        ].join('|');
    }

    /**
     * What a tile shows that its price is read from: the sprite, the label, the count and the
     * enhancement level.
     * @param {HTMLElement} itemElem - Item tile
     * @returns {string}
     * @private
     */
    _tileSignature(itemElem) {
        const use = itemElem.querySelector('use');
        const href = use ? use.getAttribute('href') || use.getAttribute('xlink:href') || '' : '';
        const label = itemElem.querySelector('svg')?.getAttribute('aria-label') || '';
        const count = itemElem.querySelector('[class*="Item_count"]')?.textContent || '';
        const level = itemElem.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '';
        return `${href}|${label}|${count}|${level}`;
    }

    /**
     * Per-pass state for {@link calculateItemPrices}: the batch price lookup over the whole
     * inventory, and memos for the per-item figures that cost the most to work out. Built once per
     * pass, so nothing it holds outlives the prices and settings it was computed from.
     * @param {Array|null} inventory - Inventory items
     * @returns {{priceCache: Map|null, enhancementCosts: Map, baseValues: Map, validated: boolean}}
     */
    createPricingPass(inventory) {
        let priceCache = null;
        if (inventory) {
            const itemsToPrice = [];
            for (const item of inventory) {
                if (item.itemLocationHrid === '/item_locations/inventory') {
                    itemsToPrice.push({
                        itemHrid: item.itemHrid,
                        enhancementLevel: item.enhancementLevel || 0,
                    });
                }
            }
            priceCache = marketAPI.getPricesBatch(itemsToPrice);
        }
        return {
            priceCache,
            // `${hrid}:${level}` -> cost, or null when no usable path prices it
            enhancementCosts: new Map(),
            // `${hrid}:${side}` -> net worth's {price, partial} for one unenhanced item
            baseValues: new Map(),
            // Whether the net-worth cost cache has been validated in this pass
            validated: false,
        };
    }

    /**
     * The enhancement cost of a +N piece, through the shared net-worth cache and this pass's memo.
     *
     * Follows net worth's rules exactly, because both read and write the same cache entries: an
     * untradable cape is costed on the valuation bench and never cached; a path with an unpriced
     * material is no figure at all (null, and not cached); a usable path whose bill is a floor is
     * cached with its partial flag, which net worth reads back with the cost. A path that cannot be
     * built is remembered across passes until a price, a setting or the character moves, so the
     * next pass does not run the search again. A cost that is a floor is noted in `pass.partialCosts`.
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {Object} pass - From {@link createPricingPass}
     * @returns {number|null} Cost, or null when no path prices it
     */
    enhancementCostFor(itemHrid, enhancementLevel, pass) {
        const memoKey = `${itemHrid}:${enhancementLevel}`;
        if (pass.enhancementCosts.has(memoKey)) return pass.enhancementCosts.get(memoKey);

        // Validated like the net-worth calculation does, so a mode, a custom price or the crafting
        // setting never leaves a cost priced under the old one. Once per pass: the check hashes the
        // whole order book and computes the pricing stamp, and nothing it reads changes mid-pass.
        if (!pass.validated) {
            validateNetworthCache({ force: false });
            pass.validated = true;
            pass.failedPaths = this._failedPathsFor(this._pricingFingerprint());
        }

        const cacheable = isCacheableEnhancementCost(itemHrid);
        let cost = cacheable ? networthCache.get(itemHrid, enhancementLevel) : null;
        let partial = cost !== null && networthCache.isPartial(itemHrid, enhancementLevel);
        if (cost === null && !pass.failedPaths?.has(memoKey)) {
            const enhancementPath = calculateEnhancementPath(itemHrid, enhancementLevel, benchParamsFor(itemHrid), {
                priceContext: 'networth',
            });
            if (usablePath(enhancementPath)) {
                cost = enhancementPath.optimalStrategy.totalCost;
                partial = pathPartial(enhancementPath);
                if (cacheable) networthCache.set(itemHrid, enhancementLevel, cost, partial);
            } else {
                pass.failedPaths?.add(memoKey);
            }
        }
        pass.enhancementCosts.set(memoKey, cost);
        if (partial) (pass.partialCosts ??= new Set()).add(memoKey);
        return cost;
    }

    /**
     * What net worth carries one unenhanced item at on this side, through this pass's memo. The bill walks a
     * recipe down to priced inputs, so a stack of tiles must not each walk it again.
     * @param {string} itemHrid - Item HRID
     * @param {'ask'|'bid'} side - Side of the book
     * @param {Object} pass - From {@link createPricingPass}
     * @returns {{price: number, partial: boolean}} Coins per item, and whether the figure is a floor
     */
    baseValueFor(itemHrid, side, pass) {
        const memoKey = `${itemHrid}:${side}`;
        let value = pass.baseValues.get(memoKey);
        if (!value) {
            value = networthBaseValue(itemHrid, side);
            pass.baseValues.set(memoKey, value);
        }
        return value;
    }

    /**
     * The set of +N pieces whose enhancement path could not be built under this pricing fingerprint.
     * A new fingerprint (a price, setting, character or inventory change) starts an empty set; a
     * fingerprint that cannot be watched keeps nothing past the pass.
     * @param {string|null} fingerprint - From {@link _pricingFingerprint}
     * @returns {Set<string>}
     * @private
     */
    _failedPathsFor(fingerprint) {
        if (fingerprint === null) {
            this._failedPaths = null;
            return new Set();
        }
        if (this._failedPaths?.fingerprint !== fingerprint) {
            this._failedPaths = { fingerprint, keys: new Set() };
        }
        return this._failedPaths.keys;
    }

    /**
     * Calculate and store prices for all items (populates dataset.askValue/bidValue)
     * @param {NodeList} itemElems - Item elements
     * @param {Array} cachedInventory - Optional cached inventory data
     * @param {Map} cachedInventoryLookup - Optional cached inventory lookup map
     * @param {Object} [pass] - From {@link createPricingPass}; built here when not given
     */
    async calculateItemPrices(itemElems, cachedInventory = null, cachedInventoryLookup = null, pass = null) {
        const gameData = dataManager.getInitClientData();
        if (!gameData) {
            console.warn('[InventoryBadgeManager] Game data not available yet');
            return;
        }

        // Use cached inventory if provided, otherwise fetch fresh
        let inventory = cachedInventory;
        let inventoryLookup = cachedInventoryLookup;

        if (!inventory || !inventoryLookup) {
            // Get inventory data for enhancement level matching
            inventory = dataManager.getInventory();
            if (!inventory) {
                console.warn('[InventoryBadgeManager] Inventory data not available yet');
                return;
            }

            // Build lookup map: itemHrid|count -> inventory item
            inventoryLookup = new Map();
            for (const item of inventory) {
                if (item.itemLocationHrid === '/item_locations/inventory') {
                    const key = `${item.itemHrid}|${item.count}|${item.enhancementLevel || 0}`;
                    inventoryLookup.set(key, item);
                    inventoryLookup.set(`${item.itemHrid}@${item.enhancementLevel || 0}`, item);
                }
            }
        }

        // All market prices in one batch, shared by every category of the pass
        const pricing = pass?.priceCache ? pass : this.createPricingPass(inventory);
        // Past the early returns: a pass that never got here priced nothing, and leaves nothing to reuse
        pricing.priced = true;
        const priceCache = pricing.priceCache;

        // Get settings for high enhancement cost mode. The expensive
        // calculateEnhancementPath path only runs when the Net Worth feature
        // is enabled — disabling that feature skips the per-item enhancement
        // simulation that can take 100+ ms for each +20 piece and freeze the
        // tab during init when the inventory has many high-enhancement items.
        const networthEnabled = config.isFeatureEnabled('networth');
        const useHighEnhancementCost = config.getSetting('networth_highEnhancementUseCost') && networthEnabled;
        const minLevel = config.getSetting('networth_highEnhancementMinLevel') || 13;

        // Currency items to skip (actual currencies, not category). The dungeon tokens are
        // handled separately below: unlike these they have a derivable gold-equivalent value.
        const currencyHrids = new Set(['/items/coin', '/items/cowbell', '/items/task_token']);

        // Gold per guild credit on each side, built on the first credit tile and reused for the rest
        let creditRates = null;

        // Read once per call rather than once per tile: both are fixed for the pass
        const netOfTax = config.getSetting('invSort_netOfTax') && !isIronCowCharacter();

        // Each tile's expectPrice mark (see inventory-unpriced.js), written once per tile and only when
        // it changes: a delete followed by a re-add was two attribute mutations per tile per pass even
        // when the mark never moved. Decided by whichever branch the tile takes, then flushed.
        let current = null;
        let expectDecided = false;
        let expectPrice = null;
        const flushExpect = () => {
            if (!current || !expectDecided) return;
            if (expectPrice === null) {
                if (current.dataset.expectPrice !== undefined) delete current.dataset.expectPrice;
            } else {
                setTileData(current, 'expectPrice', expectPrice);
            }
        };

        let sliceStart = performance.now();

        for (const itemElem of itemElems) {
            // The previous tile's mark, written now that its branch has been decided
            flushExpect();
            current = null;
            // A tile the last pass priced, still showing what it showed then, priced from the same
            // inputs: its values and mark stand as they are
            const tileSignature = this._tileSignature(itemElem);
            // The stack it was priced from, by exact count (the tile's own text is cut: "138K"). A tile
            // whose stack moved, was sold out, or changed level reads another count here and is priced;
            // one whose pricing never reached its count (a branch before it) is reused only while the
            // inventory has not moved at all
            const record = this._pricedTiles.get(itemElem);
            if (
                pricing.reuseTiles === true &&
                itemElem.dataset.askValue !== undefined &&
                record?.signature === tileSignature &&
                (record.stackKey === undefined
                    ? record.itemsVersion === this._itemsVersion
                    : inventoryLookup.get(record.stackKey)?.count === record.stackCount)
            ) {
                continue;
            }
            const priced = { signature: tileSignature, itemsVersion: this._itemsVersion };
            this._pricedTiles.set(itemElem, priced);
            // Priced afresh, so its badges are drawn again: a tile the render already badged is
            // otherwise skipped, and a market move (no items_updated, no invalidateCache) left the
            // stack badge, the per-item badges and the category total on the old price
            this.processedItems.delete(itemElem);
            current = itemElem;
            expectDecided = false;
            expectPrice = null;
            // A tile repriced from scratch loses a partial mark the last pass gave it
            if (itemElem.dataset.partialValue !== undefined) delete itemElem.dataset.partialValue;
            // and the same for the unpriced chest key marks
            if (itemElem.dataset.keyUnpricedAsk !== undefined) delete itemElem.dataset.keyUnpricedAsk;
            if (itemElem.dataset.keyUnpricedBid !== undefined) delete itemElem.dataset.keyUnpricedBid;
            // Cooperative time-slicing: hand the thread back once a slice runs
            // long so the expensive enhancement-cost path below cannot freeze the
            // page in one contiguous macrotask (see RENDER_TIME_BUDGET_MS). Every
            // item is still priced — the work is spread, not skipped — so the
            // dataset every consumer reads ends up exactly as it would have.
            if (performance.now() - sliceStart > RENDER_TIME_BUDGET_MS) {
                await yieldToEventLoop();
                sliceStart = performance.now();
            }

            // Get item HRID from the icon's <use> sprite reference, not the translatable
            // aria-label — the label is rendered in whatever language the player has
            // selected in-game, while the sprite href is a stable internal asset ID
            // (e.g. #radiant_fiber), so this works regardless of locale. The name map
            // remains only as a fallback for anything the sprite doesn't resolve.
            const svg = itemElem.querySelector('svg');
            if (!svg) continue;

            // Set below only for a tile whose 0 would mean "no price" (see inventory-unpriced.js)
            expectDecided = true;

            const itemHrid =
                this.getItemHridFromContainer(itemElem, gameData) ||
                this.findItemHrid(svg.getAttribute('aria-label'), gameData);
            if (!itemHrid) {
                console.warn('[InventoryBadgeManager] Could not find HRID for item:', itemElem);
                continue;
            }

            // Skip actual currency items
            if (currencyHrids.has(itemHrid)) {
                setTileData(itemElem, 'askPrice', 0);
                setTileData(itemElem, 'bidPrice', 0);
                setTileData(itemElem, 'askValue', 0);
                setTileData(itemElem, 'bidValue', 0);
                continue;
            }

            // Get item count
            const countElem = itemElem.querySelector('[class*="Item_count"]');
            if (!countElem) continue;

            const enhEl = itemElem.querySelector('[class*="Item_enhancementLevel"]');
            const domEnhancementLevel = enhEl ? parseInt(enhEl.textContent.trim().replace('+', ''), 10) || 0 : 0;
            const stackKey = `${itemHrid}@${domEnhancementLevel}`;
            const itemCount = tileCount(countElem.textContent, inventoryLookup.get(stackKey)?.count);
            priced.stackKey = stackKey;
            priced.stackCount = inventoryLookup.get(stackKey)?.count;

            // Dungeon tokens have no market listing, but each is spendable in its token shop for
            // an item that does trade: value them by the same best gold-per-token figure the
            // tooltips and net worth use, instead of leaving them at 0 like a true currency.
            if (DUNGEON_TOKEN_HRIDS.has(itemHrid)) {
                let perToken = calculateDungeonTokenValue(itemHrid) ?? 0;
                // The figure is gross (a shop item's market price); net-of-tax mode takes the same cut
                // as every other market-priced tile
                if (netOfTax) perToken *= 1 - MARKET_TAX;
                setTileData(itemElem, 'askPrice', perToken);
                setTileData(itemElem, 'bidPrice', perToken);
                setTileData(itemElem, 'askValue', perToken * itemCount);
                setTileData(itemElem, 'bidValue', perToken * itemCount);
                if (itemCount > 0) expectPrice = gameData.itemDetailMap[itemHrid]?.name || itemHrid;
                continue;
            }

            // Labyrinth tokens and seal scrolls have no listing either: a token at its best Labyrinth shop line, a
            // seal at what decomposing it returns, behind the same switch Net Worth uses. Off, they fall through to
            // ordinary pricing as before.
            if (
                LABYRINTH_VALUED_HRIDS.has(itemHrid) &&
                config.getSetting('networth_includeLabyrinthTokens') !== false
            ) {
                let perItem = calculateLabyrinthItemValue(itemHrid)?.value ?? 0;
                // A token's gross shop-item market price: net-of-tax mode takes the same cut as the dungeon tokens.
                // A seal's figure is already after tax
                if (netOfTax && itemHrid === '/items/labyrinth_token') perItem *= 1 - MARKET_TAX;
                setTileData(itemElem, 'askPrice', perItem);
                setTileData(itemElem, 'bidPrice', perItem);
                setTileData(itemElem, 'askValue', perItem * itemCount);
                setTileData(itemElem, 'bidValue', perItem * itemCount);
                if (itemCount > 0) expectPrice = gameData.itemDetailMap[itemHrid]?.name || itemHrid;
                continue;
            }

            // Guild credits have no listing; each is worth the cheapest tradeable item that converts
            // into it - a cost to acquire, so no sales tax comes off. The ask total reads the
            // ask-based rate and the bid total the bid-based one. A credit with no known rate counts
            // 0 (unpriced), as on a dungeon token with no shop line. Opt-out setting shared with Net Worth.
            if (GUILD_CREDIT_HRIDS.has(itemHrid) && config.getSetting('networth_includeGuildCredits') !== false) {
                if (!creditRates) {
                    // Net worth's rule: the game's own market value pins both totals to the ask-based rate
                    const ask = buildGoldPerCredit('ask');
                    creditRates = { ask, bid: isOfficialValueSource() ? ask : buildGoldPerCredit('bid') };
                }
                const askPerCredit = creditRates.ask[itemHrid] || 0;
                const bidPerCredit = creditRates.bid[itemHrid] || 0;
                setTileData(itemElem, 'askPrice', askPerCredit);
                setTileData(itemElem, 'bidPrice', bidPerCredit);
                setTileData(itemElem, 'askValue', askPerCredit * itemCount);
                setTileData(itemElem, 'bidValue', bidPerCredit * itemCount);
                if (itemCount > 0) expectPrice = gameData.itemDetailMap[itemHrid]?.name || itemHrid;
                continue;
            }

            // Get item details (reused throughout)
            const itemDetails = gameData.itemDetailMap[itemHrid];

            // Handle trainee items (untradeable, no market data)
            if (itemHrid.includes('trainee_')) {
                // EXCEPTION: Trainee charms should use vendor price
                const equipmentType = itemDetails?.equipmentDetail?.type;
                const isCharm = equipmentType === '/equipment_types/charm';
                const sellPrice = itemDetails?.sellPrice;

                if (isCharm && sellPrice) {
                    // Use sell price for trainee charms
                    setTileData(itemElem, 'askPrice', sellPrice);
                    setTileData(itemElem, 'bidPrice', sellPrice);
                    setTileData(itemElem, 'askValue', sellPrice * itemCount);
                    setTileData(itemElem, 'bidValue', sellPrice * itemCount);
                } else {
                    // Other trainee items (weapons/armor) remain at 0
                    setTileData(itemElem, 'askPrice', 0);
                    setTileData(itemElem, 'bidPrice', 0);
                    setTileData(itemElem, 'askValue', 0);
                    setTileData(itemElem, 'bidValue', 0);
                }
                continue;
            }

            if (itemDetails?.isOpenable && !expectedValueCalculator.isInitialized) this._pricedWithoutEv = true;
            // A chest whose key costs more than its whole contents: worth 0, which is not "no price"
            let keyTakesAll = false;

            // Handle openable containers (chests, crates, caches) the way net worth does: the market
            // price first, per side, and the expected value (less the key cost of a dungeon chest)
            // only for a side the market cannot price. A published official value comes before both,
            // so that case is left to the general chain below.
            if (
                itemDetails?.isOpenable &&
                expectedValueCalculator.isInitialized &&
                officialValueOverride(itemHrid, 0) === null
            ) {
                // The same book net worth reads (resolveNetworthPrices): Iron Cow's own valuation, else the
                // batch cache reconciled against the game's value map, which fills an empty side
                let book = ironCowBook(itemHrid, 0);
                if (!book) {
                    const raw = priceCache.get(`${itemHrid}:0`) ?? { ask: null, bid: null };
                    book = reconcileBook(raw.ask ?? null, raw.bid ?? null, itemHrid, 0, {
                        foreign: marketAPI.liveSourced === true,
                        askEstimated: raw.askEstimated === true,
                        bidEstimated: raw.bidEstimated === true,
                    });
                }
                const marketAsk = book.ask > 0 ? book.ask : 0;
                const marketBid = book.bid > 0 ? book.bid : 0;

                let evNet = 0;
                let evPartial = false;
                let keyUnpriced = false;
                if (marketAsk === 0 || marketBid === 0) {
                    // The figure net worth shows: real-priced contents only when one is an estimate, and a partial
                    // flag on the tile so the totals read "at least"
                    const chest = describeChestValue(expectedValueCalculator.calculateExpectedValue(itemHrid), () =>
                        expectedValueCalculator.calculateFirmContainerValue(itemHrid)
                    );
                    if (chest && chest.value > 0) {
                        evNet = chest.value;
                        evPartial = chest.minimum;
                        const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[itemHrid];
                        if (chestKeyHrid) {
                            const keyCost = getKeyUnitCost(chestKeyHrid);
                            keyUnpriced = keyCost === null;
                            evNet -= keyCost ?? 0;
                            keyTakesAll = evNet <= 0 && !evPartial;
                        }
                    }
                }

                // Nothing to add over the general chain when the market prices both sides, or no EV exists
                if (evNet > 0 || (marketAsk > 0 && marketBid > 0)) {
                    // Tax applies to a market price only (net worth never taxes an EV, and an
                    // Iron Cow character has no market to pay it on)
                    const taxRate = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
                    const afterTax = (price) => (netOfTax ? floorPriceAfterTax(price, taxRate) : price);
                    const ask = marketAsk > 0 ? afterTax(marketAsk) : evNet;
                    const bid = marketBid > 0 ? afterTax(marketBid) : evNet;

                    setTileData(itemElem, 'askPrice', ask);
                    setTileData(itemElem, 'bidPrice', bid);
                    setTileData(itemElem, 'askValue', ask * itemCount);
                    setTileData(itemElem, 'bidValue', bid * itemCount);
                    // Only a side the chest's own contents priced is partial; a market price is whole
                    if (evPartial && (marketAsk === 0 || marketBid === 0)) {
                        itemElem.dataset.partialValue = itemDetails?.name || itemHrid;
                    } else if (itemElem.dataset.partialValue) {
                        delete itemElem.dataset.partialValue;
                    }
                    // A side standing on the contents with the unpriced key not taken off reads high
                    const name = itemDetails?.name || itemHrid;
                    if (keyUnpriced && marketAsk === 0) itemElem.dataset.keyUnpricedAsk = name;
                    if (keyUnpriced && marketBid === 0) itemElem.dataset.keyUnpricedBid = name;
                    continue;
                }
            }

            // Match to inventory item to get enhancement level
            const key = `${itemHrid}|${itemCount}|${domEnhancementLevel}`;
            const inventoryItem = inventoryLookup.get(key);
            // The tile's own level when the count-keyed match misses (the inventory moved and the tile
            // has not been redrawn yet): a +N piece is never priced as its +0 base
            const enhancementLevel = inventoryItem ? inventoryItem.enhancementLevel || 0 : domEnhancementLevel;

            // Check if item is equipment
            const isEquipment = !!itemDetails?.equipmentDetail;

            // Guild credits, labyrinth tokens and seals reach here only when the player left them out of totals on
            // purpose, and a currency (a guild token) has no market to miss a price on: none of them is "unpriced".
            // Nor is a Task Crystal while the task token switch leaves it out
            const deliberatelyUnvalued =
                GUILD_CREDIT_HRIDS.has(itemHrid) ||
                LABYRINTH_VALUED_HRIDS.has(itemHrid) ||
                itemDetails?.categoryHrid === '/item_categories/currency' ||
                (itemHrid === '/items/task_crystal' && config.getSetting('networth_includeTaskTokens') === false);

            let askPrice = 0;
            let bidPrice = 0;

            // An empty side of the order book is filled from the game's value map, as net worth does
            // (reconcileBook). A filled side is an estimate, so the tile carries the partial mark and
            // the totals read "at least". Iron Cow's own valuation is already complete and skipped.
            const fillEmptySides = (quoted) => {
                // A side held at the usual price, with no offer near it, is as much an estimate as a filled one
                if (quoted?.askEstimated || quoted?.bidEstimated) {
                    itemElem.dataset.partialValue = itemDetails?.name || itemHrid;
                }
                if (askPrice > 0 && bidPrice > 0) return;
                if (ironCowBook(itemHrid, enhancementLevel)) return;
                const book = reconcileBook(
                    askPrice > 0 ? askPrice : null,
                    bidPrice > 0 ? bidPrice : null,
                    itemHrid,
                    enhancementLevel,
                    {
                        foreign: marketAPI.liveSourced === true,
                    }
                );
                let estimated = false;
                if (askPrice === 0 && book.askSource === 'value' && book.ask > 0) {
                    askPrice = book.ask;
                    estimated = true;
                }
                if (bidPrice === 0 && book.bidSource === 'value' && book.bid > 0) {
                    bidPrice = book.bid;
                    estimated = true;
                }
                if (estimated) itemElem.dataset.partialValue = itemDetails?.name || itemHrid;
            };

            // An enhancement cost with an input nothing prices in full is a floor, as net worth marks it
            const markPartialCost = () => {
                if (pricing.partialCosts?.has(`${itemHrid}:${enhancementLevel}`)) {
                    itemElem.dataset.partialValue = itemDetails?.name || itemHrid;
                }
            };

            // Official-value mode: the game's figure prices the item at every level, ahead of the cost
            // rule and the order book alike, exactly as net worth does. Null in order-book mode, for an
            // Iron Cow character, or when the game publishes no value, which leaves the chain below.
            const officialValue = officialValueOverride(itemHrid, enhancementLevel);

            // Determine pricing method
            if (officialValue !== null) {
                askPrice = officialValue;
                bidPrice = officialValue;
            } else if (isEquipment && useHighEnhancementCost && enhancementLevel >= minLevel) {
                // Use enhancement cost calculation for high-level equipment (both sides)
                const enhancementCost = this.enhancementCostFor(itemHrid, enhancementLevel, pricing);

                if (enhancementCost !== null) {
                    askPrice = enhancementCost;
                    bidPrice = enhancementCost;
                    markPartialCost();
                } else {
                    // Enhancement calculation failed, fallback to market price
                    const key = `${itemHrid}:${enhancementLevel}`;
                    const marketPrice = ironCowBook(itemHrid, enhancementLevel) ?? priceCache.get(key);
                    if (marketPrice) {
                        askPrice = marketPrice.ask > 0 ? marketPrice.ask : 0;
                        bidPrice = marketPrice.bid > 0 ? marketPrice.bid : 0;
                    }
                    fillEmptySides(marketPrice);
                }
            } else {
                // Use market price (for non-equipment or low enhancement levels)
                const key = `${itemHrid}:${enhancementLevel}`;
                const marketPrice = ironCowBook(itemHrid, enhancementLevel) ?? priceCache.get(key);

                // Start with whatever market data exists
                if (marketPrice) {
                    askPrice = marketPrice.ask > 0 ? marketPrice.ask : 0;
                    bidPrice = marketPrice.bid > 0 ? marketPrice.bid : 0;
                }
                fillEmptySides(marketPrice);

                // For enhanced equipment, fill in missing prices with enhancement cost, as net worth
                // does for a +N piece nothing lists (whatever the +N cost-rule setting says), so a
                // badge and the category totals agree with net worth. The gate is the Net Worth feature
                // itself: this fallback runs calculateEnhancementPath per item, which is the actual
                // freeze source for +20 inventories, so it stays off when Net Worth is disabled. The
                // cost is memoized per pass and shared with net worth's cache, not rebuilt per redraw.
                if (networthEnabled && isEquipment && enhancementLevel > 0 && (askPrice === 0 || bidPrice === 0)) {
                    const enhancementCost = this.enhancementCostFor(itemHrid, enhancementLevel, pricing);

                    // Fill in missing prices
                    if (enhancementCost !== null) {
                        if (askPrice === 0) askPrice = enhancementCost;
                        if (bidPrice === 0) bidPrice = enhancementCost;
                        markPartialCost();
                    }
                }
            }

            // What the market and the enhancement cost leave empty is what net worth falls back on, side by side:
            // an openable's contents, the material bill, a shop price. An enhanced piece carried at its +0 figure
            // is a floor; an untradable cape's own bill says whether it is one. A +N piece waits for the Net
            // Worth feature, like the enhancement cost it stands in for
            if (!deliberatelyUnvalued && (enhancementLevel === 0 || (isEquipment && networthEnabled))) {
                const standIn = enhancementLevel > 0 && isCacheableEnhancementCost(itemHrid);
                const baseValue = (side) => {
                    const { price, partial } = this.baseValueFor(itemHrid, side, pricing);
                    if (!(price > 0)) return 0;
                    if (partial || standIn) itemElem.dataset.partialValue = itemDetails?.name || itemHrid;
                    return price;
                };
                if (askPrice === 0) askPrice = baseValue('ask');
                if (bidPrice === 0) bidPrice = baseValue('bid');
            }

            // Apply market tax if setting is enabled — never for an Iron Cow character,
            // which has no market access to pay it on regardless of where the badge's
            // price came from (vendor, coinify, or the market-price fallback) — and never for an item the
            // market does not trade (an enhanced cape or task badge): no sale pays it, as net worth has it
            if (netOfTax && itemDetails?.isTradable === true) {
                const taxRate = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
                // Per unit and in whole coins, as the game pays it
                askPrice = floorPriceAfterTax(askPrice, taxRate);
                bidPrice = floorPriceAfterTax(bidPrice, taxRate);
            }

            // Store per-item prices (for badge display)
            setTileData(itemElem, 'askPrice', askPrice);
            setTileData(itemElem, 'bidPrice', bidPrice);

            // Store stack totals (for sorting and stack value badges)
            setTileData(itemElem, 'askValue', askPrice * itemCount);
            setTileData(itemElem, 'bidValue', bidPrice * itemCount);
            if (itemCount > 0 && !deliberatelyUnvalued && !keyTakesAll) {
                expectPrice = itemDetails?.name || itemHrid;
            }
        }
        flushExpect();
    }

    /**
     * Get an item's HRID from its inventory container's icon sprite reference — locale
     * independent, unlike the translatable aria-label text. Validated against the item
     * detail map so an unexpected sprite id falls through to the name-based fallback.
     * @param {HTMLElement} itemContainer - Inventory item container element
     * @param {Object} gameData - Game data
     * @returns {string|null} Item HRID or null
     */
    getItemHridFromContainer(itemContainer, gameData) {
        return itemHridFromIcon(itemContainer, gameData?.itemDetailMap || {});
    }

    /**
     * Build reverse lookup map from item name to HRID
     * Built once on first use, cached thereafter
     * @param {Object} gameData - Game data
     */
    buildNameToHridMap(gameData) {
        // Built once per copy of the game data: a game patch swaps a new one in mid-session
        const source = gameData?.itemDetailMap ?? null;
        if (this.nameToHridMap && this.nameToHridSource === source) {
            return; // Already built
        }

        this.nameToHridMap = new Map();
        this.nameToHridSource = source;

        if (!gameData || !gameData.itemDetailMap) {
            console.warn('[InventoryBadgeManager] Cannot build name lookup: missing itemDetailMap');
            return;
        }

        // Build reverse lookup: name -> HRID (one-time O(n) operation)
        for (const [hrid, item] of Object.entries(gameData.itemDetailMap)) {
            if (item.name) {
                this.nameToHridMap.set(item.name, hrid);
                // Add ★ ↔ (R) variants so both display formats resolve
                if (item.name.includes('(R)')) {
                    this.nameToHridMap.set(item.name.replace(/\s*\(R\)/, ' ★'), hrid);
                } else if (item.name.includes('★')) {
                    this.nameToHridMap.set(item.name.replace(/\s*★/, ' (R)'), hrid);
                }
            }
        }
    }

    /**
     * Find item HRID by name (optimized with reverse lookup map)
     * @param {string} itemName - Item name
     * @param {Object} gameData - Game data
     * @returns {string|null} Item HRID or null if not found
     */
    findItemHrid(itemName, gameData) {
        // Build map on first use (lazy initialization), and again for a new copy of the game data
        if (!this.nameToHridMap || this.nameToHridSource !== (gameData?.itemDetailMap ?? null)) {
            this.buildNameToHridMap(gameData);
        }

        // O(1) lookup
        return this.nameToHridMap.get(itemName) || null;
    }

    /**
     * Check if item has any badges
     * @param {Element} itemElem - Item container element
     * @returns {boolean} True if item has any badge elements
     */
    itemHasBadges(itemElem) {
        return itemElem.querySelector('.mwi-badge-price-bid, .mwi-badge-price-ask, .mwi-stack-price') !== null;
    }

    /**
     * Disable and cleanup
     */
    disable() {
        try {
            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];
            this.providers.clear();
            this.processedItems = new WeakSet();
            // Nothing priced before a disable is trusted after a re-enable: the settings, market and
            // inventory listeners that kept the fingerprint honest were just removed
            this._pricedTiles = new WeakMap();
            this._lastPricing = null;
            this._pricedWithoutEv = false;
            this._itemsVersion += 1;
            this._repriceEpoch += 1;
            this._settingsEpoch += 1;
            this.currentInventoryElem = null;
            this.isInitialized = false;
            // isRendering / rerenderRequested are deliberately left alone: they belong to a render
            // that may still be running (a character switch lands mid-calculation). Cleared here,
            // the next character's render starts alongside it, skips calculation because the old
            // one still holds isCalculating, and draws unpriced tiles with its correction dropped.
            // Left set, that request queues and the old run's rerun prices the new tiles.
        } catch (error) {
            console.error('[Inventory Badge Manager] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const inventoryBadgeManager = new InventoryBadgeManager();

export default inventoryBadgeManager;
