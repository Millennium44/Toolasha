/**
 * Item Finder
 *
 * A panel, opened from Ctrl+K, that answers "how do I get N of this item": pick an item and a
 * quantity, and every one-step route the game data allows is listed with what it costs per item, in
 * total for what is still needed, and how long it takes. The routes and their pricing are in
 * `item-finder-routes.js`; this is the panel.
 *
 * Routes are built when an item is picked (or on Recompute) and kept; changing the quantity, a filter
 * or the sort only re-reads them. Combat zones are listed, never simulated: "Simulate in Seek" opens
 * the Combat Sim's Seek tab on the item and the player presses Seek there.
 *
 * Nothing here buys, opens, starts or queues anything.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { createPanel } from '../../utils/simple-panel.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { itemLabel } from '../../utils/overlay-format.js';
import { navigateToAction } from '../../utils/item-navigation.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { combatSimUI } from '../../utils/bundle-bridge.js';
import { getPriceAgeString } from '../../utils/market-data.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { formatKMB, timeReadable } from '../../utils/formatters.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import {
    KIND_LABELS,
    ROUTE_KINDS,
    createFinderQuote,
    evaluateRow,
    findItemRoutes,
    formatYield,
    ownedCount,
    sortRows,
} from './item-finder-routes.js';

/** The setting that turns the finder on */
export const ITEM_FINDER_SETTING = 'market_itemFinder';

const COMMAND_NAME = 'Item Finder';
const PANEL_ID = 'item-finder';
const MAX_SUGGESTIONS = 12;
/** A burst of price updates (a market refresh, a dropdown change) rebuilds once */
const PRICE_REBUILD_DELAY_MS = 1000;
/**
 * Messages that can move gear or drinks: an equip is an item moving slot, a drink swap is a consumables message,
 * a talisman edit is its own, and the running action's loadout rides on the queue. Each also fires for things that
 * change no rate (every action completion moves the inventory), so the buff state version decides.
 */
const LOADOUT_EVENTS = ['items_updated', 'consumables_updated', 'talismans_updated', 'actions_updated'];
/**
 * Settings that change a priced row: the Buy/Sell dropdowns, patient ticks and key pricing. The craft ones are read by profit-calculator.js (the upgrade input is bought or
 * crafted, and "direct recipe only" flattens it); the Iron Cow valuation is read for every price through
 * market-data.js. `profitCalc_excludeSellTax` is left out on purpose: the finder asks for the taxed figure.
 */
const PRICE_SETTING_KEYS = [
    'profitCalc_pricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    'profitCalc_keyPricingMode',
    'profitCalc_ironCowValuation',
    'profitCalc_craftUpgradeItems',
    'itemTooltip_detailedProfitFlat',
    // Which side a dungeon token is valued on, for a shop line paid in tokens
    'expectedValue_respectPricingMode',
];

const INK = '#e8ecf5';
const MUTED = 'rgba(232, 236, 245, 0.55)';
const WARN = '#fbbf24';
const BAD = '#f87171';

/**
 * A small control button in the panel's idiom.
 * @param {string} label
 * @param {Function} onClick
 * @param {boolean} [active=false]
 * @returns {HTMLButtonElement}
 */
function controlButton(label, onClick, active = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    styleGameButton(button, active ? 'primary' : 'quiet', true);
    button.addEventListener('click', onClick);
    return button;
}

/**
 * A text element.
 * @param {string} tag
 * @param {string} text
 * @param {Object} [style]
 * @returns {HTMLElement}
 */
function el(tag, text = '', style = {}) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    Object.assign(node.style, style);
    return node;
}

/**
 * Seconds as the panel shows them: "now" for an instant route, a dash for an unknown one.
 * @param {number|null} seconds
 * @returns {string}
 */
export function timeText(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
    if (seconds < 1) return 'now';
    return timeReadable(seconds, { maxUnits: 2 });
}

