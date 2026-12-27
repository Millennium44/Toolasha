/**
 * Stale Capital View Module
 *
 * A "Stale" tab beside the Ledger tab in the marketplace, answering "what of
 * mine isn't moving?": your open sell listings and buy orders, ranked by
 * coins tied up (not by age alone — see `buildStaleCapital`), each row
 * showing its age and how its price compares to the current book.
 *
 * Strictly a view over positions you already hold. It never scans the wider
 * market for opportunities and suggests nothing to buy — see
 * `src/utils/stale-capital.js` for the ranking arithmetic, which is the only
 * other file this feature owns.
 *
 * All figures come straight from `dataManager.getMarketListings()`, read
 * fresh every time the modal opens; there is no recorder and no persisted
 * store, so a character switch cannot leave a departed character's rows on
 * screen — the next open can only describe whoever is current then.
 *
 * Follows the same tab/modal conventions as `trade-ledger-view.js`.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import marketPriceStore from './mooket/market-price-store.js';
import { buildStaleCapital } from '../../utils/stale-capital.js';
import { formatKMB, formatRelativeTime, formatDateTime } from '../../utils/formatters.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { MARKET_TAB_WATCH_SEL } from '../../utils/selectors.js';
import { visibleTabsContainer, navigateToMarketplace, insertTabInOrder } from '../../utils/marketplace-tabs.js';
import { attachMinimize, foldModalBackdrop } from '../../utils/panel-minimize.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { itemLabel } from '../../utils/overlay-format.js';
import { serverNow } from '../../core/server-clock.js';

/** Stable key for persisting the modal's minimized state; there is no geometry to key off. */
const PANEL_KEY = 'staleCapitalModal';

/**
 * The dialog's width bounds. It was `min-width: 640px` with `max-width: 95%`,
 * and a min-width beats a max-width: on a ~390px phone the dialog was 682px
 * wide, and the overlay's `align-items: center` hung it off both edges, the
 * title clipped at the left where nothing can scroll to it and the close
 * button off-screen right. Both bounds now leave room for the 20px padding and
 * border (42px) plus an 8px gutter a side; at desktop width `min()` picks
 * 640px and 95% exactly as before.
 */
const CONTENT_MIN_WIDTH = 'min(640px, calc(100% - 58px))';
const CONTENT_MAX_WIDTH = 'min(95%, calc(100% - 58px))';

const PRICE_TOOLTIP =
    'How your price compares to the current best on your side of the book: "above" the best ask (sells) or ' +
    '"below" the best bid (buys) usually explains why a listing isn\'t moving. "at" means you already match ' +
    'the front of the book. "unknown" means the current price could not be read.';

/**
 * A row's price-comparison label, plain language rather than the raw
 * above/at/below/null the arithmetic returns.
 * @param {Object} row - From `buildStaleCapital`
 * @returns {{text: string, color: string}}
 */
export function priceComparisonBadge(row) {
    if (row.priceComparison === null) {
        return { text: 'unknown', color: '#9ca3af' };
    }
    if (row.priceComparison === 'at') {
        return { text: row.isSell ? 'at best ask' : 'at best bid', color: '#9ca3af' };
    }
    // "above" a sell's best ask is the losing side (priced worse than the front of
    // the queue); "below" a buy's best bid is likewise the losing side. Every
    // other combination is the winning side, which still not moving is worth
    // seeing but is not explained by price.
    const losing = (row.isSell && row.priceComparison === 'above') || (!row.isSell && row.priceComparison === 'below');
    const bookSide = row.isSell ? 'ask' : 'bid';
    const label = `${row.priceComparison} best ${bookSide}`;
    return { text: label, color: losing ? '#f87171' : '#4ade80' };
}

/**
 * Whether our tab still sits in the marketplace's own strip (the one holding Market Listings).
 *
 * The tab watcher's whole pass is then a no-op whatever it finds: a visible strip is this one and already
 * holds the tab, and a hidden one leaves the tab where it is. Answering that from the tab's own parent skips
 * `visibleTabsContainer()`, whose `offsetParent` and `getBoundingClientRect` reads force a layout of the page
 * on every batch that touches any tab strip.
 * @param {HTMLElement|null} tab - Our tab
 * @returns {boolean}
 */
