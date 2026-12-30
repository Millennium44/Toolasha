/**
 * Networth Feature - Main Coordinator
 * Manages networth calculation and display updates
 */

import { GUESS_MARK } from '../../utils/chest-value-minimum.js';
import config from '../../core/config.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { runInBackground } from '../../utils/background-work.js';
import connectionState from '../../core/connection-state.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import { calculateNetworth } from './networth-calculator.js';
import { networthHeaderDisplay, networthInventoryDisplay } from './networth-display.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createPauseRegistry } from '../../utils/pause-registry.js';
import networthCache from './networth-cache.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { row, blank, ROW_COLORS } from '../../utils/overlay-format.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import networthHistory from './networth-history.js';
import networthHistoryChart from './networth-history-chart.js';
import productionIncomeRecorder from './production-income-recorder.js';
import chestOpeningRecorder from './chest-opening-recorder.js';
import combatLootRecorder from './combat-loot-recorder.js';
import itemFlowRecorder from './item-flow-recorder.js';
import goldSourcesPanel from './gold-sources-panel.js';
import { initExclusions } from './networth-exclusions.js';
import networthExclusionPopup from './networth-exclusion-popup.js';
import { terminateItemValueWorkerPool } from '../../utils/networth-worker-manager.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { VALUATION_SETTINGS } from './networth-markers.js';
import { registerCommand } from '../../utils/command-registry.js';

/**
 * The settings that change what everything is worth, so a change re-prices the
 * lot. The Iron Cow valuation replaces the market price outright on an Iron Cow
 * character, so it belongs here as much as the pricing mode does.
 */
// Every setting the calculation reads; the history marks a change in any of them (networth-markers.js)
const NETWORTH_RECALC_SETTINGS = VALUATION_SETTINGS;

class NetworthFeature {
    constructor() {
        this.isActive = false;
        this.currentData = null;
        this.timerRegistry = createTimerRegistry();
        this.pauseRegistry = null;
        this.priceUpdateHandler = null;
        this.marketValuesHandler = null;
        this.pricingModeHandler = null;
        this.itemsUpdateHandler = null;
        this.priceUpdateDebounceTimer = null;
        this.itemsUpdateDebounceTimer = null;
        this.lastRecalcAt = 0;
        this.recalcSeq = 0;
        // The chain of runs in flight ({epoch, runId, waiters, promise}) and whether a trigger wants one more run after it
        this.recalcFlight = null;
        this.recalcQueued = false;
    }

    /**
     * Initialize the networth feature
     */
    async initialize() {
        if (this.isActive) return;

        // Set reference in display components so they can trigger recalculation
        networthHeaderDisplay.setNetworthFeature(this);
        networthInventoryDisplay.setNetworthFeature(this);

        // Initialize exclusions from storage
        const ticket = captureOwner(this);
        await performanceMonitor.span('init:networth', 'exclusions', () => initExclusions());
        // A character switch tearing the feature down inside that read used to
        // resume here regardless: `setupEventListeners()` below is
        // unconditional, and it refills `priceUpdateHandler`,
        // `pricingModeHandler` and `itemsUpdateHandler` — single fields, not an
        // array — that `disable()` has just nulled. The arriving character's
        // own initialize() then overwrites the handles, so the registrations
        // made here can never be removed: one orphaned price, settings and
        // inventory listener per interrupted switch, each re-pricing the whole
        // inventory on every subsequent event for the life of the tab.
        if (!stillOurs(ticket)) return;

        // Initialize header display (always enabled with networth feature)
        if (config.isFeatureEnabled('networth')) {
            networthHeaderDisplay.initialize();
        }

        // Initialize inventory panel display (separate toggle)
        if (config.isFeatureEnabled('inventorySummary')) {
            networthInventoryDisplay.initialize();
        }

        if (!this.pauseRegistry) {
            this.pauseRegistry = createPauseRegistry();
            this.pauseRegistry.register(
                'networth-event-listeners',
                () => this.pauseListeners(),
                () => this.resumeListeners()
            );
        }

        // Set up event-driven updates instead of polling
        this.setupEventListeners();

        this.isActive = true;

        // The first calculation prices every item in the inventory and every
        // saved snapshot in the history — seconds of work, and every feature
        // after this one in the registry was waiting behind it for a number
        // nobody has looked at yet. It runs once the page has drawn instead.
        this.ready = runInBackground('networth', async () => {
            // The idle queue outlives disable(), as can every awaited step below.
            // Reuse this initialization's owner, so retired work cannot restart
            // calculations, history timers or recorders after their cleanup.
            if (!stillOurs(ticket)) return;
            if (connectionState.isConnected()) {
                await performanceMonitor.span('bg:networth', 'first calculation', () => this.recalculate());
                if (!stillOurs(ticket)) return;
            }
            if (config.getSetting('networth_historyChart')) {
                networthHistoryChart.setNetworthFeature(this);
                await performanceMonitor.span('bg:networth', 'history', () => networthHistory.initialize(this));
                if (!stillOurs(ticket)) return;
            }
            if (config.getSetting('networth_goldSources')) {
                await performanceMonitor.span('bg:networth', 'gold sources', async () => {
                    await productionIncomeRecorder.initialize();
                    if (!stillOurs(ticket)) return;
                    await chestOpeningRecorder.initialize();
                    if (!stillOurs(ticket)) return;
                    await combatLootRecorder.initialize();
                    if (!stillOurs(ticket)) return;
                    await itemFlowRecorder.initialize();
                });
            }
        });
    }

