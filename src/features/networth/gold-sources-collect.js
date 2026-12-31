/**
 * Everything the gold attribution reads, gathered from where it lives.
 *
 * The arithmetic is in `gold-sources.js` and knows nothing about storage; this
 * is the half that does. Keeping the two apart is what lets a week of play be
 * costed in a test with no IndexedDB, no market and no game.
 *
 * Every source is read defensively and independently: a store that will not
 * answer contributes nothing and leaves its line at zero rather than taking the
 * whole panel down with it. A missing source shows up honestly in the residual,
 * which is the behaviour the panel is built around.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import tradeLedgerStore from '../market/trade-ledger-store.js';
import {
    loadSessions as loadCombatSessions,
    sessionKey,
    MAX_SESSIONS,
} from '../combat-stats/combat-session-history.js';
// These four records are fed in OTHER bundles (the collector in combat, the
// rest in ui — both load after this one), so the direct imports below bind
// bundle-local copies that are stale or empty in the packaged build: the
// collector's never hears the websocket, the task tracker's never hears a
// character switch, the loot log's is frozen at its first read, and the
// enhancement sessions lag a debounce window. The bridge accessors reach the
// live copies at call time; the imports stay as the standalone build's answer,
// where they ARE the live copies.
import {
    combatStatsDataCollector as liveCombatStatsCollector,
    taskCompletionTracker as liveTaskCompletionTracker,
    lootLogHistory as liveLootLogHistory,
    enhancementSessionStore,
} from '../../utils/bundle-bridge.js';
import bundledCombatStatsCollector from '../combat-stats/combat-stats-data-collector.js';
import * as bundledEnhancementStorage from '../enhancement/enhancement-storage.js';
import { createAlchemySessionStore, NO_CHARACTER } from '../alchemy/alchemy-session-store.js';
import { withoutMistakenRepair } from '../alchemy/transmute-session-repair.js';
import bundledLootLogHistory from '../actions/loot-log-history.js';
import bundledTaskCompletionTracker from '../tasks/task-completion-tracker.js';
import networthHistory from './networth-history.js';
import productionIncomeRecorder from './production-income-recorder.js';
import chestOpeningRecorder from './chest-opening-recorder.js';
import combatLootRecorder from './combat-loot-recorder.js';
import itemFlowRecorder from './item-flow-recorder.js';
import { withBookedOfflineWindows } from './gold-sources.js';
import { getItemPrice } from '../../utils/market-data.js';
import {
    calculateCraftingCostDetailed,
    networthCarriedValue,
    networthUnitValue,
    TOKEN_INCLUDE_SETTINGS,
    tokenKind,
} from './networth-calculator.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { getUntradableCapeValue } from '../enhancement/untradable-cape-value.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { isUntradableCape } from '../../utils/untradable-cape.js';
import { characterKey } from '../../utils/character-key.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { withAbsurdAsksHeld } from '../../utils/market-values.js';

/**
 * Where the task reroll tracker keeps the tasks that have left the board, and
 * what rerolling each one cost: `HISTORY_KEY` and `STORE_NAME` in
 * `task-reroll-tracker.js`, which `scoped-data-repair.js` names too.
 *
 * Read straight from storage because the tracker lives in the ui bundle with no
 * bridge accessor, and a bundle-local copy never hears a character switch — its
 * record would fold the last character's history into this one's. A plain
 * scoped read, not `readScoped`: that migrates a legacy key when it finds one,
 * and a reader has no business writing.
 */
const REROLL_HISTORY = { base: 'taskRerollHistory', store: 'rerollSpending' };

/**
 * Where the labyrinth run ledger keeps its finished runs: `STORAGE_KEY` and `STORE` in `labyrinth-run-ledger.js`, which
 * the labyrinth map reads the same way. Read straight from storage for the reasons above: the ledger lives in the
 * combat bundle, and a run waiting to be filed there is short only until the next labyrinth message.
 */
const LABYRINTH_LEDGER = { base: 'labyrinthRunLedger', store: 'labyrinth' };

/** The three alchemy trackers, and the tag the attribution reads them under */
const ALCHEMY_STORES = [
    { kind: 'transmute', baseKey: 'transmuteSessions' },
    { kind: 'decompose', baseKey: 'decomposeSessions' },
    { kind: 'coinify', baseKey: 'coinifySessions' },
];

/**
 * A memoised pricer at the user's net worth pricing mode.
 *
 * The same handful of items are priced hundreds of times over a month of loot
 * entries, and `getItemPrice` goes through the override table and the market
 * reconciliation on every call.
 *
 * @returns {Function} `(itemHrid, enhancementLevel) => number|null`
 */
