/**
 * Enhancing History window
 * A History tab on the Enhancing page opening a window like Alchemy History: the runs the Enhancement Tracker
 * saved, one line per item that folds open to its runs, or as one list of all runs. Reads only.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { formatDateTime, formatKMB, formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { filterAlchemyHistorySessions, sortAlchemyHistorySessions } from '../alchemy/alchemy-history-filters.js';
import {
    HISTORY_TYPE_SCALE,
    createItemCell,
    createTotalsCell,
    createTotalsSort,
    renderTotalsSection,
    totalsRowStyle,
} from '../alchemy/history-totals-table.js';
import {
    appendItemIcon,
    closeFilterPopup,
    createDateFilterPopup,
    createDateInput,
    createHistoryTab,
    createHistoryWindow,
    createInputItemFilterPopup,
    createPopupBase,
    createPopupButtonRow,
    formatLocalDateValue,
    getItemName,
    getItemsSpriteUrl,
    parseLocalDate,
    renderHistoryPagination,
    scrollTablist,
    showFilterPopup,
} from '../alchemy/history-window.js';
import enhancementTracker from './enhancement-tracker.js';
import enhancementUI from './enhancement-ui.js';
import { sessionsLoaded } from './enhancement-storage.js';
import {
    attemptsAgainst,
    PROFIT_LEFT_OUT,
    buildRun,
    counted,
    describeCounted,
    groupRunsByItem,
    readProfit,
    sumProfit,
    summarizeRuns,
} from './enhancing-history-data.js';
import { MARKET_SELL_TAX } from './enhancement-profit.js';
import { readMarketPair, salePriceFrom } from './enhancement-sale-prices.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';

const TAB_ATTRIBUTE = 'data-mwi-enhancing-history-tab';
const PANEL_SELECTOR = '[class*="EnhancingPanel_enhancingPanel"]';
const COMMAND_NAME = 'Enhancing History';

const VIEWS = [
    { key: 'item', label: 'By item' },
    { key: 'runs', label: 'All runs' },
];

/** The profit column, by the prices its figures use */
const PROFIT_COLUMNS = {
    now: {
        label: 'Profit now',
        title:
            "What the piece sells for at today's prices (as this window opened), less the piece each run started with " +
            'and what was spent. A running run counts as if sold now',
    },
    then: {
        label: 'Profit then',
        title:
            'What the piece sold for at the time of the last attempt, less what the starting piece sold for as the ' +
            'run began and what was spent',
    },
};

const itemColumns = (profit) => [
    { label: 'Item', ascFirst: true },
    { label: 'Runs' },
    { label: 'Attempts / expected', title: 'Attempts of the finished runs that count, against what was expected' },
    { label: 'Luck', title: 'By how many runs take longer, not by the average' },
    { label: 'Cost', title: 'Spent on every run, at the prices of the time' },
    profit,
    { label: 'XP' },
    { label: 'Best', title: 'Highest level reached' },
    { label: 'Last' },
];

const RUN_COLUMNS = [
    { key: 'startTime', label: 'Started', sortable: true, filterable: true },
    { key: 'inputItemHrid', label: 'Item', sortable: true, filterable: true },
    { key: 'levels', label: 'Levels' },
    { key: 'totalAttempts', label: 'Attempts', sortable: true },
    { key: 'expected', label: 'Expected' },
    { key: 'luck', label: 'Luck' },
    { key: 'ended', label: 'Ended' },
    { key: 'protections', label: 'Protections' },
    { key: 'cost', label: 'Cost', sortable: true },
    { key: 'expectedCost', label: 'Expected Cost' },
    { key: 'profit', sortable: true },
    { key: 'xp', label: 'XP', sortable: true },
];

const NO_FILTERS = { dateFrom: null, dateTo: null, selectedInputItems: [], savedPrices: false };

/** The strip holding the Enhancing page's own tabs, found by role so any game language works */
function findEnhancingTablist() {
    let node = document.querySelector(PANEL_SELECTOR);
    for (let depth = 0; node && depth < 5; depth++) {
        const tablist = node.querySelector('[role="tablist"]');
        if (tablist) return tablist;
        if (node.matches('[class*="MainPanel_mainPanel"]')) return null;
        node = node.parentElement;
    }
    return null;
}

const count = (value) => formatWithSeparator(Math.round(value));

/** @returns {string} A run's climb, `+0 to +7` */
const climb = (run) => `+${run.startLevel} to +${run.targetLevel}`;

/** @returns {string} How a run ended and the level reached */
const endedText = (run) => (run.ended === 'reached' ? `reached +${run.level}` : `${run.ended} at +${run.level}`);

/** Of one run, or of a sum of them */
const costText = (run) => (run.gap > 0 ? '≥' : '') + formatKMB(run.cost, 1) + (run.unpriced ? '*' : '');

