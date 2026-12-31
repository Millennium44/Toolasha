/**
 * The "All" pane of the Alchemy History window: every transmute, coinify and decompose run in one list, newest
 * first, with totals by input item and type.
 *
 * It computes nothing about a run itself. Each row's cells, its profit record, its export text and each totals
 * row come from that type's own viewer, so a figure here is the figure in the type's tab. It only reads: Backup,
 * Import, Clear History and per-row delete stay in the three tabs.
 *
 * Its filters, pages, profit cache and open blocks are its own; nothing here reads or clears a viewer's.
 */

import dataManager from '../../core/data-manager.js';
import { downloadFile } from '../../utils/csv-export.js';
import config from '../../core/config.js';
import { formatDateTime, formatKMB } from '../../utils/formatters.js';
import { styleGameButton } from '../../utils/game-look.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';

import { filterAlchemyHistorySessions, sortAlchemyHistorySessions } from './alchemy-history-filters.js';
import { PRE_FIX_MARKER, knownIncludePreFix, loadIncludePreFix, totalsSessions } from './alchemy-pre-fix-sessions.js';
import { TODAYS_PRICE_MARK, todaysPriceNote } from './alchemy-cost-record.js';
import { attachPromise, createPromiseViewState } from './alchemy-promise-view.js';
import {
    CSV_TIME_HEADERS,
    PROFIT_PER_DAY_HEADER_TITLE,
    PROFIT_PER_HOUR_HEADER_TITLE,
    asProfitPerDay,
    csvProfitPerHour,
    csvSessionTimes,
    hoursByInput,
    sessionProfitPerHour,
    sumHours,
    totalsProfitPerHour,
} from './alchemy-session-hours.js';
import {
    HISTORY_TYPE_SCALE,
    createItemCell,
    createTotalsCell,
    createTotalsSort,
    renderTotalsSection,
} from './history-totals-table.js';
import {
    appendItemIcon,
    closeFilterPopup,
    createDateFilterPopup,
    createDateInput,
    createInputItemFilterPopup,
    createPopupBase,
    createPopupButtonRow,
    formatLocalDateValue,
    getItemName,
    getItemsSpriteUrl,
    parseLocalDate,
    renderHistoryPagination,
    showFilterPopup,
} from './history-window.js';

export const ALL_TYPE = 'all';

const TYPE_NAMES = { transmute: 'Transmute', coinify: 'Coinify', decompose: 'Decompose' };

/** A live change waits this long, so a run's every action does not redraw the list */
const LIVE_REDRAW_MS = 1000;

/** How long an open waits for the slower histories before drawing what it has */
const SLOW_TYPE_MS = 250;

const COIN_ITEM_HRID = '/items/coin';

/** The mark each type's totals put on a Labyrinth Shop value */
const SHOP_MARKS = { transmute: '‖', decompose: '§' };

const TOTALS_COLUMNS = [
    { label: 'Input Item' },
    { label: 'Type', ascFirst: true },
    { label: 'Sessions' },
    { label: 'Attempts' },
    { label: 'Successes' },
    { label: 'Input Cost' },
    { label: 'Net', title: 'As in the Net column of each type’s own totals.' },
    { label: 'Profit/h', title: PROFIT_PER_HOUR_HEADER_TITLE },
    { label: 'Profit/d', title: PROFIT_PER_DAY_HEADER_TITLE },
];

const COLUMNS = [
    { key: 'startTime', label: 'Session Start', filterable: true, sortable: true },
    { key: 'historyType', label: 'Type', filterable: true, sortable: true },
    { key: 'inputItemHrid', label: 'Input Item', filterable: true },
    { key: 'totalAttempts', label: 'Attempts', sortable: true },
    { key: 'totalSuccesses', label: 'Successes' },
    { key: 'results', label: 'Results', filterable: true },
    { key: '_profit', label: 'Profit', sortable: true },
    { key: '_profitPerHour', label: 'Profit/h', sortable: true, title: PROFIT_PER_HOUR_HEADER_TITLE },
    { key: '_profitPerDay', label: 'Profit/d', sortable: true, title: PROFIT_PER_DAY_HEADER_TITLE },
];

/**
 * @param {number} ms
 * @param {Function} schedule
 * @returns {Promise<void>}
 */
const delay = (ms, schedule) => new Promise((resolve) => schedule(resolve, ms));

