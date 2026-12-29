/**
 * Coinify History Viewer
 * Draws the coinify pane of the Alchemy History window: controls, filter badges,
 * sessions table, totals and pagination. The window itself — its tab, overlay,
 * title, close button and type switcher — is `alchemy-history-viewer.js`.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { filterAlchemyHistorySessions, sortAlchemyHistorySessions } from './alchemy-history-filters.js';
import { coinifyHistoryTracker } from './coinify-history-tracker.js';
import { formatKMB, formatDateTime } from '../../utils/formatters.js';
import { formatInputCostLine } from '../../utils/refined-item-cost.js';
import { priceInputNow, priceCatalystNow, currentPricingMode } from './alchemy-session-cost.js';
import {
    resolveInputCost,
    resolveCatalystCost,
    resolveBulk,
    TODAYS_PRICE_MARK,
    todaysPriceNote,
    joinTitles,
} from './alchemy-cost-record.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { downloadFile } from '../../utils/csv-export.js';
import {
    buildAlchemyBackupEnvelope,
    parseAlchemyBackupJson,
    validateAlchemyBackupEnvelope,
    validateAlchemySessions,
    planAlchemyImportMerge,
} from './alchemy-session-import.js';
import {
    BREAK_EVEN_BOUND_LEGEND,
    HISTORY_TYPE_SCALE,
    breakEvenBound,
    createItemCell,
    createTotalsCell,
    createTotalsSort,
    totalsFigure,
    groupSessionsByInputItem,
    renderTotalsSection,
    totalsRowStyle,
} from './history-totals-table.js';
import { renderCatalystColumnHeader, renderCatalystCountCell } from './alchemy-catalyst-columns.js';
import { computeExpectedSuccesses, formatExpectedSuccesses } from './alchemy-expected-successes.js';
import {
    appendPreFixMarker,
    createPreFixToggle,
    forgetIncludePreFix,
    knownIncludePreFix,
    loadIncludePreFix,
    preFixDataNote,
    preFixLegend,
    saveIncludePreFix,
    totalsSessions,
} from './alchemy-pre-fix-sessions.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import {
    attachPromise,
    createPromiseViewState,
    dropMatchedSales,
    renderPromiseTotals,
} from './alchemy-promise-view.js';
import { alchemyHistoryViewer } from './alchemy-history-viewer.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import {
    PROFIT_PER_HOUR_HEADER_TITLE,
    PROFIT_PER_HOUR_LEGEND,
    createProfitPerHourCell,
    CSV_TIME_HEADERS,
    csvProfitPerHour,
    csvSessionTimes,
    hoursByInput,
    sumHours,
    totalsProfitPerHour,
    appendSessionSpan,
} from './alchemy-session-hours.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';

const COINIFY_ACTION_HRID = '/actions/alchemy/coinify';

const CATALYST_OF_COINIFICATION_HRID = '/items/catalyst_of_coinification';
const PRIME_CATALYST_HRID = '/items/prime_catalyst';

/**
 * Columns of the coinify "Totals by Input Item" table.
 *
 * The narrowest of the three. Coinify has no drop table, so there is no
 * jackpot and no inputs-per-jackpot figure; and it is charged no alchemy coin
 * fee at all (see `computeSessionProfit`), so a Coin Cost column here would be
 * a column of permanent zeros.
 *
 * @type {Array<{label: string, title?: string}>}
 */
const COINIFY_TOTALS_COLUMNS = [
    { label: 'Input Item' },
    { label: 'Sessions' },
    { label: 'Attempts' },
    {
        label: 'Consumed',
        title: 'Items destroyed: attempts × the bulk size that was actually billed. A failed attempt consumes the input too.',
    },
    { label: 'Successes' },
    { label: 'Coins Earned', title: 'Coins paid out by the game. No marketplace cut applies — the output is coins.' },
    { label: 'Input Cost' },
    {
        label: 'Catalyst Cost',
        title: 'Catalysts recorded as consumed, at current buy price. A catalyst the market cannot price is excluded and marked †, never counted as free.',
    },
    {
        label: 'Net',
        title: 'Output value minus the inputs, catalysts and coins. Teas are not recorded, so their cost is left out.',
    },
    {
        label: 'Break-even Input',
        title:
            'Input value at which the coins earned exactly cover catalyst cost for what was consumed. ' +
            'Below this, coinifying paid; above it, the item was worth more than the game paid for it.',
    },
    { label: 'Profit/h', title: PROFIT_PER_HOUR_HEADER_TITLE },
];

/** Footnote markers under the coinify totals table. @type {Array<string>} */
const COINIFY_TOTALS_LEGEND = [
    '* input unpriced — total is incomplete',
    "≈ priced at today's market on some sessions — no price was saved when they ran, so it moves with the market",
    '† catalyst on some sessions could not be priced — excluded, not zero',
    '‡ catalyst not recorded on some sessions (predates tracking) — excluded, not zero',
    BREAK_EVEN_BOUND_LEGEND,
    PROFIT_PER_HOUR_LEGEND,
];

/**
 * Derive a coinify group's ratios once every session has been folded in.
 *
 * @param {Object} group
 * @returns {Object} The group, plus `net`, `successRate` and `breakEvenInputValue`
 */
function finalizeCoinifyGroup(group) {
    const net = group.revenue - group.inputCost - group.catalystCost;
    const successRate = group.attempts > 0 ? group.successes / group.attempts : null;
    // The input value at which the coins earned exactly cover catalyst cost for
    // what was consumed. Coinify's whole question is "is this item worth more
    // than the game pays for it", and this is that number, measured rather than
    // forecast.
    const breakEvenInputValue = group.netConsumed > 0 ? (group.revenue - group.catalystCost) / group.netConsumed : null;
    return { ...group, net, successRate, breakEvenInputValue };
}

/**
 * Format a group's catalyst-cost cell text + tooltip.
 *
 * A catalyst that could not be priced, or was never recorded, is excluded from
 * the sum and marked — it is not counted as free.
 *
 * @param {{catalystCost: number, catalystUnpricedSessions: number, catalystUnrecordedSessions: number}} group
 * @returns {[string, string|undefined]}
 */
function formatCoinifyCatalystTotal(group) {
    let text = formatKMB(group.catalystCost, 1);
    const notes = [];
    if (group.catalystTodaysPriceSessions > 0) {
        text += TODAYS_PRICE_MARK;
        notes.push(todaysPriceNote(group.catalystTodaysPriceSessions).replace('their input', 'their catalysts'));
    }
    if (group.catalystUnpricedSessions > 0) {
        text += '†';
        notes.push(
            `${group.catalystUnpricedSessions} session(s) used a catalyst the market could not price — ` +
                'excluded from this total, not counted as zero.'
        );
    }
    if (group.catalystUnrecordedSessions > 0) {
        text += '‡';
        notes.push(
            `${group.catalystUnrecordedSessions} session(s) predate catalyst tracking — their catalyst use is ` +
                'unknown, not zero.'
        );
    }
    return [text, notes.length > 0 ? notes.join(' ') : undefined];
}

class CoinifyHistoryViewer {
    constructor() {
        this.isInitialized = false;
        this.modal = null;
        this.sessions = [];
        this.filteredSessions = [];
        /** Bumped by every open and by disable(), so a read overtaken by either draws nothing */
        this.loadGeneration = 0;
        /** How the totals table is sorted; kept while the window is open, never saved */
        this.totalsSort = createTotalsSort();
        this.currentPage = 1;
        this.rowsPerPage = 50;
        this.showAll = false;
        this.sortColumn = 'startTime';
        this.sortDirection = 'desc';

        // Column filters
        this.filters = {
            dateFrom: null,
            dateTo: null,
            selectedInputItems: [], // Array of itemHrids
        };

        this.activeFilterPopup = null;
        this.activeFilterButton = null;
        this.popupCloseHandler = null;

        // Computed profit per session id — kept out of the session objects so
        // it is never persisted back to storage
        this.profitCache = new Map();
        /** Which sessions have their "Promised vs. got" block open, and the sales matched for them */
        this.promiseView = createPromiseViewState();

        // Whether the totals table sums sessions recorded before the 2026-09-23
        // tracker fix; remembered per window, read on open
        this.includePreFix = true;

        // Caches
        this.itemNameCache = new Map();
        this.itemsSpriteUrl = null;
        this.cachedDateRange = null;

        this.timerRegistry = createTimerRegistry();
    }

    /**
     * Initialize the viewer
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('alchemy_coinifyHistory')) {
            return;
        }

        this.isInitialized = true;
        alchemyHistoryViewer.register('coinify', this);
    }

    /**
     * Disable the viewer
     */
    disable() {
        this.loadGeneration++;
        forgetIncludePreFix('coinify');
        this.sessions = [];
        this.filteredSessions = [];
        this.totalsSort = createTotalsSort();
        // The filter popup and its document click listener live outside the modal
        this.closeActiveFilterPopup();
        if (this.modal) {
            this.modal.remove();
            this.modal = null;
        }
        // The last type out takes the window's tab and overlay with it
        alchemyHistoryViewer.unregister('coinify', this);
        if (this.importInput) {
            this.importInput.remove();
            this.importInput = null;
        }
        this.timerRegistry.clearAll();
        this.promiseView = createPromiseViewState();
        this.isInitialized = false;
    }

    // ─── Pane ────────────────────────────────────────────────────────────────