    /**
     * Set up event listeners for automatic updates
     */
    setupEventListeners() {
        // Listen for market price updates
        this.priceUpdateHandler = (change) => {
            // A burst that only re-confirmed prices already held cannot move the total; the game's
            // value-map handler below calls this with no argument, which always counts
            if (!pricesMoved(change)) return;
            // Debounce price updates to avoid excessive recalculation
            clearTimeout(this.priceUpdateDebounceTimer);
            this.priceUpdateDebounceTimer = setTimeout(() => {
                if (this.isActive && connectionState.isConnected()) {
                    this.recalculate();
                }
            }, 1000); // 1 second debounce for price updates
        };

        marketAPI.on(this.priceUpdateHandler);

        // The game's own value map refreshes about hourly and arrives on its own message, which does
        // not touch the order-book listeners above. It feeds both modes: in official-value mode it IS
        // the price, and in order-book mode reconcileBook fills empty sides and clamps stale quotes
        // from it. market-values.js registered its swap-the-cache listener at import, so it runs first.
        this.marketValuesHandler = () => this.priceUpdateHandler();
        dataManager.on('market_item_values_updated', this.marketValuesHandler);
        // An unpriced chest or crate is valued from the expected-value calculator, which finishes after the
        // first pass at login and drops its table on every price change: its readiness moves the total too
        dataManager.on('expected_value_initialized', this.marketValuesHandler);

        // Listen for pricing changes. Both settings decide what an item is
        // worth — the value source picks the order book or the game's own
        // published value, the pricing mode picks a side of that book — so a
        // change to either has to re-price everything. Only the mode was
        // listened for, so switching the value source left the header, the
        // panel and the overlay tile showing figures from the source the user
        // had just changed away from until an unrelated item or price update
        // happened to trigger a pass.
        this.pricingModeHandler = () => {
            if (this.isActive && connectionState.isConnected()) {
                networthCache.clear();
                this.recalculate();
            }
        };
        for (const key of NETWORTH_RECALC_SETTINGS) config.onSettingChange(key, this.pricingModeHandler);

        // Listen for inventory changes
        this.itemsUpdateHandler = () => {
            // Debounce item updates, with a floor: under a queue completing an
            // action every few seconds, the 500ms debounce alone re-ran the
            // full valuation on every completion — a synchronous block big
            // enough to stutter the game's progress bars each time (the
            // "purple bars hitch every few seconds" report of 2026-08-29). A
            // fresh figure is not worth more than a smooth frame, so a recalc
            // that would land inside the cooldown waits out the remainder
            // instead.
            const COOLDOWN_MS = 15000;
            const sinceLast = Date.now() - (this.lastRecalcAt || 0);
            const delay = Math.max(500, COOLDOWN_MS - sinceLast);

            clearTimeout(this.itemsUpdateDebounceTimer);
            this.itemsUpdateDebounceTimer = setTimeout(() => {
                if (this.isActive && connectionState.isConnected()) {
                    clearTimeout(this.itemsUpdateMaxWaitTimer);
                    this.itemsUpdateMaxWaitTimer = null;
                    this.lastRecalcAt = Date.now();
                    this.recalculate();
                }
            }, delay);

            // maxWait: the debounce resets on every update, so under continuous
            // load this is what guarantees a refresh actually happens
            if (!this.itemsUpdateMaxWaitTimer) {
                this.itemsUpdateMaxWaitTimer = setTimeout(() => {
                    this.itemsUpdateMaxWaitTimer = null;
                    clearTimeout(this.itemsUpdateDebounceTimer);
                    this.itemsUpdateDebounceTimer = null;
                    if (this.isActive && connectionState.isConnected()) {
                        this.lastRecalcAt = Date.now();
                        this.recalculate();
                    }
                }, 30000);
            }
        };

        dataManager.on('items_updated', this.itemsUpdateHandler);
    }