/** The "All" pane. One lives for as long as the window does. */
export class AllHistoryViewer {
    /**
     * @param {Object} shell - The Alchemy History window: `viewers`, `enabledTypes`, `readSessions`, `mountPane`
     */
    constructor(shell) {
        this.shell = shell;
        this.modal = null;
        /** @type {Map<string, {status: 'loading'|'ready'|'failed', sessions: Array, includePreFix: boolean}>} */
        this.records = new Map();
        this.loadGeneration = 0;
        /** Set once the pane is drawn; from then on a late read or a change redraws it */
        this.drawn = false;
        this.sessions = [];
        this.filteredSessions = [];
        this.filters = {
            dateFrom: null,
            dateTo: null,
            selectedInputItems: [],
            selectedTypes: [],
            resultsSearch: '',
        };
        this.sortColumn = 'startTime';
        this.sortDirection = 'desc';
        this.currentPage = 1;
        this.rowsPerPage = 50;
        this.showAll = false;
        this.totalsSort = createTotalsSort();
        /** @type {WeakMap<Object, Object>} profit record per session copy, so a re-read history is priced again */
        this.details = new WeakMap();
        /** "Promised vs. got" state per type: ids are unique only within one type's history */
        this.promiseViews = new Map();

        this.activeFilterPopup = null;
        this.activeFilterButton = null;
        this.popupCloseHandler = null;
        this.itemNameCache = new Map();
        this.itemsSpriteUrl = null;
        this.cachedDateRange = null;
        this.timerRegistry = createTimerRegistry();

        this.unsubscribes = [];
        this.changed = new Set();
        this.redrawTimer = null;
    }

    /**
     * Read the three histories and draw the pane. A history still being read, or one that cannot be read, is
     * named above the list while the others show.
     * @returns {Promise<false|undefined>} False when none could be read
     */
    async openModal() {
        const generation = ++this.loadGeneration;
        this.drawn = false;
        this.deactivate();
        this.promiseViews.clear();
        this.records = new Map(
            this.shell.enabledTypes.map((type) => [type, { status: 'loading', sessions: [], includePreFix: true }])
        );
        this.subscribe();

        const reads = [...this.records.keys()].map((type) => this.loadType(type, generation));
        const wait = delay(SLOW_TYPE_MS, (resolve, ms) => this.timerRegistry.scheduleTimeout(resolve, ms));
        await Promise.race([Promise.all(reads), wait]);
        const readable = () => [...this.records.values()].some((record) => record.status === 'ready');
        if (!readable()) {
            // Draw on the first history that can be read, or give up once none could
            await new Promise((resolve) => {
                for (const read of reads) {
                    (async () => {
                        if (await read) resolve();
                    })();
                }
                (async () => {
                    await Promise.all(reads);
                    resolve();
                })();
            });
        }
        if (generation !== this.loadGeneration) return;
        if (!readable()) return false;

        if (!this.modal) this.createModal();
        this.drawn = true;
        this.refresh();
    }

    /**
     * Read one type's history.
     * @param {string} type
     * @param {number} generation
     * @returns {Promise<boolean>} Whether it was read
     */
    async loadType(type, generation) {
        const characterId = dataManager.getCurrentCharacterId();
        const record = this.records.get(type);
        const viewer = this.shell.viewers.get(type);
        if (!record || !viewer) return false;
        const read = (record.read = (record.read || 0) + 1);
        record.reading = (record.reading || 0) + 1;
        let sessions = null;
        let includePreFix = true;
        try {
            [sessions, includePreFix] = await Promise.all([
                this.shell.readSessions(viewer.tracker),
                knownIncludePreFix(type) ?? loadIncludePreFix(type),
            ]);
        } catch (error) {
            console.error(`[AllHistoryViewer] Failed to read the ${type} history:`, error);
        }
        record.reading -= 1;
        // Another open, another character, the type gone, or a newer read of this type
        if (
            generation !== this.loadGeneration ||
            dataManager.getCurrentCharacterId() !== characterId ||
            this.records.get(type) !== record ||
            record.read !== read
        ) {
            return false;
        }
        if (sessions) {
            for (const session of sessions) session.historyType = type;
            Object.assign(record, { status: 'ready', sessions, includePreFix });
        } else if (record.status !== 'ready') {
            // A failed re-read keeps what is on screen
            record.status = 'failed';
        }
        if (this.drawn) this.refresh({ keepPlace: true });
        return Boolean(sessions);
    }

    /**
     * A type's history setting was turned off while the window lives.
     * @param {string} type
     */
    dropType(type) {
        if (!this.records.delete(type)) return;
        this.promiseViews.delete(type);
        this.changed.delete(type);
        if (this.drawn) this.refresh({ keepPlace: true });
    }

    /** Follow each history's changes while the pane is on screen. */
    subscribe() {
        for (const type of this.records.keys()) {
            const unsubscribe = this.shell.viewers.get(type)?.tracker?.onSessionsChanged?.(() => this.noteChange(type));
            if (unsubscribe) this.unsubscribes.push(unsubscribe);
        }
    }

    /**
     * @param {string} type - Whose history changed
     */
    noteChange(type) {
        this.changed.add(type);
        this.scheduleRedraw();
    }