class ItemFinder {
    constructor() {
        this.initialized = false;
        this.panel = null;
        this.query = '';
        this.itemHrid = null;
        this.quantity = 1;
        this.sort = 'cost';
        this.hidden = new Set();
        this.result = null;
        this.computing = false;
        this.error = null;
        this.characterId = null;
        /** Bumped whenever a build is abandoned (a new item, Recompute, a character switch, disable) */
        this.generation = 0;
        this.itemNames = null;
        this.resultsEl = null;
        this.suggestionsEl = null;
    }

    /** Feature-registry entry point */
    initialize() {
        if (this.initialized) return;
        if (!config.getSetting(ITEM_FINDER_SETTING)) return;
        this.initialized = true;
        registerCommand({
            name: COMMAND_NAME,
            hint: 'Every way to get an item: buy, shop, craft, gather, alchemy, chests, combat',
            run: () => (this.panel?.isOpen?.() ? this.panel.hide() : this.open()),
        });
        this.panel = createPanel({
            id: PANEL_ID,
            title: COMMAND_NAME,
            size: { width: 460, height: 560 },
            // Redraws happen on input; the timed one only keeps the price age and owned count fresh
            refreshMs: 60_000,
            draw: (body) => this.draw(body),
        });
        this.onCharacterSwitched = () => this.reset();
        dataManager.on('character_switched', this.onCharacterSwitched);
        // Routes are priced once per pick; a price or pricing-mode change makes them stale. An open panel
        // rebuilds (once per burst); a closed one rebuilds when it is next drawn
        this.onPricesChanged = () => this.pricesChanged();
        this.priceUnsubscribers = PRICE_SETTING_KEYS.map((key) => config.onSettingChange?.(key, this.onPricesChanged));
        // A custom price edit reaches here too: it calls marketAPI.scheduleNotify (custom-price-overrides.js)
        marketAPI.on?.(this.onPricesChanged);
        // Rates follow the gear and drinks: a swap makes the routes stale the same way a price change does
        this.onLoadoutEvent = () => this.loadoutChanged();
        for (const event of LOADOUT_EVENTS) dataManager.on(event, this.onLoadoutEvent);
    }

    /** Feature-registry teardown: the command, the panel and anything in flight */
    disable() {
        try {
            unregisterCommand(COMMAND_NAME);
            if (this.onCharacterSwitched) dataManager.off('character_switched', this.onCharacterSwitched);
            this.onCharacterSwitched = null;
            if (this.onLoadoutEvent) for (const event of LOADOUT_EVENTS) dataManager.off(event, this.onLoadoutEvent);
            this.onLoadoutEvent = null;
            for (const unsubscribe of this.priceUnsubscribers || []) unsubscribe?.();
            this.priceUnsubscribers = null;
            if (this.onPricesChanged) marketAPI.off?.(this.onPricesChanged);
            this.onPricesChanged = null;
            clearTimeout(this.rebuildTimer);
            this.rebuildTimer = null;
            this.stale = false;
            this.generation++;
            this.panel?.destroy();
        } catch (error) {
            console.error('[ItemFinder] Disable failed part-way:', error);
        } finally {
            this.panel = null;
            this.resultsEl = null;
            this.suggestionsEl = null;
            this.itemNames = null;
            this.result = null;
            this.pricedAt = null;
            this.pricesFrom = null;
            this.builtVersion = null;
            this.itemHrid = null;
            this.query = '';
            this.quantity = 1;
            this.sort = 'cost';
            this.hidden = new Set();
            this.computing = false;
            this.error = null;
            this.initialized = false;
        }
    }

    /** Forget the routes (another character's bench and stock are not this one's) */
    reset() {
        this.generation++;
        this.result = null;
        this.computing = false;
        this.error = null;
        this.itemNames = null;
        if (this.itemHrid) this.build();
        else this.panel?.render();
    }

