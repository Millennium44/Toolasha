/**
 * Alchemy Best Items — the Lookup tab.
 *
 * Type an item, say how many you want, and see every alchemy source of it (GET IT) and every
 * alchemy action on it (USE IT), with each output's Keep / Sell / Ignore set for this lookup only.
 * The figures come from the market bundle's `alchemyLookup` (the "Instead of buying" sources,
 * setups and prices); this file draws them. The what-ifs never touch the saved keep list.
 *
 * Transmute routes are costed by the "Get it by transmuting" calculator (`abilities/book-transmute-section.js`, the
 * same one the item dictionary shows): its figures replace the transmute rows' own, so the table, the Best line and
 * the calculator drawn under the table never disagree on a route.
 *
 * Item names are the game's English names. A client running another language still matches the
 * English name, or an item hrid pasted in.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { RETRANSMUTE_SETTING } from '../../utils/retransmute-value.js';
import { formatKMB, timeReadable } from '../../utils/formatters.js';
import {
    BUYERS_TITLE,
    buyersText,
    linesBacking,
    linesShortfall,
    saleBuyers,
    savingTier,
} from '../../utils/alchemy-buyers.js';
import { cachedItemVolume, liquidityCapEnabled, prefetchLiquidity } from '../../utils/liquidity-cap.js';
import { GAME_COLORS, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import alchemyLookup from '../market/alchemy-lookup.js';
import { otherCatalysts } from '../../utils/alchemy-buys.js';
import { createTransmuteSection, loadOpenPref } from '../abilities/book-transmute-section.js';
import { coveredByTransmuteCalculator } from '../../utils/book-transmute.js';

/** How long typing settles before a lookup runs */
export const LOOKUP_DEBOUNCE_MS = 300;

/** A sale that would take longer than this many days of the market's volume is flagged */
const RESALE_DAYS_FLAG = 1;

const ACTION_LABELS = { decompose: 'Decompose', transmute: 'Transmute', coinify: 'Coinify' };
const MODE_LABELS = { keep: 'Keep', sell: 'Sell', ignore: 'Ignore', retransmute: 'Retransmute' };
const MODE_TITLES = {
    keep: 'Keep: worth what you would pay for it (buy side, no tax). This lookup only.',
    sell: "Sell: worth what selling it pays (sell side, after your character's tax). This lookup only.",
    ignore: 'Ignore: counted as worth nothing, and marked so. This lookup only.',
    retransmute:
        'Retransmute: worth what transmuting it again earns, its outputs sold or retransmuted whichever pays ' +
        "more, each extra attempt's time charged at this lookup's gold rate. Can be less than selling it. " +
        'A figure per hour counts that time as part of the hour. This lookup only.',
};
/** Why a retransmuting figure per hour is not the one per action times the actions an hour */
const RETRANSMUTE_FIGURES_TITLE =
    "Per action: the extra attempts' time is charged at this lookup's gold rate. " +
    'Per hour: no charge, that time is part of the hour instead.';

/**
 * What the two "Your choices" figures count, for one with a retransmuted output.
 * @param {{lines?: Array<{retransmuted?: boolean}>}|null} figure - A USE IT figure
 * @returns {string} Empty when nothing is retransmuted: the two figures then count the same
 */
function retransmuteFiguresTitle(figure) {
    return figure?.lines?.some((line) => line.retransmuted) ? RETRANSMUTE_FIGURES_TITLE : '';
}

/**
 * The hover of a USE IT figure per hour: what holds its supply back, and what a retransmuting one counts.
 * @param {{supply?: {detail: string}, lines?: Array<Object>}|null} figure - A USE IT figure
 * @returns {string} Empty when neither applies
 */
function hourlyTitle(figure) {
    const bought = figure?.buysCopies
        ? 'Your own copies count for a day of running; the rest are charged at your buy price.'
        : '';
    return [figure?.supply?.detail, figure?.catalystNote, bought, retransmuteFiguresTitle(figure)]
        .filter(Boolean)
        .join('\n');
}

/**
 * A number for the table, or a dash for no figure (never a 0 standing in for one).
 * @param {number|null|undefined} value
 * @returns {string}
 */
function money(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return formatKMB(value);
}

/**
 * A signed figure for a saving or a profit.
 * @param {number|null|undefined} value
 * @returns {string}
 */
function signed(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return `${value > 0 ? '+' : ''}${formatKMB(value)}`;
}

/**
 * The small gray note on a figure whose sales have no real buyers.
 * @param {{backed?: boolean, buyersPay?: number|null}} figure
 * @returns {HTMLElement}
 */
function buyersNote(figure) {
    const note = el(
        'span',
        `margin-left: 4px; font-size: 0.85em; cursor: help; color: ${GAME_COLORS.textDim};`,
        buyersText(figure)
    );
    note.setAttribute('data-mwi-buyers-note', 'true');
    note.title = BUYERS_TITLE;
    return note;
}

/**
 * Mark an output sold at a price nobody pays near: its figure stands, in gray, and says what buyers pay.
 * @param {HTMLElement} cell - The output's worth
 * @param {Object} line
 * @param {Object|null} buyers - From `saleBuyers`
 */
function markUnsold(cell, line, buyers) {
    if (line.value === null) return;
    const sale = linesBacking([{ ...line, units: 1 }], buyers);
    if (!buyersText(sale)) return;
    cell.style.color = GAME_COLORS.textDim;
    cell.appendChild(buyersNote(sale));
}

/**
 * The route to name as the best one: the first of the ranking, unless one without real buyers saves no less with
 * everything it sells sold straight to the best buy offers.
 * @param {Array<Object>} rows - GET IT rows in ranking order
 * @returns {Object|null}
 */
function bestRoute(rows) {
    const [first] = rows;
    if (!first || first.backed === false || !(first.netSaved > 0)) return first ?? null;
    // A route on an estimated input, with a cost left out or on a rarely sold source is never named over a surer one
    const guesses = (row) =>
        (row.sourceEstimated ? 4 : 0) + (row.spendIncomplete?.length ? 2 : 0) + (row.supply?.rare ? 1 : 0);
    const sure = (row) => row.backed === false && guesses(row) <= guesses(first);
    return rows.reduce(
        (best, row) =>
            sure(row) && row.savedToBuyers >= (best === first ? first.netSaved : best.savedToBuyers) ? row : best,
        first
    );
}

/**
 * The display name of an item.
 * @param {string} hrid
 * @returns {string}
 */
function itemName(hrid) {
    return dataManager.getItemDetails(hrid)?.name || hrid?.split('/').pop() || '?';
}

/**
 * A quantity with as many decimals as it needs: none for a whole one.
 * @param {number} qty
 * @returns {string}
 */
function qtyText(qty) {
    if (!Number.isFinite(qty)) return '—';
    if (qty >= 1000) return formatKMB(qty);
    if (qty >= 10 || Number.isInteger(qty)) return qty.toFixed(0);
    return qty.toFixed(qty >= 1 ? 1 : 2);
}

/**
 * Parse a whole amount; empty or invalid reads as null.
 * @param {string} text
 * @returns {number|null}
 */