    /**
     * Read the changed histories again shortly. One already being read is left to finish first: a newer read
     * supersedes it, and a run saving faster than a slow read would keep it from ever landing.
     */
    scheduleRedraw() {
        if (this.redrawTimer || this.changed.size === 0) return;
        this.redrawTimer = setTimeout(() => {
            this.redrawTimer = null;
            for (const type of [...this.changed]) {
                if (!this.drawn || this.records.get(type)?.reading) continue;
                this.changed.delete(type);
                this.loadType(type, this.loadGeneration);
            }
            this.scheduleRedraw();
        }, LIVE_REDRAW_MS);
    }

    /** The pane is off screen: stop following. The next open reads again. */
    deactivate() {
        for (const unsubscribe of this.unsubscribes) unsubscribe();
        this.unsubscribes = [];
        this.changed.clear();
        clearTimeout(this.redrawTimer);
        this.redrawTimer = null;
    }

    /** The window is going: a read still on its way draws nothing. */
    dispose() {
        this.loadGeneration++;
        this.drawn = false;
        this.deactivate();
        this.closeActiveFilterPopup();
        this.timerRegistry.clearAll();
        this.records.clear();
        this.sessions = [];
        this.filteredSessions = [];
        this.modal?.remove();
        this.modal = null;
    }

    createModal() {
        this.modal = document.createElement('div');
        this.modal.className = 'mwi-all-history-pane';
        const part = (name, css) => {
            const el = document.createElement('div');
            el.className = `mwi-all-history-${name}`;
            el.style.cssText = css;
            this.modal.appendChild(el);
        };
        part(
            'controls',
            'display: flex; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between;'
        );
        part('total', 'margin-bottom: 8px;');
        part('badges', 'display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px;');
        part('missing', 'display: none; margin-bottom: 8px; color: #fbbf24;');
        part('table-container', 'overflow-x: auto;');
        part('totals-container', 'overflow-x: auto;');
        part('pagination', 'margin-top: 15px; display: flex; justify-content: space-between; align-items: center;');
        this.shell.mountPane(ALL_TYPE, this.modal);
    }

    /**
     * Redraw from what is held.
     * @param {Object} [options]
     * @param {boolean} [options.keepPlace] - Keep the page and scroll position: the player did not ask for this redraw
     */
    refresh({ keepPlace = false } = {}) {
        if (!this.modal) return;
        const scroller = keepPlace ? this.modal.parentElement : null;
        const scrollTop = scroller?.scrollTop;
        const page = this.currentPage;
        this.sessions = [...this.records.values()].flatMap((record) => record.sessions);
        this.applyFilters();
        if (keepPlace) this.currentPage = Math.min(page, Math.max(1, this.getTotalPages()));
        this.renderTable();
        if (scroller) scroller.scrollTop = scrollTop;
    }

    /**
     * The type's own profit record of a session, worked out once per read of its history. Nothing in a session
     * can stand for "unchanged": a pull can bring saved costs and leave its counts and times alone.
     * @param {Object} session
     * @returns {Object}
     */
    detailFor(session) {
        let detail = this.details.get(session);
        if (!detail) {
            detail = this.shell.viewers.get(session.historyType).computeSessionProfit(session);
            this.details.set(session, detail);
        }
        return detail;
    }

    /**
     * @param {Object} session
     * @returns {{actionTime: number, efficiency: number}|null}
     */
    timingFor(session) {
        return this.shell.viewers.get(session.historyType).getTiming(session.inputItemHrid);
    }

    /**
     * @param {Object} session
     * @returns {Array<string>} The names a results search matches
     */
    resultNames(session) {
        // A coinify run's result is its coins
        if (session.historyType === 'coinify') {
            return session.totalCoinsEarned > 0 ? [this.getItemName(COIN_ITEM_HRID)] : [];
        }
        return Object.keys(session.results || {}).map((hrid) => this.getItemName(hrid));
    }

    applyFilters() {
        this.cachedDateRange = null;
        for (const type of this.records.keys()) {
            const viewer = this.shell.viewers.get(type);
            if (viewer) viewer.timing = new Map();
        }

        let filtered = filterAlchemyHistorySessions(this.sessions, { ...this.filters, resultsSearch: '' });
        const types = this.filters.selectedTypes;
        if (types.length > 0) filtered = filtered.filter((session) => types.includes(session.historyType));
        const search = this.filters.resultsSearch.trim().toLowerCase();
        if (search) {
            filtered = filtered.filter((session) =>
                this.resultNames(session).some((name) => name.toLowerCase().includes(search))
            );
        }

        this.filteredSessions = sortAlchemyHistorySessions(filtered, {
            sortColumn: this.sortColumn,
            sortDirection: this.sortDirection,
            getItemName: (hrid) => this.getItemName(hrid),
            getProfit: (session) => this.detailFor(session),
            getProfitPerHour: (session) =>
                sessionProfitPerHour(session, this.detailFor(session), this.timingFor(session)).perHour,
        });
        this.currentPage = 1;
    }