    /** Prices moved: rebuild now if the panel is open, otherwise when it is next drawn */
    pricesChanged() {
        if (!this.itemHrid) return;
        this.stale = true;
        if (!this.panel?.isOpen?.()) return;
        clearTimeout(this.rebuildTimer);
        this.rebuildTimer = setTimeout(() => {
            this.rebuildTimer = null;
            if (this.stale && this.panel?.isOpen?.()) this.build();
        }, PRICE_REBUILD_DELAY_MS);
    }

    /**
     * Gear or drinks may have moved: only a change in the buff state version (equipment, drink slots, talismans,
     * the running loadout) makes the routes stale, and it goes through the price path's debounce.
     */
    loadoutChanged() {
        if (!this.itemHrid || this.builtVersion === null || this.builtVersion === undefined) return;
        if ((dataManager.getBuffStateVersion?.() ?? null) === this.builtVersion) return;
        this.pricesChanged();
    }

    /** Show the panel */
    open() {
        this.panel?.show();
    }

    /**
     * Open the finder on an item.
     * @param {string} itemHrid
     */
    openOn(itemHrid) {
        this.open();
        this.pick(itemHrid);
    }

    /**
     * Every item the game has, by name, for the search box.
     * @returns {Array<{itemHrid: string, name: string}>}
     */
    names() {
        if (!this.itemNames) {
            const map = dataManager.getInitClientData?.()?.itemDetailMap || {};
            this.itemNames = Object.entries(map)
                .filter(([hrid]) => hrid !== '/items/coin')
                .map(([itemHrid, details]) => ({ itemHrid, name: details?.name || itemHrid }))
                .sort((a, b) => a.name.localeCompare(b.name));
        }
        return this.itemNames;
    }

    /**
     * Pick an item and build its routes.
     * @param {string} itemHrid
     */
    pick(itemHrid) {
        if (!itemHrid) return;
        this.itemHrid = itemHrid;
        this.query = dataManager.getItemDetails?.(itemHrid)?.name || itemHrid;
        this.build();
    }

    /** Build the routes for the picked item; an older build still running is abandoned */
    async build() {
        const generation = ++this.generation;
        const itemHrid = this.itemHrid;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.builtVersion = dataManager.getBuffStateVersion?.() ?? null;
        this.computing = true;
        this.stale = false;
        // The market data these routes are priced from; newer data may land before they are rebuilt
        const pricesFrom = marketAPI.lastFetchTimestamp || null;
        this.error = null;
        this.result = null;
        this.panel?.render();
        const stale = () =>
            generation !== this.generation ||
            itemHrid !== this.itemHrid ||
            (dataManager.getCurrentCharacterId?.() ?? null) !== this.characterId;
        try {
            const result = await findItemRoutes(itemHrid, { cancelled: stale });
            if (stale() || !result) return;
            this.result = result;
            this.pricedAt = Date.now();
            this.pricesFrom = pricesFrom;
        } catch (error) {
            if (stale()) return;
            console.error('[ItemFinder] Building routes failed:', error);
            this.error = error;
        } finally {
            if (generation === this.generation) {
                this.computing = false;
                this.panel?.render();
            }
        }
    }

    /**
     * Draw the panel body.
     * @param {HTMLElement} body
     */
    draw(body) {
        Object.assign(body.style, { color: INK, fontSize: '12px' });
        if (!dataManager.getInitClientData?.()?.itemDetailMap) {
            body.appendChild(el('div', 'Game data is not loaded yet.', { color: MUTED }));
            return;
        }
        // A swap while the panel was closed (no event since, or one that came before the close) still counts
        if (
            this.itemHrid &&
            !this.computing &&
            this.builtVersion !== null &&
            this.builtVersion !== undefined &&
            (dataManager.getBuffStateVersion?.() ?? null) !== this.builtVersion
        ) {
            this.stale = true;
        }
        if (this.stale && this.itemHrid && !this.computing) {
            this.build();
            return;
        }
        body.appendChild(this.drawSearch());
        this.suggestionsEl = el('div');
        body.appendChild(this.suggestionsEl);
        this.drawSuggestions();
        this.resultsEl = el('div');
        body.appendChild(this.resultsEl);
        this.drawResults();
    }

