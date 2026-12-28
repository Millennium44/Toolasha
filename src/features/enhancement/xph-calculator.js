/**
 * Enhancing Calculator (XP/hr ranking and item routes)
 * Ranks all enhanceable items by expected XP per hour at the user's current stats.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import { calculateEnhancement } from '../../utils/enhancement-calculator.js';
import { MIN_PROTECT_FROM } from '../../utils/enhancement-protect-sweep.js';
import { calculateSuccessXP, calculateFailureXP } from './enhancement-xp.js';
import { buildFromLevelHTML, calculateFromLevel, capFromLevelRate, readFromLevelInputs } from './enhance-from-level.js';
import { benchNote, enhancementParamsFor } from './enhancement-params-source.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import { makeResizable } from '../../utils/floating-panel.js';
import {
    saveGeometry,
    restoreGeometry,
    clearSize,
    clampPanelToViewport,
    saveCollapsed,
    wasCollapsed,
} from '../../utils/panel-geometry.js';
import {
    getCheapestProtectionPrice,
    getRealisticBaseItemPrice,
    calculatePerAttemptMaterialCost,
    calculateEnhancementPath,
    buildEnhancementTooltipHTML,
} from './tooltip-enhancement.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { capProfitRate, liquidityMarkerHtml } from '../../utils/liquidity-cap.js';
import { yieldToEventLoop } from '../../utils/background-work.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { ensurePhoneCompactButtonStyles } from '../../utils/phone-compact-buttons.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';

const PANEL_ID = 'mwi-xph-calc-panel';
const BTN_CLASS = 'mwi-xph-calc-btn';
/** Gain and loss on the panel's dark background (the tooltip colors are made for a light one) */
const PANEL_COLORS = { profit: '#00c896', loss: '#ff6b6b' };
/** Where the folded "Enhance any item" section is remembered, in the shared panel geometry record */
const ITEM_SECTION_KEY = `${PANEL_ID}-item-route`;

/**
 * Calculate XPH and cost metrics for a single item.
 * @param {string} itemHrid
 * @param {Object} itemDetails
 * @param {number} maxLevel
 * @param {number} requestedProtectFrom - Below 2 the game never uses a protection, so it counts as none
 * @param {Object} params - from enhancementParamsFor()
 * @returns {{itemHrid, name, xph, goldPerXP, costPerHour, costPartial, itemsPerHour, profitPerHour,
 *   profitUnavailableReason, profitEstimated, liquidityLimit}|null}
 */
