/**
 * "Promised vs. got" in the three alchemy histories: a block under a session row, opened with a button, and one line
 * under the totals. The arithmetic is `alchemy-promise-record.js` and `alchemy-session-sales.js`; this only words it.
 *
 * Everything is written out in the block, nothing on hover: it has to work on a phone. The history tables are wider
 * than a phone and scroll sideways, so the block sticks to the left edge at no more than the screen's width.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { calculatePriceAfterTax, calculateValueAfterTax } from '../../utils/profit-helpers.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getItemPrice } from '../../utils/market-data.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { compareSuccessRate } from '../insights/alchemy-calibration.js';
import { TODAYS_PRICE_MARK } from './alchemy-cost-record.js';
import { getAlchemyOutputShopValue } from './alchemy-shop-value.js';
import { HISTORY_TYPE_SCALE, isHistoryResultUnpriced, taxedHistoryTotal } from './history-totals-table.js';
import { splitSession, sumSplits } from './alchemy-promise-record.js';
import { goodsOf, loadSessionSales } from './alchemy-session-sales.js';
import { getSessionHours, sessionProfitPerHour } from './alchemy-session-hours.js';

/** How long one matching of the sales is reused while a history window stays open */
const SALES_FRESH_MS = 30_000;

/** At most this many unlikely outputs are named on the luck line */
const RARE_NAMED = 3;

/** How the history values an output; the split has to meet the Profit column */
const RULES = {
    unitAfterTax: (price) => calculatePriceAfterTax(price),
    valueAfterTax: (value) => calculateValueAfterTax(value),
    totalAfterTax: taxedHistoryTotal,
    shopValue: getAlchemyOutputShopValue,
};

const NO_FORECAST = {
    enhanced: 'the history does not keep the level of an enhanced item, so a forecast could not be compared',
    unavailable: 'the profit calculator had no figure for this item when the run started',
    part: 'this row joins parts of one run, and not all of them have a forecast',
    mixed: 'this row joins parts of one run that were set up differently',
};

const MISSING = {
    output: 'an output had no price',
    input: 'the input had no price',
    catalyst: 'the catalyst had no price or was not recorded',
    counts: 'its counts were repaired and are not certain',
};

const OTHER = {
    catalyst:
        'the catalyst was changed during the run (or its success chance was not kept), so luck and prices cannot be told apart',
    tax: 'market tax: the alchemy panel left it out, the history takes it off',
    inputRule: 'the history costs this input by another rule than the alchemy panel',
    coinFee: 'the coin fee changed',
    unlisted: 'it made something the forecast did not list',
    rounding: 'market tax is rounded per item',
    unmatched: 'could not be placed',
};

const money = (value) => formatKMB(value, 2);
const signed = (value) => (value > 0 ? `+${money(value)}` : money(value));
const count = (value) => formatWithSeparator(Math.round(value));
const percent = (part) => `${Math.round(part * 100)}%`;

/**
 * What a viewer keeps while its window is open.
 * @returns {{open: Set<string>, sales: Promise|null, salesAt: number}}
 */
export function createPromiseViewState() {
    return { open: new Set(), sales: null, salesAt: 0 };
}

/**
 * Forget the matched sales, after the sessions they were matched to were deleted, cleared or imported.
 * @param {Object} state - From {@link createPromiseViewState}
 * @returns {void}
 */
export function dropMatchedSales(state) {
    state.sales = null;
}

/**
 * {@link splitSession} with the history's own valuation rules.
 * @param {Object} session
 * @param {Object} detail - The viewer's `computeSessionProfit` result
 * @returns {Object|null}
 */
export function sessionSplit(session, detail) {
    return splitSession(session, detail, RULES);
}

/**
 * Which way the success count is unusual, by the test the luck note words. None while the chance moved in the run.
 * @param {Object|null} split - From {@link sessionSplit}
 * @returns {'better'|'worse'|null}
 */
export function successTone(split) {
    if (split?.state !== 'split' || split.rateMoved) return null;
    const { verdict } = compareSuccessRate(split.successes, split.attempts, split.promise.rate);
    if (verdict === 'sim too low') return 'better';
    return verdict === 'sim too high' ? 'worse' : null;
}

/**
 * How the success count compares with the forecast's chance.
 * @param {Object} split - A `split` result
 * @returns {string}
 */