    /** The search box, quantity, sort and filters */
    drawSearch() {
        const wrap = el('div', '', { display: 'flex', flexDirection: 'column', gap: '6px' });
        const inputStyle = {
            padding: '3px 6px',
            borderRadius: '4px',
            border: '1px solid rgba(255,255,255,0.25)',
            background: GAME_COLORS.background,
            color: INK,
            fontSize: '12px',
        };

        const top = el('div', '', { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' });
        const search = document.createElement('input');
        search.type = 'text';
        search.placeholder = 'Search item…';
        search.value = this.query;
        search.dataset.panelControl = 'item-finder-search';
        Object.assign(search.style, inputStyle, { flex: '1 1 160px', minWidth: '0' });
        search.addEventListener('input', () => {
            this.query = search.value;
            this.drawSuggestions();
        });
        search.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            const first = this.matches()[0];
            if (first) this.pick(first.itemHrid);
        });
        top.appendChild(search);

        top.appendChild(el('span', 'Qty', { color: MUTED }));
        const qty = document.createElement('input');
        qty.type = 'number';
        qty.min = '1';
        qty.value = String(this.quantity);
        qty.dataset.panelControl = 'item-finder-qty';
        Object.assign(qty.style, inputStyle, { width: '70px' });
        qty.addEventListener('input', () => {
            const value = Math.floor(Number(qty.value));
            if (!(value >= 1)) return;
            this.quantity = value;
            this.drawResults();
        });
        top.appendChild(qty);
        wrap.appendChild(top);

        const second = el('div', '', { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' });
        second.appendChild(el('span', 'Sort', { color: MUTED }));
        for (const [key, label] of [
            ['cost', 'Cost'],
            ['time', 'Time'],
        ]) {
            second.appendChild(
                controlButton(
                    label,
                    () => {
                        this.sort = key;
                        this.panel?.render();
                    },
                    this.sort === key
                )
            );
        }
        second.appendChild(el('span', ' ', { width: '6px' }));
        for (const kind of [...ROUTE_KINDS, 'combat']) {
            const chip = controlButton(
                KIND_LABELS[kind],
                () => {
                    if (this.hidden.has(kind)) this.hidden.delete(kind);
                    else this.hidden.add(kind);
                    this.panel?.render();
                },
                !this.hidden.has(kind)
            );
            chip.dataset.finderKind = kind;
            second.appendChild(chip);
        }
        if (this.itemHrid) {
            second.appendChild(controlButton('Recompute', () => this.build()));
        }
        wrap.appendChild(second);
        return wrap;
    }

    /** The items whose name contains the query, unless the query already names the picked item */
    matches() {
        const query = this.query.trim().toLowerCase();
        if (!query) return [];
        const picked = this.itemHrid && dataManager.getItemDetails?.(this.itemHrid)?.name;
        if (picked && picked.toLowerCase() === query) return [];
        return this.names()
            .filter((item) => item.name.toLowerCase().includes(query))
            .slice(0, MAX_SUGGESTIONS);
    }

    /** The suggestion list under the search box */
    drawSuggestions() {
        if (!this.suggestionsEl) return;
        this.suggestionsEl.replaceChildren();
        for (const item of this.matches()) {
            const row = el('div', '', {
                padding: '3px 4px',
                cursor: 'pointer',
                borderBottom: `1px solid ${GAME_COLORS.raised}`,
            });
            row.appendChild(itemLabel(item.itemHrid, item.name));
            row.dataset.finderSuggestion = item.itemHrid;
            row.addEventListener('click', () => this.pick(item.itemHrid));
            this.suggestionsEl.appendChild(row);
        }
    }

    /** The owned/need line, the rows and the combat block */
    drawResults() {
        const root = this.resultsEl;
        if (!root) return;
        root.replaceChildren();
        if (!this.itemHrid) {
            root.appendChild(
                el('div', 'Search for an item to see every way to get it.', { color: MUTED, marginTop: '8px' })
            );
            return;
        }
        const owned = ownedCount(dataManager.characterItems, this.itemHrid);
        const need = Math.max(0, this.quantity - owned);
        const header = el('div', '', {
            margin: '8px 0 4px',
            display: 'flex',
            gap: '6px',
            alignItems: 'center',
            flexWrap: 'wrap',
        });
        header.appendChild(itemLabel(this.itemHrid, dataManager.getItemDetails?.(this.itemHrid)?.name));
        header.appendChild(
            el('span', `own ${owned.toLocaleString()} · need ${need.toLocaleString()}`, { color: MUTED })
        );
        root.appendChild(header);

        if (this.computing) {
            root.appendChild(el('div', 'Finding routes…', { color: MUTED }));
            return;
        }
        if (this.error) {
            root.appendChild(el('div', `Routes could not be built: ${this.error.message}`, { color: BAD }));
            return;
        }
        if (!this.result) return;
        if (need === 0) root.appendChild(el('div', 'You already have enough.', { color: MUTED, marginBottom: '4px' }));

        const notes = [];
        if (this.result.ironCow) {
            notes.push(
                'Iron Cow: no market prices, so only coin-shop routes are costed; times are shown for the rest.'
            );
            notes.push(
                'A catalyst, tea or chest key counts only if you hold it, can craft it or set a custom price; a setup that needs one you cannot get is left out.'
            );
            // No market: nothing is bought or sold there, so no Buy side and no sales tax apply
            notes.push(
                this.result.ironCowValuation && this.result.ironCowValuation !== 'market'
                    ? 'Other outputs are credited at a custom price if you set one, else your Iron Cow valuation (vendor or coinify), untaxed.'
                    : 'Other outputs carry no credit unless you set a custom price for them: an Iron Cow cannot sell on the market.'
            );
        } else {
            if (!this.result.tradable) notes.push('Not tradable: no market route.');
            const age = getPriceAgeString(this.pricesFrom ? Date.now() - this.pricesFrom : null);
            const priced = this.pricedAt
                ? new Date(this.pricedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                : null;
            notes.push(
                `Priced ${priced ? `at ${priced}` : ''}${age ? ` (${age})` : ''}: Buy side per your pricing mode; other outputs credited after tax.`
            );
        }
        for (const note of notes) root.appendChild(el('div', note, { color: MUTED, fontSize: '11px' }));

        const quote = createFinderQuote();
        // Ingredients already in the bag are used before any is bought: read at each draw, so a craft or a
        // purchase since the routes were built counts
        const heldOf = (hrid) => ownedCount(dataManager.characterItems, hrid);
        const rows = this.result.rows
            .filter((row) => !this.hidden.has(row.kind))
            .map((row) => ({ ...row, evaluation: evaluateRow(row, need, quote, heldOf) }));
        for (const row of sortRows(rows, this.sort)) root.appendChild(this.drawRow(row, need));

        const combat = this.hidden.has('combat') ? [] : this.result.combat;
        if (combat.length > 0) root.appendChild(this.drawCombat(combat));

        const shown = rows.length + combat.length;
        if (shown === 0) {
            const any = this.result.rows.length + this.result.combat.length > 0;
            root.appendChild(
                el('div', any ? 'Every route is filtered out.' : 'No source found in the game data.', {
                    color: MUTED,
                    marginTop: '8px',
                })
            );
        }
    }

    /**
     * One route.
     * @param {Object} row
     * @param {number} need
     * @returns {HTMLElement}
     */
    drawRow(row, need) {
        const box = el('div', '', { padding: '5px 0', borderTop: `1px solid ${GAME_COLORS.raised}` });
        box.dataset.finderRow = row.kind;
        const title = el('div', '', { display: 'flex', justifyContent: 'space-between', gap: '6px' });
        const name = el('span', `${KIND_LABELS[row.kind]} · ${row.label}`, { fontWeight: '600' });
        if (row.actionHrid) {
            name.style.cursor = 'pointer';
            name.title = 'Open this action';
            name.addEventListener('click', () => navigateToAction(row.actionHrid));
        } else if (row.kind === 'buy' || row.sourceHrid) {
            name.style.cursor = 'pointer';
            name.title = 'Open in the marketplace';
            name.addEventListener('click', () => navigateToMarketplace(row.sourceHrid || this.itemHrid, 0));
        }
        title.appendChild(name);
        if (row.locked) title.appendChild(el('span', `🔒 ${row.locked}`, { color: WARN }));
        else if (row.incomplete) title.appendChild(el('span', 'incomplete', { color: WARN }));
        box.appendChild(title);

        const { total, seconds, note } = row.evaluation;
        const parts = [];
        if (row.perItem && !row.incomplete && !row.locked) {
            parts.push(`${formatKMB(row.perItem.net)}/ea${row.perItem.credit > 0 ? ' net' : ''}`);
            parts.push(total === null ? '— total' : `${formatKMB(total)} for ${need.toLocaleString()}`);
        }
        parts.push(timeText(seconds));
        box.appendChild(el('div', parts.join(' · ')));

        const detail = [];
        if (row.detail) detail.push(row.detail);
        if (row.perItem && row.perItem.credit > 0 && !row.incomplete && !row.locked) {
            detail.push(`spend ${formatKMB(row.perItem.gross)}, credit ${formatKMB(row.perItem.credit)}/ea`);
        }
        if (row.partialCredit) {
            detail.push(
                row.noMarketCredit
                    ? 'other outputs carry no credit (no market)'
                    : 'some outputs unpriced: credit partial'
            );
        }
        if (row.unquotedCredit && row.perItem && !row.incomplete) {
            detail.push('credit leaves out an unquoted item: net is an upper bound');
        }
        if (row.evaluation.held?.length) {
            const used = row.evaluation.held.map(
                (entry) =>
                    `${formatYield(entry.units)} ${dataManager.getItemDetails?.(entry.itemHrid)?.name || entry.itemHrid}`
            );
            const value = row.evaluation.held.reduce((sum, entry) => sum + entry.value, 0);
            // Cash still to spend is the total; what the held stock would have cost is said, not added
            detail.push(`uses ${used.join(', ')} held (${formatKMB(value)} at your Buy side, not in the total)`);
        }
        if (row.incomplete) detail.push(row.incomplete);
        if (Number.isFinite(row.estimate)) detail.push(`≈ ${formatKMB(row.estimate)}/ea at estimated prices`);
        if (note) detail.push(note);
        if (detail.length) box.appendChild(el('div', detail.join(' · '), { color: MUTED, fontSize: '11px' }));
        return box;
    }

    /**
     * The combat zones, unsimulated, with the Seek handoff.
     * @param {Array<Object>} zones
     * @returns {HTMLElement}
     */
    drawCombat(zones) {
        const box = el('div', '', { padding: '5px 0', borderTop: `1px solid ${GAME_COLORS.raised}` });
        box.dataset.finderRow = 'combat';
        box.appendChild(
            el('div', `Combat · ${zones.length} zone${zones.length === 1 ? '' : 's'} (not simulated)`, {
                fontWeight: '600',
            })
        );
        const list = zones
            .map((zone) => `${zone.name}${zone.isDungeon ? ' (dungeon)' : ''} T${zone.tiers.join(', T')}`)
            .join(' · ');
        box.appendChild(el('div', list, { color: MUTED, fontSize: '11px' }));
        const sim = combatSimUI();
        const seek = controlButton('Simulate in Seek', () => {
            const opened = combatSimUI()?.openSeek?.(this.itemHrid);
            if (!opened) seek.textContent = 'Combat Sim is not available';
        });
        if (typeof sim?.openSeek !== 'function') {
            seek.disabled = true;
            seek.title = 'Turn on the Combat Simulator to rate these zones';
        }
        seek.style.marginTop = '4px';
        box.appendChild(seek);
        return box;
    }
}

const itemFinder = new ItemFinder();

export default itemFinder;