    /**
     * Pause event listeners (called when tab is hidden)
     */
    pauseListeners() {
        // Clear any pending debounce timers
        clearTimeout(this.priceUpdateDebounceTimer);
        clearTimeout(this.itemsUpdateDebounceTimer);
        clearTimeout(this.itemsUpdateMaxWaitTimer);
        this.itemsUpdateMaxWaitTimer = null;
    }

    /**
     * Resume event listeners (called when tab is visible)
     */
    resumeListeners() {
        // Recalculate immediately when resuming
        if (this.isActive && connectionState.isConnected()) {
            this.recalculate();
        }
    }

    /**
     * The chest calculator's current pass, for a history reading that must not be taken without it.
     * @returns {Promise<boolean>} Settles when the pass does
     */
    waitForContainers() {
        return expectedValueCalculator.initialize();
    }

    /**
     * Recalculate networth and update displays.
     *
     * One run at a time, plus at most one rerun queued behind it. The cooldown path, the price-update debounce,
     * a settings change, the history and a manual refresh all call in here, and a full pass yields to the
     * browser throughout, so a burst of triggers used to start one full pass each and throw all but the newest
     * away after they had spent their CPU. A trigger that lands while a run is in flight now only marks a rerun
     * wanted; however many arrive, one rerun follows, and it reads the inputs as they are when it starts.
     * Each caller's promise settles at the first publish that covers its trigger: the run it started, or for a
     * caller that lands on a run in flight the rerun behind it. Not when the whole chain ends, which under a
     * steady stream of triggers may be never; awaiting it still means "a figure at least as new as my trigger
     * is published". A chain that ends without publishing (offline, torn down) settles everyone left.
     *
     * @returns {Promise<void>}
     */
    recalculate() {
        if (!connectionState.isConnected()) {
            return Promise.resolve();
        }

        if (this.recalcFlight) {
            this.recalcQueued = true;
            // A run is in flight, so the first one that starts after this call is the next
            return this.waitForRun(this.recalcFlight, this.recalcFlight.runId + 1);
        }

        // The epoch this chain of runs belongs to: disable() moves it on, which retires the chain
        const flight = { epoch: this.recalcSeq, runId: 0, waiters: [], promise: null };
        this.recalcFlight = flight;
        const covered = this.waitForRun(flight, 1);
        flight.promise = this.runRecalculations(flight);
        return covered;
    }

    /**
     * A promise that settles once the chain publishes (or finishes without publishing) run number `target`.
     * @param {{waiters: Array}} flight - The chain
     * @param {number} target - The run whose publish covers the caller
     * @returns {Promise<void>}
     * @private
     */
    waitForRun(flight, target) {
        return new Promise((resolve) => flight.waiters.push({ target, resolve }));
    }

    /**
     * Settle every caller waiting on a run up to and including `throughRun`.
     * @param {{waiters: Array}} flight - The chain
     * @param {number} throughRun - Highest covered run number (Infinity when the chain is over)
     * @private
     */
    settleWaiters(flight, throughRun) {
        const pending = [];
        for (const waiter of flight.waiters) {
            if (waiter.target <= throughRun) waiter.resolve();
            else pending.push(waiter);
        }
        flight.waiters = pending;
    }