function luckVerdict(split) {
    if (split.rateMoved)
        return 'your success chance changed during the run (tea, level or the catalyst running out), so this is not all luck';
    const side = successTone(split);
    if (side) return `${side} than luck usually explains (about 1 run in 20 is this far off by chance)`;
    const { verdict } = compareSuccessRate(split.successes, split.attempts, split.promise.rate);
    return verdict === 'too few attempts' ? 'too few attempts to judge' : 'within normal luck';
}

/**
 * The block's lines for one split.
 * @param {Object} split - From {@link sessionSplit}
 * @param {(hrid: string) => string} nameOf
 * @returns {Array<{label: string, value?: string, note?: string, tone?: number}>} `tone` colors the value by its sign
 */
export function describeSplit(split, nameOf) {
    if (split.state === 'none') {
        const names = split.items.map(nameOf).join(', ');
        const why =
            split.reason === 'unpriced'
                ? `${names || 'something'} had no price when the run started`
                : NO_FORECAST[split.reason] || NO_FORECAST.unavailable;
        return [{ label: 'Promised', note: `No forecast: ${why}.` }];
    }

    const promised = {
        label: 'Promised',
        value: money(split.promised),
        note:
            `${count(split.attempts)} attempts at ${money(split.perAttempt)} each` +
            (split.promise.estimated ? ', some prices estimated' : ''),
        tone: split.promised,
    };
    if (split.state === 'incomplete') {
        const why = split.missing.map((part) => MISSING[part]).join('; ') || 'its profit is not known';
        return [promised, { label: 'Got', note: `Not compared: ${why}.` }];
    }

    const about = split.atTodaysPrice;
    const got = {
        label: 'Got',
        value: money(split.got) + (about ? TODAYS_PRICE_MARK : ''),
        note: about ? "≈ part of it is valued at today's prices, not when it moved" : '',
        tone: split.got,
    };
    const other = {
        label: 'Other',
        value: signed(split.other),
        note: split.reasons.map((reason) => OTHER[reason]).join('; '),
        tone: split.other,
    };
    if (split.state === 'unsplit') return [promised, other, got];

    const rare = split.rare
        .slice(0, RARE_NAMED)
        .map(({ hrid, count: made, expected }) => `${nameOf(hrid)} ${count(made)} of ${expected.toFixed(1)}`);
    const lines = [
        promised,
        {
            label: 'Luck',
            value: signed(split.luck),
            note:
                `${count(split.successes)} successes, ${count(split.expectedSuccesses)} expected` +
                `${rare.length > 0 ? `; rare drops: ${rare.join(', ')}` : ''}. Success count: ${luckVerdict(split)}`,
            tone: split.luck,
        },
        {
            label: 'Prices',
            value: signed(split.prices) + (about ? TODAYS_PRICE_MARK : ''),
            note:
                'outputs and inputs valued when they moved, against the start' +
                (split.modeMoved ? '; the pricing mode was changed during the run, which counts here too' : '') +
                (split.averaged
                    ? '; this row joins parts of one run with different start prices, so luck and prices are only about right'
                    : ''),
            tone: split.prices,
        },
    ];
    if (split.reasons.length > 0) lines.push(other);
    lines.push(got);
    return lines;
}

/**
 * Promised and real pace, apart from the split: fewer attempts an hour is not luck and not a price.
 * @param {Object} session
 * @param {Object} detail
 * @param {Object} split
 * @param {{actionTime: number, efficiency: number}|null} timing
 * @returns {Array<{label: string, note: string}>} Promised and got first, then what the alchemy panel said
 */
export function describePace(session, detail, split, timing) {
    const pace = split.promise?.attemptsPerHour;
    if (!(pace > 0)) return [];
    const { promise } = split;
    const parts = [`promised ${money(split.perAttempt * pace)} at ${count(pace)} attempts`];
    const measured = split.got === undefined ? null : sessionProfitPerHour(session, detail, timing);
    const real = measured?.perHour ?? null;
    const hours = getSessionHours(session, timing);
    if (real !== null && hours && !hours.estimated) {
        const short = measured.short ? ' (under 5 minutes, so it can be far off)' : '';
        parts.push(`got ${money(real)} at ${count(split.attempts / hours.hours)} attempts${short}`);
    }
    const panel = Number.isFinite(promise.panelPerHour)
        ? `The alchemy panel said ${money(promise.panelPerHour)}: it also counts essence and crate drops ` +
          `(${signed(promise.bonusPerHour)}) and teas (${signed(-promise.teaPerHour)}), which no history records.`
        : 'Essence and crate drops and teas are in neither figure.';
    return [
        { label: 'Per hour', note: `${parts.join(', ')}.` },
        { label: '', note: panel },
    ];
}

