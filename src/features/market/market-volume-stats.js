/**
 * Market Volume Stats
 *
 * A small 1d/3d/5d trade-stats table pinned to the marketplace's current-item
 * card: average price, median price, volume, an estimated buy/sell split, and
 * the traded price range.
 *
 * Ported from the "交易量显示" (Trade Volume Display) userscript by baozhi &
 * SukiSukiDaiSuki (https://greasyfork.org/en/scripts/570243, CC-BY-NC-SA-4.0),
 * translated and adapted for Toolasha with permission of this fork's
 * maintainer. Its `showMarketDetail`/`renderMarketTable` supplied the panel
 * layout and column set; the arithmetic behind each column lives in
 * `../../utils/market-volume-stats-math.js` (see that module's doc comment for
 * where it deviates from the source). What was left behind, deliberately: the
 * source's own listing-time crowdsourcing (Toolasha already estimates listing
 * age), its `MessageEvent.prototype.data` hook and IndexedDB cache (this reads
 * through `market-history-api.js`, which already owns fetching, caching and
 * contributing to the pool), and free dragging (a fixed position is enough
 * here).
 *
 * Data comes from `market-history-api.js`, the same pooled-history client the
 * price-history chart panel (`mooket/index.js`) uses — same cache, same
 * back-off, same source selection — so this never opens a second connection to
 * the pool. It is gated the same way that panel is: nothing is fetched unless
 * the player has opted into `market_pooledHistory`.
 */

import { MARKET_MOBILE_QUERY, ensureMarketMobileStyles, releaseMarketMobileStyles } from './market-mobile-layout.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import { escapeHtml } from '../../utils/html-escape.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatKMB } from '../../utils/formatters.js';
import { GAME } from '../../utils/selectors.js';
import marketHistoryAPI from './mooket/market-history-api.js';
import { describeCooldown, rowsHaveVolume, sourceId } from './mooket/market-history-data.js';
import { computeAllWindows, trimTrailingZeros } from '../../utils/market-volume-stats-math.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';

/** How far back the one fetch that serves all three windows (1d/3d/5d) reaches */
const FETCH_DAYS = 5;

/** How long order-book DOM churn is gathered before recomputing the current item */
const UPDATE_DEBOUNCE_MS = 50;

/**
 * Follow-up delays (ms) for re-checking the current item after a fresh selection.
 *
 * Direct in-page navigation to an item (clicking it inside the marketplace's own
 * list, or `handleGoToMarketplace` landing on it) reuses the existing
 * `MarketplacePanel_currentItem` node and updates its enhancement-level badge text
 * in place rather than inserting new elements — `domObserver` only watches
 * `addedNodes`, so that settle never produces a mutation this module's observer
 * would see. A pop-out/tab view that paints the badge once on first mount has no
 * such gap, which is why only direct navigation showed the stall. These bounded
 * follow-up passes catch a badge that finishes settling after the first read.
 */
const SETTLE_CHECK_DELAYS_MS = [150, 400];

/** Slack after a cool-down ends before the promised retry, so the retry never lands just inside it */
const COOLDOWN_RETRY_SLACK_MS = 500;
/** Waits before each automatic refetch after the server could not be reached; after the last, only the Retry button */
const UNREACHABLE_RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

/** Smallest the overlay is scaled to fit beside the Buy button; below this it would be unreadable */
const MIN_FIT_SCALE = 0.55;

/** Clear space kept between the overlay and the Buy button, in CSS pixels */
const FIT_GAP_PX = 8;

/** The overlay's pinned offset from the top of the item card, in CSS pixels */
const PANEL_TOP_PX = -20;

/** Clear space kept below the button row, and above the order book, once the overlay has moved down */
const STACK_GAP_PX = 2;

const NAV_ROW_SELECTOR = '[class*="MarketplacePanel_marketNavButtonContainer"]';
const ORDER_BOOK_SELECTOR = '[class*="MarketplacePanel_orderBooksContainer"]';

/** Elements that are visible without holding any text of their own */
const PAINTED_TAGS = new Set(['button', 'input', 'select', 'textarea', 'img', 'svg', 'canvas']);

/**
 * The nearest match for a selector around an element: each ancestor's subtree in turn.
 * @param {Element} element - Where to start
 * @param {string} selector
 * @returns {Element|null}
 */
function findNear(element, selector) {
    for (let node = element?.parentElement; node; node = node.parentElement) {
        const found = node.querySelector(selector);
        if (found) return found;
    }
    return null;
}

/**
 * Whether an element draws something itself. A bare wrapper or spacer does not, however wide it is.
 * @param {Element} element
 * @param {CSSStyleDeclaration} style - Its computed style
 * @returns {boolean}
 */
function isPainted(element, style) {
    if (PAINTED_TAGS.has(element.tagName.toLowerCase())) return true;
    for (const node of element.childNodes) {
        if (node.nodeType === 3 && node.textContent.trim()) return true;
    }
    const background = style.backgroundColor;
    if (background && background !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(background)) return true;
    if (style.backgroundImage && style.backgroundImage !== 'none') return true;
    return parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== 'none';
}

/**
 * Rects of everything visible inside an element, Toolasha's own and other scripts' alike.
 * @param {Element} root
 * @param {DOMRect[]} [rects]
 * @returns {DOMRect[]}
 */
function visibleRects(root, rects = []) {
    for (const element of root.children) {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.opacity === '0') continue;
        if (style.visibility !== 'hidden' && isPainted(element, style)) {
            const rect = element.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) rects.push(rect);
        }
        if (element.tagName.toLowerCase() !== 'svg') visibleRects(element, rects);
    }
    return rects;
}

/** Combined Ask/Bid counts text size: the separate counts' size, and the tight-row size */
export const COMBINED_COUNTS_FONT_FULL = '1.2rem';
export const COMBINED_COUNTS_FONT_COMPACT = '0.95rem';

/**
 * Whether the overlay is currently shrunk to fit a tight row (the pop-out view).
 * @returns {boolean}
 */
export function isVolumeStatsCompact() {
    const panel = document.querySelector('.mwi-volume-stats');
    return !!panel && panel.dataset.tight === 'true';
}