export function calculateItemXPH(itemHrid, itemDetails, maxLevel, requestedProtectFrom, params) {
    const itemLevel = itemDetails.itemLevel || 0;
    const protectFrom = requestedProtectFrom >= MIN_PROTECT_FROM ? requestedProtectFrom : 0;

    let calc;
    try {
        calc = calculateEnhancement({
            enhancingLevel: params.enhancingLevel,
            houseLevel: params.houseLevel,
            toolBonus: params.toolBonus,
            speedBonus: params.speedBonus,
            itemLevel,
            targetLevel: maxLevel,
            startLevel: 0,
            protectFrom,
            blessedTea: params.teas.blessed,
            guzzlingBonus: params.guzzlingBonus,
            blessedTeaBonus: params.blessedTeaBonus,
            // Conservation keeps a protection item; the protection priced below is never a Philosopher's Mirror
            conservation: params.conservation,
        });
    } catch {
        return null;
    }

    if (!calc?.visitCounts || calc.totalTime <= 0) return null;

    // The bench being ranked, Pro included, not whatever the character has on right now
    const benchWisdom = (params.experienceBonus || 0) / 100;
    const epiphany = params.epiphany || 0;
    let totalXP = 0;
    for (let i = 0; i < maxLevel; i++) {
        const visits = calc.visitCounts[i];
        if (!visits) continue;
        const successRate = (calc.successRates[i]?.actualRate ?? 0) / 100;
        const successXP = calculateSuccessXP(i, itemHrid, benchWisdom);
        const failXP = calculateFailureXP(i, itemHrid, benchWisdom);
        totalXP += visits * (successRate * successXP + (1 - successRate) * failXP);
    }
    // Epiphany: a chance of double XP on an action
    totalXP *= 1 + epiphany;

    if (totalXP <= 0) return null;

    const xph = Math.round((totalXP / calc.totalTime) * 3600);
    // How many finished (level maxLevel) items this run produces per hour — the same
    // throughput costPerHour below is already priced against, just named for revenue too.
    const itemsPerHour = 3600 / calc.totalTime;

    // Material cost calculation — shared pricing rules: coins at face value, untradeable
    // trainee charms at their fixed price, and a one-sided market quote filled in from the
    // side that exists.
    const perAttempt = calculatePerAttemptMaterialCost(itemDetails);
    const materialCost = perAttempt.cost * calc.attempts;
    let costPartial = perAttempt.costPartial;
    const hasCost = perAttempt.hasCost;

    let goldPerXP = hasCost ? materialCost / totalXP : null;
    let costPerHour = hasCost ? materialCost * itemsPerHour : null;

    // Protection cost — find cheapest option for this item. Only on top of a
    // known material cost: with no material priced, a protection-only figure
    // would read as the whole run cost and rank materials as free.
    let protectionItemName = null;
    if (hasCost && protectFrom > 0 && calc.protectionCount > 0) {
        const protectionInfo = getCheapestProtectionPrice(itemHrid);
        if (protectionInfo.price > 0) {
            const protCost = protectionInfo.price * calc.protectionCount;
            const totalCost = materialCost + protCost;
            goldPerXP = totalCost / totalXP;
            costPerHour = totalCost * itemsPerHour;
            protectionItemName = dataManager.getInitClientData()?.itemDetailMap[protectionInfo.itemHrid]?.name || null;
            // A protection made from an unpriced input understates the run: flag the row, never zero-fill
            if (protectionInfo.partial) costPartial = true;
        } else {
            costPartial = true;
        }
    }

    // Profit/hr: what the finished item sells for (on the player's Sell side) at the row's own target level, net of
    // marketplace tax, against material and protection costs plus the +0 item consumed once
    // per run. The base item's price uses the same market/production fallback as enhancement
    // paths. A missing input price is not a free input.
    let profitPerHour = null;
    let profitUnavailableReason = null;
    // The player's own Sell side (profit pricing mode, patient tick, custom price, Iron Cow value) at the row's
    // target level. A price filled in from the official value map is no listing anyone can sell into: the figure
    // is kept but flagged, never presented as a quote.
    const sellInfo = getItemPriceInfo(itemHrid, { enhancementLevel: maxLevel, context: 'profit', side: 'sell' });
    const sellPrice = sellInfo.price > 0 ? sellInfo.price : null;
    const profitEstimated = sellPrice !== null && sellInfo.estimated;
    const basePrice = getRealisticBaseItemPrice(itemHrid);

    if (sellPrice === null) {
        profitUnavailableReason = 'unpriced';
    } else if (!(basePrice > 0)) {
        profitUnavailableReason = 'no-base-price';
    } else if (costPerHour === null) {
        profitUnavailableReason = 'no-cost';
    } else {
        profitPerHour = (calculatePriceAfterTax(sellPrice) - basePrice) * itemsPerHour - costPerHour;
    }

    return {
        itemHrid,
        name: itemDetails.name,
        protectionItemName,
        xph,
        goldPerXP,
        costPerHour,
        costPartial: hasCost && costPartial,
        itemsPerHour,
        // The level the finished item sells at, so the volume cap reads that level's market
        enhancementLevel: maxLevel,
        profitPerHour,
        profitUnavailableReason,
        profitEstimated,
        // Filled in by capXPHRowProfit() once the sweep knows what the market can absorb;
        // null here means "not checked yet", not "unbound".
        liquidityLimit: null,
    };
}

/**
 * Bound one row's profit/hr by how fast the finished item actually sells, using the shared
 * liquidity cap (`utils/liquidity-cap.js`) — the same bound the goal planner and the production
 * arbitrage board apply. A thin market gets its rate throttled and a marker instead of a fat
 * number nobody could realise; the row is copied, never edited in place, so `uncappedProfitPerHour`
 * survives for anything that wants the raw figure.
 *
 * @param {Object} row - From {@link calculateItemXPH}
 * @returns {Promise<Object>} The row, bounded where the market binds
 */
export async function capXPHRowProfit(row) {
    if (!(row.profitPerHour > 0)) return row;

    try {
        const capped = await capProfitRate({
            goldPerHour: row.profitPerHour,
            sells: [
                {
                    itemHrid: row.itemHrid,
                    enhancementLevel: row.enhancementLevel || 0,
                    unitsPerHour: row.itemsPerHour,
                },
            ],
        });
        if (!capped.capped) return row;
        return {
            ...row,
            profitPerHour: capped.goldPerHour,
            uncappedProfitPerHour: row.profitPerHour,
            liquidityLimit: capped.limit,
        };
    } catch (error) {
        console.error('[XPHCalculator] Bounding profit by market volume failed:', error);
        return row;
    }
}

/**
 * The Profit/hr cell's inner HTML: the colored figure with its liquidity marker when the market
 * bounds it, or a label — never a bare dash — when the row could not be priced at all.
 *
 * The marker is a sibling element with its own left margin (`liquidityMarkerHtml`), the same
 * markup {@link file://./../actions/production-arbitrage-board.js} appends after a capped figure,
 * but nothing here can rely on layout alone to read as two things — a `·` between the value and the
 * marker keeps them legible as separate facts, not one run-on token, however tight a table cell
 * renders it. And a throttle that crushes the rate to (rounded) nothing is not the same fact as a
 * genuine zero: the row said no profit for a different reason, so it says `~0` and names the
 * uncapped figure in its tooltip rather than sitting there as a bare `0` next to the badge.
 *
 * @param {Object} r - A row from {@link calculateItemXPH} / {@link capXPHRowProfit}
 * @returns {string} Inner HTML for the cell
 */