/**
 * What became of a session's goods, from its share of the recorded sales.
 * @param {Object} session
 * @param {{matches: Map|null, reason: string|null, unread: boolean, paused: boolean}} sales - From `loadSessionSales`
 * @param {(hrid: string) => number|null} worthNow - One unit after tax at today's price
 * @returns {string|null} Null when the session made nothing that can be sold
 */
export function describeSales(session, sales, worthNow) {
    const goods = goodsOf(session).filter(([hrid]) => dataManager.getItemDetails(hrid)?.isTradable !== false);
    if (goods.length === 0) return null;
    if (sales.reason === 'sessions') return 'cannot be told: part of the alchemy history could not be read.';
    if (!sales.matches) return 'cannot be told: the trade ledger is off or not loaded yet.';
    const rows = sales.matches.get(session.id);
    if (!rows) return 'cannot be told: this session changed since its sales were read.';

    let made = 0;
    let soldBooked = 0;
    let left = 0;
    let gone = 0;
    let coins = 0;
    let leftNow = 0;
    let units = 0;
    let leftUnits = 0;
    let booked = true;
    let pricedNow = true;
    let heldBefore = 0;
    let heldKnown = true;
    let unplaced = 0;
    for (const [hrid] of goods) {
        const row = rows[hrid];
        if (!row) continue;
        const result = session.results[hrid];
        const shop = result.unpriced || !(result.totalValue > 0) ? getAlchemyOutputShopValue(hrid) : null;
        if (shop || isHistoryResultUnpriced(result)) booked = false;
        const unit = taxedHistoryTotal(result.totalValue || 0, result.count) / result.count;
        made += row.made * unit;
        soldBooked += row.sold * unit;
        left += row.left * unit;
        gone += row.gone * unit;
        coins += row.coins;
        units += row.sold;
        leftUnits += row.left;
        unplaced += row.unplaced;
        if (row.left > 0) {
            const now = worthNow(hrid);
            if (now === null) pricedNow = false;
            else leftNow += row.left * now;
        }
        if (row.heldBefore === null) heldKnown = false;
        else heldBefore += row.heldBefore;
    }

    const parts = [];
    const share = (value) => (booked && made > 0 ? `about ${percent(value / made)}` : null);
    if (!(units > 0)) parts.push(unplaced > 0 ? 'no sale could be matched to this run' : 'no recorded sale yet');
    else {
        let text = `sold ${share(soldBooked) ?? `about ${count(units)} items`} for ${money(coins)}`;
        if (booked && soldBooked > 0) {
            const gap = Math.round((coins / soldBooked - 1) * 100);
            text +=
                gap === 0
                    ? ', at the booked price'
                    : `, ${Math.abs(gap)}% ${gap < 0 ? 'under' : 'over'} the booked price`;
        }
        parts.push(text);
    }
    if (leftUnits > 0) {
        const worth = pricedNow ? `, worth ${money(leftNow)} now` : ', some of it with no price now';
        parts.push(`${share(left) ?? `about ${count(leftUnits)} items`} still owned${worth}`);
    }
    if (gone > 0 && share(gone)) parts.push(`${share(gone)} used, or gone without a sale that could be matched`);

    const notes = ['Matched oldest goods first, after tax'];
    if (heldBefore > 0) notes.push(`you already owned ${count(heldBefore)} of the items it made before the run`);
    else if (!heldKnown) notes.push('what you owned before the run is not known');
    if (unplaced > 0) {
        notes.push(
            `about ${count(unplaced)} sold since the run began could not be matched to any run, so more of this one ` +
                'may have sold'
        );
    }
    if (sales.unread) notes.push('some recorded sales could not be read');
    if (sales.paused) notes.push('the trade ledger is off, so newer sales are missing');
    return `${parts.join('; ')}. ${notes.join('; ')}.`;
}

/**
 * One unit of an item at today's sell price, after tax.
 * @param {string} hrid
 * @returns {number|null}
 */
function worthNow(hrid) {
    const price = getItemPrice(hrid, { context: 'profit', side: 'sell' });
    return price === null || price === undefined ? null : calculatePriceAfterTax(price);
}

/**
 * @param {{label: string, value?: string, note?: string, tone?: number}} line
 * @returns {HTMLElement}
 */