/** A dash for a run recorded before XP was */
const xpText = (run) => (run.xp > 0 ? (run.gap > 0 ? '≥' : '') + formatKMB(run.xp, 1) : '—');

const signed = (coins) => `${coins < 0 ? '−' : '+'}${formatKMB(Math.abs(coins), 1)}`;

/** @returns {string} One run's profit; `≤` when attempts it missed cost something too */
const profitText = (profit) =>
    profit.net === null ? '—' : `${profit.leftOut === 'gap' ? '≤ ' : ''}${signed(profit.net)}`;

/** @returns {string} A sum's, with how many of its runs it holds when not all */
const profitSumText = (sum) =>
    sum.net === null ? '—' : signed(sum.net) + (sum.counted < sum.runs ? ` (${sum.counted} of ${sum.runs} runs)` : '');

const profitColor = (net) => (net === null || net === 0 ? '' : net > 0 ? config.COLOR_PROFIT : config.COLOR_LOSS);

const afterTax = () => (isIronCowCharacter() ? '' : ` after ${(MARKET_SELL_TAX * 100).toFixed(0)}% tax`);

const coins = (value) => formatKMB(value, 1);

/**
 * What the marks of {@link costText} on these runs and their sums mean, empty when none has one.
 * @param {Array<{unpriced: boolean, gap: number}>} runs
 * @returns {string}
 */
const costMarks = (runs) =>
    [
        runs.some((run) => run.unpriced) && '*: an input had no price, so cost leaves it out',
        runs.some((run) => run.gap > 0) &&
            '≥: attempts made while no page was connected are in neither the count, the cost nor the XP, so profit is ' +
                'at most (≤) what it says',
    ]
        .filter(Boolean)
        .join('. ');

/** The line explaining the marks of {@link costText}, shown only while one is on screen */
function createCostNote(runs = []) {
    const note = document.createElement('div');
    note.className = 'mwi-enhancing-history-unpriced';
    note.textContent = costMarks(runs);
    note.style.cssText = `color: #888; font-size: ${HISTORY_TYPE_SCALE.note}; margin-top: 6px; contain: inline-size;`;
    return note;
}

function luckColor(word) {
    if (word === 'lucky') return config.COLOR_PROFIT;
    if (word === 'unlucky') return config.COLOR_LOSS;
    return '';
}

class EnhancingHistoryViewer {
    constructor() {
        this.isInitialized = false;
        this.modal = null;
        this.tabWatcher = null;
        this.tablistStyled = null;
        this.settingHandler = null;
        this.timerRegistry = createTimerRegistry();
        this.itemFilterTitle = 'Filter by Item';
        this.resetState();
    }

    /** What the window keeps while the page is loaded; a teardown (character switch) starts over */
    resetState() {
        this.view = 'item';
        this.sessions = [];
        this.filteredSessions = [];
        this.filters = { ...NO_FILTERS, resultsSearch: '' };
        this.sortColumn = 'startTime';
        this.sortDirection = 'desc';
        this.itemSort = createTotalsSort('Last', 'desc');
        this.openItems = new Set();
        this.currentPage = 1;
        this.rowsPerPage = 50;
        this.showAll = false;
        this.paginationNoun = 'runs';
        this.itemNameCache = new Map();
        this.itemsSpriteUrl = null;
        this.cachedDateRange = null;
        this.activeFilterPopup = null;
        this.activeFilterButton = null;
        this.popupCloseHandler = null;
    }

    initialize() {
        if (this.isInitialized || typeof document === 'undefined' || !config.getSetting('enhancementTracker')) return;
        this.isInitialized = true;

        this.tabWatcher = createMutationWatcher(
            document.body,
            (mutations) => {
                if (mutationsTouchSelector(mutations, `[role="tablist"], ${PANEL_SELECTOR}`)) this.addTab();
            },
            { childList: true, subtree: true }
        );
        this.settingHandler = (enabled) => {
            if (enabled) this.addTab();
            else {
                this.closeModal();
                this.removeTab();
            }
        };
        config.onSettingChange('enhancementTracker', this.settingHandler);
        registerCommand({
            name: COMMAND_NAME,
            hint: 'Saved enhancing runs by item, with attempts and luck',
            run: () => this.openModal(),
            when: () => Boolean(config.getSetting('enhancementTracker')),
        });
        this.addTab();
    }

    disable() {
        if (!this.isInitialized) return;
        this.closeActiveFilterPopup();
        unregisterCommand(COMMAND_NAME);
        if (this.settingHandler) config.offSettingChange('enhancementTracker', this.settingHandler);
        this.settingHandler = null;
        this.tabWatcher?.();
        this.tabWatcher = null;
        this.removeTab();
        this.modal?.remove();
        this.modal = null;
        this.timerRegistry.clearAll();
        this.resetState();
        this.isInitialized = false;
    }

    // ─── Tab ─────────────────────────────────────────────────────────────────