    /**
     * Run the calculation until no rerun is wanted.
     *
     * A run whose result a newer trigger has already superseded is not published: that figure is older than
     * inputs that have since changed, and the history may save whatever is published. Only one result in a
     * row is passed over, though, so a steady stream of triggers cannot keep the figure from ever updating.
     *
     * @param {{epoch: number, promise: Promise|null}} flight - This chain's handle
     * @returns {Promise<void>}
     * @private
     */
    async runRecalculations(flight) {
        let skippedLast = false;
        try {
            do {
                this.recalcQueued = false;
                flight.runId += 1;
                // Into the rolling stats as *elapsed*, not CPU: the run yields to the browser throughout, so
                // what is measured here is wall clock; the phases that hold the thread are recorded
                // separately, `networth:updateDisplays` being the unsliced one
                const recalcStartedAt = performanceMonitor.enabled ? performance.now() : 0;
                const characterId = dataManager.getCurrentCharacterId?.() ?? null;
                let networthData = null;
                try {
                    networthData = await calculateNetworth();
                } catch (error) {
                    // A failed run still lets the queued rerun go ahead below
                    console.error('[Networth] Error calculating networth:', error);
                }
                if (recalcStartedAt) {
                    performanceMonitor.recordElapsed('networth:recalculate', performance.now() - recalcStartedAt);
                }

                // Torn down meanwhile (a character switch, the setting off): the figure belongs to whoever was
                // left, and so does the rest of this chain
                if (flight.epoch !== this.recalcSeq) return;
                // The character moved under the run without a teardown: price the one now loaded instead
                if ((dataManager.getCurrentCharacterId?.() ?? null) !== characterId) {
                    this.recalcQueued = true;
                    continue;
                }
                // Skipped only when the rerun will really start: gone offline, this is the newest figure there is
                if (this.recalcQueued && !skippedLast && connectionState.isConnected()) {
                    skippedLast = true;
                    continue;
                }
                skippedLast = false;
                this.publish(networthData, recalcStartedAt);
                // Everyone whose trigger landed before this run started now has a figure at least as new
                this.settleWaiters(flight, flight.runId);
            } while (this.recalcQueued && connectionState.isConnected());
        } finally {
            // Only this chain's own handle: after a teardown the next character's chain may already own it
            if (this.recalcFlight === flight) this.recalcFlight = null;
            // Whatever ended the chain (offline, a teardown), nobody is left waiting on a run that will not come
            this.settleWaiters(flight, Infinity);
        }
    }

    /**
     * Publish one run's figures to currentData and the displays.
     * @param {Object|null} networthData - The run's result, or null when it failed
     * @param {number} recalcStartedAt - When the run started, or 0 when not measuring
     * @private
     */
    publish(networthData, recalcStartedAt) {
        // Nothing to price with (no game or market data): its zeros measure nothing. The last good figures
        // stay published and on screen; with none yet, the displays keep their not-yet-calculated state.
        if (!networthData || networthData.unavailable) {
            return;
        }
        try {
            this.currentData = networthData;

            // Update displays — measured apart from the calculation: the DOM
            // work here is synchronous and unsliced, so when a stall points at
            // networth:recalculate this split says which half to open
            const displaysStartedAt = recalcStartedAt ? performance.now() : 0;
            if (config.isFeatureEnabled('networth')) {
                networthHeaderDisplay.update(networthData);
            }

            if (config.isFeatureEnabled('inventorySummary')) {
                networthInventoryDisplay.update(networthData);
            }

            // Refresh exclusion popup if open (updates amounts after recalculation)
            networthExclusionPopup.refresh(networthData);
            if (displaysStartedAt) {
                performanceMonitor.record('networth:updateDisplays', performance.now() - displaysStartedAt);
            }
        } catch (error) {
            console.error('[Networth] Error updating the net worth displays:', error);
        }
    }