    hasActiveFilter(column) {
        switch (column) {
            case 'startTime':
                return Boolean(this.filters.dateFrom || this.filters.dateTo);
            case 'historyType':
                return this.filters.selectedTypes.length > 0;
            case 'inputItemHrid':
                return this.filters.selectedInputItems.length > 0;
            case 'results':
                return Boolean(this.filters.resultsSearch.trim());
            default:
                return false;
        }
    }

    clearAllFilters() {
        Object.assign(this.filters, {
            dateFrom: null,
            dateTo: null,
            selectedInputItems: [],
            selectedTypes: [],
            resultsSearch: '',
        });
        this.applyFilters();
        this.renderTable();
    }

    /** @returns {Array<string>} Types in a state, by name */
    typesWith(status) {
        return [...this.records].filter(([, record]) => record.status === status).map(([type]) => TYPE_NAMES[type]);
    }

    renderTable() {
        if (!this.modal) return;
        for (const type of this.records.keys()) {
            const viewer = this.shell.viewers.get(type);
            if (viewer) viewer.timing = new Map();
        }
        this.renderControls();
        this.renderBadges();
        this.renderMissing();

        const container = this.modal.querySelector('.mwi-all-history-table-container');
        container.textContent = '';
        const table = document.createElement('table');
        table.style.cssText = `width: 100%; min-width: max-content; border-collapse: collapse; color: #fff; white-space: nowrap; font-size: ${HISTORY_TYPE_SCALE.body};`;
        const thead = document.createElement('thead');
        thead.appendChild(this.buildHeaderRow());
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        table.appendChild(tbody);
        const page = this.getPaginatedSessions();
        if (page.length === 0) {
            const row = document.createElement('tr');
            const cell = document.createElement('td');
            cell.colSpan = COLUMNS.length;
            if (this.sessions.length > 0) cell.textContent = 'No sessions match the current filters.';
            else if ([...this.records.values()].every((record) => record.status === 'ready')) {
                cell.textContent = 'No alchemy history recorded yet.';
            } else cell.textContent = 'Nothing to show from the histories read so far.';
            cell.style.cssText = 'padding: 20px; text-align: center; color: #888;';
            row.appendChild(cell);
            tbody.appendChild(row);
        }
        page.forEach((session, index) => this.appendSessionRow(tbody, session, index));
        container.appendChild(table);

        this.renderTotals();
        renderHistoryPagination(this, this.modal.querySelector('.mwi-all-history-pagination'));
    }

    buildHeaderRow() {
        const headerRow = document.createElement('tr');
        headerRow.style.background = '#1a1a1a';
        for (const column of COLUMNS) {
            const th = document.createElement('th');
            th.style.cssText =
                'padding: 10px; text-align: left; border-bottom: 2px solid #555; user-select: none; white-space: nowrap;';
            const content = document.createElement('div');
            content.style.cssText = 'display: flex; align-items: center; gap: 8px;';
            const label = document.createElement('span');
            label.textContent = column.label;
            if (column.title) label.title = column.title;
            if (column.sortable) {
                label.style.cursor = 'pointer';
                if (this.sortColumn === column.key) label.textContent += this.sortDirection === 'asc' ? ' ▲' : ' ▼';
                label.addEventListener('click', () => {
                    if (this.sortColumn === column.key) {
                        this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
                    } else {
                        this.sortColumn = column.key;
                        this.sortDirection = column.key === 'historyType' ? 'asc' : 'desc';
                    }
                    this.applyFilters();
                    this.renderTable();
                });
            }
            content.appendChild(label);
            if (column.filterable) {
                const button = document.createElement('button');
                button.textContent = '⋮';
                button.style.cssText = `background: none; border: none; color: ${this.hasActiveFilter(column.key) ? '#4a90e2' : '#aaa'}; cursor: pointer; font-size: ${HISTORY_TYPE_SCALE.glyph}; padding: 2px 4px; font-weight: bold;`;
                button.dataset.filterColumn = column.key;
                button.addEventListener('click', (event) => {
                    event.stopPropagation();
                    this.showFilterPopup(column.key, button);
                });
                content.appendChild(button);
            }
            th.appendChild(content);
            headerRow.appendChild(th);
        }
        return headerRow;
    }

    /** @returns {string} The input item's name, with its enhancement level: the list has no column for it */
    inputName(session) {
        const level = session.enhancementLevel > 0 ? ` +${session.enhancementLevel}` : '';
        return this.getItemName(session.inputItemHrid) + level;
    }