    addTab() {
        if (!config.getSetting('enhancementTracker')) return;
        const tablist = findEnhancingTablist();
        if (!tablist || tablist.querySelector(`[${TAB_ATTRIBUTE}]`)) return;
        // One of the game's own tabs, never one another feature added
        const reference = Array.from(tablist.querySelectorAll('[role="tab"]')).find(
            (tab) => !Object.keys(tab.dataset).some((key) => key.startsWith('mwi'))
        );
        if (!reference) return;
        const tab = createHistoryTab(reference, {
            attribute: TAB_ATTRIBUTE,
            label: 'History',
            onClick: () => this.openModal(),
        });
        reference.parentElement.appendChild(tab);
        this.tablistStyled = scrollTablist(tablist, this.tablistStyled);
    }

    removeTab() {
        document.querySelectorAll(`[${TAB_ATTRIBUTE}]`).forEach((tab) => tab.remove());
        if (this.tablistStyled) {
            const { el, overflowX, flexWrap } = this.tablistStyled;
            el.style.overflowX = overflowX;
            el.style.flexWrap = flexWrap;
            this.tablistStyled = null;
        }
    }

    // ─── Window ──────────────────────────────────────────────────────────────

    openModal() {
        if (!config.getSetting('enhancementTracker')) return;
        this.ensureModal();
        this.modal.style.display = 'flex';
        this.load();
    }

    closeModal() {
        this.closeActiveFilterPopup();
        if (this.modal) this.modal.style.display = 'none';
    }

    /** Read the tracker's sessions as they stand and draw them */
    load() {
        const status = this.modal.querySelector('.mwi-enhancing-history-status');
        const body = this.modal.querySelector('.mwi-enhancing-history-body');
        const loaded = sessionsLoaded();
        status.style.display = loaded ? 'none' : '';
        body.style.display = loaded ? '' : 'none';
        if (!loaded) return;

        this.sessions = [];
        this.itemNameCache.clear();
        this.marketPairs = new Map();
        for (const session of Object.values(enhancementTracker.getAllSessions())) {
            try {
                const run = buildRun(session);
                run.profitNow = readProfit(run, (hrid, enhancementLevel) =>
                    getItemPriceInfo(hrid, { enhancementLevel, context: 'profit', side: 'sell' })
                );
                run.profitThen =
                    run.saved &&
                    readProfit(run, (hrid, level) => ({
                        price: salePriceFrom(hrid, level === run.saved.end.level ? run.saved.end : run.saved.start),
                    }));
                this.sessions.push(run);
                // An item gone from the game data keeps the name it was recorded under
                if (run.itemName && !dataManager.getItemDetails(run.inputItemHrid)) {
                    this.itemNameCache.set(run.inputItemHrid, run.itemName);
                }
            } catch (error) {
                console.error('[EnhancingHistory] Could not read a session:', session?.id, error);
            }
        }
        this.applyFilters();
        this.renderTable();
    }

    ensureModal() {
        if (this.modal) return;
        const { modal, content } = createHistoryWindow({
            prefix: 'mwi-enhancing-history',
            onClose: () => this.closeModal(),
        });
        this.modal = modal;
        content.querySelector('.mwi-enhancing-history-title').textContent = 'Enhancing History';

        const part = (className, css, parent = content) => {
            const element = document.createElement('div');
            element.className = `mwi-enhancing-history-${className}`;
            element.style.cssText = css;
            parent.appendChild(element);
            return element;
        };
        part('switcher', 'display: flex; gap: 6px; margin-bottom: 14px; flex: 0 0 auto;');
        const status = part('status', `display: none; padding: 20px; text-align: center; color: ${GAME_COLORS.text};`);
        status.setAttribute('role', 'status');
        status.textContent = 'Your enhancing history has not been read yet. Close this and try again in a moment.';

        // The only part that scrolls, so the title and its close button stay where they are
        const body = part('body', 'flex: 1 1 auto; min-height: 0; overflow: auto;');
        part(
            'controls',
            'display: flex; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between;',
            body
        );
        part('badges', 'display: none; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px;', body);
        part('table-container', 'overflow-x: auto;', body);
        part(
            'pagination',
            'margin-top: 15px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;',
            body
        );

        markToolashaSurface(this.modal, 'modal');
        document.body.appendChild(this.modal);
    }

    // ─── Filtering ───────────────────────────────────────────────────────────

    applyFilters() {
        this.cachedDateRange = null;
        const runs = this.filters.savedPrices ? this.sessions.filter((run) => run.saved) : this.sessions;
        this.filteredSessions = sortAlchemyHistorySessions(filterAlchemyHistorySessions(runs, this.filters), {
            // The shared sort's column whose rows without a figure stay last both ways, which a profit needs too
            sortColumn: this.sortColumn === 'profit' ? '_profitPerHour' : this.sortColumn,
            sortDirection: this.sortDirection,
            getItemName: (hrid) => this.getItemName(hrid),
            profitCache: new Map(),
            getProfitPerHour: (run) => this.profitOf(run).net,
        });
        this.currentPage = 1;
    }