export function createPricer() {
    const cache = new Map();
    return (itemHrid, enhancementLevel = 0) => {
        if (!itemHrid) return null;
        const key = `${itemHrid}:${enhancementLevel || 0}`;
        if (cache.has(key)) return cache.get(key);
        let price = null;
        try {
            price = withAbsurdAsksHeld(() =>
                getItemPrice(itemHrid, { enhancementLevel: enhancementLevel || 0, context: 'networth' })
            );
        } catch {
            price = null;
        }
        cache.set(key, price);
        return price;
    };
}

/**
 * The deeper pricer for cost-basis lookups, memoised like `createPricer`.
 *
 * Market price first; failing that, an openable's expected value (the chest
 * you consumed was worth what it was expected to pay out); failing that, the
 * material cost of crafting one (the transmuted cape with no market of its own
 * still cost its materials) when every input is priced. Still null when none of the three can say — that
 * session or opening stays in the residual, footnoted.
 *
 * @param {Function} price - The plain pricer to try first
 * @returns {Function} `(itemHrid, enhancementLevel) => number|null`
 */
export function createBasisPricer(price = createPricer()) {
    const cache = new Map();
    return (itemHrid, enhancementLevel = 0) => {
        const direct = price(itemHrid, enhancementLevel);
        if (Number.isFinite(direct)) return direct;
        if (!itemHrid) return null;

        // An untradable cape (refined or enhanced, or neither) has no listing, so it takes the shared
        // cape convention every other panel uses: the cape setting, plus the refinement bill and the
        // player's own enhancing cost where it has them. A figure that is only a floor (the setting
        // values the base at nothing, an input is unpriced) is not a carrying value, so it falls
        // through to the old unvalued behavior below, never to 0.
        if (isUntradableCape(itemHrid)) {
            const capeKey = `${itemHrid}:${enhancementLevel || 0}`;
            if (cache.has(capeKey)) return cache.get(capeKey);
            let capeBasis = null;
            try {
                const cape = withAbsurdAsksHeld(() =>
                    getUntradableCapeValue(itemHrid, enhancementLevel || 0, { context: 'networth' })
                );
                if (cape?.value > 0 && !cape.partial) capeBasis = cape.value;
            } catch {
                capeBasis = null;
            }
            if (capeBasis !== null) {
                cache.set(capeKey, capeBasis);
                return capeBasis;
            }
        }

        // Both fallbacks below price the BASE item: an expected value and a
        // material cost know nothing about enhancement levels, and a +8 input
        // is worth far more than its +0 materials — decompose exists to
        // salvage exactly those. Answering an enhanced lookup with the base
        // figure would silently mis-cost the session, which is worse than the
        // counted "could not be valued" that null produces.
        if ((enhancementLevel || 0) > 0) return null;

        const key = `${itemHrid}:${enhancementLevel || 0}`;
        if (cache.has(key)) return cache.get(key);

        let fallback = null;
        try {
            const details = dataManager.getItemDetails?.(itemHrid);
            if (details?.isOpenable && expectedValueCalculator.isInitialized) {
                const ev = withAbsurdAsksHeld(() => expectedValueCalculator.calculateExpectedValue(itemHrid));
                // A partial expected value leaves an unpriced drop out: a lower bound, not a carrying
                // value, so it is left unvalued (the crafting route below may still answer)
                if (ev?.expectedValue > 0 && !ev.isPartial) fallback = ev.expectedValue;
            }
            if (fallback === null) {
                // A bill with an unpriced input is a lower bound, not a cost: it is left unvalued so the
                // session or opening is counted and footnoted, never carried at a silent understatement
                const crafting = calculateCraftingCostDetailed(itemHrid);
                if (crafting.cost > 0 && !crafting.partial) fallback = crafting.cost;
            }
        } catch {
            fallback = null;
        }
        cache.set(key, fallback);
        return fallback;
    };
}

/**
 * What net worth carries an item at, for gains the market cannot price.
 *
 * A drop, a task reward or a chest's contents raise net worth by exactly the
 * valuation net worth gives them — the market first, then an openable's
 * expected value, a material cost or a shop price, and the currencies at theirs
 * (coin at face, task tokens at the shop, cowbells at a tenth of a bag). Priced
 * at the market alone, a gain the market had no order for was worth nothing to
 * the attribution while net worth rose by it, and the difference sat in the
 * residual. Memoised like `createPricer`.
 *
 * @param {Function} price - The plain pricer to try first
 * @returns {Function} `(itemHrid, enhancementLevel) => number|null`
 */