function createLine({ label, value = '', note = '', tone }) {
    const line = document.createElement('div');
    line.style.cssText = 'display: flex; flex-wrap: wrap; gap: 0 10px; padding: 2px 0;';
    const name = document.createElement('span');
    name.textContent = label;
    name.style.cssText = 'flex: 0 0 64px; color: #aaa;';
    line.appendChild(name);
    if (value) {
        const figure = document.createElement('span');
        figure.textContent = value;
        const color = tone > 0 ? config.COLOR_PROFIT : tone < 0 ? config.COLOR_LOSS : '#fff';
        figure.style.cssText = `flex: 0 0 72px; font-weight: bold; color: ${color};`;
        line.appendChild(figure);
    }
    const text = document.createElement('span');
    text.textContent = note;
    // About 110 characters a line: the block is as wide as the window, a sentence is easier read short of that
    text.style.cssText = 'flex: 1 1 170px; min-width: 0; max-width: 110ch; overflow-wrap: anywhere;';
    line.appendChild(text);
    return line;
}

/**
 * The matched sales, shared by every block opened within a short while.
 * @param {Object} state - From {@link createPromiseViewState}
 * @returns {Promise<Object|null>}
 */
function freshSales(state) {
    if (!state.sales || Date.now() - state.salesAt > SALES_FRESH_MS) {
        state.salesAt = Date.now();
        state.sales = loadSessionSales();
    }
    return state.sales;
}

/**
 * Fill in the sales line once the records are read.
 * @param {HTMLElement} block
 * @param {Object} session
 * @param {Object} state
 * @returns {Promise<void>}
 */
async function addSalesLine(block, session, state) {
    let note;
    if (isIronCowCharacter()) {
        note = 'an Iron Cow character has no market; these goods are at your own valuation.';
    } else {
        try {
            const sales = await freshSales(state);
            // Another character by now: this block is on its way out
            if (!sales) return;
            note = describeSales(session, sales, worthNow);
        } catch (error) {
            console.error('[AlchemyPromise] Could not match the sales:', error);
            state.sales = null;
            note = 'cannot be told: the recorded sales could not be read.';
        }
    }
    if (note) block.appendChild(createLine({ label: 'Selling', note }));
}

/**
 * The row holding one session's block.
 * @param {Object} options - See {@link attachPromise}
 * @param {Object} split
 * @returns {HTMLTableRowElement}
 */
function createPromiseRow({ session, detail, timing, columns, nameOf, state }, split) {
    const row = document.createElement('tr');
    row.className = 'mwi-alchemy-promise-row';
    row.style.cssText = 'background: #1f1f1f; border-bottom: 1px solid #333;';
    const cell = document.createElement('td');
    cell.colSpan = columns;
    cell.style.cssText = 'padding: 0;';
    const block = document.createElement('div');
    block.className = 'mwi-alchemy-promise';
    block.style.cssText = `
        position: sticky; left: 0; box-sizing: border-box;
        width: calc(100vw - 72px); max-width: 600px; padding: 8px 10px;
        white-space: normal; font-size: ${HISTORY_TYPE_SCALE.body}; color: #ddd;
    `;
    for (const line of describeSplit(split, nameOf)) block.appendChild(createLine(line));
    for (const line of describePace(session, detail, split, timing)) block.appendChild(createLine(line));
    // Coins are not sold
    if (goodsOf(session).length > 0) addSalesLine(block, session, state);
    cell.appendChild(block);
    row.appendChild(cell);
    return row;
}

/**
 * Make every open block as wide as its table's box; a box that measures 0 changes nothing. On a touch screen the
 * 600px limit stays.
 * @param {HTMLElement|null} root
 * @returns {void}
 */
function fitPromiseBlocks(root) {
    for (const block of root?.querySelectorAll('.mwi-alchemy-promise') ?? []) {
        // The table's own scrolling box is the width that shows. Text size zooms this window and `vw` with it, so
        // the screen width alone can come out too wide; the box is measured in the same zoomed pixels
        const visible = block.closest('table')?.parentElement?.clientWidth;
        if (visible > 0) block.style.maxWidth = `${hasCoarsePointer() ? Math.min(600, visible) : visible}px`;
    }
}

/**
 * Give a session row its "Promised vs. got" button, and the block under it while it is open.
 *
 * A session from before forecasts were saved gets neither: nothing true can be said about it.
 *
 * @param {HTMLTableRowElement} row - The session's row, already in the table body
 * @param {Object} options
 * @param {Object} options.session
 * @param {Object} options.detail - The viewer's `computeSessionProfit` result
 * @param {{actionTime: number, efficiency: number}|null} options.timing
 * @param {number} options.columns - The table's column count
 * @param {(hrid: string) => string} options.nameOf
 * @param {Object} options.state - From {@link createPromiseViewState}
 * @param {HTMLElement} [options.successCell] - Colored when the success count is unusual
 * @returns {void}
 */