export function profitCellHTML(r) {
    if (r.profitPerHour === null) {
        const label = r.profitUnavailableReason === 'unpriced' ? 'unpriced' : 'no cost data';
        const title =
            r.profitUnavailableReason === 'unpriced'
                ? 'No market price for the enhanced item at this level'
                : r.profitUnavailableReason === 'no-base-price'
                  ? 'No acquisition price for the unenhanced item'
                  : 'No cost data available for this item';
        return `<span style="color:#444;" title="${title}">${label}</span>`;
    }

    const color = r.profitPerHour < 0 ? PANEL_COLORS.loss : PANEL_COLORS.profit;
    const rounded = Math.round(r.profitPerHour);
    const cappedToNothing = Boolean(r.liquidityLimit) && rounded === 0;
    const text = cappedToNothing ? '~0' : `${formatKMB(rounded)}${r.costPartial || r.profitEstimated ? '*' : ''}`;
    const valueTitle = cappedToNothing
        ? ` title="Market volume caps this to next to nothing — uncapped it would be ${formatKMB(Math.round(r.uncappedProfitPerHour) || 0)}/hr."`
        : r.profitEstimated
          ? ' title="The enhanced item has no listing on your selling side; its sale price is an estimate from the official market value."'
          : '';
    const marker = r.liquidityLimit ? liquidityMarkerHtml(r.liquidityLimit, { compact: true }) : '';
    const separator = marker ? ' · ' : '';
    return `<span style="color:${color};"${valueTitle}>${text}</span>${separator}${marker}`;
}

/** Columns computed from the run's cost, which a missing price understates (profit: overstates) */
const COST_DERIVED_KEYS = new Set(['goldPerXP', 'costPerHour', 'profitPerHour']);

/**
 * Order two rows of the table by one column. Empty cells go last whichever way it runs, and on a
 * column derived from cost a row with missing prices goes after every fully priced one: its figure
 * leaves an input out, so ascending cost or descending profit would otherwise put the least
 * trustworthy row first.
 *
 * @param {Object} a - Row from {@link calculateItemXPH}
 * @param {Object} b - Row from {@link calculateItemXPH}
 * @param {string} key - Row field to order by
 * @param {boolean} asc - Ascending order
 * @returns {number} Negative when `a` comes first
 */
export function compareXPHRows(a, b, key, asc) {
    const av = a[key];
    const bv = b[key];
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (COST_DERIVED_KEYS.has(key)) {
        const aPartial = Boolean(a.costPartial);
        const bPartial = Boolean(b.costPartial);
        if (aPartial !== bPartial) return aPartial ? 1 : -1;
    }
    if (typeof av === 'string') return asc ? av.localeCompare(bv) : bv.localeCompare(av);
    return asc ? av - bv : bv - av;
}