    appendSessionRow(tbody, session, index) {
        const type = session.historyType;
        const viewer = this.shell.viewers.get(type);
        const detail = this.detailFor(session);
        const row = document.createElement('tr');
        row.style.cssText = `border-bottom: 1px solid #333; background: ${index % 2 === 0 ? '#2a2a2a' : '#252525'};`;
        const textCell = (text) => {
            const cell = document.createElement('td');
            cell.textContent = text;
            cell.style.padding = '6px 10px';
            return cell;
        };

        row.appendChild(viewer.createStartCell(session));
        row.appendChild(textCell(TYPE_NAMES[type]));
        const { cell: inputCell, line } = createItemCell();
        this.appendItemIcon(line, session.inputItemHrid, 20);
        const name = document.createElement('span');
        name.textContent = this.inputName(session);
        line.appendChild(name);
        row.appendChild(inputCell);
        row.appendChild(textCell(session.totalAttempts));
        const successCell = textCell(
            `${session.totalSuccesses} (${session.totalAttempts - session.totalSuccesses} failed)`
        );
        row.appendChild(successCell);

        if (type === 'coinify') {
            const coins = viewer.createCoinsCell(session);
            coins.textContent += ' coins';
            row.appendChild(coins);
        } else {
            const results = textCell('');
            viewer.renderResultsCell(results, session);
            row.appendChild(results);
        }

        row.appendChild(viewer.createProfitCell(session, detail));
        row.append(...viewer.createRateCells(session, detail));
        tbody.appendChild(row);

        if (!this.promiseViews.has(type)) this.promiseViews.set(type, createPromiseViewState());
        attachPromise(row, {
            session,
            detail,
            timing: this.timingFor(session),
            columns: COLUMNS.length,
            nameOf: (hrid) => this.getItemName(hrid),
            state: this.promiseViews.get(type),
            successCell,
        });
    }

    /**
     * One totals row per input item and type, plus each type's pooled rows, cut from the row that type's own
     * totals table would draw.
     */
    renderTotals() {
        const container = this.modal.querySelector('.mwi-all-history-totals-container');
        const rows = [];
        const legends = new Map();
        let leftOut = 0;
        const overalls = [];
        const overallHours = [];
        for (const [type, record] of this.records) {
            const viewer = this.shell.viewers.get(type);
            const shown = this.filteredSessions.filter((session) => session.historyType === type);
            if (!viewer || shown.length === 0) continue;
            const counted = totalsSessions(shown, record.includePreFix);
            leftOut += shown.length - counted.length;
            const groups = viewer.computeInputItemTotals(counted, (session) => this.detailFor(session));
            const pooled = viewer.computePooledTotals?.(groups) ?? [];
            const hours = hoursByInput(counted, (hrid) => viewer.getTiming(hrid));
            const columns = viewer.totalsColumns.map((column) => column.label);
            if (groups.length > 0) {
                overalls.push({ type, ...viewer.computeOverallTotals(groups) });
                overallHours.push(...groups.map((group) => hours.get(group.inputItemHrid)));
            }
            [...groups, ...pooled].forEach((group, index) => {
                const source = viewer.buildTotalsRow(group, rows.length + index, hours);
                const cells = Array.from(source.cells);
                const row = document.createElement('tr');
                row.style.cssText = source.style.cssText;
                row.totalsKind = source.totalsKind;
                row.totalsFlagged = source.totalsFlagged;
                for (const { label } of TOTALS_COLUMNS) {
                    if (label === 'Type') {
                        row.appendChild(createTotalsCell(TYPE_NAMES[type], { sort: TYPE_NAMES[type] }));
                    } else {
                        row.appendChild(cells[columns.indexOf(label)]);
                    }
                }
                rows.push(row);
            });
            for (const line of viewer.totalsLegend) {
                if (!legends.has(line)) legends.set(line, []);
                legends.get(line).push(TYPE_NAMES[type]);
            }
        }

        const missing = [...this.typesWith('loading'), ...this.typesWith('failed')];
        // The same mark can mean different things in two types' tables, so a line not shared by all names its own
        const legendParts = [...legends].map(([line, names]) =>
            names.length === this.records.size ? line : `${names.join(', ')}: ${line}`
        );
        if (leftOut > 0) {
            legendParts.push(
                `${leftOut} session${leftOut === 1 ? '' : 's'} marked ${PRE_FIX_MARKER} left out of these totals, as set in the type's own tab`
            );
        }
        const total = overalls.length > 0 ? this.buildOverallRow(overalls, sumHours(overallHours), missing) : null;
        if (total) rows.push(total);

        renderTotalsSection(container, {
            heading: 'Totals by Input Item and Type' + (missing.length > 0 ? ` (without ${missing.join(', ')})` : ''),
            columns: TOTALS_COLUMNS,
            rows,
            sort: this.totalsSort,
            legendParts,
            emptyText:
                leftOut > 0
                    ? "Every session in view was recorded before the fix, and its tab's box leaves those out."
                    : null,
        });
        // Above the list, which is a page long before the totals table's own row
        this.modal
            .querySelector('.mwi-all-history-total')
            .replaceChildren(...(total ? [this.buildOverallLine(total, leftOut)] : []));
    }

