/**
 * Market History Panel
 *
 * A floating price-history chart and a row of pinned items, over the
 * marketplace.
 *
 * Adapted from mooket II by Q7 (MIT). See docs/THIRD-PARTY-LICENSES.md.
 *
 * The game shows you what an item costs now and nothing about what it cost
 * before, which makes every price impossible to judge: 840,000 is cheap or dear
 * only against what it has been. This draws the ask, the bid, the average
 * transacted price and the volume over a range you pick, from the pooled dataset
 * the mooket project maintains.
 *
 * Reading that dataset means telling a third-party server which items you look
 * up, so the whole feature is off until turned on.
 *
 * What was left behind from the original, deliberately: the second WebSocket
 * hook (Toolasha already has one, and two scripts patching `MessageEvent.data`
 * is how a page ends up silently dropping messages), the bundled item-name
 * dictionaries (Toolasha has the game's own), the `localStorage` cache with its
 * defensive pruning (this uses IndexedDB), and the crosshair plugin (Chart.js's
 * index-mode tooltip covers it without another dependency).
 */

import config from '../../../core/config.js';
import storage from '../../../core/storage.js';
import dataManager from '../../../core/data-manager.js';
import domObserver from '../../../core/dom-observer.js';
import marketAPI from '../../../api/marketplace.js';
import { createCleanupRegistry } from '../../../utils/cleanup-registry.js';
import { formatKMB, formatWithSeparator } from '../../../utils/formatters.js';
import { parseShorthandAmount } from '../../../utils/number-parser.js';
import { navigateToMarketplace, insertTabInOrder } from '../../../utils/marketplace-tabs.js';
import { hasCoarsePointer } from '../../../utils/mobile.js';
import { makeResizable } from '../../../utils/floating-panel.js';
import marketPriceStore from './market-price-store.js';
import marketHistoryAPI from './market-history-api.js';
import {
    AUTO_REFRESH_MS,
    buildHistorySeries,
    chartExtents,
    DEFAULT_GROUP_HOURS,
    describeCooldown,
    GROUP_CHOICES,
    groupedTitle,
    groupSeries,
    historyLabels,
    HISTORY_RANGES,
    normalizeGroupHours,
    priceTickLabel,
    tooltipFooterLines,
    sourceId,
    rowsHaveVolume,
} from './market-history-data.js';
import { priceKey } from './market-prices.js';
import {
    addWatched,
    MAX_WATCHED,
    watchlistIsFull,
    removeWatched,
    moveWatched,
    nextDisplayMode,
    watchedChange,
    describeMove,
    normaliseWatchlist,
    describeUpdateAge,
    isStalePrice,
    setWatchedTarget,
    normaliseTarget,
    describeTarget,
    targetMet,
    noteTargetReached,
    sightingsFromRows,
    targetAftermath,
    describeAftermath,
} from './market-watchlist.js';
import { createCuratedRecord, mergeById } from '../../../utils/persisted-record.js';
import { attachMinimize } from '../../../utils/panel-minimize.js';
import { clampPanelToViewport } from '../../../utils/panel-geometry.js';
import { addStyles, removeStyles } from '../../../utils/dom.js';
import { registerCommand, unregisterCommand } from '../../../utils/command-registry.js';
import { captureOwner, stillOurs, noteTeardown } from '../../../utils/init-ownership.js';
import { markToolashaSurface } from '../../../utils/surface-marker.js';
import { styleGameButton, GAME_COLORS } from '../../../utils/game-look.js';

const PANEL_ID = 'mwi-market-history-panel';
const FOLD_STYLE_ID = 'mwi-market-history-fold-style';
const TAB_ID = 'mwi-market-history-tab';
/** Where the panel is and how it draws — one panel, so one global answer */
const PREFS_KEY = 'mooketPanelPrefs';
/** The size the panel opens at, and what resetting it returns to */
const DEFAULT_PANEL_W = 520;
const DEFAULT_PANEL_H = 300;
/**
 * What this character is watching.
 *
 * Split out of the prefs object, because it is the one field in it that is not
 * about the panel: an iron cow watching its own handful of items had the market
 * character's list of forty pushed onto it every time either of them saved.
 */
const WATCHLIST_BASE = 'mooketWatchlist';
const POLL_MS = 1000;

/**
 * Call `onMove` whenever an element moves on screen, even when nothing resized or scrolled.
 *
 * An IntersectionObserver whose root margin is cut to the element's own box: any move takes
 * part of it outside that box, the ratio drops below the threshold, and the watch re-arms
 * at the new place. Adapted from `observeMove` in @floating-ui/dom 1.6.13 (MIT), which
 * credits https://samthor.au/2021/observing-dom/. Without IntersectionObserver it does nothing.
 * @param {Element} element - The element to follow
 * @param {Function} onMove - Called after each move
 * @returns {Function} Stops watching
 */
export function observeMove(element, onMove) {
    if (typeof IntersectionObserver !== 'function') return () => {};
    let io = null;
    let timeoutId = null;
    const root = element.ownerDocument.documentElement;
    const cleanup = () => {
        clearTimeout(timeoutId);
        io?.disconnect();
        io = null;
    };
    const rectsAreEqual = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
    const refresh = (skip = false, threshold = 1) => {
        cleanup();
        const armedRect = element.getBoundingClientRect();
        const { left, top, width, height } = armedRect;
        if (!skip) onMove();
        if (!width || !height) return;
        const insetTop = Math.floor(top);
        const insetRight = Math.floor(root.clientWidth - (left + width));
        const insetBottom = Math.floor(root.clientHeight - (top + height));
        const insetLeft = Math.floor(left);
        const options = {
            rootMargin: `${-insetTop}px ${-insetRight}px ${-insetBottom}px ${-insetLeft}px`,
            threshold: Math.max(0, Math.min(1, threshold)) || 1,
        };
        let isFirstUpdate = true;
        const handleObserve = (entries) => {
            const ratio = entries[0].intersectionRatio;
            if (ratio !== threshold) {
                if (!isFirstUpdate) return refresh();
                if (!ratio) {
                    // Clipped (ratio 0): throttle, or the re-arm would loop
                    timeoutId = setTimeout(() => refresh(false, 1e-7), 1000);
                } else {
                    refresh(false, ratio);
                }
            }
            // A ratio of 1 can be reported for an element that has moved under load
            if (ratio === 1 && !rectsAreEqual(armedRect, element.getBoundingClientRect())) {
                refresh();
            }
            isFirstUpdate = false;
        };
        try {
            io = new IntersectionObserver(handleObserve, { ...options, root: root.ownerDocument });
        } catch {
            io = new IntersectionObserver(handleObserve, options);
        }
        io.observe(element);
    };
    refresh(true);
    return cleanup;
}
/** The game's marketplace panel, matched the same way the class watcher matches it */
const MARKETPLACE_SELECTOR = '[class*="MarketplacePanel_marketplacePanel"]';
/** The class every game modal's full-screen container carries; the watcher and the seed scan share it */
export const GAME_MODAL_CLASS = 'Modal_modalContainer';
const GAME_MODAL_SELECTOR = `[class*="${GAME_MODAL_CLASS}"]`;

/**
 * What the tab watcher has to see for the History tab to be put back.
 *
 * `ensureTabButton` only ever cares about the marketplace's own MUI tab strip,
 * so the watcher needs to fire when that strip — or the panel that owns it —
 * is (re)inserted, and never otherwise. `MuiTabs-flexContainer` is the class
 * MUI puts on the `role="tablist"` div itself, which is what `findMarketTabBar`
 * already keys off; `MuiTabs-root` is its wrapper, included so a rebuild that
 * replaces the wrapper without a separately-inserted flexContainer still lands.
 * `MarketplacePanel_marketplacePanel` covers the panel opening as a whole.
 *
 * Registered without a filter this ran for every element inserted anywhere on
 * the page — including all of combat — and each run did a document-wide
 * `querySelectorAll` plus a layout read.
 */
export const TAB_WATCH_CLASSES = ['MuiTabs-flexContainer', 'MuiTabs-root', 'MarketplacePanel_marketplacePanel'];

/**
 * The watched items, per character, through a curated persisted record
 * (`utils/persisted-record.js`): once read back, the list in hand is the list
 * and a removal sticks; before that a save folds the stored list under it by
 * item so nothing is lost. A read that cannot be made keeps the list in hand
 * rather than blanking it, and no write goes out over an unreadable store.
 *
 * Every save folds against the copy it was made from, pin by pin: a pin or target another tab saved stays, and
 * a removal made here sticks. A pin merges field by field, so noting a reached target here (`life`) keeps the
 * price another tab gave it; a target's side and price are one choice and never come from two tabs. An entry
 * with no key is dropped on read, so it is not carried either.
 */
const watchlistRecord = createCuratedRecord({
    base: WATCHLIST_BASE,
    store: 'settings',
    empty: () => [],
    merge: mergeById((entry) => entry?.key),
    threeWay: {
        idOf: (entry) => entry?.key,
        unit: (path) => path.length === 1 && path[0] === 'target',
        keepUnidentified: false,
    },
    label: 'MarketHistory',
});

/**
 * Lift a pre-split watchlist out of the shared prefs object into its own key.
 *
 * Seeding the bare key and letting `readScoped` take it from there hands the
 * adoption rules — the main character claims it, an iron cow starts clean —
 * to one implementation instead of a second copy of them here.
 * @param {Object|null} savedPrefs - The prefs object as read from storage
 * @returns {Promise<boolean>} False when the list is still only in the prefs, which must not be written over
 */
export async function splitLegacyWatchlist(savedPrefs) {
    if (!savedPrefs || savedPrefs.watchlist === undefined) return true;

    try {
        const alreadySplit = await storage.tryGet(WATCHLIST_BASE, 'settings');
        if (alreadySplit === null) return false;
        if (!alreadySplit.found) {
            const list = normaliseWatchlist(savedPrefs.watchlist);
            if ((await storage.setJSON(WATCHLIST_BASE, list, 'settings', true)) === false) return false;
        }
        const remaining = { ...savedPrefs };
        delete remaining.watchlist;
        await storage.setJSON(PREFS_KEY, remaining, 'settings', true);
        return true;
    } catch (error) {
        console.error('[MarketHistory] Splitting the panel watchlist out failed:', error);
        return false;
    }
}

/**
 * The stored panel prefs, telling "none saved" apart from "could not be read".
 * @returns {Promise<{ok: boolean, saved: Object|null}>}
 */