    hasAnyFilter() {
        const { dateFrom, dateTo, selectedInputItems, savedPrices } = this.filters;
        return Boolean(dateFrom || dateTo || selectedInputItems.length || savedPrices);
    }

    clearFilters(keys = Object.keys(NO_FILTERS)) {
        for (const key of keys) this.filters[key] = NO_FILTERS[key];
        this.applyFilters();
        this.renderTable();
    }

    // ─── Profit ──────────────────────────────────────────────────────────────

    profitColumn() {
        return this.filters.savedPrices ? PROFIT_COLUMNS.then : PROFIT_COLUMNS.now;
    }

    /** A run's profit at the prices in use: with the filter on, every run shown has saved ones */
    profitOf(run) {
        return this.filters.savedPrices ? run.profitThen : run.profitNow;
    }

    sumProfit(runs) {
        return sumProfit(runs, (run) => this.profitOf(run));
    }

    /** What a finished piece costs to buy today; empty where that cannot be said, or the character cannot buy one */
    buyLine(itemHrid, level) {
        if (!(level > 0) || isIronCowCharacter()) return '';
        const key = `${itemHrid}:${level}`;
        if (!this.marketPairs.has(key)) this.marketPairs.set(key, readMarketPair(itemHrid, level));
        const pair = this.marketPairs.get(key);
        if (!pair) return '';
        return pair.ask === null
            ? `Nobody offers a +${level} today.`
            : `Buying a +${level} costs ${coins(pair.ask)} today.`;
    }

    /** The parts of one run's profit */
    profitTitle(run) {
        const profit = this.profitOf(run);
        const lines = [];
        if (profit.leftOut === 'unpriced') lines.push('An input of this run had no price, so its cost is not known.');
        else if (profit.flat) {
            lines.push(`The piece is at +${profit.level}, as it started: what was spent is lost.`);
        } else {
            const { level, baseLevel, valueN, value0, netN, net0 } = profit;
            const at = (saved) => (this.filters.savedPrices ? `, ${formatDateTime(new Date(saved.at))}` : '');
            const sells = this.filters.savedPrices ? 'sold for' : 'sells for';
            // Without a tax the two are one figure
            const less = (value, net) => (net === undefined || net === value ? '' : `, ${coins(net)}${afterTax()}`);
            const part = (name, value, net, saved) =>
                value === null
                    ? `${name}: no known price to sell it at${at(saved)}.`
                    : `${name}: ${sells} ${coins(value)}${less(value, net)}${at(saved)}`;
            lines.push(part(`The +${level}`, valueN, netN, run.saved?.end));
            lines.push(part(`The +${baseLevel} it started from`, value0, net0, run.saved?.start));
        }
        if (profit.spent !== undefined) lines.push(`Spent: ${coins(profit.spent)}`);
        if (profit.leftOut === 'gap') {
            lines.push(`${counted(profit.gapAttempts, 'missed attempt')} cost something too: profit is at most this.`);
        }
        lines.push(this.buyLine(run.inputItemHrid, run.ended === 'running' ? run.targetLevel : run.level));
        return lines.filter(Boolean).join('\n');
    }

    /** The parts of a sum, and which runs are not in it */
    profitSumTitle(sum) {
        const lines = [];
        if (sum.counted > 0) {
            lines.push(
                `Pieces made: ${coins(sum.value)}${afterTax()}`,
                `Pieces started from: ${coins(sum.given)}${afterTax()}`,
                `Spent: ${coins(sum.spent)}`
            );
        }
        for (const [reason, left] of Object.entries(sum.leftOut)) {
            lines.push(`Left out: ${counted(left, 'run')} ${PROFIT_LEFT_OUT[reason]}.`);
        }
        return lines.join('\n');
    }

    // ─── Drawing ─────────────────────────────────────────────────────────────

    renderTable() {
        this.renderSwitcher();
        this.renderControls();
        this.renderBadges();
        const container = this.modal.querySelector('.mwi-enhancing-history-table-container');
        const pagination = this.modal.querySelector('.mwi-enhancing-history-pagination');
        container.replaceChildren();
        pagination.replaceChildren();

        if (this.filteredSessions.length === 0) {
            const empty = document.createElement('div');
            empty.textContent =
                this.filters.savedPrices && !this.sessions.some((run) => run.saved)
                    ? 'No run has saved prices yet. Runs that start from now on save what their piece sells for, at the ' +
                      'start and with each attempt.'
                    : this.sessions.length === 0
                      ? 'No enhancing history recorded yet.'
                      : 'No runs match the current filters.';
            empty.style.cssText = 'padding: 20px; text-align: center; color: #888;';
            container.appendChild(empty);
            // The filters stay reachable from the badges and Clear All Filters
            return;
        }
        if (this.view === 'item') {
            this.renderItems(container);
        } else {
            this.renderRuns(container);
            renderHistoryPagination(this, pagination);
        }
    }

