/**
 * Budget Calculator
 * Calculates how many actions you can queue within a gold budget,
 * buying missing tradeable materials at ask price.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { calculateMaterialRequirements } from '../../utils/material-calculator.js';
import { underPanelPick } from './panel-loadout-context.js';
import { formatKMB, formatWithSeparator, parseKMB } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { onDetailPanel, resolveDetailPanel } from '../../utils/action-panel-helper.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { release, reserve } from '../../utils/inventory-reservations.js';
import { upgradeLevelForPanel } from '../../utils/upgrade-slot.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';

const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

const UI_ID = 'mwi-budget-calculator';
// A recipe's coin fee (refinement crafts carry one) is paid out of the budget
// itself, so it is spent at face value whatever the wallet holds.
const COIN_HRID = '/items/coin';
// artisanInputTotal changes from per-action to expected rounding at 100 actions.
const ARTISAN_ROUNDING_THRESHOLD = 100;
const MAX_AFFORDABLE_ACTIONS = 10_000_000;

/**
 * The owner the calculator claims stock under, while its breakdown is open.
 *
 * Transient by nature: a budget calculation is a question, not a plan, and the
 * claim exists only so that a plan being costed elsewhere at the same moment
 * does not count the same stock twice. It goes when the modal closes.
 */
const RESERVATION_OWNER = 'budgetCalculator';

/**
 * Get action HRID from panel element.
 * @param {HTMLElement} panel
 * @returns {string|null}
 */
function getActionHridFromPanel(panel) {
    return resolveDetailPanel(panel).actionHrid;
}

/**
 * Find the action count input element within a panel.
 * @param {HTMLElement} panel
 * @returns {HTMLInputElement|null}
 */
function findActionInput(panel) {
    return panel.querySelector('[class*="maxActionCountInput"] input') || null;
}

/**
 * What one unit of a material costs to buy.
 *
 * While the game has its price ranges off the market API holds an ask far from the usual price, which is then no
 * price anyone sells at. An offer above it is what buying really costs, so it is charged in full. One far below it
 * is a few cheap units that do not cover a plan, so the usual price stands and is marked.
 * @param {{itemHrid: string, enhancementLevel?: number}} mat - A material line
 * @returns {{ask: number|null, estimated: boolean}} `ask` is null when nobody sells it
 */
function buyingPrice(mat) {
    const level = mat.enhancementLevel || 0;
    const price = marketAPI.getPrice(mat.itemHrid, level);
    if (!(price?.ask > 0)) return { ask: null, estimated: false };
    if (!price.askEstimated) return { ask: price.ask, estimated: false };
    const offered = marketAPI.getPrice(mat.itemHrid, level, { quote: true })?.ask;
    return offered > price.ask ? { ask: offered, estimated: false } : { ask: price.ask, estimated: true };
}

/**
 * Binary search for maximum actions producible within budget.
 * @param {string} actionHrid
 * @param {number} budget
 * @param {number|null} [upgradeItemLevel=0] - Level of the stack the panel's upgrade slot shows (null: empty slot)
 * @returns {{actionHrid: string, n: number, materials: Array, unresolvedMaterials: Array<string>}|null} null if game data is unavailable
 */