    /**
     * The "All items" line: the three tabs' own overall figures added together, with their marks. Profit/h is
     * the summed profit over the summed hours.
     * @param {Array<Object>} overalls - Each type's `computeOverallTotals`, with its `type`
     * @param {{hours: number, estimated: boolean, unknown: boolean}} hours
     * @param {Array<string>} missing - Histories the line does not include
     * @returns {HTMLTableRowElement}
     */
    buildOverallRow(overalls, hours, missing) {
        const sum = (key) => overalls.reduce((total, overall) => total + (overall[key] || 0), 0);
        const any = (key) => overalls.some((overall) => overall[key]);
        const impossible = any('hasImpossibleGroup');
        const revenueUnpriced = any('revenueUnpriced');
        const shopMarks = overalls
            .filter((overall) => overall.revenueShopValued)
            .map((overall) => SHOP_MARKS[overall.type] || '')
            .join('');
        const impossibleTitle = impossible
            ? 'A transmute group above is flagged as internally impossible, so this figure is hidden, as in its tab.'
            : undefined;
        const attempts = sum('attempts');
        const successes = sum('successes');
        const inputCost = sum('inputCost');
        const todays = sum('todaysPriceSessions');
        const net = sum('net');

        const row = document.createElement('tr');
        row.className = 'mwi-all-total-row';
        row.style.cssText = 'border-top: 2px solid #555; background: #1f1f1f;';
        row.totalsKind = 'all';

        const label = document.createElement('td');
        label.style.cssText = 'padding: 6px 10px; font-weight: bold;';
        const name = document.createElement('div');
        name.textContent = `${impossible ? '⚠ ' : ''}All items${missing.length > 0 ? ` (without ${missing.join(', ')})` : ''}`;
        const time = document.createElement('div');
        time.style.cssText = `color: #888; font-weight: normal; font-size: ${HISTORY_TYPE_SCALE.note};`;
        time.textContent = hours.unknown
            ? 'hours unknown'
            : `${hours.estimated ? TODAYS_PRICE_MARK : ''}${hours.hours.toFixed(1)} h recorded`;
        label.append(name, time);
        row.appendChild(label);

        const add = (text, options = {}) => row.appendChild(createTotalsCell(text, { bold: true, ...options }));
        add('—');
        add(String(sum('sessionCount')));
        add(String(attempts));
        // One type: as its tab shows it. Across types only the count adds up: each operation has its own
        // success chance, so a combined percentage would describe none of them
        const share = overalls.length === 1 && attempts > 0 ? ` (${((successes / attempts) * 100).toFixed(1)}%)` : '';
        add(impossible ? '—' : `${successes}${share}`, { title: impossibleTitle });
        add(
            impossible
                ? '—'
                : formatKMB(inputCost, 1) + (any('inputUnpriced') ? '*' : '') + (todays > 0 ? TODAYS_PRICE_MARK : ''),
            { title: impossibleTitle ?? todaysPriceNote(todays) }
        );
        add((impossible ? '—' : formatKMB(net, 1)) + (revenueUnpriced ? '¶' : '') + shopMarks, {
            color: impossible ? '#fbbf24' : net >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS,
            title:
                impossibleTitle ??
                (revenueUnpriced
                    ? 'Includes an unpriced output — this total is incomplete, not a confirmed figure.'
                    : undefined),
        });

        const perHour = totalsProfitPerHour(
            {
                impossible,
                revenueUnpriced,
                revenueShopValued: any('revenueShopValued'),
                inputUnpriced: any('inputUnpriced'),
                todaysPriceSessions: todays,
                catalystTodaysPriceSessions: sum('catalystTodaysPriceSessions'),
                catalystUnpricedSessions: sum('catalystUnpricedSessions'),
                catalystUnrecordedSessions: sum('catalystUnrecordedSessions'),
                catalystEstimatedSessions: sum('catalystEstimatedSessions'),
                net,
            },
            hours,
            { shopMark: shopMarks }
        );
        add(perHour.text, { title: perHour.title });
        const perDay = asProfitPerDay(perHour);
        add(perDay.text, { title: perDay.title });
        return row;
    }

    /**
     * The same line as wrapping text, above the list.
     * @param {HTMLTableRowElement} row
     * @param {number} [leftOut=0] - Listed sessions the totals do not count
     * @returns {HTMLElement}
     */
    buildOverallLine(row, leftOut = 0) {
        const [label, ...cells] = row.cells;
        const [name, time] = label.children;
        const parts = [name.textContent, time.textContent];
        cells.forEach((cell, index) => {
            const column = TOTALS_COLUMNS[index + 1].label;
            if (column !== 'Type') parts.push(`${column} ${cell.textContent}`);
        });
        if (leftOut > 0) parts.push(`${leftOut} older session${leftOut === 1 ? '' : 's'} not counted`);
        const line = document.createElement('div');
        line.className = 'mwi-all-total-line';
        line.style.cssText = `color: #fff; font-weight: bold; font-size: ${HISTORY_TYPE_SCALE.body}; padding: 6px 10px; background: #1f1f1f; border-radius: 4px; contain: inline-size;`;
        line.textContent = parts.join(' · ');
        return line;
    }