/** Where column visibility preferences are kept */
const COLUMN_PREFS_KEY = 'market_volumeStats_columns';

/** Row definitions: id, label, and how to read the two colors that key them into `computeAllWindows` output */
const COLUMNS = [
    { id: 'avgPrice', label: 'Average', color: '#FFD700', unit: 'price', read: (s) => s.avgPrice },
    { id: 'medianPrice', label: 'Median', color: '#FFA500', unit: 'price', read: (s) => s.medianPrice },
    { id: 'volume', label: 'Volume', color: '#87CEEB', unit: 'count', volumeDependent: true, read: (s) => s.volume },
    {
        id: 'buySell',
        label: 'Bought/Sold',
        color: '#90EE90',
        unit: 'count',
        volumeDependent: true,
        splitDependent: true,
        read: (s) => [s.buyVolume, s.sellVolume],
        pair: true,
    },
    {
        id: 'minMax',
        label: 'Min/Max',
        color: '#FFFF00',
        unit: 'price',
        read: (s) => [s.minPrice, s.maxPrice],
        pair: true,
    },
];
const DEFAULT_COLUMN_IDS = COLUMNS.map((c) => c.id);

/** Row label colors, one per window */
const ROW_COLORS = { 1: '#FF6B6B', 3: '#4ECDC4', 5: '#95E1D3' };

/**
 * `formatKMB` at 2 decimals, trimmed of trailing zeros the way the source's
 * `formatCompactNumber` trims theirs.
 * @param {number} value - A number to display compactly
 * @returns {string}
 */
function formatStat(value) {
    if (!Number.isFinite(value)) return '—';
    const formatted = formatKMB(value, 2);
    return formatted === null ? '—' : trimTrailingZeros(formatted);
}