async function readPrefs() {
    const probe = await storage.tryGet(PREFS_KEY, 'settings');
    if (probe === null) return { ok: false, saved: null };
    const value = probe.found ? probe.value : null;
    return { ok: true, saved: typeof value === 'string' ? storage.parseJSON(value, PREFS_KEY, null) : value };
}

/** Series colors, in the order the datasets are built */
const SERIES = [
    { key: 'ask', label: 'Ask', color: '#f87171', width: 1.25 },
    { key: 'bid', label: 'Bid', color: '#4ade80', width: 1.25 },
    // Hidden until the legend is clicked; thin and faint so it never competes with the quotes
    { key: 'avg', label: 'Avg', color: 'rgba(230, 162, 60, 0.55)', width: 1 },
];

/** The shaded band between bid and ask */
const SPREAD_BAND_COLOR = 'rgba(148, 163, 184, 0.16)';
const VOLUME_BAR_COLOR = 'rgba(64, 158, 255, 0.4)';

/**
 * Fold the marketplace.json snapshot into the price store, stamped with when the
 * snapshot was taken rather than when it was read.
 *
 * The store folds newest-wins, so a snapshot read at 14 minutes old (or, from the
 * expired-cache fallback, hours old) and stamped "now" replaced an order-book
 * reading taken after it — price and depth both — and dated its price move from
 * the wrong instant.
 * @param {{ingestSnapshot: Function}} store - The price store
 * @param {{marketData: Object|null, lastFetchTimestamp: number|null}} api - The market API
 */
export function ingestMarketSnapshot(store, api) {
    store.ingestSnapshot(api.marketData, api.lastFetchTimestamp || Date.now());
}

/**
 * Whether one of the game's own modals is covering the page.
 *
 * The pin overlay sits at z-index 820 while the game's `Modal_modalContainer`
 * is a full-screen fixed layer at **200**, so a house or action panel opened
 * over the marketplace gets a pushpin floating in the middle of it. (The
 * `Z_FLOATING_PANEL` comment claiming game modals are ~1300 is wrong; measured
 * against the live client.)
 *
 * The container is in the document only while such a modal is open — with the
 * marketplace open and nothing on top of it there are none at all, verified
 * live — so its presence is the whole test. The marketplace's own shell is
 * `MainPanel_marketplaceModalContainer`, which this does not match.
 *
 * This states what counts; it is not what the poll runs. An unanchored
 * `[class*=]` match cannot be indexed, so the browser walks the whole document
 * for it: measured in Chrome, 0.29ms over a 10,800-element tree and 0.92ms over
 * 30,800 — every tick, forever, for an answer that is "no modal" nearly always.
 * The poll asks `_gameModalIsOpen()`, which reads the watched set seeded from
 * `GAME_MODAL_SELECTOR` instead.
 *
 * @param {Document} [doc] - The document to ask; injectable for tests
 * @returns {boolean}
 */
export function gameModalIsOpen(doc = document) {
    return Boolean(doc?.querySelector(GAME_MODAL_SELECTOR));
}