function findMaxActions(actionHrid, budget, upgradeItemLevel = 0) {
    const gameData = dataManager.getInitClientData();
    const actionDetail = gameData?.actionDetailMap[actionHrid];
    if (!actionDetail) return null;
    if (!PRODUCTION_TYPES.includes(actionDetail.type)) return null;
    if (!actionDetail.inputItems?.length) return null;

    // The material calculator cannot produce a line when an input's item data
    // is missing. Treat incomplete game data as unavailable instead of letting
    // the omitted ingredient disappear from the cost.
    const requiredItems = [
        ...actionDetail.inputItems.map((input) => input.itemHrid),
        ...(actionDetail.upgradeItemHrid ? [actionDetail.upgradeItemHrid] : []),
    ];
    if (requiredItems.some((itemHrid) => !gameData.itemDetailMap[itemHrid])) return null;

    /**
     * Calculate purchase cost for N actions using current inventory.
     * @param {number} n - Action count
     * @returns {number}
     */
    const costForN = (n) => {
        if (n <= 0) return 0;
        const mats = calculateMaterialRequirements(actionHrid, n, false, {
            ownerId: RESERVATION_OWNER,
            upgradeItemLevel,
        });
        let total = 0;
        for (const mat of mats) {
            if (mat.itemHrid === COIN_HRID) {
                total += mat.required;
                continue;
            }
            if (!mat.isTradeable || mat.missing <= 0) continue;
            const { ask } = buyingPrice(mat);
            if (ask === null) return Infinity;
            total += mat.missing * ask;
        }
        if (mats.some((mat) => mat.itemHrid !== COIN_HRID && !mat.isTradeable && mat.missing > 0)) return Infinity;
        return total;
    };

    /**
     * Items that keep the next action infeasible because they cannot be priced or bought.
     * @param {number} n
     * @returns {Array<string>}
     */
    const unresolvedForN = (n) => {
        const mats = calculateMaterialRequirements(actionHrid, n, false, {
            ownerId: RESERVATION_OWNER,
            upgradeItemLevel,
        });
        return [
            ...new Set(
                mats
                    .filter((mat) => {
                        // The coin fee is priced by the budget, never "cannot buy"
                        if (mat.itemHrid === COIN_HRID || mat.missing <= 0) return false;
                        if (!mat.isTradeable) return true;
                        return buyingPrice(mat).ask === null;
                    })
                    .map((mat) => mat.itemName)
            ),
        ];
    };

    // Each artisan rounding regime is monotone on its own, but hybrid mode can
    // make the 100-action total smaller than the 99-action total. Search both
    // sides of that transition so the binary search cannot step over an
    // affordable island at the threshold.
    const maxInRange = (first, last) => {
        if (first > last || costForN(first) > budget) return 0;
        let lo = first;
        let hi = last;
        while (lo < hi) {
            const mid = Math.floor((lo + hi + 1) / 2);
            if (costForN(mid) <= budget) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        return lo;
    };

    const n = Math.max(
        maxInRange(1, ARTISAN_ROUNDING_THRESHOLD - 1),
        maxInRange(ARTISAN_ROUNDING_THRESHOLD, MAX_AFFORDABLE_ACTIONS)
    );

    const materials = calculateMaterialRequirements(actionHrid, n, false, {
        ownerId: RESERVATION_OWNER,
        upgradeItemLevel,
    });
    // With nothing affordable the table holds zero-quantity lines, so the per
    // action figure needs one action's lines to divide by something real.
    const unitMaterials =
        n > 0
            ? null
            : calculateMaterialRequirements(actionHrid, 1, false, { ownerId: RESERVATION_OWNER, upgradeItemLevel });
    return { actionHrid, n, materials, unitMaterials, unresolvedMaterials: unresolvedForN(n + 1) };
}

/** Said over an ask marked "~" */
const ESTIMATE_NOTE = 'The usual price: the lowest offer is far below it';

/** Detaches the open breakdown's Escape listener; null while none is open */
let dropBreakdownEscape = null;

/**
 * Show the breakdown modal for a budget calculation result.
 * @param {number} budget - The budget entered
 * @param {{actionHrid: string, n: number, materials: Array, unresolvedMaterials?: Array<string>}} result
 */
function showBreakdownModal(budget, result) {
    // Remove any existing modal
    document.getElementById('mwi-budget-modal-overlay')?.remove();
    dropBreakdownEscape?.();

    const overlay = document.createElement('div');
    overlay.id = 'mwi-budget-modal-overlay';
    overlay.style.cssText = `
        position: fixed; inset: 0;
        background: rgba(0,0,0,0.75);
        z-index: ${PANEL_Z_CAP + 1};
        display: flex; align-items: center; justify-content: center;
    `;

    const modal = document.createElement('div');
    modal.style.cssText = `
        background: ${GAME_FRAME.background};
        border: ${GAME_FRAME.border};
        border-radius: ${GAME_FRAME.borderRadius};
        box-shadow: ${GAME_FRAME.boxShadow};
        padding: 20px;
        max-width: 680px;
        width: 95%;
        max-height: 85vh;
        overflow-y: auto;
        color: ${GAME_COLORS.text};
        font-size: 13px;
    `;

    // Header
    const header = document.createElement('div');
    header.style.cssText = `
        display: flex; justify-content: space-between; align-items: center;
        margin-bottom: 16px; padding-bottom: 10px; border-bottom: 1px solid ${GAME_COLORS.border};
    `;
    header.innerHTML = `
        <div>
            <span style="font-size:15px; font-weight:600; color:${GAME_COLORS.text};">Budget Calculator</span>
            <span style="margin-left:10px; color:#aaa;">
                Budget: <strong style="color:#fff;">${formatKMB(budget)}</strong>
                &nbsp;→&nbsp;
                <strong style="color:#7ec87e;">${formatWithSeparator(result.n)} actions</strong>
            </span>
        </div>
        <button id="mwi-budget-modal-close" style="
            background:none; border:none; color:${GAME_COLORS.textDim}; font-size:24px; cursor:pointer; padding:0; line-height:1;
        ">×</button>
    `;

    // Table
    const tableWrap = document.createElement('div');
    tableWrap.style.cssText = 'overflow-x: auto;';

    const thStyle =
        'padding:6px 10px; text-align:right; color:#aaa; font-weight:500; white-space:nowrap; border-bottom:1px solid #3a3a3a;';
    const thLeftStyle =
        'padding:6px 10px; text-align:left; color:#aaa; font-weight:500; white-space:nowrap; border-bottom:1px solid #3a3a3a;';
    const tdStyle = 'padding:5px 10px; text-align:right; border-bottom:1px solid #252525;';
    const tdLeftStyle = 'padding:5px 10px; text-align:left; border-bottom:1px solid #252525;';
    const tdDimStyle = 'padding:5px 10px; text-align:right; color:#666; border-bottom:1px solid #252525;';

    let totalSpend = 0;
    let perActionCost = 0;
    // An input with no price (nobody is selling it, or it cannot be bought at all) leaves the per action figure a
    // minimum, and it is marked as one: the rule Cost Summary marks its total by
    let perActionPartial = false;
    // A material charged at its usual price, with no offer near it, makes the figures it is in estimates
    let perActionEstimated = false;
    let spendEstimated = false;
    // A quote can disappear after the search and before this modal renders.
    // Keep a defensive warning for that narrow race; unresolved requirements
    // from the following action are attached to the search result below.
    let hasUnpricedShortfall = false;

    // Per action cost reads the one-action lines when the budget buys no action
    if (result.n <= 0 && result.unitMaterials) {
        for (const mat of result.unitMaterials) {
            if (mat.itemHrid === COIN_HRID) {
                perActionCost += mat.required;
                continue;
            }
            const { ask, estimated } = mat.isTradeable ? buyingPrice(mat) : { ask: null, estimated: false };
            if (ask !== null) {
                perActionCost += ask * mat.required;
                if (estimated && mat.required > 0) perActionEstimated = true;
            } else if (mat.required > 0) perActionPartial = true;
        }
    }

    const rows = result.materials
        .map((mat) => {
            const isCoin = mat.itemHrid === COIN_HRID;
            const { ask, estimated } = isCoin
                ? { ask: 1, estimated: false }
                : mat.isTradeable
                  ? buyingPrice(mat)
                  : { ask: null, estimated: false };
            const mark = estimated ? '~' : '';
            // The coin fee is spent in full out of the budget, as the search counted it
            const lineCost = isCoin ? mat.required : ask && mat.missing > 0 ? mat.missing * ask : 0;
            if (!isCoin && mat.isTradeable && mat.missing > 0 && !ask) hasUnpricedShortfall = true;
            totalSpend += lineCost;
            if (estimated && lineCost > 0) spendEstimated = true;
            if (estimated && mat.required > 0) perActionEstimated = true;
            if (ask && result.n > 0) perActionCost += ask * (mat.required / result.n);
            else if (!ask && mat.required > 0) perActionPartial = true;

            // Zero actions can round a quantity to -0, which would print its sign: hence the `|| 0` below
            const toBuyCell = mat.isTradeable
                ? `<td style="${tdStyle}; color:${mat.missing > 0 ? '#e8a87c' : '#7ec87e'};">${formatWithSeparator(mat.missing || 0)}</td>`
                : `<td style="${tdDimStyle}">—</td>`;

            const askCell = ask
                ? `<td style="${tdStyle}"${estimated ? ` title="${ESTIMATE_NOTE}"` : ''}>${mark}${formatKMB(ask)}</td>`
                : `<td style="${tdDimStyle}">${mat.isTradeable ? 'No data' : '—'}</td>`;

            const costCell =
                lineCost > 0
                    ? `<td style="${tdStyle}; color:#e8a87c;">${mark}${formatKMB(lineCost)}</td>`
                    : `<td style="${tdDimStyle}">${mat.isTradeable ? '0' : '—'}</td>`;

            return `
            <tr>
                <td style="${tdLeftStyle}">${mat.itemName}</td>
                <td style="${tdStyle}">${formatWithSeparator(mat.required || 0)}</td>
                <td style="${tdStyle}; color:${mat.have >= mat.required ? '#7ec87e' : '#e0e0e0'};">${formatWithSeparator(mat.have)}</td>
                ${toBuyCell}
                ${askCell}
                ${costCell}
            </tr>
        `;
        })
        .join('');

    const summaryRowStyle = 'padding:7px 10px; text-align:right; border-top:2px solid #3a3a3a; font-weight:600;';

    tableWrap.innerHTML = `
        <table style="width:100%; border-collapse:collapse;">
            <thead>
                <tr>
                    <th style="${thLeftStyle}">Ingredient</th>
                    <th style="${thStyle}">Required</th>
                    <th style="${thStyle}">On Hand</th>
                    <th style="${thStyle}">To Buy</th>
                    <th style="${thStyle}">Ask Price</th>
                    <th style="${thStyle}">Total Cost</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
            <tfoot>
                <tr>
                    <td colspan="5" style="${summaryRowStyle}; text-align:left; color:#aaa;">Per action cost (ask)</td>
                    <td style="${summaryRowStyle}">${perActionPartial ? '≥ ' : ''}${perActionEstimated ? '~' : ''}${formatKMB(Math.round(perActionCost))}</td>
                </tr>
                <tr>
                    <td colspan="5" style="${summaryRowStyle}; text-align:left; color:#aaa;">Total spend</td>
                    <td style="${summaryRowStyle}; color:#7ec87e;">${spendEstimated ? '~' : ''}${formatKMB(totalSpend)}</td>
                </tr>
            </tfoot>
        </table>
    `;

    modal.appendChild(header);
    modal.appendChild(tableWrap);

    // A shortfall the bag would have covered is another plan's claim, and the
    // modal is where the player is looking at that shortfall
    const claimed = result.materials.find((mat) => mat.reservedNote);
    if (claimed) {
        const note = document.createElement('div');
        note.id = 'mwi-budget-reserved-note';
        note.style.cssText = `
            margin-top: 12px; padding: 7px 10px; border-radius: 4px;
            background: rgba(232,168,124,0.12); border: 1px solid rgba(232,168,124,0.35);
            color: #e8a87c; font-size: 12px;
        `;
        note.textContent = `${claimed.itemName}: ${claimed.reservedNote}`;
        modal.appendChild(note);
    }

    if (hasUnpricedShortfall || result.unresolvedMaterials?.length) {
        const note = document.createElement('div');
        note.id = 'mwi-budget-unpriced-note';
        note.style.cssText = `
            margin-top: 12px; padding: 7px 10px; border-radius: 4px;
            background: rgba(232,168,124,0.12); border: 1px solid rgba(232,168,124,0.35);
            color: #e8a87c; font-size: 12px;
        `;
        note.textContent = hasUnpricedShortfall
            ? 'Some materials you still need have no market data and were counted as free — ' +
              'the action figure above is an upper bound, not a price you can actually pay.'
            : `The next action needs materials you cannot currently buy: ${result.unresolvedMaterials.join(', ')}. ` +
              'Only actions covered by your stock or priced within the budget are counted.';
        modal.appendChild(note);
    }
    overlay.appendChild(modal);
    markToolashaSurface(overlay, 'modal');
    document.body.appendChild(overlay);

    // close() is reachable three ways (×, backdrop click, Escape), but only the Escape path used
    // to detach this listener. Dismissing via the other two left it on `document` forever, and
    // since a fresh listener is added every time the modal reopens, repeatedly opening and
    // closing it by mouse alone grew an unbounded pile of keydown listeners that outlived the
    // panel — and even disable(), which only ever removed the overlay element.
    //
    // Wired before the claim below is made, on purpose: RESERVATION_OWNER is a transient
    // owner that is only ever supposed to hold its claim while this modal is open, so the
    // modal must be closable before the claim exists, not after. Reserving first and wiring
    // second used to mean a throw in between left the claim held with no way to release it —
    // the modal was already unclosable, so the ×/backdrop/Escape handlers that would have run
    // release() never got attached.
    const onEsc = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault(); // spent: a panel behind this stays open
        close();
    };
    const close = () => {
        overlay.remove();
        dropBreakdownEscape?.();
        release(RESERVATION_OWNER);
    };
    dropBreakdownEscape = () => {
        document.removeEventListener('keydown', onEsc);
        dropBreakdownEscape = null;
    };
    overlay.querySelector('#mwi-budget-modal-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onEsc);

    // The required totals, not the shortfall: what the bag already holds for
    // this budget is spoken for too, and claiming only the part being bought
    // would leave the rest looking free to every other plan.
    //
    // Every close route is wired by the time this runs, so the modal can always be dismissed
    // even if this throws. The try/catch covers both a synchronous throw while building the
    // line list and reserve() itself throwing instead of returning its usual rejected-never
    // promise; either way release() runs defensively in case anything was written before the
    // failure, so no claim is left held with nothing left to release it.
    if (result.n > 0) {
        try {
            Promise.resolve(
                reserve(
                    RESERVATION_OWNER,
                    result.materials.map((mat) => ({
                        itemHrid: mat.itemHrid,
                        count: mat.required,
                        ...(mat.enhancementLevel > 0 ? { enhancementLevel: mat.enhancementLevel } : {}),
                    })),
                    { label: 'Budget calculator', actions: [result.actionHrid] }
                )
            ).catch((error) => {
                console.error('[BudgetCalculator] Failed to claim materials:', error);
                release(RESERVATION_OWNER);
            });
        } catch (error) {
            console.error('[BudgetCalculator] Failed to claim materials:', error);
            release(RESERVATION_OWNER);
        }
    }
}

class BudgetCalculator {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        this.timerRegistry = createTimerRegistry();
        this.processedPanels = new WeakSet();
        // A Set, not a WeakMap: an entry surviving GC was never the leak — a
        // live MutationObserver is a strong reference the other direction
        // (panel → observer, via the browser's internal observer registry),
        // so nothing here was ever going to be collected while the panel
        // stays open. disable() has to disconnect every observer itself,
        // which means holding something it can actually iterate.
        this.panelObservers = new Set();
        // Per panel: drops a breakdown worked out for another action
        this.breakdownResets = new WeakMap();
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('actions_budgetCalculator')) return;

        this.isInitialized = true;

        const unregister = onDetailPanel((context) => this._processPanel(context));
        this.unregisterHandlers.push(unregister);

        this._processActionPanels();
    }

    _processActionPanels() {
        document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]').forEach((panel) => {
            this._processPanel(resolveDetailPanel(panel));
        });
    }

    /**
     * Attach to one production panel, once
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} context
     */
    _processPanel({ panel, actionHrid, actionDetails, reused }) {
        if (this.processedPanels.has(panel)) {
            if (reused) this.breakdownResets.get(panel)?.();
            return;
        }
        if (!actionHrid) return;
        // The game says this character cannot trade: a coin budget has nothing to buy with
        if (isIronCowCharacter()) return;

        if (!actionDetails || !PRODUCTION_TYPES.includes(actionDetails.type)) return;
        if (!actionDetails.inputItems?.length) return;

        this.processedPanels.add(panel);
        this._attachToPanel(panel);
    }

    /**
     * Create and inject the budget UI into a panel, and keep it positioned
     * after #mwi-missing-mats-button via a MutationObserver.
     * @param {HTMLElement} panel
     */
    _attachToPanel(panel) {
        const ui = this._createUI(panel);

        const position = () => {
            const existing = panel.querySelector(`#${UI_ID}`);
            const missingMatsBtn = panel.querySelector('#mwi-missing-mats-button');
            const itemRequirements = panel.querySelector('[class*="SkillActionDetail_itemRequirements"]');
            const anchor = missingMatsBtn || itemRequirements;
            if (!anchor) return;

            if (existing) {
                // Already present — ensure it's right after anchor
                if (existing.previousSibling !== anchor) {
                    anchor.parentNode.insertBefore(existing, anchor.nextSibling);
                }
            } else {
                anchor.parentNode.insertBefore(ui, anchor.nextSibling);
            }
        };

        position();

        // Re-position whenever the panel's children change (e.g. missing mats button recreated)
        const obs = new MutationObserver((mutations) => {
            const relevant = mutations.some((m) =>
                [...m.addedNodes, ...m.removedNodes].some((n) => n.id === 'mwi-missing-mats-button' || n.id === UI_ID)
            );
            if (relevant) position();
        });
        obs.observe(panel, { childList: true, subtree: false });
        this.panelObservers.add(obs);
    }

    /**
     * Build the budget input + Calculate button + Details link for a panel.
     * @param {HTMLElement} panel
     * @returns {HTMLElement}
     */
    _createUI(panel) {
        const wrapper = document.createElement('div');
        wrapper.id = UI_ID;
        wrapper.style.cssText =
            'display:flex; align-items:center; gap:6px; margin: 4px 0 8px 0; padding: 0 0;' +
            // The row may not outgrow the column it sits in; the Calculate
            // button was hanging past the edge of the action panel
            'box-sizing:border-box; max-width:100%;';

        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'Budget (e.g. 50m)';
        input.style.cssText = `
            flex: 1;
            background: #2a2a2a;
            color: #e0e0e0;
            border: 1px solid #555;
            border-radius: 6px;
            padding: 6px 10px;
            font-size: 13px;
            min-width: 0;
        `;

        const calcBtn = document.createElement('button');
        calcBtn.textContent = 'Calculate';
        styleGameButton(calcBtn, 'primary');
        calcBtn.style.whiteSpace = 'nowrap';

        const detailsLink = document.createElement('span');
        detailsLink.title = 'View last breakdown';
        detailsLink.style.cssText = 'font-size:14px; cursor:pointer; opacity:0.4; user-select:none;';
        detailsLink.textContent = '📋';
        detailsLink.style.display = 'none';

        let lastResult = null;
        let lastBudget = null;

        calcBtn.addEventListener('click', () => {
            const raw = input.value.trim();
            if (!raw) return;

            const budget = parseKMB(raw);
            if (isNaN(budget) || budget < 0) {
                input.style.borderColor = '#c0392b';
                this.timerRegistry.scheduleTimeout(() => {
                    input.style.borderColor = '#555';
                }, 1500);
                return;
            }
            input.style.borderColor = '#555';

            const actionHrid = getActionHridFromPanel(panel);
            if (!actionHrid) return;

            const { actionDetails } = resolveDetailPanel(panel);
            const result = underPanelPick(panel, actionDetails?.type, () =>
                findMaxActions(actionHrid, budget, upgradeLevelForPanel(panel, actionDetails?.upgradeItemHrid))
            );
            if (!result) {
                calcBtn.textContent = 'No data';
                this.timerRegistry.scheduleTimeout(() => {
                    calcBtn.textContent = 'Calculate';
                }, 2000);
                return;
            }

            // Fill action count input
            if (result.n > 0) {
                const actionInput = findActionInput(panel);
                if (actionInput) {
                    setReactInputValue(actionInput, result.n);
                }
            }

            // Store and show modal
            lastResult = result;
            lastBudget = budget;
            detailsLink.style.display = '';
            detailsLink.style.opacity = '1';
            showBreakdownModal(budget, result);
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') calcBtn.click();
        });

        // The game reuses the open panel for another recipe: the last breakdown (and the claim
        // reopening it would make) belongs to the previous one
        this.breakdownResets.set(panel, () => {
            lastResult = null;
            lastBudget = null;
            detailsLink.style.display = 'none';
        });

        detailsLink.addEventListener('click', () => {
            if (lastResult !== null) showBreakdownModal(lastBudget, lastResult);
        });

        wrapper.appendChild(input);
        wrapper.appendChild(calcBtn);
        wrapper.appendChild(detailsLink);
        return wrapper;
    }

    disable() {
        try {
            this.unregisterHandlers.forEach((fn) => fn());
            this.unregisterHandlers = [];
            this.timerRegistry.clearAll();

            document.querySelectorAll(`#${UI_ID}`).forEach((el) => el.remove());
            document.getElementById('mwi-budget-modal-overlay')?.remove();
            dropBreakdownEscape?.();
            // The modal is gone by any of its three routes plus this one, and the
            // claim behind it goes with it every time
            release(RESERVATION_OWNER);

            // Disconnect every panel observer. Left running, one keeps firing
            // on an open panel's own DOM churn (e.g. missing-mats-button being
            // recreated by another feature) and its position() callback closes
            // over `ui` — the very element just removed above — so it would
            // re-insert the disabled widget on the next relevant mutation.
            this.panelObservers.forEach((obs) => obs.disconnect());
            this.panelObservers.clear();

            this.processedPanels = new WeakSet();
            this.breakdownResets = new WeakMap();
            this.isInitialized = false;
        } catch (error) {
            console.error('[Budget Calculator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const budgetCalculator = new BudgetCalculator();
export default budgetCalculator;