export function createHoldingPricer(price = createPricer()) {
    const cache = new Map();
    return (itemHrid, enhancementLevel = 0) => {
        const direct = price(itemHrid, enhancementLevel);
        if (Number.isFinite(direct)) return direct;
        if (!itemHrid) return null;

        const key = `${itemHrid}:${enhancementLevel || 0}`;
        if (cache.has(key)) return cache.get(key);
        let value = null;
        try {
            const held = networthUnitValue(itemHrid, enhancementLevel || 0);
            value = held > 0 ? held : null;
        } catch {
            value = null;
        }
        cache.set(key, value);
        return value;
    };
}

/**
 * What net worth carries an opened chest or its key at, with whether that is a minimum. Memoised like
 * `createPricer`; a lookup that throws reads as unpriced.
 *
 * @returns {Function} `(itemHrid) => {value: number, partial: boolean}|null`
 */
export function createCarriedPricer() {
    const cache = new Map();
    return (itemHrid) => {
        if (!itemHrid) return null;
        if (cache.has(itemHrid)) return cache.get(itemHrid);
        let carried = null;
        try {
            carried = networthCarriedValue(itemHrid);
        } catch {
            carried = null;
        }
        cache.set(itemHrid, carried);
        return carried;
    };
}

/**
 * Run a read that is allowed to fail.
 * @param {string} what - What was being read, for the log line
 * @param {Function} read - `() => Promise<*>`
 * @param {*} fallback - What to return when it fails
 * @returns {Promise<*>} The value or the fallback
 */
async function attempt(what, read, fallback) {
    try {
        const value = await read();
        return value ?? fallback;
    } catch (error) {
        console.error(`[GoldSources] Reading ${what} failed:`, error);
        return fallback;
    }
}

/**
 * Every alchemy session this character has, from all three trackers.
 * @returns {Promise<Array<Object>>} Sessions, each tagged with its `kind`
 */
async function collectAlchemySessions() {
    const charId = dataManager.getCurrentCharacterId?.() || NO_CHARACTER;
    const sessions = [];

    for (const { kind, baseKey } of ALCHEMY_STORES) {
        const store = createAlchemySessionStore(baseKey, 'GoldSources');
        const rows = await attempt(`${kind} sessions`, () => store.load(charId), []);
        // A live-safe store stays subscribed to sync pulls until it is let go
        store.dispose?.();
        // The transmute tracker's own load undoes an older build's mistaken stamp; this reads the store past it
        for (const session of rows) if (session) sessions.push({ ...withoutMistakenRepair(session), kind });
    }

    return sessions;
}

/**
 * Gather every recording the attribution needs.
 *
 * @param {Object} [options] - Overrides
 * @param {Function} [options.price] - A pricer, for tests
 * @returns {Promise<Object>} The `attributeGoldSources` input, minus the window
 */