    renderSwitcher() {
        const switcher = this.modal.querySelector('.mwi-enhancing-history-switcher');
        switcher.replaceChildren();
        for (const { key, label } of VIEWS) {
            const button = document.createElement('button');
            button.textContent = label;
            button.dataset.mwiEnhancingHistoryView = key;
            button.setAttribute('aria-pressed', key === this.view ? 'true' : 'false');
            styleGameButton(button, key === this.view ? 'primary' : 'quiet');
            button.addEventListener('click', () => {
                this.closeActiveFilterPopup();
                this.view = key;
                this.currentPage = 1;
                this.renderTable();
            });
            switcher.appendChild(button);
        }
    }

    /** The overall line, and the filter buttons */
    renderControls() {
        const controls = this.modal.querySelector('.mwi-enhancing-history-controls');
        controls.replaceChildren();

        const summary = summarizeRuns(this.filteredSessions);
        const overall = document.createElement('span');
        overall.className = 'mwi-enhancing-history-overall';
        overall.style.cssText = `color: #fff; font-size: ${HISTORY_TYPE_SCALE.heading};`;
        const lead = this.hasAnyFilter() ? 'Shown' : 'Overall';
        overall.textContent =
            summary.counted > 0
                ? `${lead}, ${counted(summary.counted, 'finished run')}: ${attemptsAgainst(summary.attempts, summary.expected)}`
                : `${lead}: no finished run to compare yet`;
        overall.title = [describeCounted(summary), summary.counted > 0 ? summary.luck.title : '']
            .filter(Boolean)
            .join('\n');
        controls.appendChild(overall);
        if (this.filteredSessions.length > 0) {
            const profit = this.sumProfit(this.filteredSessions);
            const money = document.createElement('span');
            money.className = 'mwi-enhancing-history-money';
            money.style.cssText = overall.style.cssText;
            const net = document.createElement('span');
            net.textContent = profitSumText(profit);
            net.style.color = profitColor(profit.net);
            net.title = this.profitSumTitle(profit);
            money.append(
                `${counted(summary.runs, 'run')}: ${costText(summary)} spent, ${this.profitColumn().label.toLowerCase()} `,
                net
            );
            controls.appendChild(money);
        }

        const buttons = document.createElement('div');
        buttons.style.cssText = 'display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-left: auto;';
        const button = (label, onClick, variant = 'quiet') => {
            const element = document.createElement('button');
            element.textContent = label;
            styleGameButton(element, variant, true);
            element.addEventListener('click', onClick);
            buttons.appendChild(element);
            return element;
        };
        // The item view has no column headers that filter, so its filters are here
        if (this.view === 'item') {
            for (const [label, key] of [
                ['Filter by item', 'inputItemHrid'],
                ['Filter by date', 'startTime'],
            ]) {
                const filter = button(label, (e) => {
                    e.stopPropagation();
                    this.showFilterPopup(key, filter);
                });
                filter.dataset.filterColumn = key;
            }
        }
        const { savedPrices } = this.filters;
        const saved = button(
            'Only runs with saved prices',
            () => {
                this.closeActiveFilterPopup();
                this.filters.savedPrices = !savedPrices;
                this.applyFilters();
                this.renderTable();
            },
            savedPrices ? 'primary' : 'quiet'
        );
        saved.setAttribute('aria-pressed', savedPrices ? 'true' : 'false');
        saved.title = 'Runs that saved what their piece sold for at the time, with profit at those prices';
        if (this.hasAnyFilter()) button('Clear All Filters', () => this.clearFilters());
        controls.appendChild(buttons);
    }

    renderBadges() {
        const container = this.modal.querySelector('.mwi-enhancing-history-badges');
        container.replaceChildren();
        const badges = [];
        const { dateFrom, dateTo, selectedInputItems, savedPrices } = this.filters;
        if (dateFrom || dateTo) {
            const parts = [dateFrom, dateTo]
                .filter(Boolean)
                .map((date) => formatDateTime(date, { includeTime: false }));
            badges.push({ label: `Date: ${parts.join(' - ')}`, keys: ['dateFrom', 'dateTo'] });
        }
        if (selectedInputItems.length > 0) {
            const label =
                selectedInputItems.length === 1
                    ? this.getItemName(selectedInputItems[0])
                    : `${selectedInputItems.length} items`;
            badges.push({ label: `Item: ${label}`, icon: selectedInputItems[0], keys: ['selectedInputItems'] });
        }
        if (savedPrices) badges.push({ label: 'Saved prices only', keys: ['savedPrices'] });
        for (const badge of badges) {
            const element = document.createElement('div');
            element.style.cssText = `display: flex; align-items: center; gap: 6px; padding: 4px 8px; background: #3a3a3a; border: 1px solid #555; border-radius: 4px; color: #aaa; font-size: ${HISTORY_TYPE_SCALE.body};`;
            if (badge.icon) this.appendItemIcon(element, badge.icon, 14);
            const label = document.createElement('span');
            label.textContent = badge.label;
            const remove = document.createElement('button');
            remove.textContent = '✕';
            remove.setAttribute('aria-label', 'Remove filter');
            remove.style.cssText = `background: none; border: none; color: #aaa; cursor: pointer; padding: 0; font-size: ${HISTORY_TYPE_SCALE.body}; line-height: 1;`;
            remove.addEventListener('click', () => this.clearFilters(badge.keys));
            element.append(label, remove);
            container.appendChild(element);
        }
        container.style.display = badges.length > 0 ? 'flex' : 'none';
    }