function tabStillPlaced(tab) {
    const strip = tab?.isConnected ? tab.parentElement : null;
    if (!strip) return false;
    return Array.from(strip.children).some((btn) => btn !== tab && btn.textContent.includes('Market Listings'));
}

class StaleCapitalView {
    constructor() {
        this.isInitialized = false;
        this.modal = null;
        this.marketplaceTab = null;
        this.tabCleanupObserver = null;
        this.itemNameCache = new Map();
    }

    /**
     * Initialize the feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_staleCapital')) {
            return;
        }

        this.isInitialized = true;
        this.addMarketplaceTab();

        registerCommand({
            name: 'Stale Capital',
            hint: "What of yours isn't moving — open listings and orders ranked by coins tied up",
            run: () => this.openModal(),
        });
    }

    /**
     * Add a "Stale" tab to the marketplace tab strip, following the same
     * clone-a-real-tab convention as the Ledger tab, sitting right after it.
     */
    addMarketplaceTab() {
        const ensureTabExists = () => {
            const tabsContainer = visibleTabsContainer();
            if (!tabsContainer) return;

            const hasMarketListingsTab = Array.from(tabsContainer.children).some((btn) =>
                btn.textContent.includes('Market Listings')
            );
            if (!hasMarketListingsTab) return;

            if (tabsContainer.querySelector('[data-mwi-stale-capital-tab="true"]')) {
                return;
            }

            const referenceTab = Array.from(tabsContainer.children).find((btn) =>
                btn.textContent.includes('My Listings')
            );
            if (!referenceTab) return;

            const tab = referenceTab.cloneNode(true);
            tab.setAttribute('data-mwi-stale-capital-tab', 'true');

            const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
            if (badgeSpan) {
                badgeSpan.innerHTML = `
                    <div style="text-align: center;">
                        <div>Stale</div>
                    </div>
                `;
            }

            tab.classList.remove('Mui-selected');
            tab.setAttribute('aria-selected', 'false');
            tab.setAttribute('tabindex', '-1');

            tab.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.openModal();
            });

            // Preferred-order slot: Market History, Ledger, Stale, Bulk Sell,
            // then anything else in arrival order — see marketplace-tabs.js
            insertTabInOrder(tabsContainer, tab, 'stale');