export async function collectGoldSourceInputs({ price = createPricer() } = {}) {
    const [
        lootEntries,
        productionDays,
        alchemySessions,
        enhancementSessions,
        combatSessions,
        taskCompletions,
        chestDays,
        combatLootDays,
        taskRerolls,
        itemFlowDays,
        labyrinthRuns,
    ] = await Promise.all([
        attempt(
            'the loot log',
            () => (liveLootLogHistory() || bundledLootLogHistory).getHistoricalEntries(new Set()),
            []
        ),
        attempt('the production recorder', () => productionIncomeRecorder.load(), []),
        collectAlchemySessions(),
        attempt(
            'the enhancement sessions',
            () => (enhancementSessionStore() || bundledEnhancementStorage).loadSessions(),
            {}
        ),
        attempt('the combat session history', () => loadCombatSessions(), []),
        // The task board's own payout record. No new recorder is needed: the
        // completion tracker already stores the reward payload the server
        // itemised at the moment of each claim, per character, on an eight-week
        // rolling window
        attempt(
            'the task completions',
            () => (liveTaskCompletionTracker() || bundledTaskCompletionTracker).getCompletions(),
            []
        ),
        attempt('the chest openings', () => chestOpeningRecorder.load(), []),
        // The battle feed as it was recorded live — same bundle, so this is the
        // copy the recorder writes to
        attempt('the combat loot recorder', () => combatLootRecorder.load(), []),
        attempt(
            'the task reroll history',
            async () => {
                const history = await storage.get(characterKey(REROLL_HISTORY.base), REROLL_HISTORY.store, []);
                return Array.isArray(history) ? history : [];
            },
            []
        ),
        // Same bundle as the recorder, so this is the copy it writes to
        attempt('the item flow recorder', () => itemFlowRecorder.load(), []),
        attempt(
            'the labyrinth run ledger',
            async () => {
                const runs = await storage.get(characterKey(LABYRINTH_LEDGER.base), LABYRINTH_LEDGER.store, []);
                return Array.isArray(runs) ? runs : [];
            },
            []
        ),
    ]);

    // Read at the same moment as the fills: a ledger still loading leaves them out of this answer
    const tradesPending = !tradeLedgerStore.isReady?.();
    const tradeFills = await attempt(
        'the trade ledger',
        async () => (tradeLedgerStore.isReady?.() ? tradeLedgerStore.getRecords() : []),
        []
    );

    // Some of it could not be read: the fills in hand are only a part
    const tradesUnread = tradeLedgerStore.unreadText?.() || null;

    // The run in progress. A session is only archived when the NEXT one starts,
    // so a character deep in one long fight has today's whole loot in no
    // archived session at all — the combat row read 0 while the residual
    // carried the day. Keyed the same way the archive keys, so the moment this
    // run IS archived it stops being counted twice.
    //
    // The last run whatever its age, not `getLatestData`: that withholds a run
    // restored from storage once it has ended, and a run that ended before a
    // reload is not archived until the character next fights — so it was in
    // neither list, and its loot left the combat row for as long as they did
    // something else.
    const liveSession = await attempt(
        'the live combat session',
        async () => {
            const collector = liveCombatStatsCollector() || bundledCombatStatsCollector;
            const live = collector.getLastRun ? collector.getLastRun() : collector.getLatestData?.();
            if (!live?.players?.length) return null;
            const key = sessionKey(live);
            if (key && combatSessions.some((session) => session?.key === key)) return null;
            return live;
        },
        null
    );
    // Counted before the live run joins the list: the archive's bound is about archived runs only
    const archivedSessionCount = combatSessions.length;
    if (liveSession) combatSessions.push(liveSession);

    return {
        // The recorded series, markers and all: the attribution names a setting-change step in its own line. As recorded,
        // a house priced wrongly for some hours included: the repriced day records and the detail window hold it too,
        // and a day that ends inside those hours would not add up against a corrected one
        series: networthHistory.recordedHistory?.() || [],
        // The item-level window, which prices each holding at the moment its
        // snapshot was taken and so is the only record here that can separate a
        // price change from a quantity change
        detailSnapshots: networthHistory.detailWindow?.() || [],
        taskCompletions,
        taskRerolls,
        chestDays,
        lootEntries,
        actionType: (actionHrid) => dataManager.getActionDetails?.(actionHrid)?.type || null,
        productionDays,
        alchemySessions,
        enhancementSessions: Object.values(enhancementSessions || {}),
        tradeFills,
        tradesPending,
        tradesUnread,
        combatSessions,
        combatLootDays: withBookedOfflineWindows(combatLootDays, productionDays),
        itemFlowDays,
        labyrinthRuns,
        // The bound the archived runs are kept under, carried through so the
        // panel can say how far the combat fallback actually reaches back
        sessionCap: MAX_SESSIONS,
        archivedSessionCount,
        price,
        basisPrice: createBasisPricer(price),
        holdingPrice: createHoldingPricer(price),
        chestKeyOf: (chestHrid) =>
            dataManager.getItemDetails?.(chestHrid)?.openKeyItemHrid || DUNGEON_CHEST_CHEST_KEYS[chestHrid] || null,
        carriedAt: createCarriedPricer(),
        leftOut: (itemHrid) => {
            const setting = TOKEN_INCLUDE_SETTINGS[tokenKind(itemHrid)];
            return Boolean(setting) && config.getSetting(setting) === false;
        },
        bulkOf: (itemHrid) => dataManager.getItemDetails?.(itemHrid)?.alchemyDetail?.bulkMultiplier ?? null,
        alchemyFeeOf: (itemHrid, kind, bulk) => getAlchemyCoinCost(dataManager.getItemDetails?.(itemHrid), kind, bulk),
        // The same tables the three trackers read their results from
        alchemyOutputsOf: (itemHrid, kind) => {
            const detail = dataManager.getItemDetails?.(itemHrid)?.alchemyDetail;
            if (!detail) return null;
            const table = { transmute: detail.transmuteDropTable, decompose: detail.decomposeItems }[kind];
            return (table || []).map((row) => row.itemHrid);
        },
        marketTax: MARKET_TAX,
    };
}