    renderItems(container) {
        const groups = groupRunsByItem(this.filteredSessions, {
            combineProtectionItems: config.getSetting('enhancementTracker_autoCombine'),
        }).sort((a, b) => this.getItemName(a.inputItemHrid).localeCompare(this.getItemName(b.inputItemHrid)));
        const host = document.createElement('div');
        container.appendChild(host);
        const profit = this.profitColumn();
        // The sort goes by the header, which the filter renames
        if (Object.values(PROFIT_COLUMNS).some(({ label }) => label === this.itemSort.label)) {
            this.itemSort.label = profit.label;
        }
        const columns = itemColumns(profit);
        renderTotalsSection(host, {
            heading: 'By Item',
            columns,
            rows: groups.map((group, index) => this.buildItemRow(group, index, columns.length)),
            sort: this.itemSort,
            legendParts: [
                'Luck goes by how many runs take longer; roughly the middle half is typical. Expected is the average, which a ' +
                    'few very long runs pull up, so most runs take fewer.',
            ],
        });
        if (costMarks(this.filteredSessions)) host.appendChild(createCostNote(this.filteredSessions));
    }

    /** One item's line, with the row of its runs hung under it */
    buildItemRow(group, index, columnCount) {
        const hrid = group.inputItemHrid;
        const { summary } = group;
        const row = document.createElement('tr');
        row.className = 'mwi-enhancing-history-item';
        row.dataset.itemHrid = hrid;
        row.style.cssText = `${totalsRowStyle(index)} cursor: pointer;`;

        const { cell, line } = createItemCell();
        const fold = document.createElement('button');
        fold.type = 'button';
        fold.style.cssText =
            'background: none; border: none; color: inherit; cursor: pointer; padding: 0; width: 14px;';
        line.appendChild(fold);
        this.appendItemIcon(line, hrid, 18);
        const name = document.createElement('span');
        name.textContent = this.getItemName(hrid);
        line.appendChild(name);
        cell.totalsSort = this.getItemName(hrid);
        row.appendChild(cell);

        row.appendChild(
            createTotalsCell(summary.running ? `${summary.runs} (${summary.running} running)` : `${summary.runs}`, {
                sort: summary.runs,
            })
        );
        row.appendChild(
            createTotalsCell(summary.counted ? `${count(summary.attempts)} / ${count(summary.expected)}` : '—', {
                title: `${describeCounted(summary)}\n${counted(group.attempts, 'attempt')} in all.`,
                sort: summary.counted ? summary.attempts / summary.expected : null,
            })
        );
        row.appendChild(
            createTotalsCell(summary.luck.text, {
                color: luckColor(summary.luck.word),
                title: summary.luck.title,
                sort: summary.counted ? summary.attempts / summary.expected : null,
            })
        );
        row.appendChild(createTotalsCell(costText(summary), { sort: summary.cost }));
        const profit = this.sumProfit(group.runs);
        row.appendChild(
            createTotalsCell(profitSumText(profit), {
                color: profitColor(profit.net),
                title: [this.profitSumTitle(profit), this.buyLine(hrid, group.best)].filter(Boolean).join('\n'),
                sort: profit.net,
            })
        );
        row.appendChild(createTotalsCell(xpText(summary), { sort: summary.xp || null }));
        row.appendChild(createTotalsCell(`+${group.best}`, { sort: group.best }));
        row.appendChild(
            createTotalsCell(formatDateTime(new Date(group.lastTime), { includeTime: false }), { sort: group.lastTime })
        );

        const detail = document.createElement('tr');
        detail.className = 'mwi-enhancing-history-runs';
        const detailCell = document.createElement('td');
        detailCell.colSpan = columnCount;
        detailCell.style.cssText = 'padding: 0; white-space: normal; background: #1f1f1f;';
        detail.appendChild(detailCell);
        row.totalsDetail = detail;

        const draw = () => {
            const open = this.openItems.has(hrid);
            fold.textContent = open ? '▾' : '▸';
            fold.setAttribute('aria-expanded', open ? 'true' : 'false');
            fold.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} runs of ${this.getItemName(hrid)}`);
            detail.style.display = open ? '' : 'none';
            if (open && !detailCell.firstChild) detailCell.appendChild(this.buildItemRuns(group));
        };
        row.addEventListener('click', () => {
            if (this.openItems.has(hrid)) this.openItems.delete(hrid);
            else this.openItems.add(hrid);
            draw();
        });
        draw();
        return row;
    }

    /** Every run of one item, newest first, under its line */
    buildItemRuns(group) {
        const list = document.createElement('div');
        // contain: these long lines wrap to the table's width instead of widening the window. Where the table is wider
        // than the window and scrolls sideways (a phone), they stop at the visible width and stay in view: the window's
        // own widest (95vw, or an 8px gutter a side) less its padding and border
        list.style.cssText =
            'contain: inline-size; box-sizing: border-box; position: sticky; left: 0; ' +
            'max-width: calc(min(95vw, 100vw - 56px) - 42px); padding: 4px 10px 8px 32px;';
        const note = (text, title) => {
            const element = document.createElement('div');
            element.textContent = text;
            element.title = title || '';
            element.style.cssText = `color: #aaa; font-size: ${HISTORY_TYPE_SCALE.note}; padding: 2px 0;`;
            list.appendChild(element);
            return element;
        };
        const { summary } = group;
        if (summary.pricedRuns > 0) {
            note(
                `Cost of ${summary.pricedRuns} finished run${summary.pricedRuns === 1 ? '' : 's'}: ` +
                    `${formatKMB(summary.comparedCost, 1)} where ${formatKMB(summary.expectedCost, 1)} was expected`
            );
        }
        // The filter hides runs from the middle of a climb, and what is left would then look like one to join
        for (const ids of this.filters.savedPrices ? [] : group.splits) {
            const merge = note(`${ids.length} runs could be merged `);
            const button = this.linkButton('Open merge in Tracker', () => enhancementUI.openMerge(ids));
            merge.appendChild(button);
        }