class MarketHistoryPanel {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.panel = null;
        this.chart = null;
        this.canvas = null;
        /** The strip under the chart that says what happened after a target fired */
        this.aftermathEl = null;
        this.chipRow = null;
        this.overlay = null;
        this.pinButton = null;
        /** The marketplace item node the pin's resize watch is on, so a new node re-arms it */
        this.pinAnchor = null;
        this.pinResizeObserver = null;
        /** Stops the icon move watch `observeMove` set up, while one is set */
        this.stopPinMoveWatch = null;
        /** The prefs in hand when the stored ones could not be read, or null; see {@link _recoverPrefs} */
        this.prefsAtFailedRead = null;
        /** Pending animation frame that re-places the pin, so a burst of triggers costs one */
        this.pinFrame = null;
        // Starts hidden. A panel that appears over the marketplace the moment
        // you open it is in the way of the thing you opened.
        this.prefs = {
            x: 20,
            y: 120,
            w: DEFAULT_PANEL_W,
            h: DEFAULT_PANEL_H,
            days: 7,
            /** Chart grouping in hours: 1 shows every reading, 3 groups into 3-hour medians */
            groupHours: DEFAULT_GROUP_HOURS,
            /** Whether the Avg line is shown (hidden until its legend entry is clicked) */
            showAvg: false,
            open: false,
            locked: false,
            mode: 'iconPrice',
            /** What the chart last drew, restored on the next open */
            lastItem: null,
        };
        this.tabButton = null;
        this.tabWatcher = null;
        this.tabBar = null; // The marketplace tab bar last found, reused while it stays in the DOM
        this.marketplace = null; // The visible marketplace panel last found, likewise
        /**
         * Every marketplace panel currently in the DOM, kept by the class watcher.
         *
         * The poll used to answer "is the marketplace open" with a whole-document
         * `[class*=]` query every second — paid in full while the marketplace was
         * closed, which is nearly all the time. The game tells us when one appears;
         * an empty set means the poll has nothing to do.
         */
        this.marketplacePanels = new Set();
        /**
         * Every game modal container currently in the DOM, kept by the class watcher.
         *
         * Same trade as `marketplacePanels`: the poll asked "is a game modal open"
         * with a whole-document `[class*=]` query every second, and the answer is
         * "no" nearly always. An empty set is the same answer for free.
         */
        this.gameModals = new Set();
        this.watchlist = [];
        /** Whose list `watchlist` holds, so a switch never shows another's */
        this.watchlistOwner = null;
        /** Whose list has been read back into `watchlist`; null while a read is under way or failed */
        this.pinsLoadedFor = null;
        this.current = null; // { itemHrid, enhancementLevel }
        this.shown = null; // what the chart is currently drawing
        this.chartItem = null; // the item whose rows are on the canvas, which `shown` is not until they arrive
    }

    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_pooledHistory')) return;
        this.isInitialized = true;

        // A character switch tearing the feature down while either read below
        // is in flight used to leave the resumed tail pushing its
        // registrations into `cleanupRegistry`'s internal arrays, which
        // `disable()`'s `cleanupAll()` had already emptied — live listeners,
        // observers and the poll interval with no handle to remove them by.
        // Only one of them is more than idempotent redraw work: a leaked
        // `market_item_order_books_updated` listener could double-call
        // `marketHistoryAPI.report(data)` for one order-book snapshot,
        // double-reporting it to the shared pooled history for the window
        // until the *next* switch's teardown clears the registry wholesale.
        const ticket = captureOwner(this);
        await this.loadPrefs();
        // Before the *first* side effect of the resumed tail, not merely before
        // the registrations below. `registerCommand` used to sit above this
        // check, so a teardown landing inside `loadPrefs()` left the palette
        // offering "Price History" for a feature that was switched off
        // — and picking it ran `toggle()` against a removed panel, which
        // flipped `prefs.open` and wrote it back to storage anyway.
        if (!stillOurs(ticket)) return;

        registerCommand({
            name: 'Price History',
            hint: 'Pooled price history, per item',
            run: () => this.toggle(),
        });

        await marketPriceStore.initialize();
        if (!stillOurs(ticket)) return;
        marketHistoryAPI.connect();

        // The snapshot has no sizes but covers every item, so it fills in
        // everything never opened
        const priceListener = () => ingestMarketSnapshot(marketPriceStore, marketAPI);
        marketAPI.on(priceListener);
        this.cleanupRegistry.registerCleanup(() => marketAPI.off(priceListener));
        priceListener();

        // Contributing is what keeps the pooled dataset alive, and is separately
        // opted into because it sends more than it asks for
        const bookListener = (data) => marketHistoryAPI.report(data);
        dataManager.on('market_item_order_books_updated', bookListener);
        this.cleanupRegistry.registerCleanup(() => dataManager.off('market_item_order_books_updated', bookListener));

        this.cleanupRegistry.registerCleanup(marketPriceStore.onChange(() => this.renderChips()));

        this.buildPanel();
        this.buildOverlay();

        // The tab bar is rebuilt whenever the marketplace re-renders, so the
        // button has to be put back rather than added once. Through the shared
        // observer, debounced and class-filtered: a private observer over the whole body ran the
        // tab-bar search (layout reads included) on every mutation on the page, and an unfiltered
        // shared handler still ran it for every element inserted anywhere, combat included.
        this.tabWatcher = domObserver.onClass('MarketHistoryTab', TAB_WATCH_CLASSES, () => this.ensureTabButton(), {
            debounce: true,
            debounceDelay: 200,
        });
        // The marketplace panel announces itself instead of being hunted for once
        // a second. Seeded with a scan because the panel may already be open when
        // the feature initializes; @run-at document-start the seed scan (and the
        // tab-button catch-up below) waits for the shared observer's actual-ready
        // signal (immediate if it is already attached).
        this.cleanupRegistry.registerCleanup(
            domObserver.onReady('MarketHistoryCatchUp', () => {
                for (const el of document.querySelectorAll(MARKETPLACE_SELECTOR)) this.marketplacePanels.add(el);
                for (const el of document.querySelectorAll(GAME_MODAL_SELECTOR)) this.gameModals.add(el);
                this.ensureTabButton();
            })
        );
        const marketplaceWatcher = domObserver.onClass(
            'MarketHistoryMarketplacePanel',
            ['MarketplacePanel_marketplacePanel'],
            (el) => this.marketplacePanels.add(el)
        );
        // Likewise for the game's modals: announced on insertion, and gone from
        // the set the first time the poll finds them disconnected.
        const gameModalWatcher = domObserver.onClass('MarketHistoryGameModal', [GAME_MODAL_CLASS], (el) =>
            this.gameModals.add(el)
        );

        this.cleanupRegistry.registerCleanup(() => {
            this.tabWatcher?.();
            this.tabWatcher = null;
            marketplaceWatcher?.();
            gameModalWatcher?.();
            this.tabBar = null;
            this.marketplace = null;
            this.marketplacePanels.clear();
            this.gameModals.clear();
        });

        const poll = setInterval(() => this.followMarketplace(), POLL_MS);
        this.cleanupRegistry.registerInterval(poll, 'mooket.followMarketplace');

        // The poll alone left the pin up to a second behind the icon whenever the page moved
        // under it. Scrolling and resizing re-place it on the next frame; layout shifts inside
        // the marketplace are caught by the move and resize watch `_watchPinAnchor` keeps on the icon.
        const nudgePin = () => {
            if (this.marketplace) this._schedulePinFollow();
        };
        this.cleanupRegistry.registerListener(window, 'resize', nudgePin, { passive: true });
        this.cleanupRegistry.registerListener(window, 'resize', () => this.keepInsideWindow(), { passive: true });
        this.cleanupRegistry.registerListener(window, 'scroll', nudgePin, { capture: true, passive: true });
        this.cleanupRegistry.registerCleanup(() => {
            if (this.pinFrame) cancelAnimationFrame(this.pinFrame);
            this.pinFrame = null;
            this.pinResizeObserver?.disconnect();
            this.pinResizeObserver = null;
            this.stopPinMoveWatch?.();
            this.stopPinMoveWatch = null;
            this.pinAnchor = null;
        });

        // An open chart goes stale while it sits there. A one-minute check redraws it once its data
        // is 10 minutes old; a hidden tab skips the check, and coming back to the tab catches up at
        // once instead of waiting out the interval.
        const refreshTick = setInterval(() => this.autoRefresh(), 60 * 1000);
        this.cleanupRegistry.registerInterval(refreshTick, 'mooket.autoRefresh');
        this.cleanupRegistry.registerListener(document, 'visibilitychange', () => this.autoRefresh());
    }

    /**
     * Redraw the open chart from fresh rows when its data is older than {@link AUTO_REFRESH_MS}.
     * Does nothing while the panel is closed, no item is shown or the tab is hidden, so a
     * background tab makes no history requests.
     * @returns {boolean} Whether a refresh was started
     */
    autoRefresh() {
        if (!this.prefs?.open || !this.current || !this.panel) return false;
        if (typeof document !== 'undefined' && document.hidden) return false;
        if (this.drawnAt && Date.now() - this.drawnAt < AUTO_REFRESH_MS) return false;
        // Nothing drawn yet is due too, but only when a request was turned away (another consumer
        // had the shared server on cooldown): otherwise the first request is still in flight and
        // a second one would double it.
        if (!this.drawnAt && !this.awaitingHistory) return false;

        // The forced redraw of the same item showItem already does for a range change
        this.shown = null;
        this.showItem(this.current.itemHrid, this.current.enhancementLevel);
        return true;
    }

    disable() {
        // Whatever fails in here, the feature must end up disabled: a throw
        // part-way once left `isInitialized` true with the panel already
        // removed, so the next initialize() returned early and every History
        // click after that read `.style` off a null panel until a refresh
        noteTeardown(this);
        clearTimeout(this.pinFlashTimer);
        this.pinFlashTimer = null;
        try {
            unregisterCommand('Price History');
            this.chart?.destroy();
            this.chart = null;
            this.shown = null;
            this.chartItem = null;
            this.detachResize?.();
            this.detachResize = null;
            this.minimizeCtl?.destroy();
            this.minimizeCtl = null;
            this.panel?.remove();
            this.panel = null;
            this.overlay?.remove();
            this.overlay = null;
            this.tabButton?.remove();
            this.tabButton = null;
            removeStyles(FOLD_STYLE_ID);
            marketHistoryAPI.disconnect();
            marketPriceStore.cleanup();
            this.cleanupRegistry.cleanupAll();
        } catch (error) {
            console.error('[MarketHistory] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
            this.pinsLoadedFor = null;
        }
    }

    /**
     * Read the panel's own settings and this character's watched items.
     *
     * Separate from `initialize` because it is the whole of what a character
     * switch has to redo, and because it is the only part of start-up that can
     * be tested without a canvas.
     * @returns {Promise<void>}
     */
    async loadPrefs() {
        this.pinsLoadedFor = null;
        try {
            const { ok, saved } = await readPrefs();
            if (saved) {
                this.prefs = { ...this.prefs, ...saved };
                delete this.prefs.watchlist;
            }
            // Open on what was last shown instead of a blank chart; a click on
            // any item replaces it as before
            if (!this.current && this.prefs.lastItem?.itemHrid) {
                this.current = { ...this.prefs.lastItem };
            }
            const split = await splitLegacyWatchlist(saved);
            // Unread prefs are not default prefs: until a read succeeds nothing is written over them
            this.prefsAtFailedRead = ok && split ? null : { ...this.prefs };
            // Another character's list must not survive a switch, whether or
            // not this one's can be read; this one's, when it cannot be read,
            // is left as it is rather than blanked
            const who = dataManager.getCurrentCharacterId?.() || null;
            watchlistRecord.reset();
            if (who !== this.watchlistOwner) {
                this.watchlist = [];
                this.watchlistOwner = who;
            }
            const readable = await watchlistRecord.load();
            if (readable) {
                this.watchlist = normaliseWatchlist(watchlistRecord.get());
                // The character may have moved during the read
                if ((dataManager.getCurrentCharacterId?.() || null) === who) this.pinsLoadedFor = who;
            }
        } catch (error) {
            console.error('[MarketHistory] Loading panel preferences failed:', error);
        }
    }

    /**
     * After a failed load, read the prefs again before anything is written: what is stored comes back, under
     * whatever was changed on screen since.
     * @returns {Promise<boolean>} Whether the prefs in hand may be written
     */
    async _recoverPrefs() {
        if (!this.prefsAtFailedRead) return true;
        const { ok, saved } = await readPrefs();
        if (!ok || !(await splitLegacyWatchlist(saved))) return false;
        const before = this.prefsAtFailedRead;
        if (!before) return true;
        const changed = Object.entries(this.prefs).filter(([key, value]) => value !== before[key]);
        this.prefs = { ...this.prefs, ...saved, ...Object.fromEntries(changed) };
        delete this.prefs.watchlist;
        this.prefsAtFailedRead = null;
        return true;
    }

    async savePrefs() {
        try {
            const writePrefs = async () => {
                // Only prefs whose read failed wait, to be read again first
                if (this.prefsAtFailedRead && !(await this._recoverPrefs())) return;
                const prefs = { ...this.prefs };
                delete prefs.watchlist;
                await storage.setJSON(PREFS_KEY, prefs, 'settings');
            };
            // Both handed to storage before either is waited for: a write waits out its delay, and pins handed
            // over only after it were lost with the page when it closed in between
            watchlistRecord.set(this.watchlist);
            await Promise.all([watchlistRecord.save(), writePrefs()]);
        } catch (error) {
            console.error('[MarketHistory] Saving panel preferences failed:', error);
        }
    }

    /**
     * The item name the game itself uses, so nothing here carries its own
     * dictionary of them.
     * @param {string} itemHrid - Item
     * @returns {string}
     */
    itemName(itemHrid) {
        return dataManager.getItemDetails(itemHrid)?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
    }

    // ---------------------------------------------------------------- panel

    buildPanel() {
        const panel = document.createElement('div');
        panel.id = PANEL_ID;
        panel.style.cssText = `
            position: fixed; left: ${this.prefs.x}px; top: ${this.prefs.y}px;
            width: ${this.prefs.w}px; z-index: 9000; display: none;
            flex-direction: column; background: ${GAME_COLORS.background}; border: 1px solid ${GAME_COLORS.frame};
            border-radius: var(--radius-sm, 0.25rem); box-shadow: ${GAME_COLORS.frameGlow};
            font-size: 12px; color: ${GAME_COLORS.text}; user-select: none; overflow: hidden;
            min-width: 260px; min-height: 60px; max-width: calc(100vw - 16px);
        `;

        // The toolbar is the one region a finger can drag from: the chip row
        // has to keep touch scrolling, and the canvas keeps its own gestures
        const toolbar = this.buildToolbar();
        toolbar.style.touchAction = 'none';
        panel.appendChild(toolbar);

        this.chipRow = document.createElement('div');
        this.chipRow.style.cssText =
            'display:flex; flex-wrap:wrap; gap:2px; padding:2px 4px; max-height:96px; overflow:auto;';
        panel.appendChild(this.chipRow);

        this.canvas = document.createElement('canvas');
        this.canvas.style.cssText = 'flex:1; min-height:0; display:block; padding:2px;';
        panel.appendChild(this.canvas);

        // Stands in for the chart when the pool could not be asked at all — a
        // shared cool-down reads to fetchHistory exactly like "no history", and
        // drawing an empty chart for that would tell the player this item has
        // never traded, which is not what happened.
        this.historyStatusEl = document.createElement('div');
        this.historyStatusEl.style.cssText =
            'flex:1; min-height:0; display:none; align-items:center; justify-content:center; ' +
            `padding:12px; text-align:center; color:${GAME_COLORS.textDim}; font-size:12px;`;
        panel.appendChild(this.historyStatusEl);

        // What happened after this item's target fired, when it has fired. Its
        // own strip under the chart rather than a chip tooltip: the reading is
        // computed from the same history rows the chart was just drawn from, so
        // this is the one place in the script where it costs nothing.
        this.aftermathEl = document.createElement('div');
        this.aftermathEl.style.cssText = `padding:1px 6px 3px; font-size:11px; color:${GAME_COLORS.textDim}; display:none; cursor:help;`;
        panel.appendChild(this.aftermathEl);

        // Whatever path draws while folded (a fetch that was in flight when the panel folded turns the
        // canvas back on), everything under the toolbar stays hidden: a responsive chart in a panel with
        // no fixed height grows without limit.
        addStyles(
            `#${PANEL_ID}[data-minimized="true"] > :not(:first-child) { display: none !important; }`,
            FOLD_STYLE_ID
        );

        this.makeDraggable(panel);
        // The grip stops pointerdown propagation, so it never starts a panel drag. It is appended last and
        // sits under the fold rule above, so a folded panel shows none.
        this.detachResize?.();
        this.detachResize = makeResizable(panel, {
            minWidth: 260,
            minHeight: 60,
            onResize: ({ width, height }) => {
                // A folded panel is header height; that is not a size to remember
                if (this.minimizeCtl?.collapsed) return;
                this.prefs.w = width;
                this.prefs.h = height;
                this.savePrefs();
            },
            // Same record, same shape: only w and h go back to what the prefs start with
            onReset: () => {
                this.prefs.w = DEFAULT_PANEL_W;
                this.prefs.h = DEFAULT_PANEL_H;
                panel.style.width = `${DEFAULT_PANEL_W}px`;
                if (!this.minimizeCtl?.collapsed) panel.style.height = `${DEFAULT_PANEL_H}px`;
                this.savePrefs();
            },
        });
        markToolashaSurface(panel, 'panel');
        document.body.appendChild(panel);
        this.panel = panel;

        this.minimizeCtl = attachMinimize({
            panel,
            header: toolbar,
            body: [this.chipRow, this.canvas, this.historyStatusEl, this.aftermathEl],
            panelKey: PANEL_ID,
            beforeEl: this.closeButton,
            accent: '#e7e7e7',
            summary: () => this.minimizedSummary(),
            // Force a draw on the way back up: an item picked while folded was skipped by showItem, and
            // a draw that was already in flight may have changed which of the bodies should show
            onToggle: (collapsed) => {
                if (!collapsed && this.current) {
                    this.shown = null;
                    this.showItem(this.current.itemHrid, this.current.enhancementLevel);
                }
            },
        });

        this.applyOpenState();
        this.renderChips();
    }

    /**
     * A tab beside Market Listings that shows and hides the panel.
     *
     * Cloned from one of the game's own tabs so it looks like part of the bar
     * rather than something bolted on, the same way Bulk Sell does it. The
     * marketplace rebuilds the bar on every re-render, so this runs again and
     * puts the tab back rather than assuming it survived.
     */
    ensureTabButton() {
        const tabBar = this.findMarketTabBar();
        if (!tabBar) {
            this.tabButton = null;
            return;
        }
        if (this.tabButton && tabBar.contains(this.tabButton)) {
            // Settled into its slot (key `history`) rather than forced last: the
            // row is ordered by key, so a tab added after this one cannot push
            // it out of place, and a call with nothing to move touches nothing.
            insertTabInOrder(tabBar, this.tabButton, 'history');
            return;
        }

        const reference = [...tabBar.children].find((tab) => tab.textContent.includes('Market Listings'));
        if (!reference) return;

        const tab = reference.cloneNode(true);
        tab.id = TAB_ID;
        tab.title =
            'Show or hide the price history panel. This opens a panel over the page rather than switching to a view.';
        const badge = tab.querySelector('[class*="TabsComponent_badge"]');
        // The ⧉ marks it as opening a panel rather than switching the view.
        // Without it a toggle that borrows the game's tab styling reads as a
        // fifth place to navigate to, and clicking it twice looks broken.
        if (badge) badge.innerHTML = '<div style="text-align:center;"><div>\u29c9 History</div></div>';
        else tab.textContent = '\u29c9 History';

        tab.classList.remove('Mui-selected');
        tab.setAttribute('aria-selected', 'false');
        tab.setAttribute('tabindex', '-1');
        tab.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggle();
        });

        insertTabInOrder(tabBar, tab, 'history');
        this.tabButton = tab;
        this.syncTabButton();
    }

    /** @returns {HTMLElement|null} The marketplace's own tab bar */
    findMarketTabBar() {
        // The one found last time, while it is still in the DOM — saves the
        // layout read below on every call that finds nothing changed
        if (this.tabBar?.isConnected) return this.tabBar;
        this.tabBar = null;

        // The visible one, when there is more than one marketplace in the DOM
        // (see followMarketplace) — a tab put into a hidden bar is a tab nobody
        // can click
        let hidden = null;
        for (const tabBar of document.querySelectorAll('.MuiTabs-flexContainer[role="tablist"]')) {
            if (![...tabBar.children].some((tab) => tab.textContent.includes('Market Listings'))) continue;
            if (tabBar.getClientRects().length) {
                this.tabBar = tabBar;
                return tabBar;
            }
            hidden = hidden || tabBar;
        }
        return hidden;
    }

    /**
     * Show whether the panel is up.
     *
     * A dimmed tab when closed and a lit one when open, rather than only an
     * underline: the tab borrows the game's own styling, and a state shown by
     * two pixels at the bottom edge is not a state most people will notice.
     */
    syncTabButton() {
        if (!this.tabButton) return;
        this.tabButton.style.boxShadow = this.prefs.open ? 'inset 0 -2px 0 0 #90a6eb' : '';
        this.tabButton.style.opacity = this.prefs.open ? '1' : '0.6';
    }

    buildToolbar() {
        const bar = document.createElement('div');
        bar.style.cssText = `display:flex; align-items:center; gap:4px; padding:3px 4px; border-bottom:1px solid ${GAME_COLORS.border};`;

        const button = (text, title, onClick) => {
            const element = document.createElement('button');
            element.textContent = text;
            element.title = title;
            styleGameButton(element, 'quiet', true);
            Object.assign(element.style, { fontSize: '12px', padding: '0 6px' });
            element.addEventListener('click', onClick);
            bar.appendChild(element);
            return element;
        };

        this.closeButton = button('\u2715', 'Close the panel. Reopen it from the History tab.', () => {
            this.prefs.open = false;
            this.applyOpenState();
            this.savePrefs();
        });

        button('👁', 'How much to show for each pinned item', () => {
            this.prefs.mode = nextDisplayMode(this.prefs.mode);
            this.renderChips();
            this.savePrefs();
        });

        this.lockButton = button(this.prefs.locked ? '🔒' : '🔓', 'Lock the panel where it is', () => {
            this.prefs.locked = !this.prefs.locked;
            this.lockButton.textContent = this.prefs.locked ? '🔒' : '🔓';
            this.savePrefs();
        });

        const range = document.createElement('select');
        range.classList.add('toolasha-select');
        range.title = 'How far back to chart';
        range.style.cssText =
            `background:#1a1a1a; color:${GAME_COLORS.text}; border:1px solid ${GAME_COLORS.border}; border-radius:3px; ` +
            'font-size:12px; padding:2px 4px; cursor:pointer;';
        for (const days of HISTORY_RANGES) {
            const option = document.createElement('option');
            option.value = String(days);
            option.textContent = `${days}d`;
            option.selected = days === this.prefs.days;
            range.appendChild(option);
        }
        range.addEventListener('change', () => {
            this.prefs.days = Number(range.value);
            this.savePrefs();
            // Force a redraw of the same item at the new range
            this.shown = null;
            if (this.current) this.showItem(this.current.itemHrid, this.current.enhancementLevel);
        });
        bar.appendChild(range);

        const group = document.createElement('select');
        group.classList.add('toolasha-select');
        group.title =
            'How to group the chart. “3 hours” draws the median of each 3-hour stretch, which reads better on ' +
            'busy items; “Hourly” draws every reading. Long ranges that are already coarser are never regrouped.';
        group.style.cssText = range.style.cssText + ' min-width:0; max-width:92px;';
        for (const hours of GROUP_CHOICES) {
            const option = document.createElement('option');
            option.value = String(hours);
            option.textContent = hours === 1 ? 'Hourly' : `${hours} hours`;
            option.selected = hours === normalizeGroupHours(this.prefs.groupHours);
            group.appendChild(option);
        }
        group.addEventListener('change', () => {
            this.prefs.groupHours = normalizeGroupHours(group.value);
            this.savePrefs();
            // Force a redraw of the same item with the new grouping
            this.shown = null;
            if (this.current) this.showItem(this.current.itemHrid, this.current.enhancementLevel);
        });
        bar.appendChild(group);

        this.title = document.createElement('span');
        // min-width:0 + ellipsis: with a second select in the bar, a long item name must shrink, not push the
        // bar past a 412 px phone's panel
        this.title.style.cssText =
            'flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; ' +
            'text-align:right; padding-right:4px; font-weight:600; opacity:0.9;';
        bar.appendChild(this.title);

        return bar;
    }

    /**
     * Show the price history panel, or hide it.
     *
     * The cloned ⧉ History tab did exactly this inline and was the only way
     * in — which meant the panel could only be reached from the marketplace
     * page, and only once the game had drawn its tab bar.
     */
    toggle() {
        this.prefs.open = !this.prefs.open;
        this.applyOpenState();
        this.savePrefs();
    }

    applyOpenState() {
        // A click that arrives while the feature is down (between a disable
        // and its re-initialise) has no panel to show; doing nothing beats
        // throwing out of the tab's click handler
        if (!this.panel) return;
        const open = this.prefs.open;
        this.panel.style.display = open ? 'flex' : 'none';
        // A folded panel stays header height; the minimize control restores the height on expand
        if (!this.minimizeCtl?.collapsed) this.panel.style.height = `${this.prefs.h}px`;
        // A width saved on a desktop is wider than a phone: the max-width caps it, and the left edge
        // is pulled in so the capped panel still ends on screen
        if (open) {
            const right = this.panel.getBoundingClientRect().right;
            const viewport = window.innerWidth || 0;
            if (viewport > 0 && right > viewport) {
                const left = Math.max(8, viewport - this.panel.offsetWidth - 8);
                this.panel.style.left = `${left}px`;
            }
            // The same for the other three edges and for the height. The place and size are remembered from
            // the window they were left in: saved low on a tall monitor and opened on a shorter window, the
            // panel was drawn wholly below it, and the History tab appeared to open nothing. Display only;
            // the prefs change when the panel is next dragged or resized.
            clampPanelToViewport(this.panel, { width: 260, height: 60 });
        }
        this.syncTabButton();
        if (open && this.current) this.showItem(this.current.itemHrid, this.current.enhancementLevel);
    }

    /** Pull an open panel back inside a window that shrank or turned under it. Display only */
    keepInsideWindow() {
        if (this.panel && this.prefs.open) clampPanelToViewport(this.panel, { width: 260, height: 60 });
    }

    /**
     * Drag by the panel's own background, clamped on screen.
     *
     * A panel dragged off the edge cannot be dragged back, and the only way out
     * would be clearing its stored position by hand.
     *
     * @param {HTMLElement} panel - The panel
     */
    makeDraggable(panel) {
        // Pointer events so a finger works too; mousedown never fires on a
        // touchscreen
        panel.addEventListener('pointerdown', (e) => {
            if (this.prefs.locked) return;
            if (e.button !== 0 || e.target.closest('button, select, canvas, input')) return;
            const rect = panel.getBoundingClientRect();
            e.preventDefault();

            const grabX = e.clientX - rect.left;
            const grabY = e.clientY - rect.top;

            // A click drags nothing and must save nothing: the rect may be where a small window holds the panel
            let moved = false;
            const onMove = (move) => {
                moved = true;
                const maxLeft = Math.max(0, window.innerWidth - panel.offsetWidth);
                const maxTop = Math.max(0, window.innerHeight - panel.offsetHeight);
                panel.style.left = `${Math.min(Math.max(0, move.clientX - grabX), maxLeft)}px`;
                panel.style.top = `${Math.min(Math.max(0, move.clientY - grabY), maxTop)}px`;
            };
            const onUp = () => {
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onUp);
                if (!moved) return;
                const final = panel.getBoundingClientRect();
                this.prefs.x = final.left;
                this.prefs.y = final.top;
                this.prefs.w = panel.offsetWidth;
                this.prefs.h = this.prefs.open && !this.minimizeCtl?.collapsed ? panel.offsetHeight : this.prefs.h;
                this.savePrefs();
            };

            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onUp);
        });
    }

    // ----------------------------------------------------------------- chips

    renderChips() {
        if (!this.chipRow) return;
        // A target being typed is left alone: a price tick that rebuilt the row took the box off the page, which
        // lost what was typed or, where removal fires `blur`, saved half of it. Closing the box draws the row.
        if (this.chipRow.querySelector('input')) return;
        // Redrawn on every price tick, not on anything the player did, and the
        // row scrolls once a watchlist outgrows its two rows. Emptying it
        // clamps scrollTop to 0, so it is carried across; a row short enough
        // not to scroll restores a 0 and nothing happens.
        const prevScroll = this.chipRow.scrollTop;
        this.chipRow.innerHTML = '';
        if (this.prefs.mode === 'hidden') return;

        for (const entry of this.watchlist) {
            const [itemHrid, level] = entry.key.split(':');
            const price = marketPriceStore.get(itemHrid, Number(level));
            const change = watchedChange(entry, price);

            const stale = isStalePrice(price?.at);
            // The market's own last step, as distinct from the move since the
            // item was pinned that `change` carries. Null whenever that step
            // cannot be dated, or spans too long to still describe one market.
            const move = describeMove(price?.rise, price?.riseSpanMs);
            const target = normaliseTarget(entry.target);
            // Against the panel's own cache, which is what the chip is drawing.
            // The alert answers the same question against a dated pooled
            // sighting instead: the chip is allowed to be approximate about
            // *when*, a notification is not.
            const met = target ? targetMet(target, price) : null;

            const chip = document.createElement('div');
            chip.style.cssText =
                'display:inline-flex; align-items:center; gap:3px; padding:1px 3px; cursor:pointer; ' +
                `border:1px ${stale ? 'dashed #6a6a7a' : `solid ${GAME_COLORS.border}`}; border-radius:3px; ` +
                `background:rgba(0,0,0,0.2); white-space:nowrap; opacity:${stale ? '0.6' : '1'};`;
            chip.title =
                `${this.itemName(itemHrid)}${Number(level) > 0 ? ` +${level}` : ''}\n` +
                `Ask ${change.ask === null ? '—' : formatWithSeparator(change.ask)} · ` +
                `Bid ${change.bid === null ? '—' : formatWithSeparator(change.bid)}\n` +
                `${describeUpdateAge(price?.at)}${stale ? ' — stale, treat with caution' : ''}\n` +
                (move ? `Moved ${move.text} on the last reading\n` : '') +
                (target ? `Target: ${describeTarget(target)}${met ? ' — reached' : ''}\n` : '') +
                'Click to chart it, right-click to unpin, ◎ to set a price target';

            const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            icon.setAttribute('width', '15');
            icon.setAttribute('height', '15');
            const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
            use.setAttribute('href', `${this.spriteUrl()}#${itemHrid.split('/').pop()}`);
            icon.appendChild(use);
            chip.appendChild(icon);

            const mode = this.prefs.mode;
            if (mode === 'namePrice' || mode === 'full') {
                const name = document.createElement('span');
                name.textContent = this.itemName(itemHrid) + (Number(level) > 0 ? ` +${level}` : '');
                chip.appendChild(name);
            }
            if (mode !== 'icon' && mode !== 'iconChange') {
                const value = document.createElement('span');
                value.textContent = change.ask === null ? '—' : formatKMB(change.ask);
                value.style.color = this.changeColor(change.askChange);
                chip.appendChild(value);
            }
            if (mode === 'iconChange' || mode === 'iconBoth' || mode === 'full') {
                const delta = document.createElement('span');
                delta.textContent =
                    change.askChange === null
                        ? ''
                        : `${change.askChange >= 0 ? '+' : ''}${change.askChange.toFixed(1)}%`;
                delta.style.color = this.changeColor(change.askChange);
                chip.appendChild(delta);

                // Beside the since-pinned delta, never instead of it: the two
                // answer different questions, and the arrow plus the span is
                // what tells them apart at a glance. Dimmed a little so the
                // baseline the reader chose stays the louder of the two.
                if (move) {
                    const step = document.createElement('span');
                    step.textContent = move.text;
                    step.style.color = this.changeColor(move.percent);
                    step.style.opacity = '0.75';
                    chip.appendChild(step);
                }
            }

            // The target rides on the chip rather than only in the tooltip: a
            // price you asked to be told about is a thing you have decided, and
            // a decision that is invisible until you hover is one you forget
            // you made. Green once reached, so the row answers "did any of them
            // land" without a hover each.
            if (target) {
                const flag = document.createElement('span');
                flag.textContent = mode === 'icon' || mode === 'iconChange' ? '◎' : `◎${formatKMB(target.price)}`;
                flag.style.color = met ? '#67c23a' : GAME_COLORS.textDim;
                flag.style.opacity = met ? '1' : '0.8';
                chip.appendChild(flag);
            }

            chip.addEventListener('click', () => {
                navigateToMarketplace(itemHrid, Number(level));
                this.showItem(itemHrid, Number(level));
            });
            chip.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                this.watchlist = removeWatched(this.watchlist, entry.key);
                this.resetPinButton();
                this.renderChips();
                this.savePrefs();
            });

            // Touch gets sized-up controls: 8px arrows are unhittable with a
            // finger, and right-click-to-remove does not exist there — an
            // explicit × stands in, since a long-press that silently deletes a
            // watch would be worse than one extra glyph of clutter
            const coarse = hasCoarsePointer();

            const arrows = document.createElement('span');
            arrows.style.cssText = coarse
                ? `display:flex; flex-direction:column; line-height:0.9; font-size:13px; color:${GAME_COLORS.textDim}; gap:2px;`
                : `display:flex; flex-direction:column; line-height:0.7; font-size:8px; color:${GAME_COLORS.textDim};`;
            for (const [glyph, direction] of [
                ['▲', -1],
                ['▼', 1],
            ]) {
                const step = document.createElement('span');
                step.textContent = glyph;
                step.style.cursor = 'pointer';
                if (coarse) step.style.padding = '2px 4px';
                step.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.watchlist = moveWatched(this.watchlist, entry.key, direction);
                    this.renderChips();
                    this.savePrefs();
                });
                arrows.appendChild(step);
            }
            chip.appendChild(arrows);

            // Set/change/clear the target. Offered on every display mode,
            // including the icon-only ones: hiding the way to set a target
            // behind a display setting would make the alert unreachable for
            // anyone whose row is arranged tightly, which is most of them.
            const edit = document.createElement('span');
            edit.textContent = '◎';
            edit.title = target
                ? `Target ${describeTarget(target)} — click to change or clear it`
                : 'Set a price target for this item';
            edit.style.cssText = coarse
                ? `cursor:pointer; padding:2px 6px; font-size:14px; line-height:1; color:${GAME_COLORS.textDim};`
                : `cursor:pointer; padding:0 2px; font-size:10px; line-height:1; color:${GAME_COLORS.textDim};`;
            edit.addEventListener('click', (e) => {
                e.stopPropagation();
                this.editTarget(chip, entry, price);
            });
            chip.appendChild(edit);

            if (coarse) {
                const remove = document.createElement('span');
                remove.textContent = '×';
                remove.title = 'Remove from watchlist';
                remove.style.cssText = 'cursor:pointer; padding:2px 6px; font-size:14px; line-height:1; color:#c88f8f;';
                remove.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.watchlist = removeWatched(this.watchlist, entry.key);
                    this.resetPinButton();
                    this.renderChips();
                    this.savePrefs();
                });
                chip.appendChild(remove);
            }

            this.chipRow.appendChild(chip);
        }

        if (prevScroll > 0) this.chipRow.scrollTop = prevScroll;
    }

    /**
     * The inline editor for one pin's price target.
     *
     * An input in the chip rather than `window.prompt`, which a userscript
     * context blocks often enough to be unreliable — the same call the layout
     * bar makes for the same reason. It opens seeded with the current price of
     * the side being targeted, so naming a target you are happy with is a click
     * and Enter; typing over the seed is the case where you want something else.
     *
     * The side toggle reseeds from that side, because "under 4.2M ask" and
     * "over 4.2M bid" are different intentions and carrying an ask's number
     * across to the bid would quietly arm the wrong one. An empty value clears
     * the target; Escape leaves it exactly as it was.
     *
     * @param {HTMLElement} chip - The chip the editor belongs to
     * @param {Object} entry - The watchlist entry being targeted
     * @param {Object|null} priceNow - The panel's current reading for it
     */
    editTarget(chip, entry, priceNow) {
        if (chip.querySelector('input')) return;

        const existing = normaliseTarget(entry.target);
        let side = existing?.side || 'ask';
        const seedFor = (which) => {
            if (existing && existing.side === which) return existing.price;
            const value = which === 'bid' ? priceNow?.bid : priceNow?.ask;
            return value > 0 ? Math.round(value) : '';
        };

        const editor = document.createElement('span');
        editor.style.cssText = 'display:inline-flex; align-items:center; gap:2px;';

        const sideButton = document.createElement('span');
        sideButton.style.cssText = `cursor:pointer; font-size:10px; color:${GAME_COLORS.textDim}; padding:0 2px;`;

        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'numeric';
        input.style.cssText =
            `width:72px; font-size:10px; padding:0 3px; background:rgba(0,0,0,0.35); color:${GAME_COLORS.text}; ` +
            `border:1px solid ${GAME_COLORS.border}; border-radius:2px;`;

        const paint = () => {
            sideButton.textContent = side === 'bid' ? 'over bid' : 'under ask';
            sideButton.title = 'Swap the side this target watches';
            input.value = String(seedFor(side));
        };
        paint();

        let settled = false;
        const close = () => {
            settled = true;
            editor.remove();
            this.renderChips();
        };
        const commit = () => {
            if (settled) return;
            const raw = input.value.trim();
            // An unreadable value is not a target and not an instruction to
            // clear one either; only an empty box means "stop watching this".
            // The amount the box shows in the game's number format or en-US, with K/M/B ("4.2m"); the old strip of
            // commas read "4.200" in a comma-decimal language as 4.2 coins
            const price = raw === '' ? null : parseShorthandAmount(raw);
            const next = raw === '' || Number.isFinite(price) ? { side, price } : entry.target;
            // The reading at the moment the target was named is what an
            // aftermath is measured against later, so it is recorded with it
            const [hrid, level] = String(entry.key).split(':');
            this.watchlist = setWatchedTarget(this.watchlist, entry.key, next, {
                at: Date.now(),
                price: marketPriceStore.get(hrid, Number(level) || 0),
            });
            close();
            this.savePrefs();
        };

        // Pressing a span while the box has focus takes focus off it, and the
        // blur below commits — which closes the editor before this button's own
        // click handler ever runs, so the swap was unreachable and the press
        // wrote a target on the side the player was trying to change. Refusing
        // mousedown's default keeps the focus where it is; the click then
        // arrives with the editor still open.
        sideButton.addEventListener('mousedown', (e) => e.preventDefault());
        sideButton.addEventListener('click', (e) => {
            e.stopPropagation();
            side = side === 'ask' ? 'bid' : 'ask';
            paint();
            input.focus();
        });
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('keydown', (e) => {
            // Kept off the game, which listens for keys on the document
            e.stopPropagation();
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') close();
        });
        input.addEventListener('blur', () => commit());

        editor.appendChild(sideButton);
        editor.appendChild(input);
        chip.appendChild(editor);
        input.focus();
        input.select();
    }

    /**
     * Pin an item and give it a target, for a caller that already costed it.
     *
     * The upgrade advisor's Watch button is the one that matters: the row it
     * sits on has just quoted a price, and "watch this" almost always means
     * "tell me when it costs that". Seeding the target from the row's own
     * figure is what makes the two surfaces agree instead of leaving the reader
     * to retype a number they were already looking at.
     *
     * A target the player set themselves is never overwritten — a seed is a
     * default, not an instruction — and an unpriced row seeds nothing rather
     * than a target of zero.
     *
     * @param {string} itemHrid - Item to pin
     * @param {number} enhancementLevel - Its enhancement level
     * @param {number|null} cost - What the caller costed it at
     * @returns {boolean} Whether anything was pinned or targeted
     */
    seedPriceTarget(itemHrid, enhancementLevel = 0, cost = null) {
        if (!this.isInitialized || !itemHrid) return false;

        // A row that could not be priced has nothing to seed, and pinning it
        // anyway would put an item on the panel that nobody asked to look at —
        // the inventory watchlist is where an untargeted watch belongs
        const target = normaliseTarget({ side: 'ask', price: cost });
        if (!target) return false;

        const key = priceKey(itemHrid, enhancementLevel);
        const price = marketPriceStore.get(itemHrid, enhancementLevel);

        const before = this.watchlist;
        this.watchlist = addWatched(this.watchlist, key, price, target);

        const existing = this.watchlist.find((watched) => watched.key === key);
        if (target && existing && !existing.target) {
            // Dated, so a reach recorded for an earlier target does not stand for this one
            this.watchlist = setWatchedTarget(this.watchlist, key, target, { at: Date.now(), price });
        }
        // Already pinned, already targeted: nothing to say and nothing to save
        if (this.watchlist === before) return false;

        this.renderChips();
        this.savePrefs();
        return true;
    }

    /**
     * Whether the pins in memory are this character's, read back from storage.
     * @param {string} characterId - Whose pins are expected
     * @returns {boolean} False while the panel is off, before the read lands, and when it could not be made
     */
    pinsReadyFor(characterId) {
        return this.isInitialized && Boolean(characterId) && String(this.pinsLoadedFor) === String(characterId);
    }

    /**
     * Give an item a price target, pinning it when it is not pinned, or replace the target it has.
     * @param {string} itemHrid - Item
     * @param {number} enhancementLevel - Its enhancement level
     * @param {{side: 'ask'|'bid', price: number}} target - A usable target
     * @returns {boolean} False when there is no room for another pin
     */
    setPriceTarget(itemHrid, enhancementLevel, target) {
        const key = priceKey(itemHrid, enhancementLevel);
        if (watchlistIsFull(this.watchlist, key)) return false;
        const price = marketPriceStore.get(itemHrid, enhancementLevel);
        // The reading now goes with it, as from the chip's own editor
        const list = addWatched(this.watchlist, key, price);
        this._takePins(setWatchedTarget(list, key, target, { at: Date.now(), price }));
        return true;
    }

    /**
     * Take an item's price target off, and its pin too when asked.
     * @param {string} itemHrid - Item
     * @param {number} enhancementLevel - Its enhancement level
     * @param {boolean} unpin - Also remove the pin
     */
    clearPriceTarget(itemHrid, enhancementLevel, unpin) {
        const key = priceKey(itemHrid, enhancementLevel);
        this._takePins(
            unpin
                ? removeWatched(this.watchlist, key)
                : setWatchedTarget(this.watchlist, key, null, {
                      at: Date.now(),
                      price: marketPriceStore.get(itemHrid, enhancementLevel),
                  })
        );
    }

    /**
     * Show and save an edited pin list, as the chips' own controls do.
     * @param {Array<Object>} watchlist - The new list
     */
    _takePins(watchlist) {
        this.watchlist = watchlist;
        this.resetPinButton();
        this.renderChips();
        this.savePrefs();
    }

    /**
     * Whether a pin for this item would be refused because the list is full, so a caller that
     * could not pin can say why.
     * @param {string} itemHrid - Item
     * @param {number} enhancementLevel - Its enhancement level
     * @returns {boolean}
     */
    watchlistFullFor(itemHrid, enhancementLevel = 0) {
        return Boolean(this.isInitialized) && watchlistIsFull(this.watchlist, priceKey(itemHrid, enhancementLevel));
    }

    /** Tell the player, on the pin button they pressed, that the list has no room */
    flashPinFull() {
        const button = this.pinButton;
        if (!button) return;
        button.textContent = `Full (${MAX_WATCHED})`;
        button.title = `The price panel holds ${MAX_WATCHED} items. Unpin one to make room.`;
        // The button sits to the right of the item icon with an automatic width: a short, one-line label,
        // held inside the screen on a narrow phone
        const left = parseFloat(button.style.left) || 0;
        const room = Math.max(40, window.innerWidth + window.scrollX - left - 8);
        Object.assign(button.style, {
            fontSize: '12px',
            whiteSpace: 'nowrap',
            maxWidth: `${room}px`,
            overflow: 'hidden',
        });
        clearTimeout(this.pinFlashTimer);
        this.pinFlashTimer = setTimeout(() => this.resetPinButton(), 2500);
    }

    /** Put the pin button back to its plain label, dropping any "full" flash that is showing */
    resetPinButton() {
        clearTimeout(this.pinFlashTimer);
        this.pinFlashTimer = null;
        const button = this.pinButton;
        if (!button) return;
        button.textContent = '📌';
        button.title = 'Pin this item to the price panel';
        Object.assign(button.style, { fontSize: '16px', whiteSpace: '', maxWidth: '', overflow: '' });
    }

    /** @param {number|null} change - Percentage move */
    changeColor(change) {
        if (change === null || change === 0) return '#e7e7e7';
        return change > 0 ? '#f56c6c' : '#67c23a';
    }

    /** The game's item sprite sheet, whichever build hash it is on today */
    spriteUrl() {
        if (this.sprite) return this.sprite;
        const use = document.querySelector('svg use[href*="items_sprite"]');
        this.sprite = use?.getAttribute('href')?.split('#')[0] || '';
        return this.sprite;
    }

    // ---------------------------------------------------------------- chart

    /**
     * The folded header's line: the item the chart is on.
     * @returns {string|null}
     */
    minimizedSummary() {
        if (!this.current) return 'No item chosen';
        const name = dataManager.getItemDetails?.(this.current.itemHrid)?.name || this.current.itemHrid;
        return this.current.enhancementLevel > 0 ? `${name} +${this.current.enhancementLevel}` : name;
    }

    async showItem(itemHrid, enhancementLevel) {
        this.current = { itemHrid, enhancementLevel };
        this.resetPinButton();
        // Remembered so the panel reopens on what it was last showing rather
        // than blank; a lazy write, since showItem fires on every item click
        if (this.prefs.lastItem?.itemHrid !== itemHrid || this.prefs.lastItem?.enhancementLevel !== enhancementLevel) {
            this.prefs.lastItem = { itemHrid, enhancementLevel };
            this.savePrefs();
        }
        // The source is part of what the chart shows: the same item at the same range reads differently
        // from another pool (and labels its third line differently), so a switch must refetch
        const source = marketHistoryAPI.currentSource();
        const key = `${priceKey(itemHrid, enhancementLevel)}:${this.prefs.days}:${sourceId(source)}`;
        if (!this.prefs.open || this.shown === key) return;
        // Drawing while folded shows the canvas in a panel with no fixed height, and a responsive chart
        // then grows without limit. Keep the title true and let expanding draw it.
        if (this.minimizeCtl?.collapsed) {
            const foldedLevel = Number(enhancementLevel) || 0;
            this.title.textContent = `${this.itemName(itemHrid)}${foldedLevel > 0 ? ` +${foldedLevel}` : ''}`;
            return;
        }
        this.shown = key;

        const level = Number(enhancementLevel) || 0;
        this.title.textContent = `${this.itemName(itemHrid)}${level > 0 ? ` +${level}` : ''}`;

        // The title already names the new item: the last item's chart must not sit under it while the request
        // waits its turn. A held answer comes back before the next paint, so nothing flashes.
        const itemKey = priceKey(itemHrid, level);
        if (this.chartItem !== itemKey) {
            this.chartItem = null;
            this.showHistoryStatus('loading price history…');
        }

        const rows = await marketHistoryAPI.fetchHistory(itemHrid, level, this.prefs.days);
        // The item, the range or the source may have changed while the request was in flight. The source
        // is rechecked against the live setting too: a paced fetch can answer from a pool newer than the
        // one this call began under, and a newer showItem would not have replaced `shown` if nothing else
        // asked for a chart.
        if (this.shown !== key || sourceId(marketHistoryAPI.currentSource()) !== sourceId(source)) {
            if (this.shown === key) {
                this.shown = null;
                // Nothing newer is on its way for this item, so the next refresh check asks again
                if (this.chartItem === null) {
                    this.drawnAt = null;
                    this.awaitingHistory = true;
                }
            }
            return;
        }

        const cooldownMs = rows === null ? marketHistoryAPI.cooldownRemainingMs(source.key) : 0;
        if (cooldownMs > 0) {
            this.showHistoryStatus(
                `the shared price-history server is busy; retrying in ${describeCooldown(cooldownMs)}`
            );
            this.chartItem = null;
            // This item has no chart yet, so an older item's draw time says nothing about it
            this.drawnAt = null;
            this.awaitingHistory = true;
            return;
        }
        this.showHistoryStatus(null);

        this.drawnAt = Date.now();
        this.awaitingHistory = false;
        // Merged volume that did not come back is "no volume", not a chart of zero-volume hours
        const drawnSource = source.volumeFrom && !rowsHaveVolume(rows) ? { ...source, hasVolume: false } : source;
        this.drawChart(buildHistorySeries(rows, this.prefs.days), drawnSource);
        this.chartItem = itemKey;
        this.drawAftermath(itemKey, rows);
    }

    /**
     * Swap the chart out for a short status line, or back in when there is
     * nothing to say. Used when the shared pool is being waited out — a
     * distinct state from "this item has no history", which still draws the
     * (empty) chart rather than a message, exactly as it did before.
     *
     * @param {string|null} text - The message to show, or null to show the chart
     */
    showHistoryStatus(text) {
        if (!this.canvas || !this.historyStatusEl) return;
        const showingStatus = Boolean(text);
        this.historyStatusEl.textContent = text || '';
        this.historyStatusEl.style.display = showingStatus ? 'flex' : 'none';
        this.canvas.style.display = showingStatus ? 'none' : 'block';
        // Hidden rather than left showing a stale reading from whatever item was
        // charted before this one backed off; drawAftermath sets it fresh once
        // the status clears.
        if (showingStatus && this.aftermathEl) this.aftermathEl.style.display = 'none';
    }

    /**
     * "When it fired, was that the bottom?" — for the item now charted.
     *
     * Computed here, on the open, from the rows the chart was just built from,
     * rather than on a timer. There is no live question to answer: the aftermath
     * of a reach that happened yesterday does not change between one second and
     * the next, and a timer would spend third-party requests re-deriving a figure
     * nobody is looking at.
     *
     * Silent unless this pin has actually fired. A pin with a target that has
     * never been reached has no aftermath — not an aftermath of zero — and a pin
     * with no target at all has nothing to have an aftermath of.
     *
     * @param {string} key - The charted item's pin key
     * @param {Array<Object>|null} rows - The history rows just fetched
     */
    drawAftermath(key, rows) {
        if (!this.aftermathEl) return;
        try {
            const entry = (this.watchlist || []).find((watched) => watched?.key === key);
            const aftermath = targetAftermath(entry, sightingsFromRows(rows));
            const text = describeAftermath(aftermath);

            this.aftermathEl.textContent = text;
            this.aftermathEl.style.display = text ? 'block' : 'none';
            this.aftermathEl.title = text
                ? 'The pooled price 24 and 72 hours after each time this pin’s target was reached, measured ' +
                  'against the price at the moment it fired and pooled as a median.\n' +
                  'A reach with no sighting near the window says “no follow-up reading” rather than having a ' +
                  'price guessed for it from the readings either side.'
                : '';
        } catch (error) {
            console.error('[MarketHistory] Building the price-target aftermath failed:', error);
            this.aftermathEl.style.display = 'none';
        }
    }

    /**
     * @param {Array<Object>} series - Result of buildHistorySeries
     * @param {Object} [seriesSource] - The source the series was fetched under; labels and the volume bars
     *   follow it rather than the live setting, which may have moved on
     */
    drawChart(series, seriesSource) {
        if (!this.canvas || typeof Chart === 'undefined') return;

        // The source decides two things about how its data is drawn: what the
        // third line is called (a real transacted average, or a computed midpoint
        // of the quotes), and whether there is any volume to draw at all.
        const source = seriesSource || marketHistoryAPI.currentSource();

        // Grouping is for drawing only; `rawSeries` stays the per-reading series
        const rawSeries = series;
        const { series: shown, grouped } = groupSeries(rawSeries, this.prefs.groupHours);
        const extents = chartExtents(shown, source.hasVolume);
        const hasBars = extents.volumeMax !== undefined;
        const labels = historyLabels(shown, this.prefs.days);

        // A legend toggle the player made survives a redraw: the datasets are rebuilt, and with them Chart.js's
        // record of what was hidden. The Avg choice comes from prefs (saved when it was clicked).
        const hiddenByPlayer = new Set();
        if (this.chart) {
            this.chart.data.datasets.forEach((dataset, index) => {
                if (dataset.toolKey && dataset.toolKey !== 'avg' && !this.chart.isDatasetVisible(index)) {
                    hiddenByPlayer.add(dataset.toolKey);
                }
            });
        }

        const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);
        const datasets = SERIES.map((spec, index) => ({
            toolKey: spec.key,
            label: spec.key === 'avg' ? source.avgLabel : spec.label,
            // A missing price is a gap (null), never a price of 0
            data: shown.map((point) => positive(point[spec.key])),
            borderColor: spec.color,
            borderWidth: spec.width,
            // The band between bid and ask: Bid fills up to dataset 0 (Ask)
            ...(spec.key === 'bid' ? { fill: 0, backgroundColor: SPREAD_BAND_COLOR } : {}),
            hidden: spec.key === 'avg' ? !this.prefs.showAvg : hiddenByPlayer.has(spec.key),
            // Straight segments when points are medians; steps only when each point is one real reading
            stepped: grouped ? false : 'before',
            order: index,
            pointRadius: 0,
            pointHitRadius: 6,
            spanGaps: true,
            tension: 0,
        }));
        if (source.hasVolume) {
            datasets.push({
                toolKey: 'volume',
                type: 'bar',
                label: source.volumeFrom ? `Volume (${source.volumeLabel})` : 'Volume',
                // No reading is a missing bar, not an empty one
                data: shown.map((point) => (Number.isFinite(point.volume) ? point.volume : null)),
                backgroundColor: VOLUME_BAR_COLOR,
                borderWidth: 0,
                categoryPercentage: 1,
                barPercentage: 0.9,
                hidden: hiddenByPlayer.has('volume'),
                yAxisID: 'volume',
                order: 10,
            });
        }

        // Everything that depends on the data lives on the chart so the tooltip and tick callbacks (built once)
        // read the current draw, and the update path below refreshes the same fields.
        const state = { series: shown, grouped, extents, avgLabel: source.avgLabel };

        if (this.chart) {
            this.chart.data.labels = labels;
            this.chart.data.datasets = datasets;
            Object.assign(this.chart, { $series: shown, $state: state });
            const scales = this.chart.options.scales;
            scales.y.min = extents.priceMin;
            scales.volume.max = extents.volumeMax;
            scales.x.offset = hasBars;
            this.chart.update('none');
            return;
        }

        const axis = { color: '#9aa4c0', font: { size: 10 } };
        const round = (value) => (Number.isFinite(value) ? formatWithSeparator(Math.round(value)) : '');
        const stateOf = () => this.chart?.$state;
        this.chart = new Chart(this.canvas, {
            type: 'line',
            data: { labels, datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                interaction: { mode: 'index', intersect: false },
                scales: {
                    x: {
                        // Bars need half a slot at each end or the first and last are cut in two
                        offset: hasBars,
                        grid: { color: 'rgba(255,255,255,0.06)' },
                        ticks: { ...axis, maxTicksLimit: 6, maxRotation: 0, minRotation: 0, autoSkip: true },
                    },
                    y: {
                        position: 'left',
                        min: extents.priceMin,
                        grid: { color: 'rgba(255,255,255,0.06)' },
                        ticks: {
                            ...axis,
                            callback: (value, _index, ticks) =>
                                priceTickLabel(
                                    value,
                                    ticks,
                                    stateOf()?.extents.priceLow ?? null,
                                    formatKMB,
                                    formatWithSeparator
                                ),
                        },
                    },
                    volume: {
                        // Read the number from the tooltip; the bars only show shape
                        display: false,
                        position: 'right',
                        min: 0,
                        max: extents.volumeMax,
                        grid: { drawOnChartArea: false },
                    },
                },
                plugins: {
                    legend: {
                        labels: { color: '#c8cee0', boxWidth: 10, font: { size: 10 } },
                        onClick: (event, item, legend) => {
                            // Normal show/hide for every entry; Avg's choice is also remembered
                            Chart.defaults.plugins.legend.onClick.call(legend, event, item, legend);
                            if (legend.chart.data.datasets[item.datasetIndex]?.toolKey === 'avg') {
                                this.prefs.showAvg = legend.chart.isDatasetVisible(item.datasetIndex);
                                this.savePrefs();
                            }
                        },
                    },
                    tooltip: {
                        callbacks: {
                            title: (items) => {
                                const point = stateOf()?.series?.[items[0]?.dataIndex];
                                return point?.grouped ? groupedTitle(point) : items[0]?.label;
                            },
                            label: (item) => {
                                const kind = stateOf()?.grouped
                                    ? item.dataset.toolKey === 'volume'
                                        ? 'total'
                                        : 'median'
                                    : '';
                                const suffix = kind ? ` (3-hour ${kind})` : '';
                                return `${item.dataset.label}${suffix}: ${round(item.parsed.y)}`;
                            },
                            // Chart.js's index mode leaves hidden datasets out of the tooltip, so Avg is added
                            // here, from the point itself, while its line is off.
                            afterBody: (items) => {
                                const current = stateOf();
                                const chart = this.chart;
                                const avgIndex = chart?.data.datasets.findIndex((d) => d.toolKey === 'avg');
                                if (!current || avgIndex < 0 || chart.isDatasetVisible(avgIndex)) return '';
                                const avg = positive(current.series[items[0]?.dataIndex]?.avg);
                                if (avg === null) return '';
                                return `${current.avgLabel}${current.grouped ? ' (3-hour median)' : ''}: ${round(avg)}`;
                            },
                            // The split is an estimate from where the traded
                            // price sat in the spread, and says so. A source with
                            // no volume has nothing to split, so it says nothing.
                            footer: (items) =>
                                tooltipFooterLines(
                                    stateOf()?.series?.[items[0].dataIndex],
                                    {
                                        // mooket I's merged volume has no traded price to split by, so no split is claimed
                                        hasVolume:
                                            marketHistoryAPI.currentSource().hasVolume &&
                                            marketHistoryAPI.currentSource().hasTradeSplit !== false,
                                        showBaseValue: config.getSetting('market_historyBaseValue') !== false,
                                    },
                                    formatWithSeparator
                                ),
                        },
                    },
                },
            },
        });
        Object.assign(this.chart, { $series: shown, $state: state });
    }

    // -------------------------------------------------------------- overlay

    buildOverlay() {
        // Parked on the body rather than inside the game's own tree: React owns
        // that tree and discards anything it did not put there
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:absolute; top:0; left:0; pointer-events:none; z-index:820;';

        this.pinButton = document.createElement('button');
        this.pinButton.textContent = '📌';
        this.pinButton.title = 'Pin this item to the price panel';
        this.pinButton.style.cssText =
            'position:absolute; display:none; pointer-events:auto; background:none; border:none; ' +
            'font-size:16px; line-height:1; padding:0; cursor:pointer;';
        this.pinButton.addEventListener('click', () => {
            if (!this.current) return;
            const key = priceKey(this.current.itemHrid, this.current.enhancementLevel);
            const price = marketPriceStore.get(this.current.itemHrid, this.current.enhancementLevel);
            if (watchlistIsFull(this.watchlist, key)) {
                this.flashPinFull();
                return;
            }
            this.resetPinButton();
            this.watchlist = addWatched(this.watchlist, key, price);
            this.renderChips();
            this.savePrefs();
        });
        overlay.appendChild(this.pinButton);

        document.body.appendChild(overlay);
        this.overlay = overlay;
    }

    /**
     * Follow whichever item the marketplace is showing.
     *
     * Polled rather than observed: the panel only has to keep up with a person
     * clicking, and a MutationObserver over the marketplace fires on every price
     * tick for the sake of the handful that change the item.
     */
    followMarketplace() {
        if (document.hidden || !this.panel) return;

        const marketplace = this._visibleMarketplace();
        this.marketplace = marketplace;

        // Off the marketplace there is no item to chart and nowhere to put the
        // pin, so the panel goes with it — but coming back does not reopen a
        // panel that was closed on purpose
        const wantPanel = marketplace && this.prefs.open ? 'flex' : 'none';
        if (!marketplace) {
            this._setDisplay(this.panel, wantPanel);
            this._setDisplay(this.pinButton, 'none');
            this._watchPinAnchor(null);
            return;
        }

        const currentItem = marketplace.querySelector('[class*="MarketplacePanel_currentItem"]');
        const use = currentItem?.querySelector('svg use');
        const iconName = use?.href?.baseVal?.split('#')[1];
        if (!currentItem || !iconName) {
            this._setDisplay(this.panel, wantPanel);
            this._setDisplay(this.pinButton, 'none');
            return;
        }

        const badge = currentItem.querySelector('[class*="Item_enhancementLevel"]');
        const level = Number(badge?.textContent?.replace('+', '')) || 0;
        const itemHrid = `/items/${iconName}`;

        // Every measurement first, then every write. Reading a rect after writing
        // a style forces the browser to lay the page out again mid-tick, once a
        // second, for a position that has almost never moved.
        const iconEl = currentItem.querySelector('svg');
        const iconRect = iconEl?.getBoundingClientRect();
        // A tab with no item open (My Listings, History) keeps the last
        // currentItem node in the DOM but hidden — its rect is 0×0, and
        // anchoring to it parked the pin in the page's top-left corner
        if (!iconRect || !(iconRect.width > 0 && iconRect.height > 0)) {
            this._setDisplay(this.panel, wantPanel);
            this._setDisplay(this.pinButton, 'none');
            return;
        }
        // The pin is anchored to the marketplace's item icon, and a game modal
        // covers that icon while drawing *under* the pin — so the pin goes. The
        // chart still follows the item: the popout marketplace opens over a
        // modal left open beneath it, and returning before this point froze the
        // chart on whatever item was shown before.
        if (this._gameModalIsOpen()) {
            this._setDisplay(this.panel, wantPanel);
            this._setDisplay(this.pinButton, 'none');
            if (this.current?.itemHrid !== itemHrid || this.current?.enhancementLevel !== level) {
                this.showItem(itemHrid, level);
            }
            return;
        }

        const left = `${iconRect.right + window.scrollX + 6}px`;
        const top = `${iconRect.top + window.scrollY - 2}px`;

        this._setDisplay(this.panel, wantPanel);
        if (this.pinButton.style.left !== left) this.pinButton.style.left = left;
        if (this.pinButton.style.top !== top) this.pinButton.style.top = top;
        this._setDisplay(this.pinButton, 'block');
        this._watchPinAnchor(iconEl);

        if (this.current?.itemHrid !== itemHrid || this.current?.enhancementLevel !== level) {
            this.showItem(itemHrid, level);
        }
    }

    /**
     * Write `display` only when it would change it.
     * @param {HTMLElement} el - The element
     * @param {string} value - The wanted display
     */
    _setDisplay(el, value) {
        if (el && el.style.display !== value) el.style.display = value;
    }

    /** Re-place the pin on the next frame; triggers that arrive before then share it */
    _schedulePinFollow() {
        if (this.pinFrame || typeof requestAnimationFrame !== 'function') return;
        this.pinFrame = requestAnimationFrame(() => {
            this.pinFrame = null;
            this.followMarketplace();
        });
    }

    /**
     * Watch the icon the pin sits beside for moves and size changes. The toolbar wrapping, the
     * tradable-range line appearing or the order book filling in all move the icon without the
     * window scrolling or resizing, and without resizing any box around it, so only a move
     * watch sees them. Before this the pin waited up to a second for the poll.
     * @param {Element|null} icon - The icon the pin is placed beside, or null to stop watching
     */
    _watchPinAnchor(icon) {
        if (this.pinAnchor === icon) return;
        this.pinAnchor = icon;
        this.pinResizeObserver?.disconnect();
        this.stopPinMoveWatch?.();
        this.stopPinMoveWatch = null;
        if (!icon) return;
        const nudge = () => this._schedulePinFollow();
        if (typeof ResizeObserver === 'function') {
            if (!this.pinResizeObserver) this.pinResizeObserver = new ResizeObserver(nudge);
            this.pinResizeObserver.observe(icon);
        }
        this.stopPinMoveWatch = observeMove(icon, nudge);
    }

    /**
     * Whether one of the game's own modals is covering the page, from the set
     * the class watcher keeps rather than from a fresh document query.
     *
     * Same answer as `gameModalIsOpen()`, which stays the definition and the
     * seed scan; this is what the once-a-second poll may afford. Nearly always
     * the set is empty and this is a single `Set` iteration that ends
     * immediately — against 0.29ms (10,800 elements) to 0.92ms (30,800) for the
     * unanchored `[class*=]` walk it replaces.
     *
     * Disconnected containers are dropped on the way past, so a modal that has
     * been closed stops counting without anything having to watch for removals.
     *
     * @returns {boolean} Whether a game modal is open
     */
    _gameModalIsOpen() {
        for (const el of this.gameModals) {
            if (el.isConnected) return true;
            this.gameModals.delete(el);
        }
        return false;
    }

    /**
     * The marketplace panel that is actually on screen, if any.
     *
     * The game can leave a second, hidden marketplace panel in the DOM after some
     * navigations; taking the first match then saw "not visible" and this poll hid
     * the panel half a second after every click on the History tab — the tab
     * "stopped working" until a refresh cleared the stray panel. So every panel the
     * class watcher has seen is considered, and the one with a box wins.
     *
     * The one found last time is checked first, so a tick that finds nothing
     * changed is a single layout read; a closed marketplace is no reads at all.
     *
     * @returns {HTMLElement|null} The visible panel
     */
    _visibleMarketplace() {
        if (this.marketplace?.isConnected && this.marketplace.getClientRects().length) return this.marketplace;

        let found = null;
        for (const el of this.marketplacePanels) {
            if (!el.isConnected) {
                this.marketplacePanels.delete(el);
                continue;
            }
            if (!found && el.getClientRects().length) found = el;
        }
        return found;
    }
}