            this.marketplaceTab = tab;
        };

        if (!this.tabCleanupObserver) {
            this.tabCleanupObserver = createMutationWatcher(
                document.body,
                (mutations) => {
                    // Only a batch that touches a tab strip or the marketplace can change what this watcher reacts to
                    if (!mutationsTouchSelector(mutations, MARKET_TAB_WATCH_SEL)) return;
                    if (tabStillPlaced(this.marketplaceTab)) return;
                    const tabsContainer = visibleTabsContainer();
                    if (!tabsContainer) {
                        if (this.marketplaceTab && !document.body.contains(this.marketplaceTab)) {
                            this.marketplaceTab = null;
                        }
                        return;
                    }

                    const hasMarketListingsTab = Array.from(tabsContainer.children).some((btn) =>
                        btn.textContent.includes('Market Listings')
                    );
                    if (!hasMarketListingsTab) {
                        if (this.marketplaceTab && document.body.contains(this.marketplaceTab)) {
                            this.marketplaceTab.remove();
                            this.marketplaceTab = null;
                        }
                        return;
                    }

                    ensureTabExists();
                },
                { childList: true, subtree: true }
            );
        }

        ensureTabExists();
    }

    /**
     * Item display name from HRID, cached
     * @param {string} itemHrid - Item HRID
     * @returns {string} Item name
     */
    getItemName(itemHrid) {
        if (this.itemNameCache.has(itemHrid)) {
            return this.itemNameCache.get(itemHrid);
        }
        const itemDetails = dataManager.getItemDetails(itemHrid);
        const name = itemDetails?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
        this.itemNameCache.set(itemHrid, name);
        return name;
    }

    /**
     * Current best ask (isSell) / bid (!isSell) for an item + enhancement level,
     * from the freshest of two sources — the Mooket price store (fed live by
     * order books you've opened and the periodic snapshot) and the marketplace
     * API cache (the hourly `marketplace.json` snapshot, patched by order-book
     * views). Neither is a network call: both are synchronous reads of whatever
     * is already cached.
     * @param {string} itemHrid
     * @param {number} enhancementLevel
     * @param {boolean} isSell
     * @returns {number|null} Best price, or null when it could not be read
     */
    getBestPrice(itemHrid, enhancementLevel, isSell) {
        const stored = marketPriceStore.get(itemHrid, enhancementLevel);
        const fromStore = isSell ? stored?.ask : stored?.bid;
        if (typeof fromStore === 'number' && fromStore > 0) return fromStore;

        const snapshot = marketAPI.getPrice(itemHrid, enhancementLevel, { quote: true });
        const fromSnapshot = isSell ? snapshot?.ask : snapshot?.bid;
        return typeof fromSnapshot === 'number' && fromSnapshot > 0 ? fromSnapshot : null;
    }

    /**
     * Open the modal with fresh figures for whoever is the current character.
     *
     * Recomputed on every open rather than cached: the listings and the book
     * both move while the modal is closed, and a character switch that
     * happened in between must never be answered with the departed
     * character's rows.
     */
    openModal() {
        this.result = buildStaleCapital(dataManager.getMarketListings(), (itemHrid, level, isSell) =>
            this.getBestPrice(itemHrid, level, isSell)
        );

        if (!this.modal) {
            this.createModal();
        }

        this.modal.style.display = 'flex';
        this.renderContent();
        // A dialog reopened folded would show the last open's line until the next tick
        this.minimizeCtl?.refreshSummary();
    }

    /**
     * Close the modal
     */
    closeModal() {
        if (this.modal) {
            this.modal.style.display = 'none';
        }
    }

    /**
     * Create the modal shell (same chrome as the Ledger modal)
     */
    createModal() {
        this.modal = document.createElement('div');
        this.modal.className = 'mwi-stale-capital-modal';
        this.modal.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.8);
            display: none;
            justify-content: center;
            align-items: center;
            z-index: ${config.Z_MODAL};
        `;

        const content = document.createElement('div');
        content.className = 'mwi-stale-capital-content';
        content.style.cssText = `
            background: ${GAME_COLORS.background};
            border: 1px solid ${GAME_COLORS.frame};
            border-radius: var(--radius-sm, 0.25rem);
            padding: 20px;
            max-width: ${CONTENT_MAX_WIDTH};
            max-height: 90%;
            min-width: ${CONTENT_MIN_WIDTH};
            overflow: auto;
            color: ${GAME_COLORS.text};
            box-shadow: ${GAME_COLORS.frameGlow};
        `;

        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 15px;
            padding-bottom: 12px;
            border-bottom: 1px solid ${GAME_COLORS.border};
        `;

        const title = document.createElement('h2');
        title.textContent = 'Stale Capital';
        title.title = "What of yours isn't moving, ranked by coins tied up.";
        title.style.cssText = `
            margin: 0;
            color: ${GAME_COLORS.text};
        `;

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✕';
        closeBtn.style.cssText = `
            background: none;
            border: none;
            color: ${GAME_COLORS.text};
            font-size: 24px;
            cursor: pointer;
            padding: 0;
            width: 30px;
            height: 30px;
        `;
        closeBtn.addEventListener('click', () => this.closeModal());

        // Minimize is inserted before the close button; with both in one
        // right-hand group they sit together instead of space-between flinging
        // the minimize button into the middle of the header
        const headerRight = document.createElement('div');
        headerRight.style.cssText = `
            display: flex;
            gap: 10px;
            align-items: center;
        `;
        headerRight.appendChild(closeBtn);
        header.appendChild(title);
        header.appendChild(headerRight);

        const totalsContainer = document.createElement('div');
        totalsContainer.className = 'mwi-stale-capital-totals';
        totalsContainer.style.cssText = `
            margin-bottom: 15px;
            font-size: 13px;
            color: ${GAME_COLORS.textDim};
            line-height: 1.6;
        `;

        const sellContainer = document.createElement('div');
        sellContainer.className = 'mwi-stale-capital-sell';
        // Each side's seven-column table is wider than a phone-width dialog; it
        // scrolls sideways on its own rather than dragging the header with it.
        sellContainer.style.cssText = 'margin-bottom: 20px; overflow-x: auto;';

        const buyContainer = document.createElement('div');
        buyContainer.className = 'mwi-stale-capital-buy';
        buyContainer.style.cssText = 'overflow-x: auto;';

        content.appendChild(header);
        content.appendChild(totalsContainer);
        content.appendChild(sellContainer);
        content.appendChild(buyContainer);
        this.modal.appendChild(content);
        markToolashaSurface(this.modal, 'modal');
        document.body.appendChild(this.modal);

        this.minimizeCtl = attachMinimize({
            panel: content,
            header,
            body: [totalsContainer, sellContainer, buyContainer],
            panelKey: PANEL_KEY,
            beforeEl: closeBtn,
            accent: '#e8ecf5',
            summary: () => this.minimizedSummary(),
            // A folded card leaves the game usable behind it
            onToggle: (collapsed) => foldModalBackdrop(this.modal, content, collapsed),
        });
        header.firstElementChild?.after(header.querySelector('.toolasha-minimize-summary'));

        this.modal.addEventListener('click', (e) => {
            if (e.target === this.modal) {
                this.closeModal();
            }
        });
    }

    /**
     * The folded header's line, from the result the modal last drew.
     * @returns {string|null}
     */
    minimizedSummary() {
        if (!this.result) return null;
        const { sellTotal, buyTotal, sellRows, buyRows } = this.result;
        return `${formatKMB(sellTotal)} in ${sellRows.length} sell \u00b7 ${formatKMB(buyTotal)} in ${buyRows.length} buy`;
    }

    /**
     * Render the totals line and both side tables from `this.result`.
     */
    renderContent() {
        this.renderTotals();
        this.renderSide('sell', 'Sell listings not filling', this.result.sellRows, this.result.sellTotal);
        this.renderSide('buy', 'Buy orders sitting unfilled', this.result.buyRows, this.result.buyTotal);
    }

    /**
     * The one-line coins-tied-up total for each side, at the top of the modal.
     */
    renderTotals() {
        const container = this.modal.querySelector('.mwi-stale-capital-totals');
        while (container.firstChild) container.removeChild(container.firstChild);

        const { sellTotal, buyTotal, sellRows, buyRows } = this.result;

        const line = document.createElement('div');
        const sellPart = `<span style="color: #ffd700;">${formatKMB(sellTotal)}</span> tied up in ${sellRows.length} sell listing${sellRows.length === 1 ? '' : 's'}`;
        const buyPart = `<span style="color: #ffd700;">${formatKMB(buyTotal)}</span> tied up in ${buyRows.length} buy order${buyRows.length === 1 ? '' : 's'}`;
        line.innerHTML = `${sellPart} &nbsp;·&nbsp; ${buyPart}`;
        container.appendChild(line);
    }

    /**
     * One side's section: a heading, an empty note, or a table.
     * @param {'sell'|'buy'} side
     * @param {string} heading - Section heading text
     * @param {Array<Object>} rows - Ranked rows for this side
     * @param {number} total - This side's coins-tied-up total
     */
    renderSide(side, heading, rows, total) {
        const container = this.modal.querySelector(`.mwi-stale-capital-${side}`);
        while (container.firstChild) container.removeChild(container.firstChild);

        const headingEl = document.createElement('div');
        headingEl.textContent = heading;
        headingEl.style.cssText = `font-size: 14px; color: ${GAME_COLORS.text}; margin-bottom: 8px; font-weight: 500;`;
        container.appendChild(headingEl);

        if (rows.length === 0) {
            const empty = document.createElement('div');
            empty.textContent = side === 'sell' ? 'No open sell listings.' : 'No open buy orders.';
            empty.style.cssText = 'padding: 10px; color: #888; font-size: 12px;';
            container.appendChild(empty);
            return;
        }

        const table = document.createElement('table');
        table.style.cssText = `width: 100%; border-collapse: collapse; color: ${GAME_COLORS.text};`;

        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');
        headerRow.style.cssText = 'background: transparent;';
        const headers = [
            { label: 'Item' },
            { label: 'Enh' },
            { label: 'Qty left' },
            { label: 'Price' },
            { label: 'Coins tied up' },
            { label: 'Age' },
            { label: 'Vs. book', title: PRICE_TOOLTIP },
        ];
        for (const header of headers) {
            const th = document.createElement('th');
            th.textContent = header.label;
            if (header.title) th.title = header.title;
            th.style.cssText = `padding: 6px 10px; text-align: left; border-bottom: 2px solid ${GAME_COLORS.border}; user-select: none;`;
            headerRow.appendChild(th);
        }
        thead.appendChild(headerRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        rows.forEach((row, index) => {
            const tr = document.createElement('tr');
            tr.style.cssText = `border-bottom: 1px solid ${GAME_COLORS.border}; background: ${index % 2 === 0 ? 'rgba(255, 255, 255, 0.04)' : 'transparent'};`;

            const itemCell = document.createElement('td');
            itemCell.appendChild(itemLabel(row.itemHrid, this.getItemName(row.itemHrid)));
            itemCell.style.cssText = 'padding: 4px 10px; cursor: pointer;';
            itemCell.title = 'Open this item in the marketplace at its enhancement level.';
            itemCell.addEventListener('mouseenter', () => (itemCell.style.textDecoration = 'underline'));
            itemCell.addEventListener('mouseleave', () => (itemCell.style.textDecoration = ''));
            itemCell.addEventListener('click', () => {
                navigateToMarketplace(row.itemHrid, row.enhancementLevel || 0);
                this.closeModal();
            });
            tr.appendChild(itemCell);

            const enhCell = document.createElement('td');
            enhCell.textContent = row.enhancementLevel > 0 ? `+${row.enhancementLevel}` : '-';
            enhCell.style.padding = '4px 10px';
            tr.appendChild(enhCell);

            const qtyCell = document.createElement('td');
            qtyCell.textContent = String(row.quantity);
            qtyCell.style.padding = '4px 10px';
            tr.appendChild(qtyCell);

            const priceCell = document.createElement('td');
            priceCell.textContent = formatKMB(row.price);
            priceCell.style.padding = '4px 10px';
            tr.appendChild(priceCell);

            const tiedUpCell = document.createElement('td');
            tiedUpCell.textContent = formatKMB(row.coinsTiedUp);
            tiedUpCell.style.cssText = 'padding: 4px 10px; font-weight: 500; color: #ffd700;';
            tr.appendChild(tiedUpCell);

            const ageCell = document.createElement('td');
            ageCell.textContent = row.ageMs !== null ? formatRelativeTime(row.ageMs) : 'unknown';
            ageCell.style.cssText = `padding: 4px 10px; color: ${GAME_COLORS.textDim};`;
            if (row.ageMs !== null) {
                ageCell.title = `Created ${formatDateTime(new Date(serverNow() - row.ageMs))}`;
            }
            tr.appendChild(ageCell);

            const bookCell = document.createElement('td');
            const badge = priceComparisonBadge(row);
            bookCell.textContent = badge.text;
            bookCell.title = PRICE_TOOLTIP;
            bookCell.style.cssText = `padding: 4px 10px; color: ${badge.color};`;
            tr.appendChild(bookCell);

            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        container.appendChild(table);

        const totalLine = document.createElement('div');
        totalLine.textContent = `Total tied up: ${formatKMB(total)}`;
        totalLine.style.cssText = 'padding: 6px 10px; font-size: 12px; color: #9ca3af;';
        container.appendChild(totalLine);
    }

    /**
     * Disable the feature and remove its DOM
     */
    disable() {
        try {
            unregisterCommand('Stale Capital');
            if (this.tabCleanupObserver) {
                this.tabCleanupObserver();
                this.tabCleanupObserver = null;
            }
            if (this.marketplaceTab) {
                this.marketplaceTab.remove();
                this.marketplaceTab = null;
            }
            this.minimizeCtl?.destroy();
            this.minimizeCtl = null;
            if (this.modal) {
                this.modal.remove();
                this.modal = null;
            }
            this.isInitialized = false;
        } catch (error) {
            console.error('[Stale Capital View] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const staleCapitalView = new StaleCapitalView();

config.onSettingChange('market_staleCapital', (value) => {
    if (value) {
        staleCapitalView.initialize();
    } else {
        staleCapitalView.disable();
    }
});

export default staleCapitalView;
