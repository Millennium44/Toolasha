/**
 * Expected Value Calculator Module
 * Calculates expected value for openable containers
 */

import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    calculateDungeonTokenValueDetail,
    calculateLabyrinthItemValue,
    calculateLabyrinthTokenValueDetail,
    SEAL_HRIDS,
} from '../../utils/token-valuation.js';
import { baseAlchemyLevel, decomposeUnitValue } from '../../utils/decompose-value.js';
import {
    findBestTaskShopValue,
    taskShopTokenPrice,
    TASK_TOKEN_HRID,
    TASK_CRYSTAL_HRID,
} from '../../utils/task-shop-value.js';
import { getItemPrice, getItemPriceInfo } from '../../utils/market-data.js';
import { getCustomPrice } from '../settings/custom-price-overrides.js';
import { calculatePriceAfterTax, calculateValueAfterTax } from '../../utils/profit-helpers.js';
import { calculateEVBatch } from '../../utils/ev-worker-manager.js';
import { MARKET_TAX, COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import {
    CAPE_BASE_VALUE_SETTING,
    getCapeBaseValue,
    isRefinedCape,
    isUntradableCape,
} from '../../utils/untradable-cape.js';
import { absurdAsksHeld } from '../../utils/market-values.js';

const LABYRINTH_TOKEN_HRID = '/items/labyrinth_token';
const LABYRINTH_ESSENCE_HRID = '/items/labyrinth_essence';
/** Labyrinth tokens and seals are valued only while this is on, as in net worth */
const LABYRINTH_VALUE_SETTING = 'networth_includeLabyrinthTokens';

/**
 * ExpectedValueCalculator class handles EV calculations for openable containers
 */
class ExpectedValueCalculator {
    constructor() {
        // Constants
        this.MARKET_TAX = MARKET_TAX; // marketplace tax (see profit-constants)
        this.CONVERGENCE_ITERATIONS = 4; // Nested container convergence

        // Cache for container EVs
        this.containerCache = new Map();
        // How many drops of each cached container could not be priced, so a nested
        // lookup can report the parent as partial rather than silently confident
        this.containerMissingCounts = new Map();
        // How many of each cached container's drops are priced only by the game's value map (an
        // estimate, not a listing); the EV figure is unchanged, the count lets a display say "~"
        this.containerEstimatedCounts = new Map();

        // Special item HRIDs
        this.COIN_HRID = '/items/coin';
        this.COWBELL_HRID = '/items/cowbell';
        this.COWBELL_BAG_HRID = '/items/bag_of_10_cowbells';

        // Dungeon token HRIDs
        this.DUNGEON_TOKENS = [
            '/items/chimerical_token',
            '/items/sinister_token',
            '/items/enchanted_token',
            '/items/pirate_token',
            '/items/constellation_token',
        ];

        // Set while a Task Shop valuation is running, so a shop chest that itself drops a Task Token or Crystal
        // cannot send the valuation round in a circle: the inner ask is answered "unpriced"
        this._pricingTaskShop = false;

        // Flag to track if initialized
        this.isInitialized = false;

        // Retry handler reference for cleanup
        this.retryHandler = null;

        // Bumped by invalidateCache() so an initialize() pass started under the
        // old settings can tell, after its awaits resume, that it has been
        // superseded — see initialize()/calculateNestedContainers().
        this.generation = 0;

        // Bumped each time a pass finishes and publishes a refilled cache, so a reader that memoised a figure while
        // the cache was empty (between invalidateCache() and this) can tell it was priced before the refill.
        this.completions = 0;

        // The start currently running, shared by every plain initialize() caller so
        // they join one pass instead of each enqueueing their own. invalidateCache()
        // replaces it; cleanup() clears it.
        this._initPromise = null;

        // Coalesces a burst of setting changes / price ticks into one recompute
        this._invalidateTimer = null;
        this.INVALIDATE_DEBOUNCE_MS = 300;

        // Unregister functions for the setting-change listeners, and the
        // marketAPI price-update handler, so cleanup() can tear both down
        this.settingUnsubscribers = [];
        this._priceUpdateHandler = null;
        this._listenersRegistered = false;

        // The alchemy level the cached values were worked out at: a decompose value depends on it
        this._valuedAlchemyLevel = null;
    }

    /**
     * Watch everything that changes what a container's contents are worth, so a
     * cache built under the old prices never outlives the setting that produced
     * it. Registered (once — guarded by `_listenersRegistered`) the first time
     * initialize() actually has data to work with, rather than eagerly at module
     * load: this module is imported transitively by several others that never
     * call initialize() at all, and registering unconditionally made every one
     * of them depend on their test mocks implementing config.onSettingChange and
     * marketAPI.on. Torn down in cleanup().
     */
    setupInvalidationListeners() {
        if (this._listenersRegistered) {
            return;
        }
        this._listenersRegistered = true;

        const trigger = () => this.scheduleInvalidate();

        // Every setting resolveSellSideValue/resolveBuySideValue read, directly
        // (expectedValue_includeCowbells) or through getItemPrice's 'profit'
        // context (profitCalc_pricingMode, the per-side patient tick keys) or through
        // calculateDungeonTokenValue (expectedValue_respectPricingMode)
        this.settingUnsubscribers = [
            config.onSettingChange('profitCalc_pricingMode', trigger),
            ...PATIENT_TICK_SETTING_KEYS.map((key) => config.onSettingChange(key, trigger)),
            config.onSettingChange(IRONCOW_VALUATION_SETTING, trigger),
            config.onSettingChange('expectedValue_respectPricingMode', trigger),
            config.onSettingChange('expectedValue_includeCowbells', trigger),
            // What an unrefined untradable cape is assumed to be worth
            config.onSettingChange(CAPE_BASE_VALUE_SETTING, trigger),
            config.onSettingChange(LABYRINTH_VALUE_SETTING, trigger),
        ];

        // A game patch swaps in new drop tables mid-session (openableLootDropMap and the rest)
        // The game's value map prices an item with an empty book, and arrives on its own message that the
        // market listener below never hears
        if (typeof dataManager.on === 'function') {
            for (const event of ['client_data_updated', 'market_item_values_updated']) {
                dataManager.on(event, trigger);
                this.settingUnsubscribers.push(() => dataManager.off?.(event, trigger));
            }
        }

        // Below an item's level the decompose success rate follows the alchemy level, which can move with any
        // finished action; only a changed level is worth a recompute
        if (typeof dataManager.on === 'function') {
            const onLevel = () => {
                if (baseAlchemyLevel() !== this._valuedAlchemyLevel) trigger();
            };
            for (const event of ['skills_updated', 'action_completed']) {
                dataManager.on(event, onLevel);
                this.settingUnsubscribers.push(() => dataManager.off?.(event, onLevel));
            }
        }

        // A burst that only re-confirmed prices already held moves no container's value
        this._priceUpdateHandler = (change) => {
            if (pricesMoved(change)) trigger();
        };
        marketAPI.on(this._priceUpdateHandler);
    }

    /**
     * Coalesce a burst of triggers (several settings changing together, or a
     * flurry of price ticks) into a single invalidateCache() call.
     */
    scheduleInvalidate() {
        if (this._invalidateTimer) {
            clearTimeout(this._invalidateTimer);
        }
        this._invalidateTimer = setTimeout(() => {
            this._invalidateTimer = null;
            this.invalidateCache();
        }, this.INVALIDATE_DEBOUNCE_MS);
    }

    /**
     * Initialize the calculator
     * Pre-calculates all openable containers with nested convergence
     */
    initialize() {
        if (this.isInitialized) {
            return Promise.resolve(true);
        }
        if (this._initPromise) {
            return this._initPromise;
        }

        const pass = this._runInitialize().finally(() => {
            // Only clear our own slot: invalidateCache() may have installed a newer pass
            if (this._initPromise === pass) {
                this._initPromise = null;
            }
        });
        this._initPromise = pass;
        return pass;
    }

    /**
     * One start pass; callers go through initialize(), which shares it.
     * @returns {Promise<boolean>} True once the cache is built and published
     */
    async _runInitialize() {
        if (!dataManager.getInitClientData()) {
            // Init data not yet available - set up retry on next character update
            if (!this.retryHandler) {
                this.retryHandler = () => {
                    this.initialize(); // Retry initialization
                };
                dataManager.on('character_initialized', this.retryHandler);
            }
            return false;
        }

        // Data is available - remove retry handler if it exists
        if (this.retryHandler) {
            dataManager.off('character_initialized', this.retryHandler);
            this.retryHandler = null;
        }

        // Only wire up the invalidation listeners once the calculator is actually
        // about to do real work — registering them eagerly at module load broke
        // every test file that imports this module transitively (alchemy-profit-
        // calculator.js, bonus-revenue-calculator.js, ...) without mocking
        // config.onSettingChange/marketAPI.on, since nothing in those files ever
        // calls initialize().
        this.setupInvalidationListeners();

        // Wait for market data to load
        if (!marketAPI.isLoaded()) {
            // Joins the startup fetch the entrypoint already began (or the cache)
            await marketAPI.fetch();
        }

        // cleanup() during that fetch removed the listeners this pass registered;
        // publishing isInitialized now would make the next initialize() return
        // early without registering them again
        if (!this._listenersRegistered) {
            return false;
        }

        // The generation this pass is computing under. Captured before the awaits
        // below so that if invalidateCache() bumps it while this pass is still
        // running (a pricing-mode switch mid-calculation), this pass can tell it
        // has been superseded and must not publish its now-stale results.
        const generation = this.generation;
        this._valuedAlchemyLevel = baseAlchemyLevel();

        // Calculate all containers with 4-iteration convergence for nesting
        await this.calculateNestedContainers(generation);

        if (generation !== this.generation) {
            // A newer pass (started by the invalidation that superseded this one)
            // owns isInitialized and the cache now; this one has nothing left to do.
            return false;
        }

        this.isInitialized = true;
        this.completions++;

        // Notify listeners that calculator is ready
        dataManager.emit('expected_value_initialized', { timestamp: Date.now() });

        return true;
    }

    /**
     * Calculate all containers with nested convergence
     * Iterates 4 times to resolve nested container values
     * @param {number} generation - This pass's generation (see initialize()); the
     *   loop aborts, without writing anything further, once invalidateCache() has
     *   moved `this.generation` past it
     */
    async calculateNestedContainers(generation) {
        const initData = dataManager.getInitClientData();
        if (!initData || !initData.openableLootDropMap) {
            return;
        }

        // Get all openable container HRIDs
        const containerHrids = Object.keys(initData.openableLootDropMap);

        // Iterate 4 times for convergence (handles nesting depth)
        for (let iteration = 0; iteration < this.CONVERGENCE_ITERATIONS; iteration++) {
            // Superseded before this iteration even started (e.g. by the previous
            // iteration's await) — stop rather than compute numbers nobody will use
            if (generation !== this.generation) {
                return;
            }

            // Build price map for all items (includes cached container EVs from previous iterations)
            const priceMap = this.buildPriceMap(containerHrids, initData);

            // Prepare container data for the batch
            const containerData = containerHrids.map((containerHrid) => ({
                containerHrid,
                dropTable: initData.openableLootDropMap[containerHrid],
                priceMap,
                COIN_HRID: this.COIN_HRID,
                MARKET_TAX: this.MARKET_TAX,
            }));

            try {
                const results = await calculateEVBatch(containerData);

                // The await above is the one place an invalidation can land mid-iteration;
                // check again before publishing this iteration's numbers into the cache.
                if (generation !== this.generation) {
                    return;
                }

                // Update cache with results
                for (const result of results) {
                    if (result.ev !== null) {
                        this.containerCache.set(result.containerHrid, result.ev);
                        // The batch only returns a number, so the "how much of this
                        // is missing" half is recounted here against the same price
                        // map it was handed — otherwise a cache hit would report a
                        // partially priced container as a firm figure.
                        this.containerMissingCounts.set(
                            result.containerHrid,
                            this.countUnpricedDrops(
                                initData.openableLootDropMap[result.containerHrid],
                                priceMap,
                                result.containerHrid
                            )
                        );
                        this.containerEstimatedCounts.set(
                            result.containerHrid,
                            this.countEstimatedDrops(
                                initData.openableLootDropMap[result.containerHrid],
                                priceMap,
                                result.containerHrid
                            )
                        );
                    }
                }
            } catch (error) {
                // Batch failed: value each container on its own
                console.warn('[ExpectedValueCalculator] Batch failed, valuing containers one by one:', error);

                if (generation !== this.generation) {
                    return;
                }

                // Go through calculateContainerValue rather than writing the cache here:
                // it is the one place that sets the value and its missing-drop count
                // together, and that refuses to cache a figure the cycle guard truncated.
                // Setting containerCache alone left resolveContainerValue hitting a value
                // with no count, reporting a partially priced chest as a firm number.
                for (const containerHrid of containerHrids) {
                    this.calculateContainerValue(containerHrid, initData);
                }
            }
        }
    }

    /**
     * How many of a container's drops the price map could not value, counting a nested
     * container's own unpriced drops too — the convergence iterations make that count
     * available by the time the outer container is recomputed.
     * @param {Array} dropTable - The container's drop table
     * @param {Object} priceMap - Map of itemHrid to {price, canBeSold}
     * @param {string|null} [containerHrid] - The container the table belongs to: a drop of the container itself
     *   is its own opening value, whose unpriced drops are this table's own and are not counted a second time
     * @returns {number} Number of drops with no reachable price
     */
    countUnpricedDrops(dropTable, priceMap, containerHrid = null) {
        if (!dropTable) return 0;

        let missing = 0;
        for (const drop of dropTable) {
            const dropRate = drop.dropRate || 0;
            const minCount = drop.minCount || 0;
            const maxCount = drop.maxCount || 0;
            if (dropRate <= 0 || (minCount === 0 && maxCount === 0)) continue;

            const priceData = priceMap[drop.itemHrid];
            const price = priceData?.price ?? null;
            if (price === null) missing++;
            else if (drop.itemHrid !== containerHrid) {
                missing += priceData?.missingCount ?? this.containerMissingCounts.get(drop.itemHrid) ?? 0;
            }
        }
        return missing;
    }

    /**
     * How many of a container's priced drops rest on the game's value map instead of a listing,
     * counting a nested container's own estimated drops too. Same walk as countUnpricedDrops.
     * @param {Array} dropTable - The container's drop table
     * @param {Object} priceMap - Map of itemHrid to {price, canBeSold, estimated, estimatedCount}
     * @param {string|null} [containerHrid] - The container the table belongs to; see countUnpricedDrops
     * @returns {number} Number of priced drops that are estimates
     */
    countEstimatedDrops(dropTable, priceMap, containerHrid = null) {
        if (!dropTable) return 0;

        let estimated = 0;
        for (const drop of dropTable) {
            const dropRate = drop.dropRate || 0;
            const minCount = drop.minCount || 0;
            const maxCount = drop.maxCount || 0;
            if (dropRate <= 0 || (minCount === 0 && maxCount === 0)) continue;

            const priceData = priceMap[drop.itemHrid];
            if ((priceData?.price ?? null) === null) continue;
            if (priceData.estimated) estimated++;
            if (drop.itemHrid !== containerHrid) {
                estimated += priceData.estimatedCount ?? this.containerEstimatedCounts.get(drop.itemHrid) ?? 0;
            }
        }
        return estimated;
    }

    /**
     * Build price map for all items needed for container calculations
     * @param {Array} containerHrids - Array of container HRIDs
     * @param {Object} initData - Game data
     * @returns {Object} Map of itemHrid to {price, canBeSold}
     */
    buildPriceMap(containerHrids, initData) {
        const priceMap = {};
        const processedItems = new Set();

        // Collect all unique items from all containers
        for (const containerHrid of containerHrids) {
            const dropTable = initData.openableLootDropMap[containerHrid];
            if (!dropTable) continue;

            for (const drop of dropTable) {
                const itemHrid = drop.itemHrid;
                if (processedItems.has(itemHrid)) continue;
                processedItems.add(itemHrid);

                // The batch's canBeSold flag controls tax. Nested contents and
                // special currencies already resolve to net values, not new sales.
                const resolved = this.resolveDropValue(itemHrid);
                const price = resolved?.value ?? null;
                const itemDetails = dataManager.getItemDetails(itemHrid);
                const canBeSold = Boolean(resolved?.needsTax) && itemDetails?.isTradable === true;

                priceMap[itemHrid] = {
                    price,
                    canBeSold,
                    // Keep nested partiality beside the recursively resolved
                    // value. A cycle-truncated container deliberately has no
                    // cache entry, so its missing count may not be available in
                    // containerMissingCounts when the batch is recorded.
                    missingCount: resolved?.missingCount || 0,
                    estimated: Boolean(resolved?.estimated),
                    estimatedCount: resolved?.estimatedCount || 0,
                };
            }
        }

        return priceMap;
    }

    /**
     * Calculate expected value for a single container.
     * @param {string} containerHrid - Container item HRID
     * @param {Object} initData - Cached game data (optional, will fetch if not provided)
     * @returns {number|null} Expected value or null if unavailable
     */
    calculateSingleContainer(containerHrid, initData = null) {
        const result = this.calculateContainerValue(containerHrid, initData);
        return result.expectedValue;
    }

    /**
     * A container's expected value with its contents left untaxed, for the personal-use mode
     * where nothing is sold. Computed fresh and never cached: the shared cache holds the
     * sale-valued (taxed) figure every other consumer reads.
     * @param {string} containerHrid - Container item HRID
     * @returns {number|null} Gross expected value, or null when unavailable
     */
    calculateGrossContainerValue(containerHrid) {
        const ctx = { path: new Set([containerHrid]), truncated: false, gross: true };
        const result = this.calculateContainerValue(containerHrid, null, ctx);
        return result.expectedValue;
    }

    /**
     * A container's expected value with its contents netted at an explicit market tax rate instead of
     * the live character's, for pricing another player's drops (an Iron Cow pays none, a standard
     * character the market rate). Per-content netting is kept: coins, dungeon tokens and nested
     * containers' own contents are never taxed twice, and a cowbell takes its bag's rate (none at 0).
     * Computed fresh and never cached, since the shared cache holds the live character's figure.
     * @param {string} containerHrid - Container item HRID
     * @param {number} saleTaxRate - The tax rate to net sellable contents at (0 for no tax)
     * @returns {number|null} Expected value, or null when unavailable
     */
    calculateContainerValueAtTaxRate(containerHrid, saleTaxRate) {
        const ctx = { path: new Set([containerHrid]), truncated: false, saleTaxRate };
        const result = this.calculateContainerValue(containerHrid, null, ctx);
        return result.expectedValue;
    }

    /**
     * A container's expected value on real prices alone: a content priced only from the game's value map
     * (an `estimated` price), or a nested container holding one, is left out and counted in `missingCount`.
     * A lower bound, for a reader that must not book a guessed price as revenue. Computed fresh and never
     * cached. Netted at `saleTaxRate` when given, else at the live character's tax.
     * @param {string} containerHrid - Container item HRID
     * @param {number|null} [saleTaxRate] - Explicit tax rate, or null for the live character's
     * @returns {number|null} Firm expected value, or null when unavailable
     */
    calculateFirmContainerValue(containerHrid, saleTaxRate = null) {
        const ctx = { path: new Set([containerHrid]), truncated: false, firmOnly: true };
        if (Number.isFinite(saleTaxRate)) ctx.saleTaxRate = saleTaxRate;
        return this.calculateContainerValue(containerHrid, null, ctx).expectedValue;
    }

    /**
     * Calculate a container's expected value, and say how much of it is missing.
     *
     * A drop nobody can price is skipped, which makes the total a lower bound rather
     * than an estimate. That distinction used to be counted into a local nobody read
     * (`_missingDataCount`) and then thrown away, so a chest whose best item had no
     * market data reported a confident small number instead of "at least this much".
     *
     * @param {string} containerHrid - Container item HRID
     * @param {Object} [initData] - Cached game data (optional, will fetch if not provided)
     * @param {{path: Set<string>, truncated: boolean}} [context] - Recursion state for nested containers
     * @returns {{expectedValue: number|null, missingCount: number, isPartial: boolean, estimatedCount: number}}
     */
    calculateContainerValue(containerHrid, initData = null, context = null) {
        const unavailable = { expectedValue: null, missingCount: 0, isPartial: false, estimatedCount: 0 };
        const ctx = context || { path: new Set(), truncated: false };

        // Use cached data if provided, otherwise fetch
        if (!initData) {
            initData = dataManager.getInitClientData();
        }
        if (!initData || !initData.openableLootDropMap) {
            return unavailable;
        }

        // Get drop table for this container
        const dropTable = initData.openableLootDropMap[containerHrid];
        if (!dropTable || dropTable.length === 0) {
            return unavailable;
        }

        let totalExpectedValue = 0;
        let missingCount = 0;
        let estimatedCount = 0;
        // Copies of this very container an opening gives back (Purple's Gift drops itself at 2%). Each is worth
        // another opening, so they are not priced one by one: see after the loop.
        let selfReturn = 0;
        // Gross pass: contents are not market-taxed and the shared cache is neither read nor written
        const gross = Boolean(ctx.gross);
        // Explicit-rate pass: contents are netted at that rate and, like the gross pass, never cached
        const hasRate = Number.isFinite(ctx.saleTaxRate);

        // Calculate expected value for each drop
        for (const drop of dropTable) {
            const itemHrid = drop.itemHrid;
            const dropRate = drop.dropRate || 0;
            const minCount = drop.minCount || 0;
            const maxCount = drop.maxCount || 0;

            // Skip invalid drops
            if (dropRate <= 0 || (minCount === 0 && maxCount === 0)) {
                continue;
            }

            // Calculate average drop count
            const avgCount = (minCount + maxCount) / 2;

            if (itemHrid === containerHrid) {
                selfReturn += avgCount * dropRate;
                continue;
            }

            // Get price for this drop.
            //
            // The truncation flag is saved and restored around each drop: it says "a
            // cycle was cut inside THIS branch", and one self-cyclic sibling used to
            // leave it raised for the rest of the traversal, so every later container
            // refused to cache and the whole pass recomputed from scratch. The parent
            // still inherits it afterwards — a container none of whose branches could
            // be fully valued must not cache either.
            const outerTruncated = ctx.truncated;
            ctx.truncated = false;
            const resolved = this.resolveDropValue(itemHrid, ctx);
            ctx.truncated = outerTruncated || ctx.truncated;
            const price = resolved?.value ?? null;

            if (price === null) {
                missingCount++;
                continue; // Skip drops with missing data — the total becomes a lower bound
            }

            // A nested container carries its own unpriceable drops up: a chest holding a
            // crate with an unpriceable drop is itself a lower bound, not a firm figure
            // Firm-only pass: a content priced only by the value map (or holding such a price) is left out and
            // counted missing, so the total is a lower bound on real prices alone
            if (ctx.firmOnly && (resolved.estimated || resolved.estimatedCount > 0)) {
                missingCount++;
                continue;
            }
            missingCount += resolved.missingCount || 0;
            // A drop priced only by the value map, or a nested container holding one, is an estimate
            if (resolved.estimated) estimatedCount++;
            estimatedCount += resolved.estimatedCount || 0;

            // Check if item is tradeable (for tax calculation)
            const itemDetails = dataManager.getItemDetails(itemHrid);
            const canBeSold = itemDetails?.isTradable === true;

            // A nested container is opened, not sold: its contents were taxed
            // when resolved. The same applies to net special-currency values.
            const dropValue =
                canBeSold && resolved.needsTax && !gross
                    ? hasRate
                        ? avgCount * dropRate * floorPriceAfterTax(price, ctx.saleTaxRate)
                        : avgCount * dropRate * calculatePriceAfterTax(price, this.MARKET_TAX)
                    : avgCount * dropRate * price;
            totalExpectedValue += dropValue;
        }

        // An opening that gives itself back worth `selfReturn` more openings: V = S + selfReturn * V, so the
        // value of everything else, S, is scaled by 1 / (1 - selfReturn). That never converges at a return of one
        // copy or more, so such a table stays unpriced rather than inventing a figure.
        if (selfReturn > 0) {
            if (selfReturn < 1) totalExpectedValue /= 1 - selfReturn;
            else missingCount++;
        }

        // Cache the result for future lookups — but not when the cycle guard cut a
        // branch off this pass, because the figure is then an artefact of where the
        // recursion started rather than what the container is worth
        // Nor under net worth's held asks: the cache is shared with tooltips
        if (!ctx.truncated && !gross && !hasRate && !ctx.firmOnly && !absurdAsksHeld()) {
            // The value cache stays gated on a positive figure — a zero is indistinguishable
            // from "not costed yet" to the readers that check `has()`. The missing count is
            // not: a container whose drops are ALL unpriceable is worth 0 and has N missing,
            // and skipping the count left an outer container reading 0 through
            // countUnpricedDrops and calling itself confident.
            if (totalExpectedValue > 0) {
                this.containerCache.set(containerHrid, totalExpectedValue);
            }
            this.containerMissingCounts.set(containerHrid, missingCount);
            this.containerEstimatedCounts.set(containerHrid, estimatedCount);
        }

        return { expectedValue: totalExpectedValue, missingCount, isPartial: missingCount > 0, estimatedCount };
    }

    /**
     * Resolve a sell-side economic value for an item, applying the same special-case chain
     * (Coin, Cowbell, dungeon tokens, cached container EV, ordinary market item) that drop
     * valuation has always used, plus metadata saying where the number came from and whether
     * market tax still has to be applied. Tax is left to the caller because the special cases
     * are already net figures and would otherwise be taxed twice.
     * @param {string} itemHrid - Item HRID
     * @param {number} [enhancementLevel=0] - Enhancement level (ignored for special currencies)
     * @param {{path: Set<string>, truncated: boolean}} [context] - Recursion state for nested containers
     * @returns {{value: number, source: string, needsTax: boolean, missingCount?: number, estimated?: boolean,
     *   estimatedCount?: number}|null} Resolved value or null; `estimated` marks a price read from the value map
     */
    resolveSellSideValue(itemHrid, enhancementLevel = 0, context = null) {
        // Special case: Coin (face value = 1, never taxed)
        if (itemHrid === this.COIN_HRID) {
            return { value: 1, source: 'coin', needsTax: false };
        }

        // Special case: Cowbell (use bag price ÷ 10, taxed at the bag's own rate)
        if (itemHrid === this.COWBELL_HRID) {
            if (!config.getSetting('expectedValue_includeCowbells')) {
                return { value: 0, source: 'cowbell', needsTax: false };
            }
            // Get Cowbell Bag price using profit context (sell side - you're selling the bag)
            const bagInfo = getItemPriceInfo(this.COWBELL_BAG_HRID, { context: 'profit', side: 'sell' });
            const bagValue = bagInfo.price || 0;

            if (bagValue > 0) {
                // Apply the Cowbell Bag's own market tax, then divide by 10. The gross
                // (personal-use) traversal sells nothing, so it takes the bag untaxed.
                return {
                    value:
                        (context?.gross || context?.saleTaxRate === 0
                            ? bagValue
                            : Number.isFinite(context?.saleTaxRate)
                              ? bagValue * (1 - COWBELL_BAG_TAX)
                              : calculatePriceAfterTax(bagValue, COWBELL_BAG_TAX)) / 10,
                    source: 'cowbell',
                    needsTax: false,
                    // A bag priced only from the value map makes the cowbell a guess too
                    estimated: Boolean(bagInfo.estimated),
                };
            }
            return null; // No bag price available
        }

        // Special case: Dungeon Tokens (calculate value from shop items)
        if (this.DUNGEON_TOKENS.includes(itemHrid)) {
            // The best really priced line, as a Labyrinth Token in a chest is: a better line only the value map
            // prices must not leave the whole token out of a chest's real-priced figure
            const detail = calculateDungeonTokenValueDetail(
                itemHrid,
                'profitCalc_pricingMode',
                'expectedValue_respectPricingMode',
                null,
                { realFirst: true }
            );
            if (detail === null) return null;
            const value = detail.value;
            // The token is worth what its best shop item sells for, and selling that pays the market
            // tax (as the loot log and the dungeon ROI board value it). The result is netted here and
            // flagged needsTax:false so callers don't tax it twice.
            const net = this.netForContext(value, context);
            // A token none of whose shop items has a real price is a guess, not a quote
            return { value: net, source: 'dungeonToken', needsTax: false, estimated: Boolean(detail.estimated) };
        }

        // Labyrinth tokens and seals have no listing: valued, when their switch is on, by what they turn into.
        // Off, they take the ordinary path below (a custom price, else unpriced)
        if (
            (itemHrid === LABYRINTH_TOKEN_HRID || SEAL_HRIDS.has(itemHrid)) &&
            config.getSetting(LABYRINTH_VALUE_SETTING)
        ) {
            return this.resolveLabyrinthValue(itemHrid, context);
        }

        // Nested container: worth its contents, computed on demand rather than read out of
        // whatever the cache happened to hold when this drop table's turn came round
        const nested = this.resolveContainerValue(itemHrid, context);
        if (nested !== null) {
            // Already tax-adjusted per drop inside
            return {
                value: nested.value,
                source: 'expectedValue',
                needsTax: false,
                missingCount: nested.missingCount,
                estimatedCount: nested.estimatedCount,
            };
        }

        // Regular market item - get price based on pricing mode (sell side - you're selling drops)
        // getItemPrice already returns an Iron Cow character's own valuation transparently
        // here (vendor, coinify, or its market-price fallback) — none of which that
        // character can realize through an actual market sale, so it needs no tax either.
        const priceInfo = getItemPriceInfo(itemHrid, { enhancementLevel, context: 'profit', side: 'sell' });
        const dropPrice = priceInfo.price;
        if (!(dropPrice > 0)) {
            // A Task Token or Task Crystal is never listed: it is worth what the Task Shop would have spent it on
            const taskShop = this.resolveTaskShopDrop(itemHrid, context);
            if (taskShop) return taskShop;

            // An untradable cape has no market at all: last resort is the cape setting's value for an
            // unrefined one. It is never sold, so it is never taxed, and it is an assumption by
            // construction (estimated). A refined cape's value is a refinement bill the chest worker
            // has no recipe for, and a base of nothing stays unpriced, never 0.
            const capeValue =
                enhancementLevel === 0 && isUntradableCape(itemHrid) && !isRefinedCape(itemHrid)
                    ? getCapeBaseValue({ itemHrid })
                    : 0;
            return capeValue > 0
                ? { value: capeValue, source: 'untradableCape', needsTax: false, estimated: true }
                : null;
        }
        const hasOverride = getCustomPrice(itemHrid, enhancementLevel, 'sell') !== null;
        return {
            value: dropPrice,
            source: hasOverride ? 'custom' : 'market',
            estimated: Boolean(priceInfo.estimated),
            needsTax: Number.isFinite(context?.saleTaxRate) || !isIronCowCharacter(),
        };
    }

    /**
     * A gross market figure netted under the traversal's terms: untaxed in a gross (personal-use) pass or at a 0%
     * rate, at the given rate for another player, else at the live character's tax (none for an Iron Cow).
     * @param {number} value - Gross coins
     * @param {{gross?: boolean, saleTaxRate?: number}|null} context - The traversal asking
     * @returns {number}
     */
    netForContext(value, context) {
        if (context?.gross || context?.saleTaxRate === 0) return value;
        if (Number.isFinite(context?.saleTaxRate)) return value * (1 - context.saleTaxRate);
        return calculateValueAfterTax(value, this.MARKET_TAX);
    }

    /**
     * A Labyrinth Token at its best sellable shop line, or a seal at what decomposing it returns in tokens.
     * @param {string} itemHrid - The token or a seal
     * @param {{gross?: boolean, saleTaxRate?: number}|null} context - The traversal asking
     * @returns {{value: number, source: string, needsTax: boolean, estimated: boolean}|null} Already net; null when
     *   the token has no price
     */
    resolveLabyrinthValue(itemHrid, context) {
        const settings = ['profitCalc_pricingMode', 'expectedValue_respectPricingMode', null];
        if (itemHrid === LABYRINTH_TOKEN_HRID) {
            const token = calculateLabyrinthTokenValueDetail(...settings, { tradableOnly: true });
            if (!(token?.value > 0)) return null;
            const value = this.netForContext(token.value, context);
            return { value, source: 'labyrinthToken', needsTax: false, estimated: token.estimated };
        }
        const seal = calculateLabyrinthItemValue(itemHrid, ...settings, {
            netOf: (gross) => this.netForContext(gross, context),
        });
        return seal ? { value: seal.value, source: 'labyrinthSeal', needsTax: false, estimated: seal.estimated } : null;
    }

    /**
     * What a drop inside a container is worth. {@link resolveSellSideValue}, except for the pieces the Labyrinth Shop
     * sells that decompose into Labyrinth Essence: the untradable capes always count at that route (whatever the cape
     * setting assumes for a held one), and a tradable one (Explorer's Compass) does while it has no real price. A
     * player's own custom price still wins.
     * @param {string} itemHrid - The drop
     * @param {Object|null} [context] - Recursion state for nested containers
     * @returns {Object|null} As {@link resolveSellSideValue}
     */
    resolveDropValue(itemHrid, context = null) {
        const details = dataManager.getItemDetails(itemHrid);
        const outputs = details?.alchemyDetail?.decomposeItems;
        // Capes, the compass and the lodestones. A refinement shard decomposes into essence too, and drops from
        // the refinement chests: it keeps its market rule
        const essencePiece =
            !itemHrid.endsWith('_refinement_shard') &&
            outputs?.length === 1 &&
            outputs[0].itemHrid === LABYRINTH_ESSENCE_HRID &&
            Object.values(dataManager.getInitClientData()?.labyrinthShopItemDetailMap || {}).some(
                (line) => line.itemHrid === itemHrid
            );
        if (!essencePiece) return this.resolveSellSideValue(itemHrid, 0, context);
        const untradable = isUntradableCape(itemHrid);
        // Asked of the price reader, which ignores a custom sell price in a run that sells to buyers
        const custom = getItemPriceInfo(itemHrid, { context: 'profit', side: 'sell' }).source === 'custom';
        if ((!untradable && details.isTradable !== true) || custom) {
            return this.resolveSellSideValue(itemHrid, 0, context);
        }

        const market = untradable ? null : this.resolveSellSideValue(itemHrid, 0, context);
        if (market && !market.estimated) return market;

        let estimated = false;
        const route = decomposeUnitValue(details, (hrid) => {
            const output = this.resolveSellSideValue(hrid, 0, context);
            if (!output) return null;
            estimated = Boolean(output.estimated);
            // A sale, netted as any market drop in the box is (floored per unit)
            if (!output.needsTax || context?.gross) return output.value;
            return Number.isFinite(context?.saleTaxRate)
                ? floorPriceAfterTax(output.value, context.saleTaxRate)
                : calculatePriceAfterTax(output.value, this.MARKET_TAX);
        });
        // A compass nothing can convert keeps the value-map figure it had; a cape stays unpriced
        return route ? { value: route.value, source: 'decompose', needsTax: false, estimated } : market;
    }

    /**
     * What a Task Token or Task Crystal dropped from a chest is worth, through the Task Shop: a token at the best
     * coins-per-token line the shop offers, a crystal at the tokens it costs. Both are the shop's own valuation
     * (already net of tax for a market line, an expected value for a chest line), so neither is taxed again. Priced
     * on demand through this calculator's container walk, so a first pass that has not marked it ready yet still
     * values them, and a figure that rests on a partly unpriced shop line is flagged partial, as a nested chest's is.
     *
     * The shop lines are valued under the traversal's own terms, as the dungeon token is: untaxed in a gross
     * (personal-use) pass or at a 0% rate, at the given rate for another player, else at the live character's tax.
     * @param {string} itemHrid - Item HRID
     * @param {{gross?: boolean, saleTaxRate?: number}|null} [context] - The traversal asking
     * @returns {{value: number, source: string, needsTax: boolean, missingCount: number, estimatedCount: number}|null}
     *   Null for any other
     *   item, when the shop cannot price it, or when this is a nested ask from inside a shop valuation
     */
    resolveTaskShopDrop(itemHrid, context = null) {
        if (itemHrid !== TASK_TOKEN_HRID && itemHrid !== TASK_CRYSTAL_HRID) return null;
        if (this._pricingTaskShop) return null;
        this._pricingTaskShop = true;
        try {
            let value = null;
            let partial = 0;
            let estimatedCount = 0;
            const untaxed = Boolean(context?.gross) || context?.saleTaxRate === 0;
            const rate = Number.isFinite(context?.saleTaxRate) ? context.saleTaxRate : undefined;
            const tax = untaxed ? { untaxed: true } : rate !== undefined ? { rate } : null;
            // The shop's chest lines are walked under the same terms (a fresh walk: nothing is cached for them)
            const pricer = {
                calculateExpectedValue: (shopItemHrid) => {
                    const walked = this.calculateContainerValue(
                        shopItemHrid,
                        null,
                        untaxed || rate !== undefined
                            ? { path: new Set(), truncated: false, gross: untaxed, saleTaxRate: rate }
                            : null
                    );
                    return walked.expectedValue === null ? null : walked;
                },
            };
            if (itemHrid === TASK_TOKEN_HRID) {
                const best = findBestTaskShopValue(pricer, tax);
                value = best?.perToken ?? null;
                partial = best?.partialDrops || 0;
                estimatedCount = best?.estimatedDrops || 0;
            } else {
                const priced = taskShopTokenPrice(itemHrid, pricer, tax);
                value = priced?.price ?? null;
                partial = priced?.partial ? 1 : 0;
                estimatedCount = priced?.estimatedDrops || 0;
            }
            return value > 0
                ? { value, source: 'taskShop', needsTax: false, missingCount: partial, estimatedCount }
                : null;
        } catch (error) {
            console.error('[ExpectedValueCalculator] Task Shop valuation failed for', itemHrid, error);
            return null;
        } finally {
            this._pricingTaskShop = false;
        }
    }

    /**
     * A drop item's sell-side price and tax contract in one call, for callers that need the
     * resolved figure without a whole container breakdown (e.g. proxying one item's price from
     * another's). Same resolver as every drop row, so pricing mode, custom overrides and the
     * Iron Cow valuation all apply.
     * @param {string} itemHrid - Item HRID
     * @returns {{value: number|null, needsTax: boolean}} value is null when the item cannot be priced
     */
    getDropPriceInfo(itemHrid) {
        const resolved = this.resolveSellSideValue(itemHrid, 0);
        return resolved
            ? { value: resolved.value, needsTax: resolved.needsTax || false }
            : { value: null, needsTax: false };
    }

    /**
     * Resolve a buy-side economic value — the mirror of resolveSellSideValue, for something
     * being consumed or lost rather than gained. Never taxed, because nothing is being sold.
     * An openable container is valued at its ordinary buy price here, not its expected value:
     * consuming one means losing (or re-buying) the container, not opening it.
     * @param {string} itemHrid - Item HRID
     * @param {number} [enhancementLevel=0] - Enhancement level (ignored for special currencies)
     * @returns {{value: number, source: string}|null} Resolved value or null
     */
    resolveBuySideValue(itemHrid, enhancementLevel = 0) {
        if (itemHrid === this.COIN_HRID) {
            return { value: 1, source: 'coin' };
        }

        if (itemHrid === this.COWBELL_HRID) {
            if (!config.getSetting('expectedValue_includeCowbells')) {
                return { value: 0, source: 'cowbell' };
            }
            const bagInfo = getItemPriceInfo(this.COWBELL_BAG_HRID, { context: 'profit', side: 'buy' });
            const bagValue = bagInfo.price || 0;
            return bagValue > 0
                ? { value: bagValue / 10, source: 'cowbell', estimated: Boolean(bagInfo.estimated) }
                : null;
        }

        if (this.DUNGEON_TOKENS.includes(itemHrid)) {
            const detail = calculateDungeonTokenValueDetail(
                itemHrid,
                'profitCalc_pricingMode',
                'expectedValue_respectPricingMode'
            );
            return detail !== null
                ? { value: detail.value, source: 'dungeonToken', estimated: Boolean(detail.estimated) }
                : null;
        }

        // Ordinary market item (including a consumed openable, valued as a purchase rather than
        // an opening) - buy side, because this is what re-acquiring it costs
        const buyPrice = getItemPrice(itemHrid, { enhancementLevel, context: 'profit', side: 'buy' });
        if (!(buyPrice > 0)) return null;
        const hasOverride = getCustomPrice(itemHrid, enhancementLevel, 'buy') !== null;
        return { value: buyPrice, source: hasOverride ? 'custom' : 'market' };
    }

    /**
     * Get price for a drop item
     * Handles special cases (Coin, Cowbell, Dungeon Tokens, nested containers)
     * @param {string} itemHrid - Item HRID
     * @param {{path: Set<string>, truncated: boolean}} [context] - Recursion state for nested containers
     * @returns {number|null} Price or null if unavailable
     */
    getDropPrice(itemHrid, context = null) {
        return this.resolveSellSideValue(itemHrid, 0, context)?.value ?? null;
    }

    /**
     * What a nested container inside a drop table is worth.
     *
     * A container's expected value used to be read only out of `containerCache`, which
     * meant a chest containing a crate was worth the crate's contents if the crate had
     * already been costed this pass and worth its bare market price (or nothing) if it
     * had not — the same chest, two answers, decided by iteration order. Computing it on
     * demand makes the answer the same whoever asks first.
     *
     * `context.path` is the cycle guard: a container that (directly or through a chain)
     * contains itself would otherwise recurse forever. A container already on the path
     * contributes nothing rather than looping, and marks the pass truncated so nothing
     * computed under it is cached.
     *
     * @param {string} itemHrid - Possibly a container
     * @param {{path: Set<string>, truncated: boolean}|null} context - Recursion state
     * @returns {{value: number, missingCount: number, estimatedCount: number}|null} Value and unpriced- and
     *   estimated-drop counts, or null when this is not a container
     */
    resolveContainerValue(itemHrid, context = null) {
        if (
            !context?.gross &&
            !context?.firmOnly &&
            !Number.isFinite(context?.saleTaxRate) &&
            // The cache is priced for tooltips: net worth's held asks work a nested chest out again
            !absurdAsksHeld() &&
            this.containerCache.has(itemHrid)
        ) {
            return {
                value: this.containerCache.get(itemHrid),
                missingCount: this.containerMissingCounts.get(itemHrid) || 0,
                estimatedCount: this.containerEstimatedCounts.get(itemHrid) || 0,
            };
        }

        const initData = dataManager.getInitClientData();
        const dropTable = initData?.openableLootDropMap?.[itemHrid];
        if (!dropTable || dropTable.length === 0) {
            return null;
        }

        const ctx = context || { path: new Set(), truncated: false };
        if (ctx.path.has(itemHrid)) {
            ctx.truncated = true;
            return null; // Already being valued further up this chain
        }
        ctx.path.add(itemHrid);
        try {
            const result = this.calculateContainerValue(itemHrid, initData, ctx);
            if (result.expectedValue === null) return null;
            return {
                value: result.expectedValue,
                missingCount: result.missingCount,
                estimatedCount: result.estimatedCount,
            };
        } finally {
            ctx.path.delete(itemHrid);
        }
    }

    /**
     * Calculate expected value for an openable container
     * @param {string} itemHrid - Container item HRID
     * @returns {Object|null} EV data or null
     */
    calculateExpectedValue(itemHrid) {
        if (!this.isInitialized) {
            console.warn('[ExpectedValueCalculator] Not initialized');
            return null;
        }

        // Get item details
        const itemDetails = dataManager.getItemDetails(itemHrid);
        if (!itemDetails) {
            return null;
        }

        // Verify this is an openable container
        if (!itemDetails.isOpenable) {
            return null; // Not an openable container
        }

        // Get detailed drop breakdown (calculates with fresh market prices)
        const drops = this.getDropBreakdown(itemHrid);

        // Calculate total expected value from fresh drop data
        const expectedReturn = drops.reduce((sum, drop) => sum + drop.expectedValue, 0);

        // Drops nobody can price contribute nothing, so the total is a floor, not an estimate.
        // Callers that render it are expected to say so — see formatExpectedValue.
        // Unpriced drops here, plus anything unpriceable inside a nested container
        const missingCount = drops.reduce((n, drop) => n + (drop.hasPriceData ? 0 : 1) + (drop.missingCount || 0), 0);

        // Drops priced only by the value map (or inside a nested container that is): the figure stands,
        // but it is an estimate, not a listing
        const estimatedCount = drops.reduce((n, drop) => n + (drop.estimated ? 1 : 0) + (drop.estimatedCount || 0), 0);

        return {
            itemName: itemDetails.name,
            itemHrid,
            expectedValue: expectedReturn,
            missingCount,
            isPartial: missingCount > 0,
            estimatedCount,
            isEstimated: estimatedCount > 0,
            drops,
        };
    }

    /**
     * Get cached expected value for a container (for use by other modules)
     * @param {string} itemHrid - Container item HRID
     * @returns {number|null} Cached EV or null
     */
    getCachedValue(itemHrid) {
        return this.containerCache.get(itemHrid) || null;
    }

    /**
     * The unpriced and estimated drop counts recorded with a container's cached value, for a reader that took the
     * cached figure and needs to know how firm it is. Both are 0 for a container not costed yet; they are written
     * together with the cached value, so a cached figure always has the counts it was computed with.
     * @param {string} itemHrid - Container item HRID
     * @returns {{missingCount: number, estimatedCount: number}}
     */
    getContainerCounts(itemHrid) {
        return {
            missingCount: this.containerMissingCounts.get(itemHrid) || 0,
            estimatedCount: this.containerEstimatedCounts.get(itemHrid) || 0,
        };
    }

    /**
     * Get detailed drop breakdown for display
     * @param {string} containerHrid - Container HRID
     * @returns {Array} Array of drop objects
     */
    getDropBreakdown(containerHrid) {
        const initData = dataManager.getInitClientData();
        if (!initData || !initData.openableLootDropMap) {
            return [];
        }

        const dropTable = initData.openableLootDropMap[containerHrid];
        if (!dropTable) {
            return [];
        }

        const drops = [];

        for (const drop of dropTable) {
            const itemHrid = drop.itemHrid;
            const dropRate = drop.dropRate || 0;
            const minCount = drop.minCount || 0;
            const maxCount = drop.maxCount || 0;

            // Same guard as calculateContainerValue/countUnpricedDrops: a zero-count
            // entry can never contribute to the total, so it isn't a real drop. Without
            // this, an unpriced zero-count entry surfaced as a row with hasPriceData:
            // false, and calculateExpectedValue counted it into missingCount — reporting
            // a chest as partial even though nothing that could change the total was
            // actually skipped.
            if (dropRate <= 0 || (minCount === 0 && maxCount === 0)) {
                continue;
            }

            // Get item details
            const itemDetails = dataManager.getItemDetails(itemHrid);
            if (!itemDetails) {
                continue;
            }

            // Calculate average count
            const avgCount = (minCount + maxCount) / 2;

            // Get price, keeping the count of anything unpriceable inside a
            // nested container - a crate with three unpriced drops prices, but
            // only partially, and the breakdown has to say so
            const resolved = this.resolveDropValue(itemHrid);
            const price = resolved?.value ?? null;
            // The container's own copy, dropped back at some rate, is priced at its opening value: whatever is
            // unpriced or estimated inside it is this table's own, already counted on its own rows
            const isSelfDrop = itemHrid === containerHrid;
            const nestedMissing = isSelfDrop ? 0 : resolved?.missingCount || 0;
            const nestedEstimated = isSelfDrop ? 0 : resolved?.estimatedCount || 0;

            // Calculate expected value for this drop
            const itemCanBeSold = itemDetails.isTradable === true;

            const dropValue =
                price !== null
                    ? itemCanBeSold && resolved.needsTax
                        ? avgCount * dropRate * calculatePriceAfterTax(price, this.MARKET_TAX)
                        : avgCount * dropRate * price
                    : 0;

            drops.push({
                itemHrid,
                itemName: itemDetails.name,
                dropRate,
                avgCount,
                priceEach: price || 0,
                expectedValue: dropValue,
                hasPriceData: price !== null,
                missingCount: nestedMissing,
                estimated: Boolean(resolved?.estimated),
                estimatedCount: nestedEstimated,
            });
        }

        // Sort by expected value (highest first)
        drops.sort((a, b) => b.expectedValue - a.expectedValue);

        return drops;
    }

    /**
     * How to say an expected value out loud, given that some of it may be unpriceable.
     *
     * A partial total is a floor: "at least this much, and these many drops could not be
     * priced". Rendering it as a plain figure claims a precision the data does not have.
     *
     * @param {{expectedValue: number, missingCount: number, isPartial: boolean}|null} evData
     * @param {Function} format - Number formatter, e.g. formatKMB
     * @returns {string} Display string, or '--' when there is nothing to show
     */
    formatExpectedValue(evData, format = (n) => String(Math.round(n))) {
        if (!evData || evData.expectedValue === null || evData.expectedValue === undefined) {
            return '--';
        }

        // A leading ~ marks a figure resting on value-map estimates, the same mark the price rows use
        const figure = `${evData.estimatedCount > 0 ? '~' : ''}${format(evData.expectedValue)}`;
        if (!evData.isPartial) {
            return figure;
        }

        const drops = evData.missingCount === 1 ? 'drop' : 'drops';
        return `\u2265 ${figure} (${evData.missingCount} ${drops} unpriced)`;
    }

    /**
     * Invalidate cache — call whenever something that feeds container pricing
     * changes: a pricing-mode/tick/cowbell setting, or a market price update.
     * Bumps the generation first, so any initialize() pass still in flight under
     * the old settings finds out (see calculateNestedContainers()) and discards
     * its results instead of writing them in after this clear.
     */
    invalidateCache() {
        this.generation++;
        this.containerCache.clear();
        this.containerMissingCounts.clear();
        this.containerEstimatedCounts.clear();
        this.isInitialized = false;
        // The running pass is superseded; the fresh one below must not join it
        this._initPromise = null;

        // Re-initialize if data is available — recomputing with no game/market
        // data loaded yet would just produce an empty cache
        if (dataManager.getInitClientData() && marketAPI.isLoaded()) {
            this.initialize();
        }
    }

    /**
     * Cleanup calculator state and handlers
     */
    cleanup() {
        // Supersedes any pass still in flight. Without this a pass finishing after
        // cleanup set isInitialized again, so the re-initialize after a character
        // switch returned early and never re-registered the invalidation listeners.
        this.generation++;
        this._initPromise = null;

        if (this.retryHandler) {
            dataManager.off('character_initialized', this.retryHandler);
            this.retryHandler = null;
        }

        if (this._invalidateTimer) {
            clearTimeout(this._invalidateTimer);
            this._invalidateTimer = null;
        }

        this.settingUnsubscribers.forEach((unsubscribe) => unsubscribe());
        this.settingUnsubscribers = [];

        if (this._priceUpdateHandler) {
            marketAPI.off(this._priceUpdateHandler);
            this._priceUpdateHandler = null;
        }
        this._listenersRegistered = false;

        this.containerCache.clear();
        this.containerMissingCounts.clear();
        this.containerEstimatedCounts.clear();
        this.isInitialized = false;
    }

    disable() {
        try {
            this.cleanup();
        } catch (error) {
            console.error('[Expected Value Calculator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const expectedValueCalculator = new ExpectedValueCalculator();

export default expectedValueCalculator;