    /**
     * Read this history and its toggle into memory ahead of an open.
     * @returns {Promise<void>}
     */
    async preload() {
        await Promise.all([coinifyHistoryTracker.loadSessions(), loadIncludePreFix('coinify')]);
    }

    /**
     * Load sessions and draw this type's pane. Called by the Alchemy History window,
     * which decides when the pane is visible.
     * @returns {Promise<false|undefined>} False when the history could not be read and nothing was drawn
     */
    async openModal() {
        const generation = ++this.loadGeneration;
        // Copies: the tracker keeps writing to its running session, and a row redrawn after that would show
        // the new attempts beside the profit worked out for the old ones
        const [sessions, includePreFix] = await Promise.all([
            alchemyHistoryViewer.readSessions(coinifyHistoryTracker),
            knownIncludePreFix('coinify') ?? loadIncludePreFix('coinify'),
        ]);
        // Torn down (character switch, feature off) or opened again while loading: drawing now would
        // leave a modal of the departed character's history no teardown will remove
        if (!this.isInitialized || generation !== this.loadGeneration) return;
        if (!sessions) return false;
        this.sessions = sessions;
        this.includePreFix = includePreFix;
        this.promiseView = createPromiseViewState();
        this.profitCache.clear();
        this.cachedDateRange = null;
        this.applyFilters();

        if (!this.modal) {
            this.createModal();
        }

        this.renderTable();
    }

    /**
     * Close the Alchemy History window this pane sits in
     */
    closeModal() {
        alchemyHistoryViewer.closeModal();
        this.closeActiveFilterPopup();
    }

    /**
     * Create this type's pane — controls, badges, table, totals and pagination —
     * and mount it in the Alchemy History window. `this.modal` is the pane.
     */
    createModal() {
        this.modal = document.createElement('div');
        this.modal.className = 'mwi-coinify-history-pane';

        // Controls
        const controls = document.createElement('div');
        controls.className = 'mwi-coinify-history-controls';
        controls.style.cssText = `
            display: flex;
            gap: 10px;
            margin-bottom: 8px;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
        `;

        // Active filter badges row
        const badges = document.createElement('div');
        badges.className = 'mwi-coinify-history-badges';
        badges.style.cssText = `
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
            align-items: center;
            min-height: 28px;
            margin-bottom: 10px;
        `;

        // Table container
        const tableContainer = document.createElement('div');
        tableContainer.className = 'mwi-coinify-history-table-container';
        tableContainer.style.cssText = 'overflow-x: auto;';

        // Totals-by-input-item container
        const totalsContainer = document.createElement('div');
        totalsContainer.className = 'mwi-coinify-history-totals-container';
        totalsContainer.style.cssText = 'overflow-x: auto;';

        // Pagination
        const pagination = document.createElement('div');
        pagination.className = 'mwi-coinify-history-pagination';
        pagination.style.cssText = `
            margin-top: 15px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        `;

        this.modal.appendChild(controls);
        this.modal.appendChild(badges);
        this.modal.appendChild(tableContainer);
        this.modal.appendChild(totalsContainer);
        this.modal.appendChild(pagination);
        alchemyHistoryViewer.mountPane('coinify', this.modal);
    }

    // ─── Filtering ───────────────────────────────────────────────────────────

    /**
     * Apply all active filters to this.sessions → this.filteredSessions
     */
    applyFilters() {
        this.cachedDateRange = null;
        this.timing = new Map();

        const filtered = filterAlchemyHistorySessions(this.sessions, this.filters);

        for (const session of this.sessions) {
            if (!this.profitCache.has(session.id)) {
                this.profitCache.set(session.id, this.computeSessionProfit(session));
            }
        }

        this.filteredSessions = sortAlchemyHistorySessions(filtered, {
            sortColumn: this.sortColumn,
            sortDirection: this.sortDirection,
            getItemName: (hrid) => this.getItemName(hrid),
            profitCache: this.profitCache,
        });
        this.currentPage = 1;
    }

    /**
     * Action timing for Profit/h per input item (its level sets the efficiency), read once per filter pass and
     * render rather than per row.
     * @param {string} inputItemHrid
     * @returns {{actionTime: number, efficiency: number}|null}
     */
    getTiming(inputItemHrid) {
        if (!this.timing) this.timing = new Map();
        if (!this.timing.has(inputItemHrid)) {
            this.timing.set(
                inputItemHrid,
                alchemyProfitCalculator.getAlchemyActionTiming(COINIFY_ACTION_HRID, inputItemHrid)
            );
        }
        return this.timing.get(inputItemHrid);
    }

    /**
     * Check if a column has an active filter
     * @param {string} col
     * @returns {boolean}
     */
    hasActiveFilter(col) {
        switch (col) {
            case 'startTime':
                return !!(this.filters.dateFrom || this.filters.dateTo);
            case 'inputItemHrid':
                return this.filters.selectedInputItems.length > 0;
            default:
                return false;
        }
    }

    /**
     * Returns true if any filter is active
     */
    hasAnyFilter() {
        return this.hasActiveFilter('startTime') || this.hasActiveFilter('inputItemHrid');
    }

    /**
     * Clear all filters
     */
    clearAllFilters() {
        this.filters.dateFrom = null;
        this.filters.dateTo = null;
        this.filters.selectedInputItems = [];
        this.applyFilters();
        this.renderTable();
    }

    /**
     * Compute session profit: coins earned minus consumed inputs (at current
     * buy price for the session's enhancement level — historical input prices
     * were not recorded), catalysts consumed, and the alchemy coin fee.
     * @param {Object} session
     *
     * An input the market cannot price falls back to its refinement craft cost
     * when it is a refined (★) item, and is reported as unpriced when even that
     * fails — an unknown cost is not a zero one.
     *
     * @returns {{profit: number, revenue: number, inputCost: number, catalystCost: number, netConsumed: number,
     *   inputBasis: string|null, inputUnpriced: boolean}}
     */
    computeSessionProfit(session) {
        const itemDetails = dataManager.getItemDetails(session.inputItemHrid);
        const bulkMultiplier = resolveBulk(session, itemDetails);
        const attempts = session.totalAttempts || 0;

        const revenue = session.totalCoinsEarned || 0;

        const netConsumed = attempts * bulkMultiplier;
        // What this session's input cost: the price saved with each message where there is one, today's
        // market for whatever was not saved (a session from before costs were kept, or its unsaved part).
        // Honours profitCalc_pricingMode and the refined-cape rule through the one shared pricing path.
        const enhancementLevel = session.enhancementLevel || 0;
        const inputResolved = resolveInputCost(session, netConsumed, () =>
            priceInputNow(session.inputItemHrid, enhancementLevel)
        );
        const inputCost = inputResolved.cost;
        const inputBasis = inputResolved.basis;
        const inputUnpriced = inputResolved.unpriced;

        // A catalyst the market cannot price used to be silently costed at zero, which
        // reads as "this catalyst was free" rather than "we do not know what it cost".
        // The cost still excludes it — there is no number to add — but the session now
        // says so, and the totals table marks the row †.
        const catalystUse = [
            { hrid: CATALYST_OF_COINIFICATION_HRID, count: session.catalystOfCoinificationUsed || 0 },
            { hrid: PRIME_CATALYST_HRID, count: session.primeCatalystUsed || 0 },
        ].filter((entry) => entry.count > 0);
        let catalystCost = 0;
        let catalystUnpriced = false;
        let catalystAtTodaysPrice = false;
        const catalystHrids = [];
        for (const entry of catalystUse) {
            // Saved with each message where there is a record; today's market for whatever is not covered
            const resolved = resolveCatalystCost(session, entry.hrid, entry.count, priceCatalystNow);
            catalystHrids.push(entry.hrid);
            catalystCost += resolved.cost;
            if (resolved.unpriced) catalystUnpriced = true;
            if (resolved.pricedToday) catalystAtTodaysPrice = true;
        }
        // Sessions saved before catalyst counts were persisted carry neither field.
        // That is "unknown", not "none", and the totals table marks it ‡.
        const catalystUnrecorded =
            session.catalystOfCoinificationUsed === undefined && session.primeCatalystUsed === undefined;

        // Coinify has no coin fee at all — the item is the input and coins are the output
        // (see utils/alchemy-fees.js). The line outlived the fee, so every tooltip carried a
        // permanent "Alchemy coins: -0" for a charge that does not exist.
        return {
            profit: revenue - inputCost - catalystCost,
            revenue,
            inputCost,
            catalystCost,
            catalystUnpriced,
            catalystAtTodaysPrice,
            catalystUnrecorded,
            catalystHrids,
            netConsumed,
            inputBasis,
            inputUnpriced,
            inputSavedUnits: inputResolved.savedUnits,
            inputTodayUnits: inputResolved.todayUnits,
            inputAtTodaysPrice: inputResolved.pricedToday,
            inputSavedMode: inputResolved.mode,
            inputTodayMode: inputResolved.mode ? currentPricingMode() : null,
        };
    }

    // ─── Rendering ───────────────────────────────────────────────────────────