export function parseAmount(text) {
    const value = String(text ?? '')
        .trim()
        .toLowerCase();
    if (!value) return null;
    const match = value.match(/^([\d.]+)\s*([kmb])?$/);
    if (!match) return null;
    const num = parseFloat(match[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[match[2]] || 1);
    return Number.isFinite(num) ? num : null;
}

/**
 * A plain element.
 * @param {string} tag
 * @param {string} [css]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, css = '', text = '') {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text) node.textContent = text;
    return node;
}

const CELL = 'padding: 3px 6px; text-align: right; white-space: nowrap;';
/** GET IT rows drawn at once; the rest follow this many a task, so a long list never blocks the page for long */
const GET_IT_FIRST_ROWS = 12;
const GET_IT_SLICE_ROWS = 12;
const CELL_LEFT = 'padding: 3px 6px; text-align: left;';

export class AlchemyLookupPanel {
    /**
     * @param {Object} hooks
     * @param {(hrid: string) => number} hooks.heldOf - Copies held, less claims
     * @param {(info: {itemHrid: string, actionType: string, runs: number}) => void} [hooks.setUp] - Open Alchemy on a
     *   source and fill its Repeat count (never presses Start)
     * @param {(items: Array<Object>, heading: string) => void} [hooks.buy] - Put a shopping list on the market
     * @param {() => boolean} [hooks.canBuy] - False for a character that cannot buy (Iron Cow)
     * @param {(owner: Object) => void} [hooks.startProgress] - The modal's "Checking market volume…" line
     * @param {(owner: Object, done: number, total: number) => void} [hooks.reportProgress]
     * @param {(owner: Object) => void} [hooks.endProgress]
     */
    constructor(hooks = {}) {
        this.hooks = hooks;
        this.root = null;
        this.itemHrid = null;
        /** One line for the folded dialog's header, set by the last draw */
        this.summaryText = '';
        this.want = 1;
        this.goldOverride = null;
        /** This lookup's own choices, by output hrid: 'keep', 'sell', 'ignore' or 'retransmute'. Never saved */
        this.modes = new Map();
        /** The All rows choice every row starts from: 'best', 'sell', 'retransmute' or 'keep'. Never saved */
        this.allRows = 'best';
        this.expanded = new Set();
        /** The worse-options fold under GET IT is open. Kept for the panel's session, not per item */
        this.worseOpen = false;
        this.result = null;
        this.token = 0;
        /** The run under way: `{token, itemHrid}`, or null */
        this.running = null;
        /** Prices moved during that run, so it is worked out once more when it has shown its result */
        this.dirty = false;
        this.timer = null;
        this.volumeOwner = null;
        this.unsubscribeSetting = null;
        /** The transmute calculator for the item looked up: `{hrid, section, want}`, or null */
        this.transmute = null;
        /** A redraw the calculator asked for (its own table changed a figure) */
        this.redrawTimer = null;
        /** Bumped by every GET IT draw, so a slice of an older draw stops */
        this.getItToken = 0;
        /** Set while the Lookup itself pushes the amount into the calculator, so it does not ask back */
        this.pushing = false;
    }

    /**
     * Build the tab into a container (once per modal).
     * @param {HTMLElement} container
     */
    mount(container) {
        this.root = el('div');
        this.root.setAttribute('data-mwi-lookup', 'true');
        this.root.style.cssText = `color: ${GAME_COLORS.text}; font-size: 0.8rem;`;

        const inputCss = `padding: 4px 8px; border-radius: 4px; border: 1px solid ${GAME_COLORS.inputBorder};
            background: ${GAME_COLORS.inputBackground}; color: #fff; font-size: 0.8rem; outline: none;`;
        const row = el('div', 'display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 8px;');

        const itemLabel = el('label', 'display: flex; align-items: center; gap: 4px;', 'Item:');
        const itemInput = el('input', `${inputCss} width: 200px;`);
        itemInput.type = 'text';
        itemInput.placeholder = 'Type an item name';
        itemInput.setAttribute('data-mwi-lookup-item', 'true');
        itemInput.setAttribute('list', 'mwi-lookup-suggestions');
        itemInput.setAttribute('autocomplete', 'off');
        const datalist = el('datalist');
        datalist.id = 'mwi-lookup-suggestions';
        datalist.setAttribute('data-mwi-lookup-suggestions', 'true');
        itemInput.addEventListener('input', () => this.onItemTyped(itemInput.value, false));
        itemInput.addEventListener('change', () => this.onItemTyped(itemInput.value, true));
        itemLabel.append(itemInput, datalist);

        const wantLabel = el('label', 'display: flex; align-items: center; gap: 4px;', 'Want:');
        const wantInput = el('input', `${inputCss} width: 60px;`);
        wantInput.type = 'text';
        wantInput.value = '1';
        wantInput.setAttribute('data-mwi-lookup-want', 'true');
        wantInput.addEventListener('input', () => {
            // Whole targets only: every route, the header and Buy count the same amount
            const typed = parseAmount(wantInput.value);
            this.want = typed === null ? null : Math.ceil(typed - 1e-9);
            this.schedule();
        });
        wantLabel.appendChild(wantInput);

        const goldLabel = el('label', 'display: flex; align-items: center; gap: 4px;', 'Gold rate/hr:');
        goldLabel.title =
            'Charges alchemy time at this rate. Empty uses your gold rate setting, the one the item ' +
            "tooltip's Instead of buying lines use. This lookup only.";
        const goldInput = el('input', `${inputCss} width: 80px;`);
        goldInput.type = 'text';
        goldInput.setAttribute('data-mwi-lookup-gold', 'true');
        this.goldInput = goldInput;
        goldInput.placeholder = formatKMB(alchemyLookup.defaultGoldRate()) || '0';
        goldInput.addEventListener('input', () => {
            this.goldOverride = parseAmount(goldInput.value);
            this.schedule();
        });
        goldLabel.appendChild(goldInput);

        row.append(itemLabel, wantLabel, goldLabel);
        this.root.appendChild(row);

        this.statusEl = el('div', `color: ${GAME_COLORS.textDim}; margin: 4px 0;`);
        this.statusEl.setAttribute('data-mwi-lookup-status', 'true');
        this.getItEl = el('div');
        this.getItEl.setAttribute('data-mwi-lookup-getit', 'true');
        // The transmute calculator sits under GET IT in a host of its own, so redraws of the table never move it (a
        // price being typed in its full table keeps its focus)
        this.transmuteHost = el('div', 'margin-top: 8px; display: none;');
        this.transmuteHost.setAttribute('data-mwi-lookup-transmute', 'true');
        this.useItEl = el('div', 'margin-top: 12px;');
        this.useItEl.setAttribute('data-mwi-lookup-useit', 'true');
        this.root.append(this.statusEl, this.getItEl, this.transmuteHost, this.useItEl);
        container.appendChild(this.root);
        this.itemInput = itemInput;
        this.datalist = datalist;
        // The Retransmute choice follows its setting while the tab is open
        this.arm();
        this.render();
    }

    /**
     * Open the tab on an item (from elsewhere in the modal).
     * @param {string} hrid
     */
    showItem(hrid) {
        if (!this.root || !hrid) return;
        this.itemInput.value = itemName(hrid);
        this.setItem(hrid);
    }

    /**
     * The item box changed. Suggestions follow the typing; a lookup runs once the text names an item.
     * @param {string} text
     * @param {boolean} committed - A pick from the list or an Enter, rather than a keystroke
     */
    onItemTyped(text, committed) {
        this.fillSuggestions(text);
        const hrid = alchemyLookup.resolveItem(text);
        if (hrid) {
            if (hrid !== this.itemHrid) this.setItem(hrid, !committed);
            return;
        }
        if (committed && String(text).trim()) {
            this.itemHrid = null;
            this.result = { status: 'unknown', text: String(text).trim() };
            this.token++;
            this.render();
        }
    }

    /**
     * Offer the names that match what was typed.
     * @param {string} text
     */
    fillSuggestions(text) {
        if (!this.datalist) return;
        this.datalist.replaceChildren();
        for (const { name } of alchemyLookup.searchItems(text)) {
            const option = document.createElement('option');
            option.value = name;
            this.datalist.appendChild(option);
        }
    }

    /**
     * Look up a new item: its what-ifs start again from the saved keep list.
     * @param {string} hrid
     * @param {boolean} [debounce=false]
     */
    setItem(hrid, debounce = false) {
        this.itemHrid = hrid;
        this.modes = new Map();
        this.allRows = 'best';
        this.expanded = new Set();
        if (debounce) this.schedule();
        else this.run();
    }

    /** Run the lookup once typing settles */
    schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.run();
        }, LOOKUP_DEBOUNCE_MS);
    }

    /**
     * One output's what-if mode: its own press if it has one, else where the All rows choice starts it. Best is the
     * default start: Keep only for an output explicitly marked to keep, Sell for one marked to sell, and `auto` (the
     * better of Sell and Retransmute, Sell where retransmuting is not offered) for the rest.
     * @param {string} hrid
     * @returns {string}
     */
    modeOf(hrid) {
        const own = this.modes.get(hrid);
        if (own) return own;
        const best = alchemyLookup.startModeOf(hrid);
        if (this.allRows === 'sell' || this.allRows === 'keep') return this.allRows;
        // Retransmute where a row offers it, else that row's own start
        if (this.allRows === 'retransmute') {
            return best === 'retransmute' ? best : `${alchemyLookup.RETRANSMUTE_ELSE}${best}`;
        }
        return best;
    }

    /**
     * Where the returned copy of the searched item starts in USE IT: its own press, else the All rows choice,
     * else null (Keep at its input price, as it always was). Retransmute falls back to Keep where it is not offered.
     * @param {string} hrid
     * @returns {string|null}
     */
    selfModeOf(hrid) {
        const own = this.modes.get(hrid);
        if (own) return own;
        if (this.allRows === 'sell' || this.allRows === 'keep') return this.allRows;
        if (this.allRows === 'retransmute') return `${alchemyLookup.RETRANSMUTE_ELSE}keep`;
        return null;
    }

    /**
     * Set every row's starting choice for this lookup and drop the rows' own presses.
     * @param {'best'|'sell'|'retransmute'|'keep'} choice
     * @returns {Promise<void>}
     */
    setAllRows(choice) {
        this.allRows = choice;
        this.modes.clear();
        return this.run();
    }

    /**
     * Put the whole lookup back to its defaults: row presses, the All rows choice and the gold-rate box.
     * @returns {Promise<void>}
     */
    resetAll() {
        this.allRows = 'best';
        this.modes.clear();
        this.goldOverride = null;
        if (this.goldInput) this.goldInput.value = '';
        return this.run();
    }

    /**
     * The mode a line was valued under: what the figure shows, which for an output still on `auto` is
     * the one it resolved to.
     * @param {Object} line - The merged output line
     * @returns {string}
     */
    shownMode(line = {}) {
        if (line.ignored) return 'ignore';
        if (line.retransmuted) return 'retransmute';
        if (line.kept) return 'keep';
        // Anything else was sold, a Retransmute this row cannot offer (or no gold rate) included
        return 'sell';
    }

    /**
     * Set one output's what-if and work the figures out again. Applies to that output wherever it
     * appears in this lookup.
     * @param {string} hrid
     * @param {string} mode
     * @returns {Promise<void>}
     */
    setMode(hrid, mode) {
        this.modes.set(hrid, mode);
        return this.run();
    }

    /**
     * Work the lookup out and draw it. A newer lookup, or the tab closing, drops this one.
     * @returns {Promise<void>}
     */
    async run() {
        clearTimeout(this.timer);
        this.timer = null;
        const token = ++this.token;
        // A computation of its own now: price updates that arrive while it runs wait for it (`refresh`)
        this.dirty = false;
        this.running = null;
        if (!this.root) return;
        if (!this.itemHrid) {
            this.render();
            return;
        }
        const itemHrid = this.itemHrid;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        this.running = { token, itemHrid };
        /**
         * Whether this run is no longer the one to show: a newer run, the tab closing, or another character.
         * A character switch under a run asks for a fresh run for the new one and shows nothing of this one.
         * @returns {boolean}
         */
        const stale = () => {
            if (token !== this.token || !this.root) return true;
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) {
                this.running = null;
                this.schedule();
                return true;
            }
            return false;
        };
        try {
            await this._runBody(token, stale);
        } finally {
            // However it ended (shown, dropped, threw), it no longer holds the "run under way" place
            if (this.running?.token === token) this.running = null;
        }
    }

    /**
     * The awaiting part of {@link AlchemyLookupPanel#run}.
     * @param {number} token - This run's
     * @param {() => boolean} stale - Whether it is no longer the one to show
     * @returns {Promise<void>}
     * @private
     */
    async _runBody(token, stale) {
        this.statusEl.textContent = 'Working it out…';
        // Tables drawn for another item stay on screen (the height holds) but press nothing until the new one lands
        if (this.result?.itemHrid !== this.itemHrid) {
            // The hosts, not their buttons: the calculator's buttons are kept and drawn again for the same item
            this.getItEl.inert = true;
            this.useItEl.inert = true;
        }
        let result = null;
        try {
            // The calculator's fold state, so it can cost the transmute routes the moment the lookup lands
            await loadOpenPref('box');
            if (stale()) return;
            result = await alchemyLookup.lookup(this.itemHrid, {
                want: this.want ?? 0,
                goldPerHour: this.goldOverride,
                modeOf: (hrid) => this.modeOf(hrid),
                selfModeOf: (hrid) => this.selfModeOf(hrid),
                heldOf: (hrid) => this.hooks.heldOf?.(hrid) ?? 0,
                isCurrent: () => token === this.token && Boolean(this.root),
            });
        } catch (error) {
            console.error('[AlchemyLookup] Lookup failed:', error);
            result = { status: 'failed' };
        }
        if (stale()) return;
        if (!result) {
            // Cancelled from below (the shared caches were cleared mid-run): try again once things settle
            this.schedule();
            return;
        }
        this.result = result;
        // A new item builds a new calculator in a task of its own, then the calculator works its sources out a
        // catalyst a task (`prepare`), and only then is the page drawn, on those figures: no one task does it all
        if (this.transmute?.hrid !== (result?.itemHrid ?? null)) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (stale()) return;
            this.ensureTransmute(result?.itemHrid ?? null);
            // Building it is a task's work on its own
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (stale()) return;
        }
        await this.transmute?.section.prepare?.();
        if (stale()) return;
        // Every run pushes the amount again: the gold rate or the prices may have moved even when the amount has not
        if (this.transmute) this.transmute.want = undefined;
        this.running = null;
        this.render();
        this.checkResale(token);
        // Prices moved while this ran: it has shown its result, now work it out once more on the new prices
        if (this.dirty) {
            this.dirty = false;
            this.schedule();
        }
    }

    /**
     * Prices, the pricing sides or the keep list changed: work the open lookup out again once the
     * burst settles (order-book patches arrive in runs).
     * @param {{restart?: boolean}} [options] - `restart`: an input of the figures changed (not just a price), so a
     *   run under way is for the wrong thing and is dropped
     */
    refresh(options = {}) {
        if (!this.root || !this.itemHrid) return;
        if (!options.restart) {
            // A run for this item is under way: let it finish and show its result, then work it out once more.
            // Restarting it on every update would keep "Working it out…" on screen while prices keep coming.
            if (this.running && this.running.itemHrid === this.itemHrid) {
                this.dirty = true;
                return;
            }
            // One already queued reads the newest prices when it starts; a new queueing would only push it later
            if (this.timer) return;
        }
        this.schedule();
    }

    /**
     * Listen for the Retransmute setting while the tab is on screen (idempotent).
     */
    arm() {
        if (this.unsubscribeSetting) return;
        this.unsubscribeSetting = config.onSettingChange(RETRANSMUTE_SETTING, () => this.refresh({ restart: true }));
    }

    /**
     * Stop everything: timers, a lookup in flight, the setting listener and the volume line.
     */
    dispose() {
        this.dropTransmute();
        clearTimeout(this.redrawTimer);
        this.redrawTimer = null;
        this.unsubscribeSetting?.();
        this.unsubscribeSetting = null;
        clearTimeout(this.timer);
        this.timer = null;
        this.token++;
        this.running = null;
        this.dirty = false;
        if (this.volumeOwner) this.hooks.endProgress?.(this.volumeOwner);
        this.volumeOwner = null;
    }

    /**
     * Forget the tab's DOM (the modal is going).
     */
    unmount() {
        this.dispose();
        this.unsubscribeSetting?.();
        this.unsubscribeSetting = null;
        this.root?.remove();
        this.root = null;
    }

    /**
     * The transmute calculator for an item some other item transmutes into; any other item has none.
     * @param {string|null} hrid
     * @returns {void}
     */
    ensureTransmute(hrid) {
        if (this.transmute?.hrid === hrid && hrid) return;
        this.dropTransmute();
        if (!hrid || !this.transmuteHost) return;
        if (!coveredByTransmuteCalculator(hrid, dataManager.getInitClientData()?.itemDetailMap)) return;
        const section = createTransmuteSection({
            targetHrid: hrid,
            mode: 'box',
            // Time is charged at the Lookup's own gold rate, as its other routes are
            goldRate: () => this.goldOverride,
            // The Lookup's own rules, as its other routes follow them: each output's start (the keep
            // list, the Keep / Sell / Ignore / All rows choice), Keep worth the buy price, the Retransmute setting (and
            // a gold rate, which a retransmute figure needs), and the Iron Cow wording
            startMode: (itemHrid) => this.modeOf(itemHrid),
            retransmuteAllowed: () => this.result?.retransmuteEnabled !== false && this.result?.goldPerHour > 0,
            keptAtBuyPrice: true,
            valued: () => this.hooks.canBuy?.() === false,
            heldOf: (itemHrid) => this.hooks.heldOf?.(itemHrid) ?? 0,
            onChange: () => {
                if (!this.pushing) this.scheduleRedraw();
            },
        });
        if (!section) return;
        this.transmuteHost.appendChild(section.element);
        this.transmute = { hrid, section, want: null };
    }

    /**
     * Take the transmute calculator out.
     * @returns {void}
     */
    dropTransmute() {
        if (!this.transmute) return;
        this.transmute.section.dispose();
        this.transmute.section.element.remove();
        this.transmute = null;
        if (this.transmuteHost) this.transmuteHost.style.display = 'none';
    }

    /**
     * The calculator's own table changed a figure: redraw the routes once its burst settles.
     * @returns {void}
     */
    scheduleRedraw() {
        clearTimeout(this.redrawTimer);
        this.redrawTimer = setTimeout(() => {
            this.redrawTimer = null;
            this.render();
        }, 150);
    }

    /**
     * GET IT with every transmute row costed by the calculator: its saving, cost, runs, time, side outputs and
     * catalyst. A transmute source the calculator cannot cost is left out; the rows are ranked again by the saving.
     * @param {Object} getIt
     * @returns {Object}
     */
    reconciled(getIt) {
        const transmute = this.transmute;
        if (!transmute || transmute.hrid !== this.result?.itemHrid) return getIt;
        if (transmute.want !== getIt.want) {
            this.pushing = true;
            try {
                // Its figures need no drawing: the calculator draws in a task of its own, after this page
                transmute.section.update(getIt.want > 0 ? getIt.want : null, { defer: true });
            } finally {
                this.pushing = false;
            }
            transmute.want = getIt.want;
        }
        const figures = transmute.section.figures();
        // Not drawn yet: no transmute route is shown on figures the calculator under it does not share
        if (!figures) {
            const rows = (getIt.rows || []).filter((row) => row.actionType !== 'transmute');
            return { ...getIt, rows, calculatorDropped: rows.length < (getIt.rows || []).length };
        }
        const rows = [];
        // No real buy price for the item: no saving, as for every other route
        const priced = getIt.targetAsk !== null && getIt.targetAsk !== undefined;
        const buyers = saleBuyers();
        /**
         * One transmute route on the calculator's figures (held copies are already in them).
         * @param {Object} row - The lookup's own row for the source, or a bare one
         * @param {Object} fig - From `figures()`
         * @returns {Object}
         */
        const fromCalculator = (row, fig) => ({
            ...row,
            ...linesBacking(
                [
                    { itemHrid: this.result.itemHrid, role: 'target', units: 1, value: getIt.buyCost },
                    ...(fig.outputs ?? []),
                ],
                buyers,
                fig.count
            ),
            savedToBuyers:
                priced && fig.saving !== null && buyers
                    ? fig.saving - (linesShortfall(fig.outputs, buyers) ?? Infinity)
                    : null,
            netSaved: priced ? fig.saving : null,
            savingPerUnit: priced ? fig.savingPerUnit : null,
            effectiveCost: fig.costPerUnit,
            runs: fig.runs,
            // The calculator's saving is for the amount wanted, so no spare ones are counted in it
            made: undefined,
            // Repeat on the source takes its own actions only; other outputs transmuted again follow after it
            sourceRuns: fig.sourceRuns ?? fig.runs,
            retransmutes: fig.retransmutes ?? [],
            // Catalyst or tea spend with no figure: the cost is short, the saving at most what it shows
            spendIncomplete: fig.incomplete ?? [],
            // The source's price is only an estimate: nobody sells it there, so no Buy and never Best over a quote
            sourceEstimated: Boolean(fig.estimated),
            // The calculator's time; unknown when an item in its chain has no action speed
            seconds: fig.seconds,
            extrasValue: fig.sideValue ?? 0,
            // A spare with no price leaves the saving a floor
            partlyUnpriced: Boolean(fig.partial),
            held: fig.held,
            heldUsed: fig.heldUsed,
            heldDiscount: fig.heldDiscount,
            // What Buy fills: the calculator's "Need about" count, not runs times the action's items
            needCount: fig.count,
            fromCalculator: true,
            result: { ...row.result, winningCatalystHrid: fig.catalystHrid },
        });
        for (const row of getIt.rows || []) {
            if (row.actionType !== 'transmute') {
                rows.push(row);
                continue;
            }
            const fig = figures.get(row.sourceHrid);
            if (fig) rows.push(fromCalculator(row, fig));
        }
        // The source the calculator shows is always a route in the list, even where the lookup's own sums had no
        // row for it (no costed setup): the block under the list never names a route the list leaves out
        const shown = [...figures].find(([, fig]) => fig.chosen);
        if (shown && !rows.some((row) => row.actionType === 'transmute' && row.sourceHrid === shown[0])) {
            rows.push(
                fromCalculator({ sourceHrid: shown[0], actionType: 'transmute', result: {}, lines: [] }, shown[1])
            );
        }
        const rank = (row) => (row.netSaved === null || row.netSaved === undefined ? -Infinity : row.netSaved);
        // A route whose figure leaves a cost out never ranks above one costed in full
        const short = (row) => (row.spendIncomplete?.length ? 1 : 0);
        // ...and one costed on an estimated price (no seller) never ranks above one on a real quote
        const guessed = (row) => (row.sourceEstimated ? 1 : 0);
        // A saving nobody would pay for comes after those with real buyers, a loss after both
        const tier = (row) => savingTier(row, priced);
        // Within each, a rarely sold source comes after the others, as on the tooltip
        const rare = (row) => Number(Boolean(row.supply?.rare));
        rows.sort(
            (a, b) =>
                guessed(a) - guessed(b) ||
                short(a) - short(b) ||
                tier(a) - tier(b) ||
                rare(a) - rare(b) ||
                rank(b) - rank(a) ||
                0
        );
        // The calculator shows the top transmute route, so the two name the same input
        const best = bestRoute(rows);
        const led = best?.actionType === 'transmute' ? best : rows.find((row) => row.actionType === 'transmute');
        transmute.section.lead?.(led?.sourceHrid ?? null);
        return { ...getIt, rows, calculatorDropped: rows.length < (getIt.rows || []).length };
    }

    /**
     * Measure how fast each sold extra trades and redraw with the resale flags.
     * @param {number} token
     * @returns {Promise<void>}
     */
    async checkResale(token) {
        const rows = this.visibleRows();
        const items = [];
        for (const row of rows) {
            for (const line of row.lines) {
                if (
                    line.role === 'output' &&
                    !line.kept &&
                    !line.ignored &&
                    !line.retransmuted &&
                    line.value !== null
                ) {
                    items.push({ itemHrid: line.itemHrid, enhancementLevel: 0 });
                }
            }
        }
        // What the hourly limit reads, so a volume measured here reaches the figures the lookup worked out
        const unmeasured = this.supplyItems().filter((item) => cachedItemVolume(item.itemHrid, 0)?.known !== true);
        const flagged = items.every((item) => cachedItemVolume(item.itemHrid, item.enhancementLevel) !== null);
        // Every volume already measured: this draw already flagged them, so no second draw of the page
        if (flagged && !unmeasured.length) return;
        items.push(...unmeasured);
        const owner = {};
        this.volumeOwner = owner;
        this.hooks.startProgress?.(owner);
        try {
            await prefetchLiquidity(items, (done, total) => this.hooks.reportProgress?.(owner, done, total));
        } catch (error) {
            console.error('[AlchemyLookup] Checking market volume failed:', error);
        } finally {
            this.hooks.endProgress?.(owner);
            if (this.volumeOwner === owner) this.volumeOwner = null;
        }
        if (token !== this.token || !this.root) return;
        // A limit can now be read: worked out again. Nothing newly measured never asks twice
        if (unmeasured.some((item) => cachedItemVolume(item.itemHrid, 0)?.known === true)) this.schedule();
        else if (!flagged) this.render();
    }

    /**
     * The GET IT rows on screen.
     * @returns {Array<Object>}
     */
    visibleRows() {
        return this.shownRows?.result === this.result ? this.shownRows.rows : this.result?.getIt?.rows || [];
    }

    /**
     * The items the hourly limit of the drawn figures reads a traded volume for.
     * @returns {Array<{itemHrid: string, enhancementLevel: number}>}
     */
    supplyItems() {
        if (!liquidityCapEnabled() || !this.result?.useIt) return [];
        const hrids = new Set(this.visibleRows().map((row) => row.sourceHrid));
        for (const action of this.result.useIt.actions || []) {
            for (const figure of [action.market, action.choices]) {
                if (!figure) continue;
                hrids.add(this.result.itemHrid);
                for (const line of figure.lines) if (line.role === 'output') hrids.add(line.itemHrid);
                // What retransmuted outputs end up selling
                for (const hrid of figure.soldItems ?? []) hrids.add(hrid);
                hrids.add(figure.result?.catalystCost?.itemHrid);
                for (const catalyst of otherCatalysts(action.actionType, null)) hrids.add(catalyst);
                for (const tea of figure.result?.consumableCosts ?? []) hrids.add(tea?.itemHrid);
            }
        }
        return [...hrids]
            .filter((hrid) => hrid && hrid !== '/items/coin' && dataManager.getItemDetails(hrid)?.isTradable !== false)
            .map((itemHrid) => ({ itemHrid, enhancementLevel: 0 }));
    }

    /**
     * How a sold extra's quantity compares with the market's daily volume.
     * @param {Object} line
     * @returns {{text: string, flagged: boolean}|null} Null when not sold
     */
    resaleNote(line) {
        // A retransmuted output is not sold, so there is no sale to compare with the market's volume
        if (line.role !== 'output' || line.kept || line.ignored || line.retransmuted || line.value === null)
            return null;
        const volume = cachedItemVolume(line.itemHrid, 0);
        if (!volume || volume.known !== true) return { text: 'volume unknown', flagged: false };
        if (!(volume.unitsPerDay > 0)) return { text: 'no recent trades', flagged: true };
        const days = line.qty / volume.unitsPerDay;
        const flagged = days > RESALE_DAYS_FLAG;
        return {
            text: days < 0.1 ? '<0.1 day of volume' : `≈${days.toFixed(1)} days of volume`,
            flagged,
        };
    }

    /**
     * Draw the whole tab from the last result. Each part draws on its own, so one failure never
     * blanks the rest.
     */
    render() {
        if (!this.root) return;
        // A redraw of the same item keeps the list's height until its last slice of rows is in, so the dialog never
        // scrolls back up under the player; a new item starts from nothing
        const sameItem = this.getItDrawnFor === this.itemHrid && Boolean(this.itemHrid);
        this.getItKeptHeight = sameItem ? this.getItEl.offsetHeight : 0;
        this.getItEl.style.minHeight = '';
        this.getItDrawnFor = this.itemHrid;
        this.getItEl.replaceChildren();
        this.useItEl.replaceChildren();
        this.getItEl.inert = false;
        this.useItEl.inert = false;
        const result = this.result;
        const status = this.statusEl;
        status.textContent = '';
        this.summaryText = '';
        this.transmuteHost.style.display = 'none';
        if (!this.itemHrid && result?.status !== 'unknown') {
            status.textContent =
                'Type an item to see every alchemy route to it and what it turns into. English item names.';
            return;
        }
        if (!result) {
            status.textContent = 'Working it out…';
            return;
        }
        if (result.status === 'notLoaded') {
            status.textContent = 'Game data is not loaded yet: open a character first.';
            return;
        }
        if (result.status === 'unknown') {
            status.textContent = `No item is called "${result.text ?? ''}". Pick a name from the list.`;
            return;
        }
        if (result.status === 'failed') {
            status.textContent = 'The lookup failed; see the console.';
            return;
        }
        if (result.itemHrid !== this.itemHrid) return;
        // The calculator is rebuilt here too, so a tab that was left (which takes it out) and shown again on the same
        // item never draws the transmute rows without it
        if (result.status === 'ok' && !this.transmute) {
            this.ensureTransmute(result.itemHrid);
            if (this.transmute) this.transmute.want = undefined;
        }
        if (this.transmute?.hrid === result.itemHrid && result.getIt?.want > 0) this.transmuteHost.style.display = '';
        this.section(this.getItEl, 'GET IT', () => this.drawGetIt(result));
        this.section(this.useItEl, 'USE IT', () => this.drawUseIt(result));
    }

    /**
     * Draw one part, or say it could not be drawn.
     * @param {HTMLElement} host
     * @param {string} label
     * @param {() => void} draw
     */
    section(host, label, draw) {
        try {
            draw();
        } catch (error) {
            console.error(`[AlchemyLookup] ${label} could not be drawn:`, error);
            host.replaceChildren(el('div', `color: ${GAME_COLORS.bad};`, `${label} could not be drawn.`));
        }
    }

    /**
     * The Set up and Buy buttons of one GET IT row. Neither presses anything in the game that spends: Set up
     * navigates and fills the Repeat count, Buy opens the market buy for the shortfall.
     * @param {Object} row - A GET IT row
     * @param {string} target - The item looked up
     * @returns {HTMLElement}
     */
    rowButtons(row, target) {
        const group = el('span', 'display: inline-flex; gap: 4px;');
        const make = (label, title, attr, onPress) => {
            const button = el('button', '', label);
            button.type = 'button';
            button.title = title;
            button.setAttribute(attr, 'true');
            styleGameButton(button, 'quiet', true);
            button.style.padding = '1px 6px';
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                onPress();
            });
            group.appendChild(button);
            return button;
        };
        // The source's own actions: copies of other outputs transmuted again are not run on it
        const runs = Math.ceil((row.sourceRuns ?? row.runs) - 1e-9);
        const source = itemName(row.sourceHrid);
        // Whole runs are what Set up fills in, so whole runs are what the stock has to cover
        // the gross recipe requirement: Repeat cannot start without every copy in hand, returns come later
        const wholeNeed = row.fromCalculator
            ? row.needCount
            : Math.ceil(runs * (row.inputBulk ?? row.inputPerRun ?? row.inputUnits / row.runs) - 1e-9);
        const shortfall = Math.max(0, wholeNeed - Math.floor(row.held ?? 0));
        // An estimated price has no seller behind it: there is nothing to buy at it
        const canBuy = Boolean(this.hooks.buy) && this.hooks.canBuy?.() !== false && !row.sourceEstimated;
        const buy = () =>
            this.hooks.buy(
                [{ itemHrid: row.sourceHrid, name: source, count: shortfall }],
                `Alchemy: ${itemName(target)}`
            );
        const ownsNone = !(row.held > 0);
        if (this.hooks.setUp && ownsNone) {
            // Alchemy can only open on a stack in the bag: with none held there is nothing to select
            if (canBuy && shortfall > 0) {
                make(
                    `Buy ${qtyText(shortfall)}, then set up`,
                    `You hold none of ${source}. Opens the market buy for ${qtyText(shortfall)}. Nothing is set up ` +
                        'afterwards: once the stock arrives, press Set up.',
                    'data-mwi-lookup-buy',
                    buy
                );
            } else {
                const button = make(
                    'Set up',
                    `You hold none of ${source}; get some first` +
                        (row.sourceEstimated ? ' (estimated price, no seller)' : ''),
                    'data-mwi-lookup-setup',
                    () => {}
                );
                button.disabled = true;
            }
            return group;
        }
        if (this.hooks.setUp) {
            const catalyst = row.result?.winningCatalystHrid;
            make(
                'Set up',
                `Opens Alchemy on ${source} (${ACTION_LABELS[row.actionType] || row.actionType} ` +
                    `tab) and fills Repeat with ${qtyText(runs)}. It does not press Start. ` +
                    this.retransmuteNote(row) +
                    (catalyst
                        ? `This row assumes ${itemName(catalyst)}: put it in the catalyst slot yourself.`
                        : 'This row assumes no catalyst.'),
                'data-mwi-lookup-setup',
                () => this.hooks.setUp({ itemHrid: row.sourceHrid, actionType: row.actionType, runs })
            );
        }
        if (canBuy && shortfall > 0) {
            make(
                `Buy ${qtyText(shortfall)}`,
                `You hold ${qtyText(row.held)} of the ${qtyText(wholeNeed)} ${source} ` +
                    'these runs use. Opens the market buy for the rest.',
                'data-mwi-lookup-buy',
                buy
            );
        }
        return group;
    }

    /**
     * The other outputs a transmute route transmutes again after the source, for the Set up hover and the runs cell.
     * @param {Object} row
     * @returns {string} Empty when there are none
     */
    retransmuteNote(row) {
        const list = (row.retransmutes ?? []).filter((entry) => entry.attempts >= 0.5);
        if (!list.length) return '';
        const parts = list.map((entry) => `~${qtyText(Math.round(entry.attempts))} of ${itemName(entry.itemHrid)}`);
        return `Retransmutes follow, set up separately: ${parts.join(', ')}. `;
    }

    /**
     * A route's runs as the table and the line above it state them: the source's own, which is what Set up fills in,
     * with a note where other outputs are transmuted again after them.
     * @param {Object} row
     * @returns {string}
     */
    runsText(row) {
        const runs = qtyText(Math.ceil((row.sourceRuns ?? row.runs) - 1e-9));
        return `${runs} runs${this.retransmuteNote(row) ? ' + retransmutes' : ''}`;
    }

    /**
     * The one-line answer above GET IT, from the figure the ranking uses (`netSaved`).
     * @param {Object} getIt
     * @returns {string|null} Null when no real buy price or no costed source gives anything to say
     */
    verdictText(getIt) {
        // A character that cannot buy (Iron Cow) compares against the market value, same figures
        const valued = this.hooks.canBuy?.() === false;
        if (getIt.targetAsk === null || !getIt.rows?.length || getIt.buyCost === null) return null;
        const best = bestRoute(getIt.rows);
        const price = money(getIt.buyCost);
        if (best.netSaved === null || !(best.netSaved > 0)) {
            // An unpriced side output only ever adds to a saving, so "nothing beats buying" is not known yet
            if (getIt.rows.some((row) => row.partlyUnpriced)) {
                return `${valued ? 'Market value' : 'Buying'} looks best on priced outputs; some side outputs are unpriced`;
            }
            return valued ? `Best: no route beats its market value of ${price}` : `Best: buy it at ${price}`;
        }
        const gain = `${best.sourceEstimated ? '~' : best.partlyUnpriced ? '≥' : ''}${money(best.netSaved)}`;
        return (
            `${best.sourceEstimated ? 'Estimated only (no seller of the input)' : 'Best'}: ` +
            `${ACTION_LABELS[best.actionType] || best.actionType} ${itemName(best.sourceHrid)} → ` +
            (valued
                ? `worth ${gain} more than its market value of ${price} `
                : `saves ${gain} vs buying at ${price} `) +
            `(${this.runsText(best)} · ${Number.isFinite(best.seconds) ? timeReadable(best.seconds) : 'time unknown'})` +
            (buyersText(best) ? `, at the asking price: ${buyersText(best)}` : '') +
            (best.supply ? ` — ${best.supply.label}` : '')
        );
    }

    /**
     * The GET IT part: every source of the item for the amount wanted.
     * @param {Object} result
     */
    drawGetIt(result) {
        const host = this.getItEl;
        const getIt = this.reconciled(result.getIt);
        const target = result.itemHrid;
        // What the folded header says: the best route's saving, or the plain buy price
        {
            const name = itemName(target);
            const rows = getIt.rows || [];
            // A saving on an estimated input price is no offer anyone makes: the header names real quotes only
            // By the table's own figure for the amount wanted: a per-unit saving can be a loss once runs are whole
            const priced = rows.filter((row) => Number.isFinite(row.netSaved) && !row.sourceEstimated);
            // A route whose catalyst or tea spend has no figure is a ceiling that the table ranks below every full
            // one: it names the best only when nothing else does
            const complete = priced.filter((row) => !row.spendIncomplete?.length);
            const pool = complete.length ? complete : priced;
            const covered = pool.filter((row) => row.netSaved > 0 && row.backed !== false);
            const richest = (covered.length ? covered : pool).reduce(
                (top, row) => (top && top.netSaved >= row.netSaved ? top : row),
                null
            );
            const top = richest && bestRoute([richest, ...pool.filter((row) => row !== richest)]);
            // No route that saves anything is no best saving: buying is
            const best = top && top.netSaved > 0 ? top : null;
            // A saving worked out with some input unpriced is a floor, as in the table
            if (getIt.targetAsk === null) this.summaryText = `${name} \u2014 no buy price`;
            else if (!(getIt.want > 0)) this.summaryText = `${name} \u2014 enter how many you want`;
            else if (best) {
                const bound = best.partlyUnpriced ? '\u2265' : best.spendIncomplete?.length ? '\u2264' : '';
                this.summaryText = `${name} \u2014 best saves ${bound}${signed(best.netSaved)} for ${qtyText(getIt.want)}`;
                if (buyersText(best)) this.summaryText += ` (${buyersText(best)})`;
            } else {
                const partly = rows.some((row) => row.partlyUnpriced);
                this.summaryText = `${name} \u2014 buy it at ${money(getIt.targetAsk)}${partly ? ' (some routes partly unpriced)' : ''}`;
            }
        }
        const held = this.hooks.heldOf?.(target) ?? 0;
        const head = el('div', 'font-weight: 600; margin-bottom: 4px;');
        if (!(getIt.want > 0)) {
            head.textContent = 'GET IT — enter how many you want (1 or more) to cost the routes.';
            host.appendChild(head);
            return;
        }
        head.textContent =
            getIt.targetAsk === null
                ? `GET IT — ${qtyText(getIt.want)} ${itemName(target)}: no real buy price, so no saving can be shown`
                : this.hooks.canBuy?.() === false
                  ? `GET IT — ${qtyText(getIt.want)} valued at the market price: ${money(getIt.targetAsk)} ea = ` +
                    `${money(getIt.buyCost)}`
                  : `GET IT — buying ${qtyText(getIt.want)} at your Buy price: ${money(getIt.targetAsk)} ea = ` +
                    `${money(getIt.buyCost)}`;
        const info = el('span', `cursor: help; margin-left: 6px; color: ${GAME_COLORS.textDim};`, 'ⓘ');
        info.setAttribute('data-mwi-lookup-getit-info', 'true');
        info.title =
            `You hold ${qtyText(held)}. ${this.hooks.canBuy?.() === false ? 'Market value' : 'Buying cost'} is the best listing × amount; deeper listings may cost more. ` +
            'Every output marked Keep, Sell, Retransmute or Ignore below counts that way here only, never in your ' +
            'saved list. An output starts on Keep only if you marked it to keep; otherwise on whichever of Sell ' +
            'and Retransmute is worth more (Sell where retransmuting is not offered). USE IT starts those on Sell ' +
            'when selling them all earns more an hour. Transmute rows are costed by the ' +
            'transmute calculator under this table, which starts each output on the same choice.' +
            (result.retransmuteEnabled === false
                ? ' Retransmute is turned off in settings (Alchemy panel: Retransmute figure for Transmute).'
                : result.goldPerHour > 0
                  ? ''
                  : ' Retransmute needs a gold rate.');
        head.appendChild(info);
        const verdict = this.verdictText(getIt);
        if (verdict) {
            const named = bestRoute(getIt.rows);
            const asked = named?.netSaved > 0 && Boolean(buyersText(named));
            const line = el(
                'div',
                `font-weight: 600; margin-bottom: 4px; color: ${asked ? GAME_COLORS.textDim : GAME_COLORS.good};`,
                verdict
            );
            if (asked) line.title = BUYERS_TITLE;
            line.setAttribute('data-mwi-lookup-verdict', 'true');
            const shortfall = Math.ceil(getIt.want - held - 1e-9);
            if (
                (verdict.startsWith('Best: buy it') ||
                    verdict.startsWith('Buying looks best') ||
                    verdict.startsWith('Market value looks best')) &&
                this.hooks.buy &&
                this.hooks.canBuy?.() !== false &&
                shortfall > 0
            ) {
                const buy = el('button', 'margin-left: 8px;', `Buy ${qtyText(shortfall)}`);
                buy.type = 'button';
                buy.title = `You hold ${qtyText(held)}. Opens the market buy for the rest.`;
                buy.setAttribute('data-mwi-lookup-buy-target', 'true');
                styleGameButton(buy, 'quiet', true);
                buy.style.padding = '1px 6px';
                buy.addEventListener('click', () =>
                    this.hooks.buy(
                        [{ itemHrid: target, name: itemName(target), count: shortfall }],
                        `Alchemy: ${itemName(target)}`
                    )
                );
                line.appendChild(buy);
            }
            host.appendChild(line);
        }
        host.appendChild(head);

        if (getIt.rows.length === 0) {
            const empty = el('div', `color: ${GAME_COLORS.textDim};`);
            if (result.sourceCount === 0) empty.textContent = 'No alchemy action yields this item.';
            else if (getIt.calculatorDropped) {
                empty.textContent = 'No route here can be costed; the transmute calculator below says why.';
            } else if (getIt.unpricedSources > 0) {
                empty.textContent =
                    `${getIt.unpricedSources} source(s) have no real price (only an estimate, or no listing), ` +
                    'so none can be costed.';
            } else empty.textContent = 'No source could be costed (no buyable catalyst/tea setup).';
            empty.setAttribute('data-mwi-lookup-getit-empty', 'true');
            host.appendChild(empty);
            return;
        }
        if (getIt.truncated) {
            host.appendChild(
                el(
                    'div',
                    `color: ${GAME_COLORS.textDim}; font-size: 0.72rem;`,
                    `Bonus-drop sources: only the cheapest few of ${result.bonusSourceCount} were costed.`
                )
            );
        }
        if (getIt.unpricedSources > 0) {
            host.appendChild(
                el(
                    'div',
                    `color: ${GAME_COLORS.textDim}; font-size: 0.72rem;`,
                    `${getIt.unpricedSources} more source(s) left out: no real price.`
                )
            );
        }

        const table = el('table', 'width: 100%; border-collapse: collapse; font-size: 0.78rem;');
        const thead = el('tr', `color: ${GAME_COLORS.textDim};`);
        for (const label of [
            '#',
            'Source',
            'Action',
            'Cost/ea',
            this.hooks.canBuy?.() === false ? 'Saves vs market value' : 'Saves vs buying',
            'Runs · time',
            'Side outputs',
            '',
        ]) {
            const th = el('th', label === 'Source' || label === 'Action' ? CELL_LEFT : CELL, label);
            if (label === 'Cost/ea') th.title = 'Per unit, the source at its buy price, time at the gold rate';
            if (label.startsWith('Saves vs')) {
                th.title =
                    `For the amount wanted, against ${this.hooks.canBuy?.() === false ? 'its market value' : 'buying it'}; copies of the source you hold are charged at ` +
                    "their sell price after tax (transmute rows: the calculator's figure). The list is ranked by this figure, " +
                    'savings whose side outputs have no real buyers last, in gray.';
            }
            if (label === 'Side outputs') {
                th.title =
                    'What the other drops of the runs are worth, already counted in the cost. Hover a figure ' +
                    'for the part that would take over a day of market volume to sell.';
            }
            thead.appendChild(th);
        }
        table.appendChild(thead);
        // A saving that is only a lower bound (an unpriced side output) is never called worse
        const worse = (row) => row.netSaved !== null && row.netSaved < 0 && !row.partlyUnpriced;
        const draw = (row, index, dim, before = null) => {
            const key = `${row.actionType}|${row.sourceHrid}`;
            const tr = el('tr', 'cursor: pointer; border-top: 1px solid rgba(255,255,255,0.06);');
            if (dim) tr.style.opacity = '0.55';
            tr.setAttribute('data-mwi-lookup-source', key);
            tr.title = row.fromCalculator
                ? 'Costed by the transmute calculator below: show this input there, with its drop choices and full table'
                : 'Show every output, the spend, and the Keep / Sell / Retransmute / Ignore choices';
            // An unpriced side output leaves the cost a ceiling and the saving a floor; a spend with no figure the other
            // way round. Both at once is no bound either way
            const short = row.spendIncomplete?.length > 0;
            const bound = row.partlyUnpriced && !short ? '≤' : short && !row.partlyUnpriced ? '≥' : '';
            const netBound = row.partlyUnpriced && !short ? '≥' : short && !row.partlyUnpriced ? '≤' : '';
            // An estimated input price (no seller) marks both figures as approximate
            const approx = row.sourceEstimated ? '~' : '';
            const resale = row.lines.map((line) => this.resaleNote(line)).filter((note) => note?.flagged);
            const sourceCell = el('td', CELL_LEFT, itemName(row.sourceHrid));
            if (row.held > 0) {
                const badge = el(
                    'span',
                    `margin-left: 6px; padding: 0 5px; border-radius: 8px; font-size: 0.68rem; ` +
                        `color: ${GAME_COLORS.textDim}; border: 1px solid ${GAME_COLORS.textDim};`,
                    `own ${qtyText(row.held)}`
                );
                badge.setAttribute('data-mwi-lookup-own', 'true');
                sourceCell.appendChild(badge);
            }
            if (row.supply) {
                const mark = el('span', `margin-left: 6px; font-size: 0.68rem; color: #ffb74d;`, row.supply.label);
                mark.setAttribute('data-mwi-lookup-supply', 'true');
                mark.title = row.supply.detail;
                sourceCell.appendChild(mark);
            }
            const cells = [
                [
                    row.fromCalculator ? `↓ ${index + 1}` : `${this.expanded.has(key) ? '▾' : '▸'} ${index + 1}`,
                    CELL_LEFT,
                ],
                null,
                [ACTION_LABELS[row.actionType] || row.actionType, CELL_LEFT],
                [`${approx}${bound}${money(row.effectiveCost)}`, CELL],
                [row.netSaved === null ? '—' : `${approx}${netBound}${signed(row.netSaved)}`, CELL],
                [
                    `${this.runsText(row)} · ${Number.isFinite(row.seconds) ? timeReadable(row.seconds) : 'time unknown'}`,
                    CELL,
                ],
                [`${row.partlyUnpriced ? '≥' : ''}${signed(row.extrasValue)}${resale.length ? ' ⚠' : ''}`, CELL],
                [''],
            ];
            for (const cell of cells) {
                tr.appendChild(cell ? el('td', cell[1] ?? CELL, cell[0]) : sourceCell);
            }
            tr.lastChild.appendChild(this.rowButtons(row, target));
            const net = tr.children[4];
            if (row.netSaved !== null) net.style.color = row.netSaved > 0 ? GAME_COLORS.good : GAME_COLORS.bad;
            net.title =
                row.savingPerUnit === null
                    ? 'No real buy price to compare with'
                    : `Per unit: ${signed(row.savingPerUnit)}. ` +
                      (row.heldDiscount > 0
                          ? `Copies you hold are charged at their sell price: ${signed(row.heldDiscount)} more. `
                          : '') +
                      `For ${qtyText(getIt.want)}: ${signed(row.netSaved)}.` +
                      (row.made > getIt.want + 1e-9
                          ? ` Whole runs make ${qtyText(Math.ceil(row.made - 1e-9))}, and the spare ones count at their sell price.`
                          : '') +
                      (short
                          ? ` Catalyst/tea not counted (spend of ${row.spendIncomplete.map(itemName).join(', ')} has no price): the saving is at most this.`
                          : '') +
                      (row.sourceEstimated ? ` Estimated price, no seller of ${itemName(row.sourceHrid)}.` : '');
            if (resale.length) tr.children[6].title = 'Some extras would take over a day of market volume to sell';
            if (buyersText(row)) {
                if (row.netSaved > 0) net.style.color = GAME_COLORS.textDim;
                tr.children[6].appendChild(buyersNote(row));
            }
            // The runs are the source's own; the time also counts the other outputs transmuted again after it
            if (row.retransmutes?.length) tr.children[5].title = this.retransmuteNote(row).trim();
            tr.addEventListener('click', () => {
                if (row.fromCalculator) {
                    this.transmute?.section.choose(row.sourceHrid);
                    this.transmuteHost.scrollIntoView?.({ block: 'nearest' });
                    return;
                }
                if (this.expanded.has(key)) this.expanded.delete(key);
                else this.expanded.add(key);
                this.render();
            });
            table.insertBefore(tr, before);
            if (this.expanded.has(key) && !row.fromCalculator) {
                const detail = el('tr');
                const td = el('td', 'padding: 4px 6px 8px 24px;');
                td.colSpan = 8;
                td.appendChild(this.outputsTable(row, { forWant: true }));
                detail.appendChild(td);
                table.insertBefore(detail, before);
            }
        };
        // The rows the player can see: hidden worse options are looked up once their toggle is opened
        this.shownRows = { result, rows: this.worseOpen ? getIt.rows : getIt.rows.filter((row) => !worse(row)) };
        const losers = [];
        const later = [];
        getIt.rows.forEach((row, index) => {
            if (worse(row)) losers.push([row, index]);
            else if (index < GET_IT_FIRST_ROWS) draw(row, index, false);
            else later.push([row, index]);
        });
        // A long list paints its first rows now and the rest a slice at a time, so no one task builds them all
        const token = ++this.getItToken;
        const anchor = document.createComment('later rows');
        table.appendChild(anchor);
        const worseShown = this.worseOpen;
        if (this.getItKeptHeight > 0) host.style.minHeight = `${this.getItKeptHeight}px`;
        // Every row is in: the height kept from the last draw is let go
        const settle = () => {
            if (!later.length && !(worseShown && losers.length)) host.style.minHeight = '';
        };
        const fill = () => {
            if (token !== this.getItToken || !table.isConnected) return;
            for (const [row, index] of later.splice(0, GET_IT_SLICE_ROWS)) draw(row, index, false, anchor);
            if (later.length) setTimeout(fill, 0);
            settle();
        };
        if (later.length) setTimeout(fill, 0);
        if (losers.length > 0) {
            const toggle = el(
                'tr',
                `cursor: pointer; color: ${GAME_COLORS.textDim}; border-top: 1px solid rgba(255,255,255,0.06);`
            );
            toggle.setAttribute('data-mwi-lookup-worse-toggle', 'true');
            const td = el(
                'td',
                CELL_LEFT,
                `${this.worseOpen ? '▾' : '▸'} ${losers.length} worse option${losers.length === 1 ? '' : 's'}`
            );
            td.colSpan = 8;
            toggle.appendChild(td);
            toggle.title =
                this.hooks.canBuy?.() === false
                    ? 'Sources that are worth less than its market value'
                    : 'Sources that cost more than buying it';
            toggle.addEventListener('click', () => {
                this.worseOpen = !this.worseOpen;
                this.render();
                if (this.worseOpen) this.checkResale(this.token);
            });
            table.appendChild(toggle);
            if (this.worseOpen) {
                const toggleAnchor = toggle.nextSibling;
                const fillWorse = () => {
                    if (token !== this.getItToken || !table.isConnected) return;
                    for (const [row, index] of losers.splice(0, GET_IT_SLICE_ROWS))
                        draw(row, index, true, toggleAnchor);
                    if (losers.length) setTimeout(fillWorse, 0);
                    settle();
                };
                // The first slice now, as for the better rows
                for (const [row, index] of losers.splice(0, GET_IT_FIRST_ROWS)) draw(row, index, true, toggleAnchor);
                if (losers.length) setTimeout(fillWorse, 0);
            }
        }
        host.appendChild(table);
        settle();
    }

    /**
     * The outputs of one route or action, with their toggles, and the spend.
     * @param {Object} row - A GET IT row or a USE IT figure
     * @param {Object} options
     * @param {boolean} options.forWant - Quantities for the amount wanted (else per action)
     * @param {{goldPerHour: number, below: boolean}|null} [options.summary] - USE IT: end with the one-line result
     * @param {boolean} [options.selfChoices] - The returned copy of the item itself has the four choices (USE IT)
     * @returns {HTMLElement}
     */
    outputsTable(row, { forWant, selfChoices = false, summary = null }) {
        const wrap = el('div');
        wrap.setAttribute('data-mwi-lookup-outputs', 'true');
        const setup = [];
        if (row.result?.winningCatalystHrid) setup.push(itemName(row.result.winningCatalystHrid));
        for (const cost of row.result?.consumableCosts ?? []) if (cost?.itemHrid) setup.push(itemName(cost.itemHrid));
        const successRate = row.successRate ?? row.result?.successRate;
        wrap.appendChild(
            el(
                'div',
                `color: ${GAME_COLORS.textDim}; font-size: 0.72rem; margin-bottom: 2px;`,
                `Setup: ${setup.length ? setup.join(', ') : 'no catalyst or tea'} · success ` +
                    `${Number.isFinite(successRate) ? (successRate * 100).toFixed(1) : '—'}%` +
                    (forWant ? ` · ${qtyText(row.runs)} runs` : ' · per action')
            )
        );
        const table = el('table', 'border-collapse: collapse; font-size: 0.75rem;');
        const buyers = saleBuyers();
        for (const line of row.lines) {
            const tr = el('tr');
            tr.setAttribute('data-mwi-lookup-line', line.itemHrid);
            tr.appendChild(el('td', CELL_LEFT, itemName(line.itemHrid) + (line.bonus ? ' (bonus)' : '')));
            tr.appendChild(el('td', CELL, qtyText(line.qty)));
            const how = el('td', CELL_LEFT);
            const worth = el('td', CELL);
            if (line.role === 'target') {
                how.textContent = 'target';
            } else if (line.role === 'self' && selfChoices) {
                // The searched item, returned by its own action: Keep (its input price) until pressed
                how.appendChild(this.modeButtons(line.itemHrid, line));
                worth.textContent = this.outputWorthText(line, 'returned, at its input price');
                markUnsold(worth, line, buyers);
            } else if (line.role === 'self') {
                how.textContent = 'returned, at its input price';
                worth.textContent = signed(line.value);
            } else if (line.role === 'coin') {
                how.textContent = 'coins';
                worth.textContent = signed(line.value);
            } else {
                how.appendChild(this.modeButtons(line.itemHrid, line));
                worth.textContent = this.outputWorthText(line);
                markUnsold(worth, line, buyers);
                const note = forWant ? this.resaleNote(line) : null;
                if (note) {
                    const flag = el(
                        'td',
                        `${CELL_LEFT} color: ${note.flagged ? GAME_COLORS.bad : GAME_COLORS.textDim};`
                    );
                    flag.textContent = note.text;
                    flag.setAttribute('data-mwi-lookup-resale', note.flagged ? 'flagged' : 'ok');
                    tr.append(how, worth, flag);
                    table.appendChild(tr);
                    continue;
                }
            }
            tr.append(how, worth);
            table.appendChild(tr);
        }
        const spend = row.spend;
        if (spend) {
            const tr = el('tr', `color: ${GAME_COLORS.textDim};`);
            const held = row.heldDiscount > 0 ? ` (−${money(row.heldDiscount)} for ${qtyText(row.heldUsed)} held)` : '';
            const td = el(
                'td',
                CELL_LEFT,
                `Spend: input ${money(spend.input)}${held} · coins ${money(spend.coins)} · catalyst ` +
                    `${money(spend.catalyst)} · tea ${money(spend.tea)}`
            );
            td.colSpan = 4;
            tr.appendChild(td);
            table.appendChild(tr);
        }
        wrap.appendChild(table);
        if (summary) {
            const bound = row.partlyUnpriced ? '≥' : '';
            const rate =
                summary.goldPerHour > 0
                    ? ` (${summary.below ? 'below' : 'above'} your ${money(summary.goldPerHour)}/hr gold rate)`
                    : '';
            const perHour = row.supply?.rare
                ? row.supply.label
                : `${bound}${signed(row.netPerHour)} /hr${row.supply ? ` (${row.supply.label})` : ''}${rate}`;
            const asked = Boolean(buyersText(row));
            const line = el(
                'div',
                `margin-top: 4px; font-weight: 600; color: ${asked ? GAME_COLORS.textDim : summary.below ? GAME_COLORS.bad : GAME_COLORS.good};`,
                `With your choices: ${bound}${signed(row.netPerAction)} /action · ${perHour}`
            );
            if (asked) line.appendChild(buyersNote(row));
            line.setAttribute('data-mwi-lookup-choices-line', 'true');
            line.title = hourlyTitle(row);
            wrap.appendChild(line);
        }
        return wrap;
    }

    /**
     * What one output line is worth, in words, under the choice it was valued by.
     * @param {Object} line - The merged output line
     * @param {string} [keptLabel] - What a kept line says instead of "buy"
     * @returns {string}
     */
    outputWorthText(line, keptLabel = 'buy') {
        if (line.ignored) return 'ignored (0)';
        if (line.value === null) return 'no price';
        if (line.retransmuted) {
            // A partial retransmute figure leaves some book of the chain out: a lower bound
            return (
                `↻ ${line.partial ? '≥' : ''}${money(line.unit)} retransmute → ` +
                `${line.partial ? '≥' : ''}${signed(line.value)}${line.partial ? ' (part priced)' : ''}`
            );
        }
        const side = line.kept ? keptLabel : 'sell, after tax';
        return `${money(line.unit)} ${side} → ${signed(line.value)}${line.partial ? ' (part priced)' : ''}`;
    }

    /**
     * The Keep / Sell / Retransmute / Ignore buttons of one output. The pressed one is how the figure on
     * this line was worked out (an output on `auto` shows the one it resolved to). Retransmute is offered
     * only where the line says it can be (a book with a transmute table, a gold rate, a priceable chain).
     * @param {string} hrid
     * @param {Object} [line] - The merged output line
     * @returns {HTMLElement}
     */
    modeButtons(hrid, line = {}) {
        const group = el('span', 'display: inline-flex; gap: 2px;');
        const current = this.shownMode(line);
        for (const mode of alchemyLookup.MODES) {
            if (mode === 'retransmute' && !line.retransmutable) continue;
            const button = el('button', '', MODE_LABELS[mode]);
            button.type = 'button';
            button.title = MODE_TITLES[mode];
            button.setAttribute('data-mwi-lookup-mode', mode);
            button.setAttribute('aria-pressed', String(mode === current));
            styleGameButton(button, 'quiet', true);
            button.style.padding = '1px 6px';
            setButtonVariant(button, mode === current ? 'primary' : 'quiet');
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                // The pressed button of an output still on `auto` pins that choice; one already pinned is left alone
                if (this.shownMode(line) !== mode || this.modes.get(hrid) !== mode) this.setMode(hrid, mode);
            });
            group.appendChild(button);
        }
        return group;
    }

    /**
     * The All rows line: one press sets every row's starting choice (GET IT's outputs too) and drops the rows' own
     * presses; Reset puts the whole lookup back to its defaults.
     * @param {Object} result
     * @returns {HTMLElement}
     */
    allRowsBar(result) {
        const bar = el('div', 'display: flex; gap: 4px; align-items: center; margin-bottom: 4px; flex-wrap: wrap;');
        bar.setAttribute('data-mwi-lookup-allrows', 'true');
        bar.appendChild(el('span', `color: ${GAME_COLORS.textDim}; margin-right: 2px;`, 'All rows:'));
        const canRetransmute = result.retransmuteEnabled !== false && result.goldPerHour > 0;
        const choices = [
            [
                'best',
                'Best',
                'Best: each output starts as it would on opening: Keep only if you marked it to keep, else the better of Sell and Retransmute.',
            ],
            ['sell', 'Sell', 'Sell: every output is worth its sale after tax. This lookup only.'],
            [
                'retransmute',
                'Retransmute',
                'Retransmute: every output that offers it is worth transmuting again; the rest start as in Best. This lookup only.',
            ],
            ['keep', 'Keep', 'Keep: every output is worth its buy price. This lookup only.'],
        ];
        for (const [choice, label, title] of choices) {
            if (choice === 'retransmute' && !canRetransmute) continue;
            const button = el('button', '', label);
            button.type = 'button';
            button.title = title;
            button.setAttribute('data-mwi-lookup-allrows-choice', choice);
            button.setAttribute('aria-pressed', String(this.allRows === choice));
            styleGameButton(button, 'quiet', true);
            button.style.padding = '1px 6px';
            setButtonVariant(button, this.allRows === choice ? 'primary' : 'quiet');
            button.addEventListener('click', () => {
                this.setAllRows(choice);
            });
            bar.appendChild(button);
        }
        const reset = el('button', 'margin-left: 8px;', 'Reset');
        reset.type = 'button';
        reset.title = 'Back to the defaults: row choices cleared, All rows on Best, gold rate from your setting.';
        reset.setAttribute('data-mwi-lookup-reset', 'true');
        styleGameButton(reset, 'quiet', true);
        reset.style.padding = '1px 6px';
        reset.addEventListener('click', () => {
            this.resetAll();
        });
        bar.appendChild(reset);
        return bar;
    }

    /**
     * The USE IT part: each alchemy action on the item.
     * @param {Object} result
     */
    drawUseIt(result) {
        const host = this.useItEl;
        const useIt = result.useIt;
        host.appendChild(
            el('div', 'font-weight: 600; margin-bottom: 4px;', `USE IT — what ${itemName(result.itemHrid)} turns into`)
        );
        if (useIt.actions.length === 0) {
            host.appendChild(el('div', `color: ${GAME_COLORS.textDim};`, 'This item has no alchemy action.'));
            return;
        }
        const basis =
            useIt.ownBasis === 'held'
                ? `Your choices: a copy you hold at its sell price after tax (${money(useIt.itemSell)}).`
                : useIt.ownBasis === 'bought'
                  ? `Your choices: ${this.hooks.canBuy?.() === false ? 'valued at the market price' : 'bought at'} ${money(useIt.itemAsk)}.`
                  : 'No real price for the item: nothing can be worked out.';
        host.appendChild(el('div', `color: ${GAME_COLORS.textDim}; font-size: 0.72rem; margin-bottom: 4px;`, basis));
        host.appendChild(this.allRowsBar(result));
        const table = el('table', 'width: 100%; border-collapse: collapse; font-size: 0.78rem;');
        const head = el('tr', `color: ${GAME_COLORS.textDim};`);
        for (const label of ['Action', 'Buy & sell /action', '/hr', 'Your choices /action', '/hr']) {
            head.appendChild(el('th', label === 'Action' ? CELL_LEFT : CELL, label));
        }
        table.appendChild(head);
        for (const action of useIt.actions) {
            const key = `use|${action.actionType}`;
            const tr = el('tr', 'cursor: pointer; border-top: 1px solid rgba(255,255,255,0.06);');
            tr.setAttribute('data-mwi-lookup-use', action.actionType);
            const fig = (figure, field) =>
                figure ? `${figure.partlyUnpriced ? '≥' : ''}${signed(figure[field])}` : '—';
            // The hourly cell: cut to what can be had, or only the word that it is rarely sold
            const hourly = (figure) => {
                if (!figure?.supply) return fig(figure, 'netPerHour');
                if (figure.supply.rare) return figure.supply.label;
                return `${fig(figure, 'netPerHour')} (${figure.supply.label})`;
            };
            const cells = [
                `${this.expanded.has(key) ? '▾' : '▸'} ${ACTION_LABELS[action.actionType] || action.actionType}`,
                fig(action.market, 'netPerAction'),
                hourly(action.market),
                fig(action.choices, 'netPerAction'),
                hourly(action.choices) + (action.belowGoldRate ? ' (below your gold rate)' : ''),
            ];
            const titles = [
                '',
                '',
                hourlyTitle(action.market),
                retransmuteFiguresTitle(action.choices),
                hourlyTitle(action.choices),
            ];
            cells.forEach((text, i) => {
                const td = el('td', i === 0 ? CELL_LEFT : CELL, text);
                td.title = titles[i];
                // The note goes on the hourly figure; both figures of a pair turn gray
                const figure = i === 0 ? null : i < 3 ? action.market : action.choices;
                if (buyersText(figure)) {
                    td.style.color = GAME_COLORS.textDim;
                    if (i % 2 === 0) td.appendChild(buyersNote(figure));
                }
                tr.appendChild(td);
            });
            tr.addEventListener('click', () => {
                if (this.expanded.has(key)) this.expanded.delete(key);
                else this.expanded.add(key);
                this.render();
            });
            table.appendChild(tr);
            if (this.expanded.has(key) && action.choices) {
                const detail = el('tr');
                const td = el('td', 'padding: 4px 6px 8px 24px;');
                td.colSpan = 5;
                td.appendChild(
                    this.outputsTable(action.choices, {
                        forWant: false,
                        selfChoices: true,
                        summary: { goldPerHour: result.goldPerHour, below: action.belowGoldRate },
                    })
                );
                detail.appendChild(td);
                table.appendChild(detail);
            }
        }
        host.appendChild(table);
    }
}