const marketHistoryPanel = new MarketHistoryPanel();

/**
 * Every pinned item, in the one shape the price-target alert cares about.
 *
 * Exported as a function over the singleton rather than as the list itself, so
 * the alert reads what is pinned *now* — the list is replaced wholesale on
 * every edit and on every character switch, and a captured reference would go
 * on watching a list nobody is looking at.
 *
 * The pins live behind this panel's own switch, so a panel that never
 * initialized has nothing pinned and the alert has nothing to say. That is the
 * intended shape rather than a gap: the alert's evidence comes from the same
 * pooled dataset the panel exists to read.
 *
 * @returns {Array<{key: string, itemHrid: string, enhancementLevel: number, name: string,
 *   target: {side: 'ask'|'bid', price: number}|null}>}
 */
export function watchedPriceTargets() {
    // After a character switch, until loadPrefs() has run for the new character, the list held is
    // the previous character's: unknown, not theirs
    const who = dataManager.getCurrentCharacterId?.() || null;
    if (marketHistoryPanel.watchlistOwner !== who && marketHistoryPanel.watchlistOwner !== null) return [];
    return (marketHistoryPanel.watchlist || []).map((entry) => {
        const [itemHrid, level] = String(entry.key).split(':');
        const enhancementLevel = Number(level) || 0;
        const baseName = marketHistoryPanel.itemName(itemHrid);
        return {
            key: entry.key,
            itemHrid,
            enhancementLevel,
            name: enhancementLevel > 0 ? `${baseName} +${enhancementLevel}` : baseName,
            target: normaliseTarget(entry.target),
        };
    });
}