class XPHCalculator {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        this.timerRegistry = createTimerRegistry();
        this.panel = null;
        this.tableBody = null;
        this.sortColumn = 'xph';
        this.sortAsc = false;
        this.lastResults = [];
        // Bumped by every run and by disable(), so a run still waiting on market volume cannot
        // overwrite the table a newer one drew
        this.runToken = 0;
        // Bumped by every Route press, edit of its inputs and disable(), so a late volume answer is dropped
        this.routeToken = 0;
        this.isDragging = false;
        this.dragOffset = { x: 0, y: 0 };
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('enhancementXPH')) return;

        this.isInitialized = true;
        this._buildPanel();

        const unregister = domObserver.onClass('XPHCalculator', 'EnhancingPanel_enhancingPanel', (panel) =>
            this._injectButton(panel)
        );
        this.unregisterHandlers.push(unregister);

        document.querySelectorAll('[class*="EnhancingPanel_enhancingPanel"]').forEach((panel) => {
            this._injectButton(panel);
        });

        // The injected button only exists while the enhancing panel is on
        // screen, so off that page there was no way to reach this at all
        registerCommand({
            name: 'Enhancing Calculator',
            hint: 'XPH: enhancing XP/hr, cost per hour and any item route',
            run: () => this._toggle(),
        });
    }

    _injectButton(panel) {
        if (panel.querySelector(`.${BTN_CLASS}`)) return;

        const btn = document.createElement('button');
        btn.className = BTN_CLASS;
        btn.textContent = 'Enhance Calc';
        btn.style.cssText = `
            background: ${BUTTON_LOOK.primary.rest};
            color: ${GAME_COLORS.text};
            border: none;
            border-radius: var(--radius-sm, 0.25rem);
            padding: 5px 12px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            margin: 4px 8px;
            display: block;
        `;
        btn.addEventListener('mouseover', () => (btn.style.background = BUTTON_LOOK.primary.hover));
        btn.addEventListener('mouseout', () => (btn.style.background = BUTTON_LOOK.primary.rest));
        btn.addEventListener('click', () => this._toggle());
        ensurePhoneCompactButtonStyles();
        panel.insertBefore(btn, panel.firstChild);
    }

    _toggle() {
        if (!this.panel) return;
        const visible = this.panel.style.display !== 'none';
        this.panel.style.display = visible ? 'none' : 'flex';
        if (!visible) {
            bringPanelToFront(this.panel);
            // It opens 560px wide and 60px in from the right, which on a phone hangs off the left edge
            clampPanelToViewport(this.panel);
        }
    }

    _buildPanel() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        this.panel.style.cssText = `
            position: fixed;
            top: 60px;
            right: 60px;
            z-index: ${config.Z_FLOATING_PANEL};
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            width: 560px;
            max-height: 580px;
            overflow: hidden;
            display: none;
            flex-direction: column;
            font-family: 'Segoe UI', sans-serif;
            color: ${GAME_COLORS.text};
            font-size: 13px;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 14px;
            cursor: grab;
            border-bottom: 1px solid ${GAME_COLORS.border};
            flex-shrink: 0;
        `;
        header.innerHTML = `
            <span style="font-weight:700; font-size:14px; color:${GAME_COLORS.text};">Enhancing Calculator</span>
            <button id="mwi-xph-close" style="
                background:none; border:none; color:${GAME_COLORS.text}; font-size:22px;
                cursor:pointer; padding:0; line-height:1;">×</button>
        `;
        this._setupDrag(header);

        // Controls row
        const controls = document.createElement('div');
        controls.style.cssText = `
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 8px 14px;
            border-bottom: 1px solid #222;
            flex-shrink: 0;
        `;

        const defaultMax = config.getSettingValue('enhancementXPH_maxLevel') || '6';
        const defaultProtect = config.getSettingValue('enhancementXPH_protectFrom') || '0';

        const inputStyle =
            'width:46px; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px; text-align:center;';

        controls.innerHTML = `
            <label style="color:#888; font-size:12px;">Max level</label>
            <input id="mwi-xph-maxlevel" type="number" min="1" max="${ENHANCEMENT_SOLVER_MAX_LEVEL}" value="${defaultMax}" style="${inputStyle}">
            <label style="color:#888; font-size:12px; margin-left:6px;">Protect from</label>
            <input id="mwi-xph-protect" type="number" min="0" max="${ENHANCEMENT_SOLVER_MAX_LEVEL - 1}" value="${defaultProtect}" style="${inputStyle}">
            <button id="mwi-xph-run" style="
                margin-left: auto;
                background: ${BUTTON_LOOK.primary.rest};
                color: ${GAME_COLORS.text};
                border: none;
                border-radius: var(--radius-sm, 0.25rem);
                padding: 5px 14px;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;">Calculate</button>
        `;

        // "Enhance any item" — a route for an item you neither own nor see
        // listed. The route math needs no market data (base item falls back to
        // its crafting cost), so any enhanceable item can be quoted here.
        const routeSection = document.createElement('div');
        routeSection.style.cssText = 'padding: 8px 14px; border-bottom: 1px solid #222; flex-shrink: 0;';
        routeSection.innerHTML = `
            <button id="mwi-xph-item-fold" type="button" aria-expanded="true" aria-controls="mwi-xph-item-body" style="
                display:flex; align-items:center; gap:6px; width:100%; min-height:28px; padding:0; background:none;
                border:none; color:#888; font:inherit; font-size:12px; text-align:left; cursor:pointer;">
                <span id="mwi-xph-item-chevron" aria-hidden="true" style="font-size:10px; width:12px;">▼</span>Enhance any item
            </button>
            <div id="mwi-xph-item-body">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:4px;">
                <input id="mwi-xph-item" aria-label="Item to enhance" list="mwi-xph-item-list" placeholder="type an item name…"
                    style="flex:1; min-width:140px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                    border-radius:4px; padding:3px 8px; font-size:12px;">
                <datalist id="mwi-xph-item-list"></datalist>
                <label style="color:#888; font-size:12px;">from +</label>
                <input id="mwi-xph-item-from" type="number" min="0" max="${ENHANCEMENT_SOLVER_MAX_LEVEL - 1}" value="0" style="${inputStyle}">
                <label style="color:#888; font-size:12px;">to +</label>
                <input id="mwi-xph-item-target" type="number" min="1" max="${ENHANCEMENT_SOLVER_MAX_LEVEL}" value="${defaultMax}" style="${inputStyle}">
                <span id="mwi-xph-item-paid-wrap" style="display:none; align-items:center; gap:8px;">
                    <label style="color:#888; font-size:12px;">paid</label>
                    <input id="mwi-xph-item-paid" type="text" placeholder="market" style="${inputStyle} width:72px;">
                </span>
                <button id="mwi-xph-item-route" style="
                    background: ${BUTTON_LOOK.primary.rest}; color: ${GAME_COLORS.text}; border: none;
                    border-radius: var(--radius-sm, 0.25rem); padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer;">Route</button>
            </div>
            <div id="mwi-xph-item-route-out" style="display:none; margin-top:8px; max-height:240px; overflow-y:auto;
                background:rgba(0,0,0,0.25); border:1px solid #222; border-radius:6px; padding:8px; font-size:12px;"></div>
            </div>
        `;

        // Table container
        const tableContainer = document.createElement('div');
        tableContainer.style.cssText = 'overflow-y: auto; flex: 1;';

        const thBase =
            'padding:6px 10px; font-weight:600; font-size:11px; cursor:pointer; white-space:nowrap; border-bottom:1px solid #222; color:#888;';
        tableContainer.innerHTML = `
            <table style="width:100%; border-collapse:collapse;">
                <thead style="position:sticky; top:0; background:${GAME_COLORS.background}; z-index:1;">
                    <tr>
                        <th id="mwi-xph-th-name" style="${thBase} text-align:left;"># Item</th>
                        <th id="mwi-xph-th-xph"  style="${thBase} text-align:right;">XP/hr ▼</th>
                        <th id="mwi-xph-th-gpx"  style="${thBase} text-align:right;">Gold/XP</th>
                        <th id="mwi-xph-th-cphr" style="${thBase} text-align:right;">Cost/hr</th>
                        <th id="mwi-xph-th-profit" style="${thBase} text-align:right;">Profit/hr</th>
                    </tr>
                </thead>
                <tbody id="mwi-xph-tbody"></tbody>
            </table>
        `;

        // Status bar
        const status = document.createElement('div');
        status.id = 'mwi-xph-status';
        status.style.cssText =
            'padding:6px 14px; color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; border-top:1px solid #1a1a1a; flex-shrink:0; text-align:center;';
        status.textContent = 'Enter parameters and click Calculate.';

        this.panel.appendChild(header);
        this.panel.appendChild(controls);
        this.panel.appendChild(routeSection);
        this.panel.appendChild(tableContainer);
        this.panel.appendChild(status);
        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);

        this.tableBody = this.panel.querySelector('#mwi-xph-tbody');

        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body: [controls, routeSection, tableContainer, status],
            panelKey: PANEL_ID,
            beforeEl: header.querySelector('#mwi-xph-close'),
            accent: '#aaa',
            summary: () => this._minimizedSummary(),
            // A panel that comes back from minimized to a saved height must not be held by the default cap
            onToggle: (collapsed) => {
                if (!collapsed && this.panel?.style.height) this.panel.style.maxHeight = 'none';
            },
        });

        // The 580px ceiling is the default height, not a cap: once the panel has
        // an explicit height (dragged or restored) it must be free to go taller.
        // The grip sits on the panel, outside the scrolling table container, so
        // the re-renders that rewrite the table never touch it.
        this.detachResize = makeResizable(this.panel, {
            minWidth: 360,
            minHeight: 240,
            // Before the first drag measures the panel, or the 580px ceiling stops it at its own value
            onStart: () => {
                this.panel.style.maxHeight = 'none';
            },
            onResize: (size) => {
                this.panel.style.maxHeight = 'none';
                saveGeometry(PANEL_ID, size);
            },
            onReset: () => this._resetSize(),
        });
        const panel = this.panel;
        (async () => {
            try {
                await restoreGeometry(panel, PANEL_ID, { width: 360, height: 240 }, { position: false });
                if (panel.style.height && panel.dataset.minimized !== 'true') panel.style.maxHeight = 'none';
            } catch (error) {
                console.error('[XPHCalculator] Restoring the remembered size failed:', error);
            }
        })();

        this.panel.querySelector('#mwi-xph-close').addEventListener('click', () => {
            this.panel.style.display = 'none';
        });
        this.panel.querySelector('#mwi-xph-run').addEventListener('click', () => this._run());
        this.panel.addEventListener('mousedown', () => bringPanelToFront(this.panel));

        ['name', 'xph', 'gpx', 'cphr', 'profit'].forEach((col) => {
            this.panel.querySelector(`#mwi-xph-th-${col}`)?.addEventListener('click', () => this._sort(col));
        });

        this._setupItemSectionFold();

        const itemInput = this.panel.querySelector('#mwi-xph-item');
        itemInput.addEventListener('focus', () => this._populateItemList());
        this.panel.querySelector('#mwi-xph-item-route').addEventListener('click', () => this._showItemRoute());
        const fromInput = this.panel.querySelector('#mwi-xph-item-from');
        fromInput.addEventListener('input', () => {
            const wrap = this.panel.querySelector('#mwi-xph-item-paid-wrap');
            wrap.style.display = Number(fromInput.value) > 0 ? 'inline-flex' : 'none';
        });
        for (const id of ['#mwi-xph-item', '#mwi-xph-item-from', '#mwi-xph-item-target', '#mwi-xph-item-paid']) {
            const input = this.panel.querySelector(id);
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') this._showItemRoute();
            });
            input.addEventListener('input', () => this._markRouteStale());
        }
    }

    /** The "Enhance any item" header folds its inputs and result away, and the choice is remembered. */
    _setupItemSectionFold() {
        // A press, or a caller opening the section, is newer than the remembered fold still being read
        this._itemSectionTouched = false;
        const button = this.panel.querySelector('#mwi-xph-item-fold');
        const body = this.panel.querySelector('#mwi-xph-item-body');
        const chevron = this.panel.querySelector('#mwi-xph-item-chevron');
        const apply = (folded) => {
            body.style.display = folded ? 'none' : '';
            chevron.textContent = folded ? '▶' : '▼';
            button.setAttribute('aria-expanded', String(!folded));
        };
        this._unfoldItemSection = () => {
            this._itemSectionTouched = true;
            apply(false);
        };
        button.addEventListener('click', async () => {
            this._itemSectionTouched = true;
            const folded = body.style.display !== 'none';
            apply(folded);
            try {
                await saveCollapsed(ITEM_SECTION_KEY, folded);
            } catch (error) {
                console.error('[XPHCalculator] Saving the folded section failed:', error);
            }
        });
        (async () => {
            try {
                const folded = await wasCollapsed(ITEM_SECTION_KEY);
                // A press while storage was answering is newer than what it says
                if (folded && !this._itemSectionTouched) apply(true);
            } catch (error) {
                console.error('[XPHCalculator] Restoring the folded section failed:', error);
            }
        })();
    }

    /** Back to the opening size; only the width and height leave the stored record. */
    async _resetSize() {
        const panel = this.panel;
        if (!panel) return;
        panel.style.width = '560px';
        panel.style.height = '';
        panel.style.maxHeight = '580px';
        try {
            await clearSize(PANEL_ID);
        } catch (error) {
            console.error('[XPHCalculator] Resetting the panel size failed:', error);
        }
    }

    /**
     * Fill the item datalist with every enhanceable item, once. Built lazily on
     * first focus because game data may not be loaded when the panel is created.
     * @private
     */
    _populateItemList() {
        if (this._itemsByName) return;
        const gameData = dataManager.getInitClientData();
        const map = gameData?.itemDetailMap;
        if (!map) return;

        this._itemsByName = new Map();
        const options = [];
        for (const [hrid, details] of Object.entries(map)) {
            if (!details.enhancementCosts?.length || !details.name) continue;
            this._itemsByName.set(details.name.toLowerCase(), hrid);
            options.push(`<option value="${details.name.replace(/"/g, '&quot;')}"></option>`);
        }
        const list = this.panel?.querySelector('#mwi-xph-item-list');
        if (list) list.innerHTML = options.join('');
    }

    /** An input changed: the answer on screen is for other values. */
    _markRouteStale() {
        const out = this.panel?.querySelector('#mwi-xph-item-route-out');
        if (!out || out.style.display === 'none') return;
        this.routeToken++;
        out.innerHTML = '<div style="color:#888;">Press Route to update</div>';
    }

    /** @returns {boolean} Whether the calculator is on and has its panel, so it can be opened from elsewhere */
    isAvailable() {
        return Boolean(this.isInitialized && this.panel);
    }

    /**
     * Show the calculator with "Enhance any item" unfolded and filled with one item, from +0, and its route drawn.
     * @param {string} itemHrid - The item
     * @param {number|null} [toLevel] - The level to enhance to; the "to" box is left as it is without one above +0
     * @returns {'opened'|'not-listed'|'off'} `not-listed` for an item with no enhancement recipe
     */
    openForItem(itemHrid, toLevel = null) {
        if (!this.isAvailable()) return 'off';
        const details = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
        if (!details?.enhancementCosts?.length || !details.name) return 'not-listed';

        this.panel.style.display = 'flex';
        if (this.minimizeCtl?.collapsed) this.minimizeCtl.setCollapsed(false);
        bringPanelToFront(this.panel);
        clampPanelToViewport(this.panel);
        this._unfoldItemSection?.();
        this._populateItemList();
        this.panel.querySelector('#mwi-xph-item').value = details.name;
        this.panel.querySelector('#mwi-xph-item-from').value = '0';
        if (toLevel > 0) this.panel.querySelector('#mwi-xph-item-target').value = String(toLevel);
        this.panel.querySelector('#mwi-xph-item-paid-wrap').style.display = 'none';
        // By hrid, not the typed name: two items can share a name
        this._showItemRoute(itemHrid);
        return 'opened';
    }

    /**
     * Compute and render the enhancing route for the typed item and target level,
     * regardless of ownership or market listings.
     * @private
     */
    _showItemRoute(itemHrid = null) {
        const out = this.panel?.querySelector('#mwi-xph-item-route-out');
        if (!out) return;
        out.style.display = 'block';
        this.routeToken++;

        this._populateItemList();
        const name = (this.panel.querySelector('#mwi-xph-item')?.value || '').trim().toLowerCase();
        const hrid = itemHrid ?? this._itemsByName?.get(name);
        if (!hrid) {
            out.innerHTML = '<div style="color:#888;">Type an enhanceable item name and pick it from the list.</div>';
            return;
        }

        const asked = readFromLevelInputs({
            from: this.panel.querySelector('#mwi-xph-item-from')?.value,
            to: this.panel.querySelector('#mwi-xph-item-target')?.value,
            paid: this.panel.querySelector('#mwi-xph-item-paid')?.value,
        });
        if (asked.error) {
            out.innerHTML = `<div style="color:#888;">${asked.error}</div>`;
            return;
        }
        if (asked.from > 0) {
            this._showRouteFromLevel(out, hrid, asked);
            return;
        }

        const target = Math.max(
            1,
            Math.min(
                ENHANCEMENT_SOLVER_MAX_LEVEL,
                parseInt(this.panel.querySelector('#mwi-xph-item-target')?.value, 10) || 1
            )
        );
        let data = null;
        try {
            data = calculateEnhancementPath(hrid, target, enhancementParamsFor('lab:route', hrid), {
                priceContext: 'ask',
            });
        } catch (error) {
            console.error('[XPHCalculator] Route failed:', error);
        }
        out.innerHTML = data
            ? buildEnhancementTooltipHTML(data)
            : '<div style="color:#888;">No route available (item not enhanceable, or game data not loaded).</div>';
    }

    /** The route for a bought +N item; see enhance-from-level.js. */
    async _showRouteFromLevel(out, hrid, { from, to, paid }) {
        const token = this.routeToken;
        let data = null;
        try {
            data = calculateFromLevel(hrid, from, to, enhancementParamsFor('lab:route', hrid), { paidPrice: paid });
        } catch (error) {
            console.error('[XPHCalculator] Route from a level failed:', error);
        }
        if (!data) {
            out.innerHTML =
                '<div style="color:#888;">No route available (item not enhanceable, or game data not loaded).</div>';
            return;
        }
        out.innerHTML = buildFromLevelHTML(data, PANEL_COLORS);
        if (data.profitPerHour === null) return;
        const bounded = await capFromLevelRate(data);
        if (token !== this.routeToken) return;
        out.innerHTML = buildFromLevelHTML(bounded, PANEL_COLORS);
    }

    _setupDrag(header) {
        // Pointer events so a finger works too; mousedown never fires on a
        // touchscreen, and touch-action:none stops the browser claiming the
        // gesture for scrolling
        header.style.touchAction = 'none';

        header.addEventListener('pointerdown', (e) => {
            if (e.target.id === 'mwi-xph-close') return;
            this.isDragging = true;
            header.style.cursor = 'grabbing';
            const rect = this.panel.getBoundingClientRect();
            this.dragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
            bringPanelToFront(this.panel);

            const onMove = (ev) => {
                if (!this.isDragging) return;
                this.panel.style.left = `${ev.clientX - this.dragOffset.x}px`;
                this.panel.style.top = `${ev.clientY - this.dragOffset.y}px`;
                this.panel.style.right = 'auto';
            };
            const onUp = () => {
                this.isDragging = false;
                header.style.cursor = 'grab';
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onUp);
            };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onUp);
        });
    }

    _run() {
        const maxLevel = Math.min(
            ENHANCEMENT_SOLVER_MAX_LEVEL,
            Math.max(1, parseInt(this.panel.querySelector('#mwi-xph-maxlevel').value) || 6)
        );
        const protectFrom = Math.min(
            maxLevel - 1,
            Math.max(0, parseInt(this.panel.querySelector('#mwi-xph-protect').value) || 0)
        );

        const status = this.panel.querySelector('#mwi-xph-status');
        status.textContent = 'Calculating…';
        this.tableBody.innerHTML = '';

        this.timerRegistry.scheduleTimeout(async () => {
            try {
                await this._compute(maxLevel, protectFrom);
            } catch (err) {
                console.error('[XPHCalculator] Error:', err);
                status.textContent = 'Error during calculation.';
            }
        }, 10);
    }

    async _compute(maxLevel, protectFrom) {
        const token = ++this.runToken;
        const gameData = dataManager.getInitClientData();
        const status = this.panel.querySelector('#mwi-xph-status');
        if (!gameData) {
            status.textContent = 'No game data available.';
            return;
        }

        // One bench for the whole ranking: the sweep is over every enhanceable item in the
        // game, so there is no single piece to ask whether anybody could sell it finished.
        const params = enhancementParamsFor('lab:ranking');
        const results = [];

        for (const [itemHrid, itemDetails] of Object.entries(gameData.itemDetailMap || {})) {
            if (!itemDetails.enhancementCosts?.length) continue;
            const result = calculateItemXPH(itemHrid, itemDetails, maxLevel, protectFrom, params);
            if (result) results.push(result);
        }

        // Bound every priced row's profit by what the market can actually absorb, in slices
        // so a full-game sweep doesn't freeze the panel while the volume lookups run.
        const CAP_BATCH_SIZE = 24;
        for (let i = 0; i < results.length; i += CAP_BATCH_SIZE) {
            const slice = results.slice(i, i + CAP_BATCH_SIZE);
            const bounded = await Promise.all(slice.map((row) => capXPHRowProfit(row)));
            results.splice(i, bounded.length, ...bounded);
            await yieldToEventLoop();
            if (token !== this.runToken) return;
        }

        this.lastResults = results;
        this.sortColumn = 'xph';
        this.sortAsc = false;
        this._render();
        this._updateSortIndicators();

        const withCost = results.filter((r) => r.costPerHour !== null).length;
        const withProfit = results.filter((r) => r.profitPerHour !== null).length;
        const partialNote = results.some((r) => r.costPartial) ? ' * = partial price data.' : '';
        // Say so when the ranking was built on somebody else's bench — hand-entered
        // stats or the Pro kit — instead of this character's. Pro especially: the
        // item route beside this table wears a chip, and a ranking quoting the
        // professional's bench in silence next to it read as this character's own.
        const sourceNote = benchNote(params);
        status.textContent =
            `${results.length} items · ${withCost} with cost data · ${withProfit} priced for profit.${partialNote}` +
            (sourceNote ? ` · ${sourceNote}` : '');
    }

    /**
     * The folded header's line: how many items the last run ranked and the best XP/hr among them.
     * Reads `lastResults`, which the run already built.
     * @returns {string|null}
     * @private
     */
    _minimizedSummary() {
        const results = this.lastResults;
        if (!Array.isArray(results) || results.length === 0) return 'No run yet';
        const best = results.reduce((top, row) => (row.xph > (top?.xph ?? -Infinity) ? row : top), null);
        return `${results.length} items \u00b7 best ${best.name} ${formatKMB(best.xph)} XP/h`;
    }

    _sort(col) {
        const colMap = { name: 'name', xph: 'xph', gpx: 'goldPerXP', cphr: 'costPerHour', profit: 'profitPerHour' };
        const key = colMap[col];
        if (this.sortColumn === key) {
            this.sortAsc = !this.sortAsc;
        } else {
            this.sortColumn = key;
            this.sortAsc = col === 'name';
        }
        this._render();
        this._updateSortIndicators();
    }

    _updateSortIndicators() {
        const colMap = { name: 'name', xph: 'xph', goldPerXP: 'gpx', costPerHour: 'cphr', profitPerHour: 'profit' };
        const activeId = colMap[this.sortColumn];
        ['name', 'xph', 'gpx', 'cphr', 'profit'].forEach((col) => {
            const th = this.panel.querySelector(`#mwi-xph-th-${col}`);
            if (!th) return;
            const base = th.textContent.replace(/\s*[▲▼]$/, '').trimEnd();
            th.textContent = col === activeId ? `${base} ${this.sortAsc ? '▲' : '▼'}` : base;
        });
    }

    _render() {
        const sorted = [...this.lastResults].sort((a, b) => compareXPHRows(a, b, this.sortColumn, this.sortAsc));

        const tdR = 'padding:5px 10px; text-align:right; border-bottom:1px solid #141414;';
        const tdL = `padding:5px 10px; text-align:left; border-bottom:1px solid #141414;
            max-width:200px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;`;

        this.tableBody.innerHTML = sorted
            .map(
                (r, i) => `
            <tr style="${i % 2 ? 'background:rgba(255,255,255,0.02)' : ''}">
                <td style="${tdL}" title="${r.name}${r.protectionItemName ? ` (${r.protectionItemName})` : ''}">${i + 1}. ${r.name}${r.protectionItemName ? ` <span style="color:#888; font-size:11px;">(${r.protectionItemName})</span>` : ''}</td>
                <td style="${tdR} color:#00c896;">${formatWithSeparator(r.xph)}</td>
                <td style="${tdR}${r.goldPerXP === null ? ' color:#444;' : ''}">
                    ${r.goldPerXP !== null ? `${r.goldPerXP.toFixed(3)}${r.costPartial ? '*' : ''}` : '—'}
                </td>
                <td style="${tdR}${r.costPerHour === null ? ' color:#444;' : ''}">
                    ${r.costPerHour !== null ? `${formatKMB(Math.round(r.costPerHour))}${r.costPartial ? '*' : ''}` : '—'}
                </td>
                <td style="${tdR}">${profitCellHTML(r)}</td>
            </tr>`
            )
            .join('');
    }

    disable() {
        try {
            unregisterCommand('Enhancing Calculator');
            this.runToken++;
            this.routeToken++;
            this.unregisterHandlers.forEach((fn) => fn());
            this.unregisterHandlers = [];
            this.timerRegistry.clearAll();
            this.minimizeCtl?.destroy();
            this.minimizeCtl = null;
            this.detachResize?.();
            this.detachResize = null;
            if (this.panel) {
                unregisterFloatingPanel(this.panel);
                this.panel.remove();
                this.panel = null;
            }
            // The datalist went with the panel: the next one has to be filled again
            this._itemsByName = null;
            document.querySelectorAll(`.${BTN_CLASS}`).forEach((el) => el.remove());
            this.isInitialized = false;
        } catch (error) {
            console.error('[Enhancing Calculator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const xphCalculator = new XPHCalculator();
export default xphCalculator;