export function attachPromise(row, options) {
    const { session, detail, state } = options;
    const split = sessionSplit(session, detail);
    if (!split) return;

    const side = successTone(split);
    if (side && options.successCell) {
        options.successCell.style.color = side === 'better' ? '#4ade80' : '#fbbf24';
        options.successCell.title = `${side === 'better' ? 'Better' : 'Worse'} than luck usually explains`;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mwi-alchemy-promise-toggle';
    button.style.cssText = `
        display: block; margin-top: 2px; padding: 4px 0; min-height: ${hasCoarsePointer() ? 36 : 28}px; background: none; border: none;
        color: #4a90e2; cursor: pointer; font-size: ${HISTORY_TYPE_SCALE.note}; text-align: left;
    `;
    let opened = null;
    const draw = () => {
        const open = state.open.has(session.id);
        button.textContent = `${open ? '▾' : '▸'} Promised vs. got`;
        button.setAttribute('aria-expanded', String(open));
        opened?.remove();
        opened = open ? createPromiseRow(options, split) : null;
        if (!opened) return;
        row.after(opened);
        // A block reopened by a redraw is drawn before its table is on the page
        fitPromiseBlocks(row.closest('table'));
        if (!row.closest('table')) queueMicrotask(() => fitPromiseBlocks(row.closest('table')));
    };
    button.addEventListener('click', () => {
        if (!state.open.delete(session.id)) state.open.add(session.id);
        draw();
    });
    row.cells[0].appendChild(button);
    draw();
}

/**
 * The line under a history's totals, over the sessions they sum.
 * @param {Array<Object>} sessions
 * @param {(session: Object) => Object} getDetail - The viewer's per-session profit detail
 * @returns {string|null} Null when no session has a forecast to add
 */
export function describeTotals(sessions, getDetail) {
    const total = sumSplits(sessions, (session) =>
        session.promise ? sessionSplit(session, getDetail(session)) : null
    );
    if (total.sessions === 0) return null;
    const luckNote = total.rateMoved > 0 ? ` (not all luck: success chance changed in ${total.rateMoved})` : '';
    const priceNotes = [];
    if (total.modeMoved > 0) priceNotes.push(`pricing mode changed in ${total.modeMoved}`);
    if (total.averaged > 0) priceNotes.push(`luck and prices only about right in ${total.averaged} joined from parts`);
    const parts = [
        `luck ${signed(total.luck)}${luckNote}`,
        `prices ${signed(total.prices)}${priceNotes.length > 0 ? ` (${priceNotes.join('; ')})` : ''}`,
    ];
    if (Math.abs(total.other) >= Math.max(1, Math.abs(total.promised) * 1e-4)) {
        parts.push(
            `other ${signed(total.other)}` +
                (total.unsplit > 0 ? `, with the whole gap of ${total.unsplit} where the catalyst was changed` : '')
        );
    }
    const left = [];
    if (total.before > 0) left.push(`${total.before} from before forecasts were saved`);
    if (total.withheld > 0) left.push(`${total.withheld} with a missing price or nothing to compare`);
    return (
        `Promised vs. got, ${total.sessions} session${total.sessions === 1 ? '' : 's'}: ` +
        `promised ${money(total.promised)}, got ${money(total.got)}${total.about > 0 ? TODAYS_PRICE_MARK : ''} ` +
        `(${parts.join('; ')}).` +
        (left.length > 0 ? ` Left out: ${left.join(', ')}.` : '') +
        (total.about > 0 ? ` ${TODAYS_PRICE_MARK} ${total.about} partly valued at today's prices.` : '')
    );
}

/**
 * Draw {@link describeTotals} under a totals section.
 * @param {HTMLElement|null} container - The totals section's host, already rendered
 * @param {Array<Object>} sessions
 * @param {(session: Object) => Object} getDetail
 * @returns {void}
 */
export function renderPromiseTotals(container, sessions, getDetail) {
    const text = container ? describeTotals(sessions, getDetail) : null;
    if (!text) return;
    const line = document.createElement('div');
    line.className = 'mwi-alchemy-promise-totals';
    // As the totals' footnotes: a long line wraps to the window instead of stretching it
    line.style.cssText = `color: #ddd; font-size: ${HISTORY_TYPE_SCALE.body}; margin-top: 8px; contain: inline-size;`;
    line.textContent = text;
    container.appendChild(line);
}

export default { attachPromise, renderPromiseTotals, createPromiseViewState, sessionSplit };