    /** The line naming any history the list is missing. */
    renderMissing() {
        const line = this.modal.querySelector('.mwi-all-history-missing');
        line.textContent = '';
        const loading = this.typesWith('loading');
        const failed = this.typesWith('failed');
        line.style.display = loading.length + failed.length > 0 ? '' : 'none';
        const parts = [];
        if (loading.length > 0) parts.push(`Still loading: ${loading.join(', ')} history.`);
        if (failed.length > 0) parts.push(`Could not read your ${failed.join(', ')} history.`);
        line.appendChild(document.createTextNode(parts.join(' ')));
        if (failed.length === 0) return;
        const retry = document.createElement('button');
        retry.textContent = 'Try again';
        styleGameButton(retry, 'primary', true);
        retry.style.marginLeft = '10px';
        retry.addEventListener('click', () => {
            for (const [type, record] of this.records) {
                if (record.status === 'failed') {
                    record.status = 'loading';
                    this.loadType(type, this.loadGeneration);
                }
            }
            this.refresh({ keepPlace: true });
        });
        line.appendChild(retry);
    }

    renderControls() {
        const controls = this.modal.querySelector('.mwi-all-history-controls');
        controls.textContent = '';
        const count = this.filteredSessions.length;
        const stats = document.createElement('span');
        stats.style.cssText = `color: #aaa; font-size: ${HISTORY_TYPE_SCALE.body};`;
        stats.textContent = `${count} session${count !== 1 ? 's' : ''}`;
        controls.appendChild(stats);

        const buttons = document.createElement('div');
        buttons.style.cssText = 'display: flex; gap: 8px; flex-wrap: wrap; margin-left: auto;';
        if (COLUMNS.some((column) => this.hasActiveFilter(column.key))) {
            const clear = document.createElement('button');
            clear.textContent = 'Clear All Filters';
            styleGameButton(clear, 'quiet', true);
            Object.assign(clear.style, { height: 'auto', minHeight: '1.5rem' });
            clear.addEventListener('click', () => this.clearAllFilters());
            buttons.appendChild(clear);
        }
        const exportButton = document.createElement('button');
        exportButton.textContent = 'Export';
        styleGameButton(exportButton, 'primary', true);
        exportButton.disabled = this.typesWith('loading').length > 0;
        if (exportButton.disabled) exportButton.title = 'Waiting for every history to be read';
        exportButton.addEventListener('click', () => this.exportLatest());
        buttons.appendChild(exportButton);
        controls.appendChild(buttons);
    }

    renderBadges() {
        const container = this.modal.querySelector('.mwi-all-history-badges');
        container.textContent = '';
        const badges = [];
        const { dateFrom, dateTo, selectedInputItems, selectedTypes, resultsSearch } = this.filters;
        if (dateFrom || dateTo) {
            const parts = [dateFrom, dateTo]
                .filter(Boolean)
                .map((date) => formatDateTime(date, { includeTime: false }));
            badges.push([
                `Date: ${parts.join(' - ')}`,
                () => Object.assign(this.filters, { dateFrom: null, dateTo: null }),
            ]);
        }
        if (selectedTypes.length > 0) {
            const names = selectedTypes.map((type) => TYPE_NAMES[type]).join(', ');
            badges.push([`Type: ${names}`, () => (this.filters.selectedTypes = [])]);
        }
        if (selectedInputItems.length > 0) {
            const label =
                selectedInputItems.length === 1
                    ? this.getItemName(selectedInputItems[0])
                    : `${selectedInputItems.length} input items`;
            badges.push([`Input: ${label}`, () => (this.filters.selectedInputItems = [])]);
        }
        if (resultsSearch.trim()) {
            badges.push([`Result: ${resultsSearch.trim()}`, () => (this.filters.resultsSearch = '')]);
        }

        for (const [label, remove] of badges) {
            const badge = document.createElement('div');
            badge.style.cssText = `display: flex; align-items: center; gap: 6px; padding: 4px 8px; background: #3a3a3a; border: 1px solid #555; border-radius: 4px; color: #aaa; font-size: ${HISTORY_TYPE_SCALE.body};`;
            const text = document.createElement('span');
            text.textContent = label;
            const button = document.createElement('button');
            button.textContent = '✕';
            button.style.cssText = `background: none; border: none; color: #aaa; cursor: pointer; padding: 0; font-size: ${HISTORY_TYPE_SCALE.body}; line-height: 1;`;
            button.addEventListener('click', () => {
                remove();
                this.applyFilters();
                this.renderTable();
            });
            badge.append(text, button);
            container.appendChild(badge);
        }
        container.style.display = badges.length > 0 ? 'flex' : 'none';
    }

    // ─── Export ──────────────────────────────────────────────────────────────