/**
 * Record that a pin's target was reached, and persist it.
 *
 * Called by the price-target alert, which is the one place in the script that
 * knows a target fired against a *dated* pooled sighting. The panel's own chips
 * also light up when a target is met, against the panel's cached price — and
 * that reading is deliberately not recorded, because the aftermath is measured
 * forward from the moment of the reach and a moment that is only approximately
 * known produces a reading that is only approximately about anything.
 *
 * Exported as a function over the singleton for the same reason
 * `watchedPriceTargets` is: the list is replaced wholesale on every edit and on
 * every character switch, so a captured reference would write into a list
 * nobody is looking at.
 *
 * @param {string} key - itemHrid:enhancementLevel
 * @param {Object} sighting - `{at, price}` — when the target was seen reached, and the reading
 * @returns {boolean} Whether anything was recorded
 */
export function noteWatchedTargetReached(key, sighting) {
    try {
        const before = marketHistoryPanel.watchlist || [];
        const after = noteTargetReached(before, key, sighting);
        if (after === before) return false;

        marketHistoryPanel.watchlist = after;
        marketHistoryPanel.savePrefs();
        marketHistoryPanel.renderChips();
        return true;
    } catch (error) {
        console.error('[MarketHistory] Recording a reached price target failed:', error);
        return false;
    }
}

export default marketHistoryPanel;