    /**
     * Full render: controls + badges + table + pagination
     */
    renderTable() {
        this.timing = new Map();
        this.renderControls();
        this.renderBadges();

        const tableContainer = this.modal.querySelector('.mwi-coinify-history-table-container');
        while (tableContainer.firstChild) tableContainer.removeChild(tableContainer.firstChild);

        const table = document.createElement('table');
        table.style.cssText = `width: 100%; min-width: max-content; border-collapse: collapse; color: #fff; white-space: nowrap; font-size: ${HISTORY_TYPE_SCALE.body};`;

        // Header
        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');
        headerRow.style.background = '#1a1a1a';

        const columns = [
            { key: 'startTime', label: 'Session Start', filterable: true },
            { key: 'inputItemHrid', label: 'Input Item', filterable: true },
            { key: 'enhancementLevel', label: 'Enh. Level', filterable: false },
            { key: 'totalAttempts', label: 'Attempts', filterable: false },
            { key: 'totalSuccesses', label: 'Successes', filterable: false },
            { key: '_successRate', label: 'Success Rate', filterable: false },
            { key: '_expected', label: 'Expected', filterable: false },
            { key: 'totalCoinsEarned', label: 'Coins Earned', filterable: false },
            { key: '_catalystOfCoinification', label: 'Catalyst of Coinification', filterable: false },
            { key: '_primeCatalyst', label: 'Prime Catalyst', filterable: false },
            { key: '_profit', label: 'Profit', filterable: false },
            { key: '_profitPerHour', label: 'Profit/h', filterable: false, title: PROFIT_PER_HOUR_HEADER_TITLE },
            { key: '_delete', label: '', filterable: false },
        ];

        columns.forEach((col) => {
            const th = document.createElement('th');
            th.style.cssText = `
                padding: 10px;
                text-align: left;
                border-bottom: 2px solid #555;
                user-select: none;
                white-space: nowrap;
            `;

            const headerContent = document.createElement('div');
            headerContent.style.cssText = 'display: flex; align-items: center; gap: 8px;';

            const labelSpan = document.createElement('span');
            labelSpan.style.cursor = 'pointer';

            // Columns starting with _ are computed, not directly sortable by field
            const isSortable = !col.key.startsWith('_');
            const isCatalystCol = col.key === '_catalystOfCoinification' || col.key === '_primeCatalyst';

            if (isSortable) {
                if (this.sortColumn === col.key) {
                    labelSpan.textContent = col.label + (this.sortDirection === 'asc' ? ' ▲' : ' ▼');
                } else {
                    labelSpan.textContent = col.label;
                }
                labelSpan.addEventListener('click', () => {
                    if (this.sortColumn === col.key) {
                        this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
                    } else {
                        this.sortColumn = col.key;
                        this.sortDirection = 'desc';
                    }
                    this.applyFilters();
                    this.renderTable();
                });
            } else if (isCatalystCol) {
                const hrid =
                    col.key === '_catalystOfCoinification' ? CATALYST_OF_COINIFICATION_HRID : PRIME_CATALYST_HRID;
                renderCatalystColumnHeader(th, labelSpan, col.label, hrid, (el, h, size) =>
                    this.appendItemIcon(el, h, size)
                );
            } else {
                labelSpan.textContent = col.label;
                labelSpan.style.cursor = 'default';
            }

            if (isCatalystCol) headerContent.style.justifyContent = 'center';
            headerContent.appendChild(labelSpan);

            if (col.filterable) {
                const filterBtn = document.createElement('button');
                filterBtn.textContent = '⋮';
                filterBtn.style.cssText = `
                    background: none; border: none;
                    color: ${this.hasActiveFilter(col.key) ? '#4a90e2' : '#aaa'};
                    cursor: pointer; font-size: ${HISTORY_TYPE_SCALE.glyph};
                    padding: 2px 4px; font-weight: bold;
                `;
                filterBtn.dataset.filterColumn = col.key;
                filterBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.showFilterPopup(col.key, filterBtn);
                });
                headerContent.appendChild(filterBtn);
            }

            th.appendChild(headerContent);
            headerRow.appendChild(th);
        });

        thead.appendChild(headerRow);
        table.appendChild(thead);

        // Body
        const tbody = document.createElement('tbody');
        const paginated = this.getPaginatedSessions();

        if (paginated.length === 0) {
            const row = document.createElement('tr');
            const cell = document.createElement('td');
            cell.colSpan = columns.length;
            cell.textContent =
                this.sessions.length === 0
                    ? 'No coinify history recorded yet.'
                    : 'No sessions match the current filters.';
            cell.style.cssText = 'padding: 20px; text-align: center; color: #888;';
            row.appendChild(cell);
            tbody.appendChild(row);
        } else {
            paginated.forEach((session, index) => {
                const row = document.createElement('tr');
                row.style.cssText = `
                    border-bottom: 1px solid #333;
                    background: ${index % 2 === 0 ? '#2a2a2a' : '#252525'};
                `;

                // Session Start
                const dateCell = document.createElement('td');
                dateCell.textContent = formatDateTime(new Date(session.startTime));
                appendPreFixMarker(dateCell, session, 'coinify');
                dateCell.style.padding = '6px 10px';
                appendSessionSpan(dateCell, session, coinifyHistoryTracker.activeSession);
                row.appendChild(dateCell);

                // Input Item
                const { cell: inputCell, line: inputLine } = createItemCell();
                this.appendItemIcon(inputLine, session.inputItemHrid, 20);
                const inputName = document.createElement('span');
                inputName.textContent = this.getItemName(session.inputItemHrid);
                inputLine.appendChild(inputName);
                row.appendChild(inputCell);

                // Enhancement Level
                const enhCell = document.createElement('td');
                enhCell.textContent = session.enhancementLevel > 0 ? `+${session.enhancementLevel}` : '0';
                enhCell.style.cssText = 'padding: 6px 10px; text-align: center;';
                row.appendChild(enhCell);

                // Attempts
                const attemptsCell = document.createElement('td');
                attemptsCell.textContent = session.totalAttempts;
                attemptsCell.style.padding = '6px 10px';
                row.appendChild(attemptsCell);

                // Successes
                const successCell = document.createElement('td');
                const failures = session.totalAttempts - session.totalSuccesses;
                successCell.textContent = `${session.totalSuccesses} (${failures} failed)`;
                successCell.style.cssText = 'padding: 6px 10px;';
                row.appendChild(successCell);

                // Success Rate
                const rateCell = document.createElement('td');
                const rate =
                    session.totalAttempts > 0
                        ? ((session.totalSuccesses / session.totalAttempts) * 100).toFixed(1)
                        : '—';
                rateCell.textContent = session.totalAttempts > 0 ? `${rate}%` : '—';
                rateCell.style.padding = '6px 10px';
                row.appendChild(rateCell);

                // Expected — attempts × the success rate predicted when the session started
                const expectedCell = document.createElement('td');
                const expected = computeExpectedSuccesses(session);
                expectedCell.textContent = formatExpectedSuccesses(expected);
                expectedCell.style.cssText = 'padding: 6px 10px;';
                if (!expected) {
                    expectedCell.title = 'This session predates the predicted-rate stamp — nothing to compare against.';
                    expectedCell.style.color = '#888';
                }
                row.appendChild(expectedCell);

                // Coins Earned
                const earnedCell = document.createElement('td');
                earnedCell.textContent = formatKMB(session.totalCoinsEarned || 0, 1);
                earnedCell.style.cssText = 'padding: 6px 10px; color: #fbbf24;';
                row.appendChild(earnedCell);

                // Catalyst of Coinification
                const cocCell = document.createElement('td');
                cocCell.style.cssText = 'padding: 6px 10px;';
                // A session predating catalyst tracking has no count at all — its dash
                // means "unknown", not "none", and says so on hover
                const catalystUnrecorded = (this.profitCache.get(session.id) || this.computeSessionProfit(session))
                    .catalystUnrecorded;
                this.renderCatalystCell(
                    cocCell,
                    CATALYST_OF_COINIFICATION_HRID,
                    session.catalystOfCoinificationUsed || 0,
                    catalystUnrecorded
                );
                row.appendChild(cocCell);

                // Prime Catalyst
                const pcCell = document.createElement('td');
                pcCell.style.cssText = 'padding: 6px 10px;';
                this.renderCatalystCell(
                    pcCell,
                    PRIME_CATALYST_HRID,
                    session.primeCatalystUsed || 0,
                    catalystUnrecorded
                );
                row.appendChild(pcCell);

                // Profit
                const profitCell = document.createElement('td');
                const profitDetail = this.profitCache.get(session.id) || this.computeSessionProfit(session);
                // An unpriced input makes the figure incomplete, not zero-cost —
                // the asterisk is what tells the two apart at a glance
                profitCell.textContent =
                    formatKMB(profitDetail.profit, 1) +
                    (profitDetail.inputUnpriced ? '*' : '') +
                    (profitDetail.inputAtTodaysPrice || profitDetail.catalystAtTodaysPrice ? TODAYS_PRICE_MARK : '') +
                    (profitDetail.catalystUnpriced ? '†' : '') +
                    (profitDetail.catalystUnrecorded ? '‡' : '');
                profitCell.style.cssText = `
                    padding: 6px 10px;
                    font-weight: bold;
                    color: ${profitDetail.profit >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS};
                `;
                profitCell.title =
                    `Coins earned: ${formatKMB(profitDetail.revenue, 1)}\n` +
                    `${formatInputCostLine(profitDetail)}\n` +
                    `Catalysts: −${formatKMB(profitDetail.catalystCost, 1)}`;
                row.appendChild(profitCell);

                row.appendChild(
                    createProfitPerHourCell(session, profitDetail, this.getTiming(session.inputItemHrid), {
                        profit: config.COLOR_PROFIT,
                        loss: config.COLOR_LOSS,
                    })
                );

                // Delete
                const deleteCell = document.createElement('td');
                deleteCell.style.cssText = 'padding: 6px 4px; text-align: center;';
                const deleteBtn = document.createElement('button');
                deleteBtn.textContent = '✕';
                deleteBtn.title = 'Delete this session';
                deleteBtn.setAttribute('aria-label', 'Delete this session');
                deleteBtn.style.cssText = `
                    background: none; border: none; color: #dc2626;
                    cursor: pointer; font-size: ${HISTORY_TYPE_SCALE.body}; padding: 2px 6px;
                    border-radius: 3px; line-height: 1;
                `;
                deleteBtn.addEventListener('mouseenter', () => {
                    deleteBtn.style.background = 'rgba(220,38,38,0.15)';
                });
                deleteBtn.addEventListener('mouseleave', () => {
                    deleteBtn.style.background = 'none';
                });
                deleteBtn.addEventListener('click', () => this.deleteSession(session.id));
                deleteCell.appendChild(deleteBtn);
                row.appendChild(deleteCell);

                tbody.appendChild(row);
                attachPromise(row, {
                    session,
                    detail: profitDetail,
                    timing: this.getTiming(session.inputItemHrid),
                    columns: columns.length,
                    nameOf: (hrid) => this.getItemName(hrid),
                    state: this.promiseView,
                    successCell,
                });
            });
        }

        table.appendChild(tbody);
        tableContainer.appendChild(table);
        this.renderTotals();
        this.renderPagination();
    }

    // ─── Totals by Input Item ───────────────────────────────────────────────

    /**
     * Group the currently filtered sessions by input item and total them.
     *
     * Figures come from the same per-session `computeSessionProfit` result
     * already cached by `applyFilters`, so a totals row and the Profit column
     * of the rows it sums can never disagree about a single session.
     *
     * Coinify is the simplest of the three actions — a fixed coin payout per
     * success, no drop table and no coin fee — so this table is correspondingly
     * narrower than transmute's. The marker discipline is the part that carries
     * over unchanged: an input the market cannot price, or a catalyst that
     * could not be priced or was never recorded, is excluded and said so,
     * never quietly counted as zero.
     *
     * @returns {Array<Object>} One entry per distinct inputItemHrid
     */
    computeInputItemTotals() {
        return groupSessionsByInputItem(totalsSessions(this.filteredSessions, this.includePreFix), {
            getDetail: (session) => this.profitCache.get(session.id) || this.computeSessionProfit(session),
            getSortName: (hrid) => this.getItemName(hrid),
            createGroup: (hrid) => ({
                inputItemHrid: hrid,
                sessionCount: 0,
                attempts: 0,
                successes: 0,
                netConsumed: 0,
                revenue: 0,
                inputCost: 0,
                inputUnpriced: false,
                todaysPriceSessions: 0,
                catalystTodaysPriceSessions: 0,
                catalystCost: 0,
                catalystUnpricedSessions: 0,
                catalystUnrecordedSessions: 0,
                catalystHrids: new Set(),
            }),
            accumulate: (group, session, detail) => {
                group.sessionCount++;
                group.attempts += session.totalAttempts || 0;
                group.successes += session.totalSuccesses || 0;
                group.netConsumed += detail.netConsumed;
                group.revenue += detail.revenue;
                group.inputCost += detail.inputCost;
                if (detail.inputUnpriced) group.inputUnpriced = true;
                if (detail.inputAtTodaysPrice) group.todaysPriceSessions++;
                if (detail.catalystAtTodaysPrice) group.catalystTodaysPriceSessions++;
                group.catalystCost += detail.catalystCost;
                if (detail.catalystUnpriced) group.catalystUnpricedSessions++;
                if (detail.catalystUnrecorded) group.catalystUnrecordedSessions++;
                for (const hrid of detail.catalystHrids || []) group.catalystHrids.add(hrid);
            },
            finalize: (group) => finalizeCoinifyGroup(group),
        });
    }

    /**
     * Render the "Totals by Input Item" table below the session list.
     */
    renderTotals() {
        const container = this.modal.querySelector('.mwi-coinify-history-totals-container');
        const totals = this.computeInputItemTotals();
        this.hoursMap = hoursByInput(totalsSessions(this.filteredSessions, this.includePreFix), (hrid) =>
            this.getTiming(hrid)
        );

        const rows = totals.map((group, index) => this.buildTotalsRow(group, index));
        if (totals.length > 0) rows.push(this.buildOverallTotalsRow(totals));

        renderTotalsSection(container, {
            heading: 'Totals by Input Item',
            columns: COINIFY_TOTALS_COLUMNS,
            rows,
            sort: this.totalsSort,
            legendParts: [...COINIFY_TOTALS_LEGEND, preFixLegend('coinify')],
            controls: createPreFixToggle({
                sessions: this.filteredSessions,
                includePreFix: this.includePreFix,
                onChange: (include) => {
                    this.includePreFix = include;
                    saveIncludePreFix('coinify', include);
                    this.renderTotals();
                },
            }),
            emptyText:
                this.filteredSessions.length > 0 && !this.includePreFix
                    ? 'Every session in view was recorded before the fix — tick the box above to include them.'
                    : null,
        });
        renderPromiseTotals(
            container,
            totalsSessions(this.filteredSessions, this.includePreFix),
            (session) => this.profitCache.get(session.id) || this.computeSessionProfit(session)
        );
    }

    /**
     * Build one totals row for a single input-item group.
     * @param {Object} group
     * @param {number} index
     * @returns {HTMLTableRowElement}
     */
    buildTotalsRow(group, index) {
        const row = document.createElement('tr');
        row.style.cssText = totalsRowStyle(index);

        const { cell: itemCell, line: itemLine } = createItemCell();
        this.appendItemIcon(itemLine, group.inputItemHrid, 18);
        const nameSpan = document.createElement('span');
        nameSpan.textContent = this.getItemName(group.inputItemHrid);
        itemLine.appendChild(nameSpan);
        itemCell.totalsSort = this.getItemName(group.inputItemHrid);
        row.appendChild(itemCell);

        row.appendChild(createTotalsCell(String(group.sessionCount), { sort: group.sessionCount }));
        row.appendChild(createTotalsCell(String(group.attempts), { sort: group.attempts }));
        row.appendChild(createTotalsCell(String(group.netConsumed), { sort: group.netConsumed }));

        const successPct = group.successRate !== null ? `${(group.successRate * 100).toFixed(1)}%` : '—';
        row.appendChild(
            createTotalsCell(`${group.successes} (${successPct})`, {
                sort: group.successRate === null ? null : [group.successRate, group.successes],
            })
        );

        row.appendChild(createTotalsCell(formatKMB(group.revenue, 1), { sort: group.revenue }));
        row.appendChild(
            createTotalsCell(
                formatKMB(group.inputCost, 1) +
                    (group.inputUnpriced ? '*' : '') +
                    (group.todaysPriceSessions > 0 ? TODAYS_PRICE_MARK : ''),
                {
                    sort: totalsFigure(group.inputCost, group.inputUnpriced),
                    title: joinTitles(
                        group.inputUnpriced
                            ? 'At least one session in this group has an unpriced input — this total is incomplete, not fully costed.'
                            : undefined,
                        todaysPriceNote(group.todaysPriceSessions)
                    ),
                }
            )
        );

        const [catalystText, catalystTitle] = formatCoinifyCatalystTotal(group);
        row.appendChild(
            createTotalsCell(catalystText, {
                title: catalystTitle,
                sort: totalsFigure(
                    group.catalystCost,
                    group.catalystUnpricedSessions > 0 || group.catalystUnrecordedSessions > 0
                ),
            })
        );

        row.appendChild(
            createTotalsCell(formatKMB(group.net, 1), {
                sort: group.net,
                color: group.net >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS,
                bold: true,
            })
        );
        const bound = breakEvenBound(group);
        row.appendChild(
            createTotalsCell(
                group.breakEvenInputValue !== null && !bound.noBound
                    ? bound.prefix + formatKMB(group.breakEvenInputValue, 1)
                    : '—',
                {
                    title: bound.title,
                    sort: bound.noBound ? null : group.breakEvenInputValue,
                }
            )
        );

        const hours = sumHours([this.hoursMap?.get(group.inputItemHrid)]);
        const perHour = totalsProfitPerHour(group, hours);
        row.appendChild(createTotalsCell(perHour.text, { title: perHour.title, sort: perHour.value }));

        return row;
    }

    /**
     * Build the "All items" summary row across every group.
     * @param {Array<Object>} totals
     * @returns {HTMLTableRowElement}
     */
    buildOverallTotalsRow(totals) {
        const overall = totals.reduce(
            (acc, group) => {
                acc.sessionCount += group.sessionCount;
                acc.attempts += group.attempts;
                acc.successes += group.successes;
                acc.netConsumed += group.netConsumed;
                acc.revenue += group.revenue;
                acc.inputCost += group.inputCost;
                acc.catalystCost += group.catalystCost;
                acc.inputUnpriced = acc.inputUnpriced || group.inputUnpriced;
                acc.todaysPriceSessions += group.todaysPriceSessions;
                acc.catalystTodaysPriceSessions += group.catalystTodaysPriceSessions;
                acc.catalystUnpricedSessions += group.catalystUnpricedSessions;
                acc.catalystUnrecordedSessions += group.catalystUnrecordedSessions;
                return acc;
            },
            {
                sessionCount: 0,
                attempts: 0,
                successes: 0,
                netConsumed: 0,
                revenue: 0,
                inputCost: 0,
                catalystCost: 0,
                inputUnpriced: false,
                todaysPriceSessions: 0,
                catalystTodaysPriceSessions: 0,
                catalystUnpricedSessions: 0,
                catalystUnrecordedSessions: 0,
            }
        );

        const row = document.createElement('tr');
        row.style.cssText = 'border-top: 2px solid #555; background: #1f1f1f;';
        row.totalsKind = 'all';

        const itemCell = document.createElement('td');
        itemCell.textContent = 'All items';
        itemCell.style.cssText = 'padding: 6px 10px; font-weight: bold;';
        row.appendChild(itemCell);

        row.appendChild(createTotalsCell(String(overall.sessionCount), { bold: true }));
        row.appendChild(createTotalsCell(String(overall.attempts), { bold: true }));
        row.appendChild(createTotalsCell(String(overall.netConsumed), { bold: true }));

        const successPct = overall.attempts > 0 ? `${((overall.successes / overall.attempts) * 100).toFixed(1)}%` : '—';
        row.appendChild(createTotalsCell(`${overall.successes} (${successPct})`, { bold: true }));
        row.appendChild(createTotalsCell(formatKMB(overall.revenue, 1), { bold: true }));
        row.appendChild(
            createTotalsCell(
                formatKMB(overall.inputCost, 1) +
                    (overall.inputUnpriced ? '*' : '') +
                    (overall.todaysPriceSessions > 0 ? TODAYS_PRICE_MARK : ''),
                { bold: true, title: todaysPriceNote(overall.todaysPriceSessions) }
            )
        );

        const [catalystText, catalystTitle] = formatCoinifyCatalystTotal(overall);
        row.appendChild(createTotalsCell(catalystText, { bold: true, title: catalystTitle }));

        const net = overall.revenue - overall.inputCost - overall.catalystCost;
        row.appendChild(
            createTotalsCell(formatKMB(net, 1), {
                bold: true,
                color: net >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS,
            })
        );

        // Mixed input items — a single break-even input value across different
        // items is not a number that means anything
        row.appendChild(createTotalsCell('—'));

        const perHour = totalsProfitPerHour(
            {
                revenueUnpriced: overall.revenueUnpriced,
                inputUnpriced: overall.inputUnpriced,
                todaysPriceSessions: overall.todaysPriceSessions,
                catalystTodaysPriceSessions: overall.catalystTodaysPriceSessions,
                catalystUnpricedSessions: overall.catalystUnpricedSessions,
                catalystUnrecordedSessions: overall.catalystUnrecordedSessions,
                net,
            },
            sumHours(totals.map((group) => this.hoursMap?.get(group.inputItemHrid)))
        );
        row.appendChild(createTotalsCell(perHour.text, { bold: true, title: perHour.title }));

        return row;
    }

    /**
     * Render a catalyst cell: icon + count, or — if zero
     * @param {HTMLElement} cell
     * @param {string} catalystHrid
     * @param {number} count
     * @param {boolean} [unrecorded] - The session predates catalyst tracking
     */
    renderCatalystCell(cell, catalystHrid, count, unrecorded = false) {
        renderCatalystCountCell(cell, catalystHrid, count, (el, hrid, size) => this.appendItemIcon(el, hrid, size), {
            unrecorded,
        });
    }

    /**
     * Render controls bar (stats + action buttons)
     */
    renderControls() {
        const controls = this.modal.querySelector('.mwi-coinify-history-controls');
        while (controls.firstChild) controls.removeChild(controls.firstChild);

        // Stats
        const stats = document.createElement('span');
        stats.style.cssText = `color: #aaa; font-size: ${HISTORY_TYPE_SCALE.body};`;
        stats.textContent = `${this.filteredSessions.length} session${this.filteredSessions.length !== 1 ? 's' : ''}`;
        controls.appendChild(stats);

        const rightGroup = document.createElement('div');
        rightGroup.style.cssText =
            'display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end;';

        // Clear All Filters button (only when filters active)
        if (this.hasAnyFilter()) {
            const clearFiltersBtn = document.createElement('button');
            clearFiltersBtn.textContent = 'Clear All Filters';
            styleGameButton(clearFiltersBtn, 'quiet', true);
            Object.assign(clearFiltersBtn.style, { height: 'auto', minHeight: '1.5rem' });
            clearFiltersBtn.addEventListener('click', () => this.clearAllFilters());
            rightGroup.appendChild(clearFiltersBtn);
        }

        // Export button
        const exportBtn = document.createElement('button');
        exportBtn.textContent = 'Export';
        styleGameButton(exportBtn, 'primary', true);
        exportBtn.addEventListener('click', () => this.exportLatest());
        rightGroup.appendChild(exportBtn);

        // Backup (JSON) button — lossless, for hand-editing and re-importing
        const backupBtn = document.createElement('button');
        backupBtn.textContent = 'Backup';
        backupBtn.title = 'Download a lossless JSON backup of this history, for hand-editing and re-importing';
        styleGameButton(backupBtn, 'primary', true);
        backupBtn.addEventListener('click', () => this.exportBackup());
        rightGroup.appendChild(backupBtn);

        // Import button — restores or merges a JSON backup
        const importBtn = document.createElement('button');
        importBtn.textContent = 'Import';
        importBtn.title =
            'Restore sessions from a JSON backup — a session id already in your history is replaced, others are added';
        styleGameButton(importBtn, 'primary', true);
        importBtn.addEventListener('click', () => this.triggerImportBackup());
        rightGroup.appendChild(importBtn);

        // Clear History button: plain, and on its own at the far end, apart from the buttons that keep the history
        const clearBtn = document.createElement('button');
        clearBtn.textContent = 'Clear History';
        styleGameButton(clearBtn, 'quiet', true);
        clearBtn.addEventListener('click', () => this.clearHistory());

        // Right-hand side: the other buttons where they were, Clear History beyond them; both wrap on a phone
        const endGroup = document.createElement('div');
        endGroup.style.cssText =
            'display: flex; gap: 8px 24px; margin-left: auto; align-items: center; flex-wrap: wrap; justify-content: flex-end;';
        endGroup.append(rightGroup, clearBtn);
        controls.appendChild(endGroup);
    }

    /**
     * Render active filter badges
     */
    renderBadges() {
        const container = this.modal.querySelector('.mwi-coinify-history-badges');
        while (container.firstChild) container.removeChild(container.firstChild);

        const badges = [];

        if (this.filters.dateFrom || this.filters.dateTo) {
            const parts = [];
            if (this.filters.dateFrom) parts.push(formatDateTime(this.filters.dateFrom, { includeTime: false }));
            if (this.filters.dateTo) parts.push(formatDateTime(this.filters.dateTo, { includeTime: false }));
            badges.push({
                label: `Date: ${parts.join(' - ')}`,
                onRemove: () => {
                    this.filters.dateFrom = null;
                    this.filters.dateTo = null;
                    this.applyFilters();
                    this.renderTable();
                },
            });
        }

        if (this.filters.selectedInputItems.length > 0) {
            const label =
                this.filters.selectedInputItems.length === 1
                    ? this.getItemName(this.filters.selectedInputItems[0])
                    : `${this.filters.selectedInputItems.length} input items`;
            badges.push({
                label: `Input: ${label}`,
                icon: this.filters.selectedInputItems[0],
                onRemove: () => {
                    this.filters.selectedInputItems = [];
                    this.applyFilters();
                    this.renderTable();
                },
            });
        }

        badges.forEach((badge) => {
            const el = document.createElement('div');
            el.style.cssText = `
                display: flex; align-items: center; gap: 6px;
                padding: 4px 8px; background: #3a3a3a;
                border: 1px solid #555; border-radius: 4px;
                color: #aaa; font-size: ${HISTORY_TYPE_SCALE.body};
            `;

            if (badge.icon) {
                this.appendItemIcon(el, badge.icon, 14);
            }

            const labelSpan = document.createElement('span');
            labelSpan.textContent = badge.label;
            el.appendChild(labelSpan);

            const removeBtn = document.createElement('button');
            removeBtn.textContent = '✕';
            removeBtn.style.cssText = `
                background: none; border: none; color: #aaa;
                cursor: pointer; padding: 0; font-size: ${HISTORY_TYPE_SCALE.body}; line-height: 1;
            `;
            removeBtn.addEventListener('click', badge.onRemove);
            el.appendChild(removeBtn);

            container.appendChild(el);
        });

        // With no filter on, the row takes no height
        container.style.display = badges.length > 0 ? 'flex' : 'none';
    }

    /**
     * Render pagination controls
     */
    renderPagination() {
        const pagination = this.modal.querySelector('.mwi-coinify-history-pagination');
        while (pagination.firstChild) pagination.removeChild(pagination.firstChild);

        const leftSide = document.createElement('div');
        leftSide.style.cssText = 'display: flex; gap: 8px; align-items: center; color: #aaa;';

        const label = document.createElement('span');
        label.textContent = 'Rows per page:';

        const rowsInput = document.createElement('input');
        rowsInput.type = 'number';
        rowsInput.value = this.rowsPerPage;
        rowsInput.min = '1';
        rowsInput.disabled = this.showAll;
        rowsInput.style.cssText = `
            width: 60px; padding: 4px 8px;
            border: 1px solid #555; border-radius: 4px;
            background: ${this.showAll ? '#333' : '#1a1a1a'};
            color: ${this.showAll ? '#666' : '#fff'};
        `;
        rowsInput.addEventListener('change', (e) => {
            this.rowsPerPage = Math.max(1, parseInt(e.target.value) || 50);
            this.currentPage = 1;
            this.renderTable();
        });

        const showAllLabel = document.createElement('label');
        showAllLabel.style.cssText = 'cursor: pointer; color: #aaa; display: flex; align-items: center; gap: 4px;';

        const showAllCheckbox = document.createElement('input');
        showAllCheckbox.type = 'checkbox';
        showAllCheckbox.checked = this.showAll;
        showAllCheckbox.style.cursor = 'pointer';
        showAllCheckbox.addEventListener('change', (e) => {
            this.showAll = e.target.checked;
            rowsInput.disabled = this.showAll;
            rowsInput.style.background = this.showAll ? '#333' : '#1a1a1a';
            rowsInput.style.color = this.showAll ? '#666' : '#fff';
            this.currentPage = 1;
            this.renderTable();
        });

        showAllLabel.appendChild(showAllCheckbox);
        showAllLabel.appendChild(document.createTextNode('Show All'));

        leftSide.appendChild(label);
        leftSide.appendChild(rowsInput);
        leftSide.appendChild(showAllLabel);

        const rightSide = document.createElement('div');
        rightSide.style.cssText = 'display: flex; gap: 8px; align-items: center; color: #aaa;';

        if (!this.showAll) {
            const totalPages = this.getTotalPages();

            const prevBtn = document.createElement('button');
            prevBtn.textContent = '◀';
            prevBtn.disabled = this.currentPage === 1;
            styleGameButton(prevBtn, 'primary', true);
            prevBtn.style.padding = '4px 12px';
            if (this.currentPage === 1) Object.assign(prevBtn.style, { opacity: '0.5', cursor: 'default' });
            prevBtn.addEventListener('click', () => {
                if (this.currentPage > 1) {
                    this.currentPage--;
                    this.renderTable();
                }
            });

            const pageInfo = document.createElement('span');
            pageInfo.textContent = `Page ${this.currentPage} of ${totalPages || 1}`;

            const nextBtn = document.createElement('button');
            nextBtn.textContent = '▶';
            nextBtn.disabled = this.currentPage >= totalPages;
            styleGameButton(nextBtn, 'primary', true);
            nextBtn.style.padding = '4px 12px';
            if (this.currentPage >= totalPages) Object.assign(nextBtn.style, { opacity: '0.5', cursor: 'default' });
            nextBtn.addEventListener('click', () => {
                if (this.currentPage < totalPages) {
                    this.currentPage++;
                    this.renderTable();
                }
            });

            rightSide.appendChild(prevBtn);
            rightSide.appendChild(pageInfo);
            rightSide.appendChild(nextBtn);
        } else {
            const info = document.createElement('span');
            info.textContent = `Showing all ${this.filteredSessions.length} sessions`;
            rightSide.appendChild(info);
        }

        pagination.appendChild(leftSide);
        pagination.appendChild(rightSide);
    }

    // ─── Filter Popups ───────────────────────────────────────────────────────

    /**
     * Show the appropriate filter popup for a column
     * @param {string} columnKey
     * @param {HTMLElement} buttonElement
     */
    showFilterPopup(columnKey, buttonElement) {
        // Toggle behavior
        if (this.activeFilterPopup && this.activeFilterButton === buttonElement) {
            this.closeActiveFilterPopup();
            return;
        }

        this.closeActiveFilterPopup();

        let popup;
        switch (columnKey) {
            case 'startTime':
                popup = this.createDateFilterPopup();
                break;
            case 'inputItemHrid':
                popup = this.createInputItemFilterPopup();
                break;
            default:
                return;
        }

        const rect = buttonElement.getBoundingClientRect();
        popup.style.position = 'fixed';
        popup.style.top = `${rect.bottom + 5}px`;
        popup.style.left = `${rect.left}px`;
        popup.style.zIndex = '10002';

        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        this.activeFilterPopup = popup;
        this.activeFilterButton = buttonElement;
        // The table redraws its header buttons, so the button is found again by its column
        this.stopPopupFollow = followAnchorOnScroll(popup, () =>
            buttonElement.isConnected ? buttonElement : this.modal?.querySelector(`[data-filter-column="${columnKey}"]`)
        );

        this.popupCloseHandler = (e) => {
            if (e.target.type === 'date' || e.target.closest?.('input[type="date"]')) return;
            if (!popup.contains(e.target) && e.target !== buttonElement) {
                this.closeActiveFilterPopup();
            }
        };
        this.timerRegistry.scheduleTimeout(() => document.addEventListener('click', this.popupCloseHandler), 10);
    }

    /**
     * Close and clean up the active filter popup
     */
    closeActiveFilterPopup() {
        this.stopPopupFollow?.();
        this.stopPopupFollow = null;
        if (this.activeFilterPopup) {
            this.activeFilterPopup.remove();
            this.activeFilterPopup = null;
        }
        if (this.popupCloseHandler) {
            document.removeEventListener('click', this.popupCloseHandler);
            this.popupCloseHandler = null;
        }
        this.activeFilterButton = null;
    }

    /**
     * Create date range filter popup
     * @returns {HTMLElement}
     */
    createDateFilterPopup() {
        const popup = this.createPopupBase('Filter by Date');

        // Compute available range
        if (!this.cachedDateRange) {
            const timestamps = this.sessions.map((s) => s.startTime).filter(Boolean);
            if (timestamps.length > 0) {
                this.cachedDateRange = {
                    minDate: new Date(Math.min(...timestamps)),
                    maxDate: new Date(Math.max(...timestamps)),
                };
            } else {
                this.cachedDateRange = { minDate: null, maxDate: null };
            }
        }

        const { minDate, maxDate } = this.cachedDateRange;

        if (minDate && maxDate) {
            const rangeInfo = document.createElement('div');
            rangeInfo.style.cssText = `
                color: #aaa; font-size: ${HISTORY_TYPE_SCALE.note}; margin-bottom: 10px;
                padding: 6px; background: #1a1a1a; border-radius: 3px;
            `;
            rangeInfo.textContent = `Available: ${formatDateTime(minDate, { includeTime: false })} - ${formatDateTime(maxDate, { includeTime: false })}`;
            popup.appendChild(rangeInfo);
        }

        const fromInput = this.createDateInput(
            'From:',
            this.formatLocalDateValue(this.filters.dateFrom),
            minDate,
            maxDate
        );
        const toInput = this.createDateInput('To:', this.formatLocalDateValue(this.filters.dateTo), minDate, maxDate);

        popup.appendChild(fromInput.label);
        popup.appendChild(fromInput.input);
        popup.appendChild(toInput.label);
        popup.appendChild(toInput.input);

        const btnRow = this.createPopupButtonRow(
            () => {
                this.filters.dateFrom = this.parseLocalDate(fromInput.input.value);
                this.filters.dateTo = this.parseLocalDate(toInput.input.value);
                this.applyFilters();
                this.renderTable();
                this.closeActiveFilterPopup();
            },
            () => {
                this.filters.dateFrom = null;
                this.filters.dateTo = null;
                this.applyFilters();
                this.renderTable();
                this.closeActiveFilterPopup();
            }
        );
        popup.appendChild(btnRow);

        return popup;
    }

    /**
     * Create input item filter popup (checkbox list with search)
     * @returns {HTMLElement}
     */
    createInputItemFilterPopup() {
        const popup = this.createPopupBase('Filter by Input Item');
        popup.style.minWidth = '220px';

        // Gather unique input items from all sessions
        const itemSet = new Map();
        this.sessions.forEach((s) => {
            if (!itemSet.has(s.inputItemHrid)) {
                itemSet.set(s.inputItemHrid, this.getItemName(s.inputItemHrid));
            }
        });
        const allItems = Array.from(itemSet.entries()).sort((a, b) => a[1].localeCompare(b[1]));

        // Track pending selection (local to this popup)
        const pending = new Set(this.filters.selectedInputItems);

        // Search box
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search items...';
        searchInput.style.cssText = `
            width: 100%; padding: 6px; margin-bottom: 8px;
            background: #1a1a1a; border: 1px solid #555;
            border-radius: 3px; color: #fff; box-sizing: border-box;
        `;

        const listContainer = document.createElement('div');
        listContainer.style.cssText = 'max-height: 200px; overflow-y: auto;';

        const renderList = (filterText) => {
            while (listContainer.firstChild) listContainer.removeChild(listContainer.firstChild);
            const term = filterText.toLowerCase();
            const visible = term ? allItems.filter(([, name]) => name.toLowerCase().includes(term)) : allItems;

            visible.forEach(([hrid, name]) => {
                const row = document.createElement('label');
                row.style.cssText = `
                    display: flex; align-items: center; gap: 8px;
                    padding: 4px 2px; cursor: pointer; color: #ddd;
                `;

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = pending.has(hrid);
                cb.style.cursor = 'pointer';
                cb.addEventListener('change', () => {
                    if (cb.checked) pending.add(hrid);
                    else pending.delete(hrid);
                });

                this.appendItemIcon(row, hrid, 16);

                const nameSpan = document.createElement('span');
                nameSpan.textContent = name;

                row.appendChild(cb);
                row.appendChild(nameSpan);
                listContainer.appendChild(row);
            });
        };

        searchInput.addEventListener('input', () => renderList(searchInput.value));
        renderList('');

        popup.appendChild(searchInput);
        popup.appendChild(listContainer);

        const btnRow = this.createPopupButtonRow(
            () => {
                this.filters.selectedInputItems = Array.from(pending);
                this.applyFilters();
                this.renderTable();
                this.closeActiveFilterPopup();
            },
            () => {
                this.filters.selectedInputItems = [];
                this.applyFilters();
                this.renderTable();
                this.closeActiveFilterPopup();
            }
        );
        popup.appendChild(btnRow);

        return popup;
    }

    // ─── Popup Helpers ───────────────────────────────────────────────────────

    /**
     * Create a styled popup base div with a title
     * @param {string} titleText
     * @returns {HTMLElement}
     */
    createPopupBase(titleText) {
        const popup = document.createElement('div');
        popup.style.cssText = `
            background: ${GAME_FRAME.background}; border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius}; padding: 12px; min-width: 200px;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        const title = document.createElement('div');
        title.textContent = titleText;
        title.style.cssText = 'color: #fff; font-weight: bold; margin-bottom: 10px;';
        popup.appendChild(title);

        return popup;
    }

    /**
     * Create a date input with label
     * @param {string} labelText
     * @param {string} value
     * @param {Date|null} minDate
     * @param {Date|null} maxDate
     * @returns {{ label: HTMLElement, input: HTMLInputElement }}
     */
    createDateInput(labelText, value, minDate, maxDate) {
        const label = document.createElement('label');
        label.textContent = labelText;
        label.style.cssText = `display: block; color: #aaa; margin-bottom: 4px; font-size: ${HISTORY_TYPE_SCALE.note};`;

        const input = document.createElement('input');
        input.type = 'date';
        input.value = value;
        if (minDate) input.min = this.formatLocalDateValue(minDate);
        if (maxDate) input.max = this.formatLocalDateValue(maxDate);
        input.style.cssText = `
            width: 100%; padding: 6px; background: #1a1a1a;
            border: 1px solid #555; border-radius: 3px; color: #fff; margin-bottom: 10px;
        `;

        return { label, input };
    }

    /**
     * Parse a YYYY-MM-DD date input value as local midnight.
     * new Date('YYYY-MM-DD') parses as UTC midnight, shifting the day boundary by the timezone offset.
     * @param {string} value
     * @returns {Date|null}
     */
    parseLocalDate(value) {
        if (!value) return null;
        const [y, m, d] = value.split('-').map(Number);
        return new Date(y, m - 1, d);
    }

    /**
     * Format a Date as a YYYY-MM-DD input value using local calendar fields
     * @param {Date|null} date
     * @returns {string}
     */
    formatLocalDateValue(date) {
        if (!date) return '';
        const pad = (n) => String(n).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    /**
     * Create Apply + Clear button row for filter popups
     * @param {Function} onApply
     * @param {Function} onClear
     * @returns {HTMLElement}
     */
    createPopupButtonRow(onApply, onClear) {
        const row = document.createElement('div');
        row.style.cssText = 'display: flex; gap: 8px; margin-top: 10px;';

        const applyBtn = document.createElement('button');
        applyBtn.textContent = 'Apply';
        styleGameButton(applyBtn, 'primary', true);
        applyBtn.style.flex = '1';
        applyBtn.addEventListener('click', onApply);

        const clearBtn = document.createElement('button');
        clearBtn.textContent = 'Clear';
        styleGameButton(clearBtn, 'quiet', true);
        clearBtn.style.flex = '1';
        clearBtn.addEventListener('click', onClear);

        row.appendChild(applyBtn);
        row.appendChild(clearBtn);
        return row;
    }

    // ─── Utilities ───────────────────────────────────────────────────────────

    /**
     * Append a 16×16 or 20×20 SVG item icon to an element
     * @param {HTMLElement} parent
     * @param {string} itemHrid
     * @param {number} size
     */
    appendItemIcon(parent, itemHrid, size = 20) {
        const spriteUrl = this.getItemsSpriteUrl();
        if (!spriteUrl) return;

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.style.flexShrink = '0';

        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `${spriteUrl}#${itemHrid.split('/').pop()}`);
        svg.appendChild(use);
        parent.appendChild(svg);
    }

    /**
     * Get items sprite URL from DOM (cached)
     * @returns {string|null}
     */
    getItemsSpriteUrl() {
        if (!this.itemsSpriteUrl) {
            const el = document.querySelector('use[href*="items_sprite"]');
            if (el) {
                const href = el.getAttribute('href');
                this.itemsSpriteUrl = href ? href.split('#')[0] : null;
            }
        }
        return this.itemsSpriteUrl;
    }

    /**
     * Get item display name from HRID (cached)
     * @param {string} itemHrid
     * @returns {string}
     */
    getItemName(itemHrid) {
        if (this.itemNameCache.has(itemHrid)) {
            return this.itemNameCache.get(itemHrid);
        }
        const details = dataManager.getItemDetails(itemHrid);
        const name = details?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
        this.itemNameCache.set(itemHrid, name);
        return name;
    }

    /**
     * Get paginated sessions for current page
     * @returns {Array}
     */
    getPaginatedSessions() {
        if (this.showAll) return this.filteredSessions;
        const start = (this.currentPage - 1) * this.rowsPerPage;
        return this.filteredSessions.slice(start, start + this.rowsPerPage);
    }

    /**
     * Get total number of pages
     * @returns {number}
     */
    getTotalPages() {
        if (this.showAll) return 1;
        return Math.ceil(this.filteredSessions.length / this.rowsPerPage);
    }

    /**
     * Delete a single session by ID
     * @param {string} sessionId
     */
    async deleteSession(sessionId) {
        try {
            // Name what is deleted, never what is kept: the tracker removes only these ids from the
            // list as it stands, so a session saved or pulled while the modal was open is not erased
            const fresh = await alchemyHistoryViewer.readSessions(coinifyHistoryTracker);
            if (!fresh) {
                alert('Your history could not be read, so nothing was deleted. Try again.');
                return;
            }
            const row = fresh.find((s) => s.id === sessionId);
            const ids = row ? [row.id, ...(row.mergedFrom || [])] : [sessionId];
            await coinifyHistoryTracker.deleteSessions(ids);
            dropMatchedSales(this.promiseView);
            this.sessions = (await alchemyHistoryViewer.readSessions(coinifyHistoryTracker)) ?? this.sessions;
            this.profitCache.clear();
        } catch (error) {
            console.error('[CoinifyHistoryViewer] Failed to delete session:', error);
        }

        this.applyFilters();
        this.renderTable();
    }

    /**
     * The Data Note cell for a session's CSV export row: every qualification
     * the on-screen row marks with a symbol (* † ‡ ◷), spelled out in readable
     * text — a spreadsheet reader has no legend for the symbols, so a
     * qualified row exported as a plain number reads more confident than the
     * same row on screen. Empty when nothing qualifies the row.
     * @param {Object} detail - A `computeSessionProfit` result
     * @param {Object|null} [session] - The session, for the pre-fix note
     * @returns {string} Semicolon-joined notes, or ''
     */
    buildDataNote(detail, session = null) {
        const notes = [];
        if (detail.inputUnpriced) notes.push('input unpriced — total is incomplete');
        if (detail.inputAtTodaysPrice) notes.push("input priced at today's market (no price was saved for it)");
        if (detail.catalystAtTodaysPrice) notes.push("catalyst priced at today's market (no price was saved for it)");
        if (detail.catalystUnpriced) notes.push('catalyst could not be priced — excluded, not zero');
        if (detail.catalystUnrecorded) notes.push('catalyst not recorded (predates tracking) — excluded, not zero');
        const preFix = session ? preFixDataNote(session, 'coinify') : '';
        if (preFix) notes.push(preFix);
        return notes.join('; ');
    }

    /**
     * Export the history as it stands now. The list on screen is from when the window opened, so exporting it
     * left out every attempt a run made while the window stayed open. The table is redrawn to match the file.
     */
    async exportLatest() {
        const fresh = await coinifyHistoryTracker.loadSessions();
        if (!this.isInitialized) return;
        // A failed read comes back empty; what is on screen is better than that
        if (!coinifyHistoryTracker.storedHistoryUnreadable()) {
            this.sessions = structuredClone(fresh);
            this.cachedDateRange = null;
            this.profitCache.clear();
            this.applyFilters();
            this.renderTable();
        }
        this.exportHistory();
    }

    /**
     * Export all sessions to a CSV file download
     */
    exportHistory() {
        const escape = (val) => `"${String(val === null || val === undefined ? '' : val).replace(/"/g, '""')}"`;

        const headers = [
            'Session Start',
            'Input Item',
            'Enhancement Level',
            'Attempts',
            'Successes',
            'Failures',
            'Success Rate',
            'Coins Earned',
            'Catalyst of Coinification Used',
            'Prime Catalyst Used',
            'Profit',
            'Data Note',
            'Profit/h',
            ...CSV_TIME_HEADERS,
        ];
        this.timing = new Map();

        const rows = this.sessions.map((session) => {
            const start = formatDateTime(new Date(session.startTime));
            const inputName = this.getItemName(session.inputItemHrid);
            const failures = session.totalAttempts - session.totalSuccesses;
            const rate =
                session.totalAttempts > 0
                    ? `${((session.totalSuccesses / session.totalAttempts) * 100).toFixed(1)}%`
                    : '—';
            const detail = this.profitCache.get(session.id) || this.computeSessionProfit(session);
            const perHour = csvProfitPerHour(session, detail, this.getTiming(session.inputItemHrid));
            const times = csvSessionTimes(session);

            return [
                start,
                inputName,
                session.enhancementLevel,
                session.totalAttempts,
                session.totalSuccesses,
                failures,
                rate,
                session.totalCoinsEarned || 0,
                session.catalystOfCoinificationUsed || 0,
                session.primeCatalystUsed || 0,
                Math.round(detail.profit),
                [this.buildDataNote(detail, session), perHour.note, times.note].filter(Boolean).join('; '),
                perHour.value,
                ...times.values,
            ]
                .map(escape)
                .join(',');
        });

        const csv = [headers.map(escape).join(','), ...rows].join('\n');
        const date = new Date().toISOString().slice(0, 10);
        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = `coinify-history-${date}.csv`;
        a.click();

        URL.revokeObjectURL(url);
    }

    /**
     * Download a lossless JSON backup of the current character's stored
     * coinify sessions — the exact unmerged records the tracker persists,
     * wrapped in the same envelope the other two windows use. See
     * `alchemy-session-import.js` for the envelope shape and which fields
     * are safe to hand-edit.
     * @returns {Promise<void>}
     */
    async exportBackup() {
        const characterId = dataManager.getCurrentCharacterId();
        const stored = await coinifyHistoryTracker.loadStoredSessions();
        // An unread history is an empty list here, and a backup of it would look like a good one
        if (coinifyHistoryTracker.storedHistoryUnreadable?.()) {
            alert('Your history could not be read, so no backup was made. Try again.');
            return;
        }
        const envelope = buildAlchemyBackupEnvelope({ kind: 'coinify', characterId, sessions: stored });
        const date = new Date().toISOString().slice(0, 10);
        downloadFile(
            `coinify-history-backup-${date}.json`,
            JSON.stringify(envelope, null, 2),
            'application/json;charset=utf-8;'
        );
    }

    /**
     * Open a file picker for a JSON backup and import whatever is chosen.
     *
     * A single hidden `<input type="file">` is reused across openings rather
     * than recreated each time, and its value is cleared after every change
     * so picking the same file twice in a row still fires `change`.
     */
    triggerImportBackup() {
        if (!this.importInput) {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json,application/json';
            input.style.display = 'none';
            input.addEventListener('change', async (event) => {
                const file = event.target.files?.[0];
                input.value = '';
                if (!file) return;
                await this.importBackupFile(file);
            });
            document.body.appendChild(input);
            this.importInput = input;
        }
        this.importInput.click();
    }

    /**
     * @param {File} file - The chosen file
     * @returns {Promise<void>}
     */
    async importBackupFile(file) {
        let text;
        try {
            text = await file.text();
        } catch (error) {
            alert(`Could not read the file: ${error.message}`);
            return;
        }
        await this.importBackupText(text);
    }

    /**
     * Validate and merge a JSON backup's sessions into the stored history,
     * after a confirmation summary. Nothing is written until the user
     * confirms, and any refusal below leaves storage untouched.
     *
     * **The character-swap race class**: the active character is captured
     * before the first `await` and re-checked after every one that follows.
     * A change anywhere in that window cancels the import rather than
     * writing a payload built for one character into another's history.
     *
     * **Live session guard**: import is refused outright while a session for
     * this kind is actively recording, rather than attempting to merge
     * around it — see the note in `transmute-history-viewer.js#importBackupText`
     * for why refusing beats trying to merge past a save in flight.
     *
     * @param {string} text - The file's raw contents
     * @returns {Promise<void>}
     */
    async importBackupText(text) {
        // Captured before any further await — see the race note above
        const charIdBefore = dataManager.getCurrentCharacterId();
        const scopeBefore = coinifyHistoryTracker.getCharacterScope();

        const parsed = parseAlchemyBackupJson(text);
        if (!parsed.ok) {
            alert(`Import refused: ${parsed.error}`);
            return;
        }

        const envelope = parsed.envelope;
        const envelopeCheck = validateAlchemyBackupEnvelope(envelope, { kind: 'coinify' });
        if (!envelopeCheck.ok) {
            alert(`Import refused: ${envelopeCheck.error}`);
            return;
        }

        const sessionsCheck = validateAlchemySessions('coinify', envelope.sessions);
        if (!sessionsCheck.ok) {
            alert(`Import refused: ${sessionsCheck.error}\n\nNothing was written.`);
            return;
        }

        // As text: the game hands out numeric ids, and a file written elsewhere can carry the same id as a string
        if (envelope.characterId && String(envelope.characterId) !== String(charIdBefore)) {
            const proceed = confirm(
                `This backup was exported from a different character (${envelope.characterId}), ` +
                    `not the current one (${charIdBefore}).\n\nImport it into the CURRENT character anyway?`
            );
            if (!proceed) return;
        }

        if (coinifyHistoryTracker.activeSession) {
            alert('A coinify session is actively recording — stop it, then try the import again.');
            return;
        }

        const stored = await coinifyHistoryTracker.loadStoredSessions();
        if (coinifyHistoryTracker.storedHistoryUnreadable()) {
            alert('Import cancelled: your stored history could not be read, so nothing was written. Try again.');
            return;
        }

        if (
            dataManager.getCurrentCharacterId() !== charIdBefore ||
            coinifyHistoryTracker.getCharacterScope() !== scopeBefore
        ) {
            alert('The active character changed during import — cancelled to avoid writing to the wrong character.');
            return;
        }
        if (coinifyHistoryTracker.activeSession) {
            alert('A coinify session started recording during import — cancelled. Try again once it ends.');
            return;
        }

        const plan = planAlchemyImportMerge(stored, envelope.sessions);

        const confirmed = confirm(
            `Import ${envelope.sessions.length} session(s) into Coinify History:\n` +
                `${plan.replaced} replaced, ${plan.added} added, ${plan.unchanged} unchanged.\n\nContinue?`
        );
        if (!confirmed) return;

        if (
            dataManager.getCurrentCharacterId() !== charIdBefore ||
            coinifyHistoryTracker.getCharacterScope() !== scopeBefore ||
            coinifyHistoryTracker.activeSession
        ) {
            alert('The active character changed — import cancelled to avoid writing to the wrong character.');
            return;
        }

        const written = await coinifyHistoryTracker.importSessions(
            plan.merged,
            envelope.sessions.map((session) => session.id)
        );
        dropMatchedSales(this.promiseView);
        if (!written) {
            alert('Import failed: the sessions could not be written to storage. Nothing changed.');
            return;
        }

        this.sessions = (await alchemyHistoryViewer.readSessions(coinifyHistoryTracker)) ?? this.sessions;
        this.cachedDateRange = null;
        this.profitCache.clear();
        this.applyFilters();
        if (this.modal) this.renderTable();

        if (written === 'partial') {
            alert(
                'Import only partly saved: the sessions were written, but the record of what you had deleted was not ' +
                    'updated, so deleted sessions may disappear again on reload. Import the file again.'
            );
            return;
        }

        alert(`Import complete: ${plan.replaced} replaced, ${plan.added} added, ${plan.unchanged} unchanged.`);
    }

    /**
     * Clear all history after confirmation
     */
    async clearHistory() {
        const confirmed = confirm(
            `This will permanently delete ALL coinify history (${this.sessions.length} sessions).\nThis cannot be undone.\n\nAre you sure?`
        );
        if (!confirmed) return;
        // Whose history was confirmed: the read below is awaited, and `clearHistory` takes the character of its call
        const scope = coinifyHistoryTracker.getCharacterScope?.();

        try {
            // A clear that could not list the store deleted nothing, and the
            // sessions are still on disk — emptying the table and saying
            // "cleared" would be a lie the next reload exposes.
            await coinifyHistoryTracker.loadStoredSessions?.();
            if (coinifyHistoryTracker.getCharacterScope?.() !== scope) {
                alert('The active character changed. Nothing was deleted.');
                return;
            }
            if (coinifyHistoryTracker.storedHistoryUnreadable?.() || !(await coinifyHistoryTracker.clearHistory())) {
                alert('Coinify history could NOT be cleared — storage could not be read. Nothing was deleted.');
                return;
            }
            // Switched while the delete ran: the table on screen is no longer the one that was cleared
            if (coinifyHistoryTracker.getCharacterScope?.() !== scope) return;
            dropMatchedSales(this.promiseView);
            this.sessions = [];
            this.filteredSessions = [];
            alert('Coinify history cleared.');
            this.applyFilters();
            this.renderTable();
        } catch (error) {
            console.error('[CoinifyHistoryViewer] Failed to clear history:', error);
            alert(`Failed to clear history: ${error.message}`);
        }
    }
}

const coinifyHistoryViewer = new CoinifyHistoryViewer();

export { coinifyHistoryViewer };

export default {
    name: 'Coinify History Viewer',
    initialize: () => coinifyHistoryViewer.initialize(),
    cleanup: () => {
        try {
            return coinifyHistoryViewer.disable();
        } catch (error) {
            console.error('[Coinify History Viewer] Disable failed part-way:', error);
        } finally {
            coinifyHistoryViewer.isInitialized = false;
        }
    },
};