        for (const run of group.runs) {
            const entry = document.createElement('div');
            entry.className = 'mwi-enhancing-history-run';
            entry.style.cssText = 'border-top: 1px solid #333; padding: 4px 0;';
            const head = document.createElement('div');
            const profit = this.profitOf(run);
            const facts = [
                climb(run),
                endedText(run),
                formatDateTime(new Date(run.startTime), { includeSeconds: false }),
                `${counted(run.totalAttempts, 'attempt')}${run.expected ? ` (${count(run.expected)} expected)` : ''}`,
                run.duration === null ? { text: 'time —', title: run.durationNote } : timeReadable(run.duration),
                ...(run.protections ? [counted(run.protections, 'protection')] : []),
                ...(run.mirrors ? [counted(run.mirrors, 'mirror')] : []),
                `${costText(run)}${run.expectedCost === null ? '' : ` (${formatKMB(run.expectedCost, 1)} expected)`}`,
                {
                    text: `${this.profitColumn().label.toLowerCase()} ${profitText(profit)}`,
                    title: this.profitTitle(run),
                    color: profitColor(profit.net),
                },
            ];
            facts.forEach((fact, index) => {
                if (index > 0) head.append(' · ');
                if (typeof fact === 'string') return head.append(fact);
                const part = document.createElement('span');
                part.textContent = fact.text;
                part.title = fact.title;
                part.style.color = fact.color || '';
                return head.appendChild(part);
            });
            const luck = document.createElement('div');
            luck.className = 'mwi-enhancing-history-luck';
            luck.textContent = run.luck.text;
            luck.title = run.luck.title;
            luck.style.cssText = `color: ${luckColor(run.luck.word) || '#aaa'};`;
            if (run.ended === 'running') {
                luck.append(
                    ' ',
                    this.linkButton('Show in Tracker', () => enhancementUI.showSession(run.id))
                );
            }
            entry.append(head, luck);
            list.appendChild(entry);
        }
        return list;
    }

    /** A button that leaves the window for the tracker's panel */
    linkButton(label, onClick) {
        const button = document.createElement('button');
        button.textContent = label;
        styleGameButton(button, 'quiet', true);
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            this.closeModal();
            onClick();
        });
        return button;
    }

    renderRuns(container) {
        const table = document.createElement('table');
        table.style.cssText = `width: 100%; min-width: max-content; border-collapse: collapse; color: #fff; white-space: nowrap; font-size: ${HISTORY_TYPE_SCALE.body};`;
        const headerRow = document.createElement('tr');
        headerRow.style.background = '#1a1a1a';
        for (const column of RUN_COLUMNS) {
            headerRow.appendChild(
                this.buildRunHeader(column.key === 'profit' ? { ...column, ...this.profitColumn() } : column)
            );
        }
        const thead = document.createElement('thead');
        thead.appendChild(headerRow);
        const tbody = document.createElement('tbody');
        const start = (this.currentPage - 1) * this.rowsPerPage;
        const page = this.showAll
            ? this.filteredSessions
            : this.filteredSessions.slice(start, start + this.rowsPerPage);
        page.forEach((run, index) => tbody.appendChild(this.buildRunRow(run, index)));
        table.append(thead, tbody);
        container.appendChild(table);
        // The total above the table has the marks of every page
        if (costMarks(this.filteredSessions)) container.appendChild(createCostNote(this.filteredSessions));
    }

    buildRunHeader({ key, label, title, sortable, filterable }) {
        const th = document.createElement('th');
        if (title) th.title = title;
        th.style.cssText =
            'padding: 10px; text-align: left; border-bottom: 2px solid #555; user-select: none; white-space: nowrap;';
        const header = document.createElement('div');
        header.style.cssText = 'display: flex; align-items: center; gap: 8px;';
        const text = document.createElement('span');
        const arrow = this.sortDirection === 'asc' ? ' ▲' : ' ▼';
        text.textContent = label + (sortable && this.sortColumn === key ? arrow : '');
        if (sortable) {
            text.style.cursor = 'pointer';
            text.addEventListener('click', () => {
                if (this.sortColumn === key) this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
                else {
                    this.sortColumn = key;
                    this.sortDirection = 'desc';
                }
                this.applyFilters();
                this.renderTable();
            });
        }
        header.appendChild(text);
        if (filterable) {
            const active =
                key === 'startTime'
                    ? this.filters.dateFrom || this.filters.dateTo
                    : this.filters.selectedInputItems.length;
            const button = document.createElement('button');
            button.textContent = '⋮';
            button.dataset.filterColumn = key;
            button.style.cssText = `background: none; border: none; color: ${active ? '#4a90e2' : '#aaa'}; cursor: pointer; font-size: ${HISTORY_TYPE_SCALE.glyph}; padding: 2px 4px; font-weight: bold;`;
            button.addEventListener('click', (e) => {
                e.stopPropagation();
                this.showFilterPopup(key, button);
            });
            header.appendChild(button);
        }
        th.appendChild(header);
        return th;
    }

    buildRunRow(run, index) {
        const row = document.createElement('tr');
        row.style.cssText = totalsRowStyle(index);

        const date = createTotalsCell(formatDateTime(new Date(run.startTime)));
        const span = document.createElement('div');
        span.textContent = run.duration === null ? '—' : timeReadable(run.duration);
        span.title = run.durationNote || 'Time spent enhancing';
        span.style.cssText = `color: #aaa; font-size: ${HISTORY_TYPE_SCALE.note};`;
        date.appendChild(span);
        row.appendChild(date);

        const { cell, line } = createItemCell();
        this.appendItemIcon(line, run.inputItemHrid, 20);
        const name = document.createElement('span');
        name.textContent = this.getItemName(run.inputItemHrid);
        line.appendChild(name);
        row.appendChild(cell);

        row.appendChild(createTotalsCell(climb(run)));
        row.appendChild(createTotalsCell(count(run.totalAttempts)));
        row.appendChild(createTotalsCell(run.expected ? count(run.expected) : '—'));
        row.appendChild(createTotalsCell(run.luck.text, { color: luckColor(run.luck.word), title: run.luck.title }));
        const ended = createTotalsCell(endedText(run));
        if (run.ended === 'running') {
            ended.append(
                ' ',
                this.linkButton('Show in Tracker', () => enhancementUI.showSession(run.id))
            );
        }
        row.appendChild(ended);
        row.appendChild(createTotalsCell(count(run.protections)));
        row.appendChild(createTotalsCell(costText(run)));
        row.appendChild(createTotalsCell(run.expectedCost === null ? '—' : formatKMB(run.expectedCost, 1)));
        const profit = this.profitOf(run);
        row.appendChild(
            createTotalsCell(profitText(profit), { color: profitColor(profit.net), title: this.profitTitle(run) })
        );
        row.appendChild(createTotalsCell(xpText(run)));
        return row;
    }

    // ─── Shared history parts ────────────────────────────────────────────────

    getTotalPages() {
        if (this.showAll) return 1;
        return Math.ceil(this.filteredSessions.length / this.rowsPerPage);
    }

    showFilterPopup(columnKey, buttonElement) {
        showFilterPopup(this, columnKey, buttonElement);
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

    createPopupBase(titleText) {
        return createPopupBase(titleText);
    }

    createDateInput(labelText, value, minDate, maxDate) {
        return createDateInput(labelText, value, minDate, maxDate);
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

    appendItemIcon(parent, itemHrid, size = 20) {
        appendItemIcon(this, parent, itemHrid, size);
    }

    getItemsSpriteUrl() {
        return getItemsSpriteUrl(this);
    }

    getItemName(itemHrid) {
        return getItemName(this, itemHrid);
    }
}

const enhancingHistoryViewer = new EnhancingHistoryViewer();

export { enhancingHistoryViewer };
export default enhancingHistoryViewer;