class MarketVolumeStats {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        /** `${itemHrid}:${enhancementLevel}` the panel currently shows or is loading */
        this.currentKey = null;
        /** Bumped on every new selection and on disable(), so a stale fetch cannot render */
        this.generation = 0;
        /** Highest generation whose `fetchAndRender` has reached its `finally` — `< generation` means one is still in flight */
        this.settledGeneration = 0;
        /** Key whose fetch last reached a terminal render (table, status, or error) */
        this.loadedKey = null;
        this.updateTimer = null;
        /** Pending settle-check timers from `scheduleSettleChecks()` */
        this.settleTimers = new Set();
        /** Pending refetch from `scheduleCooldownRetry()` */
        this.cooldownRetryTimer = null;
        /** `{key, count}`: how many times in a row the server could not be reached for the shown item */
        this.unreachable = null;
        this.visibleColumnIds = new Set(DEFAULT_COLUMN_IDS);
        this.columnPrefsLoaded = false;
        /** The in-flight initialize() promise, so a second call while one awaits shares it instead of racing */
        this.initPromise = null;
        /** Pending re-fit from `scheduleFit()` */
        this.fitTimer = null;
        /** Re-fits when the button row above the card changes, with what it watches */
        this.rowObserver = null;
        this.rowObserved = null;
        this.rowHostObserved = null;
        /** Whether `watchPanelFit()` has already registered its one teardown cleanup */
        this.fitCleanupRegistered = false;
        /** The current-item element `watchItemChanges()` last attached its observer to */
        this.itemChangeObserved = null;
        /** Watches the current-item card for in-place item/level swaps `domObserver` cannot see */
        this.itemChangeObserver = null;
        /** Whether `watchItemChanges()` has already registered its one teardown cleanup */
        this.itemChangeCleanupRegistered = false;
    }

    /** @returns {boolean} Whether the panel may be shown at all */
    get enabled() {
        return config.getSetting('market_pooledHistory') === true && config.getSetting('market_volumeStats') === true;
    }

    /**
     * Whether the trade-stats overlay is showing (or would show, once an item is
     * selected) — the same two settings as `enabled`, exposed for
     * queue-length-estimator.js: its ask/bid counts collapse into one combined,
     * labeled group only while this overlay's icon-corner placement is the thing
     * they would otherwise flank.
     * @returns {boolean}
     */
    isPanelActive() {
        return this.enabled;
    }

    /**
     * React to either gating setting changing mid-session.
     *
     * The registry key this module is registered under (`marketVolumeStats`) has
     * no matching schema entry, so `config.isFeatureEnabled` always answers true
     * for it and the registry calls `initialize()` exactly once, at startup or on
     * a character switch. `initialize()` itself self-gates on `market_pooledHistory`
     * and `market_volumeStats` and returns early when either is off — which the
     * registry still counts as "started". Flipping Price History on afterward
     * never got a second call, so the table stayed off until a reload. This
     * listens for both settings directly instead of relying on the registry.
     */
    setupSettingListener() {
        const handleChange = () => {
            if (this.enabled) {
                this.initialize();
            } else if (this.isInitialized || this.initPromise) {
                // An initialize() still awaiting storage must be invalidated too,
                // or its tail registers the observer after the setting went off.
                this.disable();
            }
        };
        config.onSettingChange('market_pooledHistory', handleChange);
        config.onSettingChange('market_volumeStats', handleChange);

        const refreshSource = () => {
            if (!this.isInitialized || !this.enabled) return;

            this.loadedKey = null;
            this.lastWindows = null;
            this.lastSource = null;
            // Free the update to fetch the new source while rejecting any previous response.
            this.settledGeneration = ++this.generation;
            this.scheduleUpdate();
        };
        config.onSettingChange('market_historySource', refreshSource);
        config.onSettingChange('market_historyVolumeFromMooket2', () => {
            if (marketHistoryAPI.currentSource().key === 'mooket1') refreshSource();
        });
    }

    /**
     * `isInitialized` is only set after `loadColumnPrefs()` resolves, so two
     * calls landing before that — `loadSettings()` fires both
     * `market_pooledHistory` and `market_volumeStats` change callbacks
     * synchronously in the same fan-out when a character switch or a bulk
     * settings import changes both at once — share the first call's promise
     * instead of each registering its own `setupObserver()`.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isInitialized) return;
        if (!this.enabled) return;
        if (this.initPromise) return this.initPromise;

        const pending = this._initialize();
        this.initPromise = pending;
        try {
            await pending;
        } finally {
            if (this.initPromise === pending) this.initPromise = null;
        }
    }

    /**
     * The body of `initialize()`.
     * @returns {Promise<void>}
     * @private
     */
    async _initialize() {
        // A character switch can tear this feature down while `loadColumnPrefs`
        // is still awaiting storage; the ticket makes sure a resumed tail does
        // not register into a cleanup registry the teardown already emptied.
        const ticket = captureOwner(this);
        await this.loadColumnPrefs();
        if (!stillOurs(ticket) || !this.enabled) return;

        this.isInitialized = true;
        this.setupObserver();
        // The order book may already be open when the setting is turned on mid-session
        this.scheduleUpdate();
    }

    async loadColumnPrefs() {
        try {
            const saved = await storage.getJSON(COLUMN_PREFS_KEY, 'settings', null);
            if (Array.isArray(saved) && saved.length) {
                const known = new Set(DEFAULT_COLUMN_IDS);
                const sanitized = saved.filter((id) => known.has(id));
                if (sanitized.length) this.visibleColumnIds = new Set(sanitized);
            }
        } catch (error) {
            console.error('[MarketVolumeStats] Loading column preferences failed:', error);
        } finally {
            this.columnPrefsLoaded = true;
        }
    }

    async saveColumnPrefs() {
        try {
            await storage.setJSON(COLUMN_PREFS_KEY, [...this.visibleColumnIds]);
        } catch (error) {
            console.error('[MarketVolumeStats] Saving column preferences failed:', error);
        }
    }

    setupObserver() {
        // The current-item card too: moving between items can swap in a new card while
        // the order-book container is reused, and the card watch in `watchItemChanges`
        // is still attached to the old, detached card (measured on the game client)
        const unregister = domObserver.onClass(
            'MarketVolumeStats',
            ['MarketplacePanel_orderBooksContainer', 'MarketplacePanel_currentItem'],
            () => {
                this.scheduleUpdate();
            }
        );
        this.cleanupRegistry.registerCleanup(unregister);
    }

    scheduleUpdate() {
        if (this.updateTimer) return;
        this.updateTimer = setTimeout(() => {
            this.updateTimer = null;
            this.update();
        }, UPDATE_DEBOUNCE_MS);
        this.cleanupRegistry.registerCleanup(() => {
            clearTimeout(this.updateTimer);
            this.updateTimer = null;
        });
    }

    /** @returns {string|null} Item HRID currently open in the order book panel */
    getCurrentItemHrid() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const href = currentItemElement?.querySelector('use')?.href?.baseVal;
        return href ? '/items/' + href.split('#')[1] : null;
    }

    /** @returns {number} Enhancement level currently selected (0 for non-equipment) */
    getCurrentEnhancementLevel() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const match = currentItemElement
            ?.querySelector('[class*="Item_enhancementLevel"]')
            ?.textContent.match(/\+(\d+)/);
        return match ? parseInt(match[1], 10) : 0;
    }

    /** Re-derive the current item and (re)fetch/render if it changed */
    update() {
        if (!this.enabled) {
            this.removePanel();
            return;
        }

        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        this.watchItemChanges(currentItemElement);
        const itemHrid = this.getCurrentItemHrid();
        if (!currentItemElement || !itemHrid) {
            this.removePanel();
            this.currentKey = null;
            return;
        }

        const enhancementLevel = this.getCurrentEnhancementLevel();
        const key = `${itemHrid}:${enhancementLevel}`;
        if (key === this.currentKey) {
            const panelBefore = this.panel?.isConnected ? this.panel : null;
            const panelNow = this.attachPanel(currentItemElement);
            // The order book under the overlay may only have arrived now
            this.scheduleFit();
            // The loaded marker belongs to a panel, not just an item key: a recreated panel for the same
            // item is empty, so it has to be filled again
            if (panelNow !== panelBefore) this.loadedKey = null;
            // A fetch for this key can have been discarded mid-flight (superseded by
            // another for the same key, e.g. a redundant retrigger racing a
            // "Refresh now") — nothing else would ever refetch it, and the panel
            // would sit on "Loading" forever. Refetch whenever the most recent fetch
            // has already settled without producing a render for this key.
            const fetchPending = this.settledGeneration < this.generation;
            if (!fetchPending && this.loadedKey !== key) {
                this.fetchAndRender(currentItemElement, itemHrid, enhancementLevel, key, false);
            }
            return;
        }

        this.currentKey = key;
        this.loadedKey = null;
        this.unreachable = null;
        this.fetchAndRender(currentItemElement, itemHrid, enhancementLevel, key, false);
        this.scheduleSettleChecks();
    }

    /**
     * Watch the current-item card directly for the item/level swaps that leave
     * no `addedNodes` mutation for `domObserver` to see.
     *
     * Reaching an equipment order book through the game's "View All
     * Enhancement Levels" list and then picking a level reuses the same
     * current-item card and order-book container the list itself was already
     * showing: only the `<use>` icon href and the enhancement-level badge
     * *text* change in place. `domObserver` (`core/dom-observer.js`) dispatches
     * on `addedNodes` only, so that swap produces no mutation this module's
     * `MarketplacePanel_orderBooksContainer` watch would ever fire for, and
     * `update()` — along with the settle checks it alone schedules — never
     * runs again. That is a different gap from the one `SETTLE_CHECK_DELAYS_MS`
     * covers: those bounded retries only help once `update()` has already run
     * at least once for a new key, which direct item-to-item navigation does
     * through some other `addedNodes` mutation but this reused-container path
     * does not.
     *
     * The fix is the same one `equipment-level-display.js` uses for icons that
     * get re-equipped in place: a dedicated `MutationObserver` scoped to the
     * card, watching the icon's href attribute and the badge's text directly,
     * so a swap is caught however it renders. Scoping it to the current-item
     * card itself (rather than `document.body`, as that module does for every
     * equipment icon on the page) keeps a `characterData` watch — needed for
     * the badge's plain text, which carries no attribute to filter on — from
     * seeing chat, timers, or anything else unrelated.
     * @param {HTMLElement|null} currentItemElement
     */
    watchItemChanges(currentItemElement) {
        if (!currentItemElement || this.itemChangeObserved === currentItemElement) return;
        this.itemChangeObserver?.disconnect();
        this.itemChangeObserved = currentItemElement;
        // A level picked from "View All Enhancement Levels" adds the "+N" badge as a new
        // node (a +0 card has none), so child additions count too — except this panel's
        // own redraws, which live inside the same card
        const ownNode = (node) => {
            const el = node?.nodeType === 1 ? node : node?.parentElement;
            return Boolean(el?.closest?.('.mwi-volume-stats, .mwi-volume-stats-menu'));
        };
        this.itemChangeObserver = new MutationObserver((records) => {
            const relevant = records.some((record) => {
                if (record.type !== 'childList') return !ownNode(record.target);
                const changed = [...record.addedNodes, ...record.removedNodes];
                return !ownNode(record.target) && changed.some((node) => !ownNode(node));
            });
            if (relevant) this.scheduleUpdate();
        });
        this.itemChangeObserver.observe(currentItemElement, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['href', 'xlink:href'],
            characterData: true,
            characterDataOldValue: false,
        });
        if (!this.itemChangeCleanupRegistered) {
            this.itemChangeCleanupRegistered = true;
            this.cleanupRegistry.registerCleanup(() => {
                this.itemChangeObserver?.disconnect();
                this.itemChangeObserver = null;
                this.itemChangeObserved = null;
                this.itemChangeCleanupRegistered = false;
            });
        }
    }

    /**
     * Re-run `update()` a couple more times shortly after a fresh selection, to
     * catch an enhancement-level badge that finishes rendering after the first
     * read (see `SETTLE_CHECK_DELAYS_MS`).
     */
    scheduleSettleChecks() {
        this.clearSettleChecks();
        for (const delay of SETTLE_CHECK_DELAYS_MS) {
            const timer = setTimeout(() => {
                this.settleTimers.delete(timer);
                this.update();
            }, delay);
            this.settleTimers.add(timer);
        }
    }

    /** Cancel any pending settle-check timers from `scheduleSettleChecks()` */
    clearSettleChecks() {
        for (const timer of this.settleTimers) clearTimeout(timer);
        this.settleTimers.clear();
    }

    /**
     * Refetch once the shared cool-down lifts, as the "retrying in" status promises. Nothing else
     * would: that status counts as a finished render, and it carries no ⚙ menu to refresh from.
     * @param {string} key - Item key the status was drawn for
     * @param {number} cooldownMs - Cool-down time left
     */
    scheduleCooldownRetry(key, cooldownMs) {
        this.clearCooldownRetry();
        this.cooldownRetryTimer = setTimeout(() => {
            this.cooldownRetryTimer = null;
            if (this.currentKey !== key || this.loadedKey !== key) return;
            this.loadedKey = null;
            this.update();
        }, cooldownMs + COOLDOWN_RETRY_SLACK_MS);
    }

    /** Cancel a pending refetch from `scheduleCooldownRetry()` */
    clearCooldownRetry() {
        clearTimeout(this.cooldownRetryTimer);
        this.cooldownRetryTimer = null;
    }

    /**
     * Force a refetch of the currently-shown item, bypassing the client cache.
     * Still respects the shared back-off — a cooling-down pool answers `null`
     * from `fetchHistory` exactly as an ordinary call would.
     */
    refresh() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const itemHrid = this.getCurrentItemHrid();
        if (!currentItemElement || !itemHrid || !this.currentKey) return;
        const enhancementLevel = this.getCurrentEnhancementLevel();
        this.fetchAndRender(currentItemElement, itemHrid, enhancementLevel, this.currentKey, true);
    }

    async fetchAndRender(currentItemElement, itemHrid, enhancementLevel, key, force) {
        const generation = ++this.generation;
        this.clearCooldownRetry();
        const panel = this.attachPanel(currentItemElement);
        this.renderLoading(panel);

        try {
            const source = marketHistoryAPI.currentSource();
            const rows = await marketHistoryAPI.fetchHistory(itemHrid, enhancementLevel, FETCH_DAYS, { force });

            // A slower response for an item the player has since navigated away
            // from (or a teardown mid-flight) must not overwrite what is shown now.
            if (generation !== this.generation || this.currentKey !== key) return;

            // The source (or the volume opt-in) changed while the lookup waited: the rows may be plain mooket I's
            // placeholder zeros, which must never be read as merged volume. Ask again under the new source.
            if (sourceId(marketHistoryAPI.currentSource()) !== sourceId(source)) {
                await this.fetchAndRender(currentItemElement, itemHrid, enhancementLevel, key, force);
                return;
            }

            const freshPanel = this.attachPanel(currentItemElement);
            if (rows === null) {
                const cooldownMs = marketHistoryAPI.cooldownRemainingMs(source.key);
                if (cooldownMs > 0) {
                    this.renderStatus(
                        freshPanel,
                        `the shared price-history server is busy; retrying in ${describeCooldown(cooldownMs)}`
                    );
                    this.scheduleCooldownRetry(key, cooldownMs);
                } else {
                    const count = this.unreachable?.key === key ? this.unreachable.count + 1 : 1;
                    this.unreachable = { key, count };
                    const delay = UNREACHABLE_RETRY_DELAYS_MS[count - 1];
                    this.renderUnreachable(freshPanel, delay);
                    if (delay) this.scheduleCooldownRetry(key, delay - COOLDOWN_RETRY_SLACK_MS);
                }
                this.loadedKey = key;
                return;
            }
            this.unreachable = null;

            const windows = computeAllWindows(rows, Date.now(), enhancementLevel, {
                volumeMerged: Boolean(source.volumeFrom),
            });
            // Cached so a column-visibility toggle can redraw without a refetch
            this.lastWindows = windows;
            // Merged volume that did not come back is "no volume", not a column of zeros
            const shownSource = source.volumeFrom && !rowsHaveVolume(rows) ? { ...source, hasVolume: false } : source;
            this.lastSource = shownSource;
            this.renderTable(freshPanel, windows, shownSource);
            this.loadedKey = key;
        } finally {
            // Recorded even for a discarded fetch (the generation/key mismatch above
            // returned early) — that is what lets `update()` notice this generation
            // never produced a render and retry. Out-of-order settling (an older
            // request answering after a newer one already has) must not regress this
            // backward, hence the max rather than a plain assignment.
            this.settledGeneration = Math.max(this.settledGeneration, generation);
        }
    }

    /** Redraw the table from the last fetched data, e.g. after a column-visibility change */
    rerenderCurrentTable() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (!currentItemElement || !this.lastWindows) return;
        this.renderTable(this.attachPanel(currentItemElement), this.lastWindows, this.lastSource);
    }

    /**
     * Ensure the panel div exists as a child of the current-item card, creating
     * it on first use.
     *
     * On desktop, an absolutely-positioned overlay anchored to the card's top-right corner,
     * not a sibling in normal flow: a sibling is taller than the icon and pushes
     * the whole info area down, adding height to the page for no gain. The
     * ask/bid "for sale" counts (queue-length-estimator.js) live in the button
     * row below, not on this card, so the overlay has nothing there to collide
     * with. On phones, placePanel moves the same panel into a bounded in-flow row.
     * @param {HTMLElement} currentItemElement
     * @returns {HTMLElement} The panel's content container
     */
    attachPanel(currentItemElement) {
        ensureMarketMobileStyles();
        if (this.positionedCard?.element !== currentItemElement) {
            this.restoreCardPosition();
            if (getComputedStyle(currentItemElement).position === 'static') {
                this.positionedCard = { element: currentItemElement, position: currentItemElement.style.position };
                currentItemElement.style.position = 'relative';
            }
        }
        let panel = this.panel?.isConnected ? this.panel : currentItemElement.querySelector('.mwi-volume-stats');
        if (!panel) {
            panel = document.createElement('div');
            panel.className = 'mwi-volume-stats';
            panel.style.cssText =
                `position:absolute;left:100%;top:${PANEL_TOP_PX}px;margin-left:85px;z-index:20;` +
                'white-space:nowrap;font-size:13px;line-height:1.5;text-align:left;' +
                'background:#101116;border-radius:4px;box-shadow:0 2px 10px rgba(0,0,0,0.3);' +
                'padding:4px 8px;pointer-events:auto;';
            currentItemElement.appendChild(panel);
        }
        this.panel = panel;
        this.panelCard = currentItemElement;
        this.placePanel(panel);
        this.watchPanelFit(panel);
        return panel;
    }

    /** Keep phone stats in their own flowing row, not over the order buttons. */
    placePanel(panel) {
        const card = this.panelCard;
        if (!card?.isConnected) return false;
        const area = card.closest('[class*="MarketplacePanel_infoContainer"]');
        const mobile = window.matchMedia(MARKET_MOBILE_QUERY).matches;
        if (mobile && area?.parentElement) {
            let host = this.mobileHost;
            if (!host || host.parentElement !== area.parentElement) {
                host?.remove();
                host = document.createElement('div');
                host.className = 'mwi-volume-stats-mobile-host';
                area.before(host);
                this.mobileHost = host;
            }
            // The game can be wider than the viewport. Bound only our addition by the
            // visible space to the right of its real container, including the sidebar.
            const left = Math.max(0, area.getBoundingClientRect().left);
            host.style.maxWidth = `${Math.max(0, window.innerWidth - left - FIT_GAP_PX)}px`;
            if (panel.parentElement !== host) {
                this.closeColumnMenu();
                host.appendChild(panel);
            }
            panel.style.transform = '';
            this.syncScrollTabStop(panel, true);
            return true;
        }
        if (panel.parentElement !== card) {
            this.closeColumnMenu();
            card.appendChild(panel);
        }
        this.mobileHost?.remove();
        this.mobileHost = null;
        this.syncScrollTabStop(panel, false);
        return false;
    }

    /** The phone's scrolling table is keyboard-reachable; on desktop it is not a tab stop. */
    syncScrollTabStop(panel, narrow) {
        const scroller = panel.querySelector('.mwi-volume-stats-table-scroll');
        if (!scroller) return;
        if (narrow) scroller.setAttribute('tabindex', '0');
        else scroller.removeAttribute('tabindex');
    }

    /** Restore only the card style owned by this feature, including after a card replacement. */
    restoreCardPosition() {
        if (this.positionedCard?.element.style.position === 'relative') {
            this.positionedCard.element.style.position = this.positionedCard.position;
        }
        this.positionedCard = null;
    }

    removePanel() {
        this.closeColumnMenu();
        this.releaseRowWatch();
        // A refetch scheduled for a panel that is gone has nothing to draw into
        this.clearCooldownRetry();
        document.querySelectorAll('.mwi-volume-stats').forEach((el) => el.remove());
        this.mobileHost?.remove();
        this.mobileHost = null;
        this.panel = null;
        this.panelCard = null;
        this.restoreCardPosition();
        releaseMarketMobileStyles();
    }

    renderLoading(panel) {
        this.closeColumnMenu();
        panel.innerHTML = '<span style="color:#AAAAAA;font-size:11px;">Loading trade stats…</span>';
        this.fitPanel(panel);
    }

    /**
     * The "could not reach" status with a Retry button, and the wait before the next automatic try when there is one.
     * @param {HTMLElement} panel - The panel content container
     * @param {number} [nextRetryMs] - Delay before the automatic retry; undefined once the retries are used up
     */
    renderUnreachable(panel, nextRetryMs) {
        this.closeColumnMenu();
        const note = nextRetryMs
            ? `; trying again in ${nextRetryMs < 60_000 ? `${Math.round(nextRetryMs / 1000)}s` : describeCooldown(nextRetryMs)}`
            : '';
        panel.innerHTML = `<span style="color:#FF6B6B;font-size:11px;">${escapeHtml(
            `could not reach the shared price-history server${note}`
        )} </span>`;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Retry';
        button.className = 'mwi-volume-stats-retry';
        button.style.cssText =
            'font-size:11px;padding:0 6px;margin-left:4px;cursor:pointer;border:0;border-radius:3px;' +
            'background:rgba(255,255,255,0.15);color:#fff;';
        button.addEventListener('click', () => {
            this.unreachable = null;
            this.refresh();
        });
        panel.appendChild(button);
        this.fitPanel(panel);
    }

    renderStatus(panel, text) {
        this.closeColumnMenu();
        panel.innerHTML = `<span style="color:#FF6B6B;font-size:11px;">${escapeHtml(text)}</span>`;
        this.fitPanel(panel);
    }

    renderTable(panel, windows, source) {
        this.closeColumnMenu();
        // Distinct from "no trades": an item can have ask/bid sightings with no
        // trade among them (see market-volume-stats-math.js), which still has
        // something worth showing. Only a window with nothing sighted at all
        // (`hasData` false in every window) has truly nothing to render.
        const hasAnyData = windows.some(({ stats }) => stats.hasData);
        if (!hasAnyData) {
            panel.innerHTML = '<span style="color:#AAAAAA;font-size:11px;">No trades in this window</span>';
            this.fitPanel(panel);
            return;
        }

        const columns = COLUMNS.filter(
            (c) =>
                this.visibleColumnIds.has(c.id) &&
                (!c.volumeDependent || source.hasVolume) &&
                (!c.splitDependent || source.hasTradeSplit !== false)
        );

        const header = columns.map((c) => `<td style="padding:0 6px 3px;text-align:center;">${c.label}</td>`).join('');
        // No priced trade is not the same as no trade: a volume-bearing source can report
        // traded volume for hours whose trade price is unavailable.
        // The overlay fills the gap above the order book exactly, so these notes ride on the row
        // they describe (a marker plus a hover) rather than a line of their own, which the order
        // book's header drew over.
        const rowNote = ({ days, stats }) => {
            if (!stats.hasData || stats.hasTrades) return null;
            const span = days === 1 ? 'the last day' : `the last ${days} days`;
            if (stats.volume === null) return `No volume reading in ${span} — prices are from the ask/bid.`;
            return stats.volume > 0
                ? `Trade prices unavailable in ${span} — average from the ask/bid.`
                : `No trades in ${span} — figures are from the ask/bid only.`;
        };
        const rows = windows
            .map((entry) => {
                const { days, stats } = entry;
                const cells = columns
                    .map((c) => {
                        const value = c.read(stats);
                        const text = c.pair ? `${formatStat(value[0])}/${formatStat(value[1])}` : formatStat(value);
                        return `<td style="padding:1px 6px;text-align:center;color:${c.color};">${text}</td>`;
                    })
                    .join('');
                const note = rowNote(entry);
                const title = note ? ` title="${escapeHtml(note)}"` : '';
                const marker = note ? '<span style="color:#AAAAAA;font-weight:normal;">*</span>' : '';
                const labelStyle = `padding:1px 6px 1px 0;color:${ROW_COLORS[days]};font-weight:bold;${
                    note ? 'opacity:0.75;' : ''
                }`;
                return `<tr${title}><td style="${labelStyle}">${days}d${marker}</td>${cells}</tr>`;
            })
            .join('');

        const sourceNote = source.hasVolume
            ? source.volumeFrom
                ? `Volume is from ${source.volumeLabel}, prices from ${source.label}; Bought/Sold is not shown. `
                : ''
            : `${source.label} has no volume data — Volume and Bought/Sold are not shown. `;

        panel.innerHTML =
            `<div style="position:relative;">` +
            `<button type="button" class="mwi-volume-stats-gear" title="Choose columns" ` +
            `style="position:absolute;top:2px;left:2px;background:none;border:none;color:#AAAAAA;` +
            `cursor:pointer;font-size:13px;padding:0;line-height:1;z-index:1;">⚙</button>` +
            `<div class="mwi-volume-stats-table-scroll" role="region" aria-label="Trade statistics">` +
            `<table style="border-collapse:collapse;font-size:13px;">` +
            `<tr style="color:#AAAAAA;font-size:11px;"><td style="width:16px;"></td>${header}</tr>${rows}</table></div>` +
            `</div>`;

        panel.title =
            sourceNote +
            (windows.some((entry) => rowNote(entry)) ? 'Rows marked * had no priced trade; hover one for why. ' : '') +
            'Bought/Sold is estimated from where each hour’s trades sat between the ask and the bid; ' +
            'the pooled data does not record which side traded.';

        const gearButton = panel.querySelector('.mwi-volume-stats-gear');
        if (gearButton) {
            gearButton.addEventListener('click', (event) => {
                event.stopPropagation();
                this.toggleColumnMenu(panel);
            });
        }
        this.fitPanel(panel);
        this.watchPanelFit(panel);
    }

    /**
     * Place the overlay clear of the button row, then shrink it to what is left.
     *
     * The overlay hangs off the item icon at a fixed width and reaches a little
     * above the card. Where something visible in the button row lies under it, it
     * starts below that row instead, and is then also shrunk to end above the
     * order book. In a narrow window (the game's pop-out marketplace) it would run
     * over the "+ New Buy Listing" button, so it is shrunk for that too. It is
     * scaled from its top-left corner rather than clipped or reflowed, so every
     * column stays readable, down to MIN_FIT_SCALE. Every pass starts from the
     * pinned position, so the same page always gives the same answer.
     * @param {HTMLElement} panel - The overlay
     */
    fitPanel(panel) {
        if (!panel?.isConnected) return;
        panel.style.transform = '';
        panel.style.top = `${PANEL_TOP_PX}px`;
        delete panel.dataset.tight;
        if (this.placePanel(panel)) {
            document.querySelectorAll('.mwi-queue-length-combined').forEach((el) => {
                el.style.fontSize = COMBINED_COUNTS_FONT_FULL;
            });
            return;
        }
        const buyButton = document.querySelector(GAME.MARKETPLACE_NEW_LISTING_BUTTONS)?.lastElementChild;
        let panelRect = panel.getBoundingClientRect();
        let widthScale = this.buyButtonScale(panelRect, buyButton);
        let heightScale = 1;

        const clearTop = this.clearTopFor(panel, panelRect, widthScale);
        if (clearTop !== null) {
            panel.style.top = `${PANEL_TOP_PX + clearTop - panelRect.top}px`;
            panelRect = panel.getBoundingClientRect();
            widthScale = this.buyButtonScale(panelRect, buyButton);
            heightScale = this.orderBookScale(panel, panelRect);
        }

        const scale = Math.max(MIN_FIT_SCALE, Math.min(widthScale, heightScale));
        if (scale < 1) {
            panel.style.transformOrigin = 'top left';
            panel.style.transform = `scale(${scale.toFixed(3)})`;
        }
        if (!buyButton) return;
        // The combined Ask/Bid counts follow the Buy button's cue only: full size in
        // the expanded view, compact when that row is tight
        const fits = widthScale >= 1;
        if (!fits) panel.dataset.tight = 'true';
        document.querySelectorAll('.mwi-queue-length-combined').forEach((el) => {
            el.style.fontSize = fits ? COMBINED_COUNTS_FONT_FULL : COMBINED_COUNTS_FONT_COMPACT;
        });
    }

    /**
     * @param {DOMRect} panelRect - The unscaled overlay
     * @param {Element} [buyButton]
     * @returns {number} The scale that stops short of the Buy button, 1 when it already does
     */
    buyButtonScale(panelRect, buyButton) {
        if (!buyButton || panelRect.width <= 0) return 1;
        const buyRect = buyButton.getBoundingClientRect();
        const sharesRows = buyRect.top < panelRect.bottom && buyRect.bottom > panelRect.top;
        const available = buyRect.left - FIT_GAP_PX - panelRect.left;
        return !sharesRows || available >= panelRect.width ? 1 : available / panelRect.width;
    }

    /**
     * Where the overlay has to start to clear the button row above the card.
     * @param {HTMLElement} panel - The overlay
     * @param {DOMRect} panelRect - The unscaled overlay at its pinned position
     * @param {number} widthScale - The Buy button scale it would be drawn at there
     * @returns {number|null} Viewport y just below the row, or null when nothing in the row is under it
     */
    clearTopFor(panel, panelRect, widthScale) {
        if (panelRect.width <= 0 || panelRect.height <= 0) return null;
        const row = findNear(this.panelCard || panel, NAV_ROW_SELECTOR);
        if (!row || row.contains(panel)) return null;
        const scale = Math.max(MIN_FIT_SCALE, Math.min(1, widthScale));
        const right = panelRect.left + panelRect.width * scale;
        const bottom = panelRect.top + panelRect.height * scale;
        const covered = visibleRects(row).filter(
            (rect) =>
                rect.left < right && rect.right > panelRect.left && rect.top < bottom && rect.bottom > panelRect.top
        );
        if (!covered.length) return null;
        const rowBottom = Math.max(row.getBoundingClientRect().bottom, ...covered.map((rect) => rect.bottom));
        const clearTop = rowBottom + STACK_GAP_PX;
        return clearTop > panelRect.top ? clearTop : null;
    }

    /**
     * @param {HTMLElement} panel - The overlay
     * @param {DOMRect} panelRect - The unscaled overlay after moving down
     * @returns {number} The scale that ends above the order book, 1 when it already does
     */
    orderBookScale(panel, panelRect) {
        const book = findNear(this.panelCard || panel, ORDER_BOOK_SELECTOR);
        const bookRect = book?.getBoundingClientRect();
        if (!bookRect || bookRect.height <= 0) return 1;
        if (bookRect.left >= panelRect.right || bookRect.right <= panelRect.left) return 1;
        const available = bookRect.top - STACK_GAP_PX - panelRect.top;
        return Math.min(1, available / panelRect.height);
    }

    /** Re-fit shortly, gathering a burst of changes into one pass */
    scheduleFit() {
        if (this.fitTimer) return;
        this.fitTimer = setTimeout(() => {
            this.fitTimer = null;
            if (!this.panel?.isConnected) return;
            this.watchPanelFit(this.panel);
            this.fitPanel(this.panel);
        }, UPDATE_DEBOUNCE_MS);
    }

    /**
     * Re-fit when something in the button row above the card appears, grows or
     * leaves: none of that resizes the order book area.
     * @param {HTMLElement} panel - The overlay
     * @param {Element|null} area - The card's info container
     */
    watchButtonRow(panel, area) {
        if (typeof MutationObserver === 'undefined') return;
        const row = findNear(this.panelCard || panel, NAV_ROW_SELECTOR);
        // The row's parent too, so a row that is added or replaced is picked up
        const host = row?.parentElement || area?.parentElement || null;
        if (this.rowObserved === row && this.rowHostObserved === host) return;
        this.rowObserver?.disconnect();
        this.rowObserved = row;
        this.rowHostObserved = host;
        this.rowObserver = new MutationObserver(() => this.scheduleFit());
        if (host) this.rowObserver.observe(host, { childList: true });
        if (row) {
            this.rowObserver.observe(row, {
                subtree: true,
                childList: true,
                characterData: true,
                attributes: true,
                attributeFilter: ['style', 'class', 'hidden'],
            });
        }
    }

    /** Drop the button row watch and any re-fit it queued */
    releaseRowWatch() {
        this.rowObserver?.disconnect();
        this.rowObserver = null;
        this.rowObserved = null;
        this.rowHostObserved = null;
        clearTimeout(this.fitTimer);
        this.fitTimer = null;
    }

    /**
     * Re-fit the overlay when the order book area changes size — the pop-out
     * window is resizable, and the game re-lays the row out without any
     * mutation this feature's observer would see.
     * @param {HTMLElement} panel - The overlay
     */
    watchPanelFit(panel) {
        const area =
            this.panelCard?.closest('[class*="MarketplacePanel_infoContainer"]') ||
            panel.closest('[class*="MarketplacePanel_infoContainer"]') ||
            panel.parentElement;
        this.watchButtonRow(panel, area);
        if (!this.fitResizeCleanup) {
            const resize = () => this.fitPanel(document.querySelector('.mwi-volume-stats'));
            window.addEventListener('resize', resize);
            this.fitResizeCleanup = true;
            this.releaseFitResize = () => {
                window.removeEventListener('resize', resize);
                this.fitResizeCleanup = false;
                this.releaseFitResize = null;
            };
        }
        if (area && typeof ResizeObserver !== 'undefined' && this.fitObservedArea !== area) {
            this.fitObserver?.disconnect();
            this.fitObservedArea = area;
            this.fitObserver = new ResizeObserver(() => this.fitPanel(document.querySelector('.mwi-volume-stats')));
            this.fitObserver.observe(area);
        }
        // Registered once per lifetime, not once per area: every item change whose
        // React re-creates the info-container swaps in a new `area` object, so this
        // runs many times per session while a single teardown callback (reading
        // `this.fitObserver`/`this.fitObservedArea` live rather than closing over
        // this call's values) still covers all of them. Registering here on every
        // call grew `cleanupRegistry`'s custom-cleanup list without bound for the
        // life of the tab.
        if (!this.fitCleanupRegistered) {
            this.fitCleanupRegistered = true;
            this.cleanupRegistry.registerCleanup(() => {
                this.releaseFitResize?.();
                this.releaseRowWatch();
                this.fitObserver?.disconnect();
                this.fitObserver = null;
                this.fitObservedArea = null;
                this.fitCleanupRegistered = false;
            });
        }
    }

    /**
     * Open (or close, if already open) the ⚙ column-visibility menu: a
     * checkbox per column plus a "Refresh now" action that bypasses the cache.
     * @param {HTMLElement} panel
     */
    toggleColumnMenu(panel) {
        const existing = panel.querySelector('.mwi-volume-stats-menu');
        if (existing) {
            this.closeColumnMenu();
            return;
        }

        const menu = document.createElement('div');
        menu.className = 'mwi-volume-stats-menu';
        menu.style.cssText =
            'position:absolute;top:20px;left:2px;z-index:21;min-width:130px;padding:6px 8px;' +
            'background:#171822;border:1px solid #555;border-radius:4px;color:#EEEEEE;' +
            'font-size:12px;line-height:1.5;text-align:left;white-space:normal;';

        for (const column of COLUMNS) {
            const label = document.createElement('label');
            label.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = this.visibleColumnIds.has(column.id);
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) this.visibleColumnIds.add(column.id);
                else this.visibleColumnIds.delete(column.id);
                // At least one column stays visible, or there is nothing to show
                if (this.visibleColumnIds.size === 0) {
                    this.visibleColumnIds.add(column.id);
                    checkbox.checked = true;
                }
                this.saveColumnPrefs();
                this.rerenderCurrentTable();
                // The redraw replaced the menu along with the table; reopen it so several
                // columns can be toggled in a row.
                if (panel.isConnected) this.toggleColumnMenu(panel);
            });
            label.appendChild(checkbox);
            label.appendChild(document.createTextNode(column.label));
            menu.appendChild(label);
        }

        const separator = document.createElement('div');
        separator.style.cssText = 'border-top:1px solid #444;margin:4px 0;';
        menu.appendChild(separator);

        const refreshItem = document.createElement('button');
        refreshItem.type = 'button';
        refreshItem.textContent = 'Refresh now';
        refreshItem.style.cssText =
            'display:block;width:100%;text-align:left;background:none;border:none;color:#EEEEEE;' +
            'cursor:pointer;font-size:12px;padding:2px 0;';
        refreshItem.addEventListener('click', (event) => {
            event.stopPropagation();
            this.closeColumnMenu();
            this.refresh();
        });
        menu.appendChild(refreshItem);

        menu.addEventListener('click', (event) => event.stopPropagation());
        panel.querySelector('div').appendChild(menu);

        // The game's info container is its own stacking context at z-index 1, below the order
        // book's sticky header (z-index 10), which would otherwise paint over the open menu.
        const infoContainer = panel.closest('[class*="MarketplacePanel_infoContainer"]');
        const previousZIndex = infoContainer ? infoContainer.style.zIndex : '';
        if (infoContainer) infoContainer.style.zIndex = '11';

        const closeOnOutsideClick = (event) => {
            if (menu.contains(event.target)) return;
            this.closeColumnMenu();
        };
        // Deferred one tick so the click that opened the menu does not also close it.
        // Registered with the cleanup registry so a teardown while the menu is still
        // open does not leave this listener on `document` forever, and released on
        // close: the listener closes over the menu and the game's info container, so
        // leaving its entry in the registry pinned both for every menu ever opened.
        let releaseOutsideClick = null;
        let armTimeout = setTimeout(() => {
            armTimeout = null;
            releaseOutsideClick = this.cleanupRegistry.registerListener(document, 'click', closeOnOutsideClick, true);
        }, 0);
        this.closeColumnMenu = () => {
            menu.remove();
            if (infoContainer) infoContainer.style.zIndex = previousZIndex;
            // A close inside that first tick must also stop the listener from arming
            clearTimeout(armTimeout);
            armTimeout = null;
            releaseOutsideClick?.();
            releaseOutsideClick = null;
            this.closeColumnMenu = () => {};
        };
    }

    /**
     * Close the ⚙ menu and restore the stacking it raised. Replaced while a menu is open.
     */
    closeColumnMenu() {}

    disable() {
        noteTeardown(this);
        this.initPromise = null;
        this.closeColumnMenu();
        this.removePanel();
        this.cleanupRegistry.cleanupAll();
        this.clearSettleChecks();
        this.clearCooldownRetry();
        this.unreachable = null;
        this.isInitialized = false;
        this.currentKey = null;
        this.loadedKey = null;
        this.generation += 1;
        this.settledGeneration = this.generation;
    }

    cleanup() {
        this.disable();
    }
}

const marketVolumeStats = new MarketVolumeStats();
marketVolumeStats.setupSettingListener();
export default marketVolumeStats;

/**
 * Whether the trade-stats overlay is showing or would show once an item is
 * selected (`market_pooledHistory` and `market_volumeStats` both on).
 * A free function so queue-length-estimator.js can import it without pulling
 * in the whole singleton, or reading its two settings out of `config.js`
 * itself and risking the two checks drifting apart.
 * @returns {boolean}
 */
export function isVolumeStatsPanelActive() {
    return marketVolumeStats.isPanelActive();
}