    /**
     * Disable the feature
     */
    disable() {
        // First of all, so an `initialize()` parked on the exclusions read
        // cannot resume into the handler fields this teardown is about to null.
        noteTeardown(this);
        try {
            // Clear debounce timers
            clearTimeout(this.priceUpdateDebounceTimer);
            clearTimeout(this.itemsUpdateDebounceTimer);
            clearTimeout(this.itemsUpdateMaxWaitTimer);
            this.itemsUpdateMaxWaitTimer = null;

            // Unregister event listeners
            if (this.priceUpdateHandler) {
                marketAPI.off(this.priceUpdateHandler);
                this.priceUpdateHandler = null;
            }

            if (this.marketValuesHandler) {
                dataManager.off('market_item_values_updated', this.marketValuesHandler);
                dataManager.off('expected_value_initialized', this.marketValuesHandler);
                this.marketValuesHandler = null;
            }

            if (this.pricingModeHandler) {
                for (const key of NETWORTH_RECALC_SETTINGS) config.offSettingChange(key, this.pricingModeHandler);
                this.pricingModeHandler = null;
            }

            if (this.itemsUpdateHandler) {
                dataManager.off('items_updated', this.itemsUpdateHandler);
                this.itemsUpdateHandler = null;
            }

            if (this.pauseRegistry) {
                this.pauseRegistry.unregister('networth-event-listeners');
                this.pauseRegistry.cleanup();
                this.pauseRegistry = null;
            }

            this.timerRegistry.clearAll();

            networthHeaderDisplay.disable();
            networthInventoryDisplay.disable();
            networthHistory.disable();
            networthHistoryChart.closeModal();
            networthExclusionPopup.close();
            productionIncomeRecorder.cleanup();
            chestOpeningRecorder.cleanup();
            combatLootRecorder.cleanup();
            itemFlowRecorder.cleanup();
            // Not remembered: this runs on a character switch, before the character id moves, so the departing
            // character's open panel would be recorded as closed. The panel records a setting turned off itself
            goldSourcesPanel.closeModal({ remember: false });

            // Clear the enhancement cost cache (character-specific)
            networthCache.clear();

            // The pool recreates itself on the next batch; idle workers should not
            // outlive the feature that spawned them
            terminateItemValueWorkerPool();

            // A recalculation still in flight belongs to the character being
            // left: without this its `runId` still matches and it would refill
            // `currentData` — and the header, the panel and the overlay tile —
            // with the departing character's total after this cleared it
            this.recalcSeq += 1;
            // ...and its queued rerun with it, so the next character's first trigger starts a run of its own
            // rather than waiting behind (and being dropped with) the departing one's
            this.recalcFlight = null;
            this.recalcQueued = false;
            this.currentData = null;
            this.isActive = false;
        } catch (error) {
            console.error('[Net Worth] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
        }
    }
}

const networthFeature = new NetworthFeature();

/**
 * Open the net worth history chart, or close it if it is already up.
 *
 * The tile is one number; the chart is where that number came from and where it
 * has been. Wrapped rather than handed over directly because opening it loads
 * saved preferences first, and the overlay calls `onOpen` inside a synchronous
 * try/catch — a rejection would escape it as an unhandled promise.
 *
 * @returns {Promise<void>}
 */
async function openHistoryChart() {
    try {
        await networthHistoryChart.toggleModal();
    } catch (error) {
        console.error('[Networth] Opening the history chart failed:', error);
    }
}

// Module scope like the row below, which is the chart's only other way in. The
// history is recorded only while its setting is on.
registerCommand({
    name: 'Net worth history',
    row: ['netWorth', 'coins', 'marketListings', 'inventoryValue'],
    hint: 'Net worth over time, as a chart',
    run: () => openHistoryChart(),
    when: () => config.getSetting('networth_historyChart'),
});

// Registered at module scope so the overlay has the row regardless of start-up
// order. Reads the value the feature last calculated rather than calculating:
// a full networth pass prices every item you own and runs a worker pool, which
// is not something a row redrawn every second may do. The figure refreshes when
// the feature itself recalculates, on item and price changes.
registerRow({
    key: 'netWorth',
    empty: 'No net worth yet',
    name: 'Net Worth',
    defaultSize: { width: 180, height: 30 },
    // The tile is one number and a fixed tooltip, so the number as drawn is the
    // whole input — and the number is published by the net worth pass rather
    // than computed here, so nothing about reading it can be out of date
    version: () => {
        const total = networthFeature.currentData?.totalNetworth;
        if (!(total > 0)) return 'blank';
        const keyless = networthFeature.currentData?.keyUnpriced?.count > 0 ? GUESS_MARK : '';
        return `${keyless}${Math.round(total)}${networthFeature.currentData?.partial?.count > 0 ? '*' : ''}`;
    },
    render: (container) => {
        const total = networthFeature.currentData?.totalNetworth;
        if (!(total > 0)) return blank(container);

        const partial = networthFeature.currentData?.partial?.count > 0;
        const keyless = networthFeature.currentData?.keyUnpriced?.count > 0;
        row(container, [
            { text: 'Net Worth', color: ROW_COLORS.dim },
            {
                text: `${keyless ? GUESS_MARK : ''}${formatLargeNumber(Math.round(total))}${partial ? ' *' : ''}`,
                color: ROW_COLORS.good,
                bold: true,
                push: true,
            },
        ]);
        container.title =
            'Everything you own, priced.\nDouble-click for the net worth history chart.' +
            (partial
                ? '\n* Some items are valued without a full price (an unpriced item, input, ability book, currency or shrine cost counts as nothing), so the total is a floor.'
                : '') +
            (keyless ? `\n${GUESS_MARK} A chest key with no price is not taken off, so the total reads high.` : '');
    },
    onOpen: openHistoryChart,
});

export default networthFeature;