    /** Export what is shown, as the histories stand now. */
    async exportLatest() {
        const generation = this.loadGeneration;
        // The re-read prices every row afresh, as a type's own export does
        await Promise.all([...this.records.keys()].map((type) => this.loadType(type, generation)));
        if (generation !== this.loadGeneration) return;
        this.exportHistory();
    }

    exportHistory() {
        const escape = (val) => `"${String(val === null || val === undefined ? '' : val).replace(/"/g, '""')}"`;
        const headers = [
            'Session Start',
            'Type',
            'Input Item',
            'Attempts',
            'Successes',
            'Results',
            'Profit',
            'Data Note',
            'Profit/h',
            'Profit/d',
            ...CSV_TIME_HEADERS,
        ];
        const rows = this.filteredSessions.map((session) => {
            const type = session.historyType;
            const viewer = this.shell.viewers.get(type);
            const detail = this.detailFor(session);
            const perHour = csvProfitPerHour(session, detail, this.timingFor(session));
            const times = csvSessionTimes(session);
            const notes = [viewer.exportNote(session, detail), perHour.note, times.note];
            return [
                formatDateTime(new Date(session.startTime)),
                TYPE_NAMES[type],
                this.inputName(session),
                session.totalAttempts,
                session.totalSuccesses,
                viewer.formatResultsText(session),
                Math.round(detail.profit),
                notes.filter(Boolean).join('; '),
                perHour.value,
                perHour.dayValue,
                ...times.values,
            ]
                .map(escape)
                .join(',');
        });
        const date = new Date().toISOString().slice(0, 10);
        downloadFile(`alchemy-history-${date}.csv`, [headers.map(escape).join(','), ...rows].join('\n'), 'text/csv');
    }

    // ─── Filter popups and the shared helpers' hooks ─────────────────────────

    showFilterPopup(columnKey, button) {
        showFilterPopup(this, columnKey, button);
    }

    closeActiveFilterPopup() {
        closeFilterPopup(this);
    }

    createDateFilterPopup() {
        return createDateFilterPopup(this);
    }

    createInputItemFilterPopup() {
        return createInputItemFilterPopup(this);
    }

    /** One popup with Apply and Clear; `read` copies the popup's state into the filters, `reset` empties them. */
    applyingButtons(read, reset) {
        const done = (change) => () => {
            change();
            this.applyFilters();
            this.renderTable();
            this.closeActiveFilterPopup();
        };
        return createPopupButtonRow(done(read), done(reset));
    }

    createTypeFilterPopup() {
        const popup = createPopupBase('Filter by Type');
        markToolashaSurface(popup, 'popover');
        const pending = new Set(this.filters.selectedTypes);
        for (const type of this.records.keys()) {
            const label = document.createElement('label');
            label.style.cssText = 'display: flex; align-items: center; gap: 8px; padding: 4px 2px; color: #ddd;';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.value = type;
            box.checked = pending.has(type);
            box.addEventListener('change', () => (box.checked ? pending.add(type) : pending.delete(type)));
            label.append(box, document.createTextNode(TYPE_NAMES[type]));
            popup.appendChild(label);
        }
        popup.appendChild(
            this.applyingButtons(
                () => (this.filters.selectedTypes = [...pending]),
                () => (this.filters.selectedTypes = [])
            )
        );
        return popup;
    }

    createResultsFilterPopup() {
        const popup = createPopupBase('Filter by Result Item');
        popup.style.minWidth = '220px';
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'Item name...';
        input.value = this.filters.resultsSearch;
        input.style.cssText =
            'width: 100%; padding: 6px; margin-bottom: 10px; background: #1a1a1a; border: 1px solid #555; border-radius: 3px; color: #fff; box-sizing: border-box;';
        popup.appendChild(input);
        popup.appendChild(
            this.applyingButtons(
                () => (this.filters.resultsSearch = input.value),
                () => (this.filters.resultsSearch = '')
            )
        );
        return popup;
    }

    createPopupBase(title) {
        return createPopupBase(title);
    }

    createDateInput(label, value, min, max) {
        return createDateInput(label, value, min, max);
    }

    createPopupButtonRow(onApply, onClear) {
        return createPopupButtonRow(onApply, onClear);
    }

    parseLocalDate(value) {
        return parseLocalDate(value);
    }

    formatLocalDateValue(date) {
        return formatLocalDateValue(date);
    }

    appendItemIcon(parent, hrid, size = 20) {
        appendItemIcon(this, parent, hrid, size);
    }

    getItemsSpriteUrl() {
        return getItemsSpriteUrl(this);
    }

    getItemName(hrid) {
        return getItemName(this, hrid);
    }

    getPaginatedSessions() {
        if (this.showAll) return this.filteredSessions;
        const start = (this.currentPage - 1) * this.rowsPerPage;
        return this.filteredSessions.slice(start, start + this.rowsPerPage);
    }

    getTotalPages() {
        if (this.showAll) return 1;
        return Math.ceil(this.filteredSessions.length / this.rowsPerPage);
    }
}
