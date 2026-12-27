/**
 * My Listings Pins
 *
 * A pin button on each row of the game's My Listings table. Pinned rows stand above a column sort, a
 * dragged order and collectable rows; those sorters rank by the row mark (listing-pin-mark.js) first, so
 * they and this module agree and none of them moves a row back.
 *
 * A pin belongs to an item, its enhancement level and the side, not to a listing id: players cancel and
 * relist all day. Stored per character as `{ pinKey: lastSeenMs }`; a pin with no such listing for seven
 * days is dropped. Every write is a `storage.update` carrying only its own change, so another tab's pins
 * are not written over, and a failed read writes nothing.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { captureOwner, noteTeardown, stillOurs } from '../../utils/init-ownership.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import { PIN_MARK, gameOrderRows, isRowPinned, pinnedFirst } from '../../utils/listing-pin-mark.js';
import listingPriceDisplay from './listing-price-display.js';

const TABLE_CLASS = 'MarketplacePanel_myListingsTable';
const STORAGE_KEY_PREFIX = 'marketListingPins';
const STYLE_ID = 'mwi-listing-pin-styles';
const PIN_CLASS = 'mwi-listing-pin';
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
/** How stale a last-seen time may get before it is written again: every write is a sync upload */
const SEEN_REFRESH_MS = 6 * 60 * 60 * 1000;

// The glyph is drawn by CSS so the status cell's text, which other features read, is unchanged
const CSS = `
.${PIN_CLASS} {
    appearance: none;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;
    font-size: 11px;
    line-height: 1;
    margin: 0 6px 0 0;
    padding: 3px;
    vertical-align: middle;
}
.${PIN_CLASS}::before { content: '📌'; opacity: 0.3; }
.${PIN_CLASS}:hover::before { opacity: 0.7; }
.${PIN_CLASS}[aria-pressed='true'] {
    background: rgba(255, 207, 92, 0.2);
    border-color: rgba(255, 207, 92, 0.6);
}
.${PIN_CLASS}[aria-pressed='true']::before { opacity: 1; }
/* On its own line on a phone, so the table gets no wider */
@media (pointer: coarse) {
    .${PIN_CLASS} { display: block; min-width: 28px; min-height: 28px; margin: 0 auto 2px; }
}
`;

/**
 * @param {string} itemHrid - Item
 * @param {number} enhancementLevel - Level
 * @param {boolean} isSell - Side
 * @returns {string} What a pin belongs to
 */
export function pinKey(itemHrid, enhancementLevel, isSell) {
    return `${itemHrid}|${Number(enhancementLevel) || 0}|${isSell ? 'sell' : 'buy'}`;
}

/** @param {*} value @returns {Object<string, number>} */
function sanitize(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, seen]) => Number.isFinite(seen)));
}

class ListingPins {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.initPromise = null;
        this._reset();
    }

    _reset() {
        this.pins = {};
        this.storageKey = null;
        this.unread = false;
        this.pendingWrites = 0;
        this.tables = new Map();
        this.rowIds = new WeakMap();
        this.queued = new WeakSet();
    }

    async initialize() {
        if (this.isInitialized || !config.getSetting('market_listingPins')) return;
        if (this.initPromise) return this.initPromise;

        const pending = this._initialize();
        this.initPromise = pending;
        try {
            await pending;
        } finally {
            if (this.initPromise === pending) this.initPromise = null;
        }
    }

    async _initialize() {
        const characterId = dataManager.getCurrentCharacterId();
        if (!characterId) return;

        const key = `${STORAGE_KEY_PREFIX}_${characterId}`;
        const ticket = captureOwner(this);
        const probe = await storage.tryGet(key, 'settings');
        if (!stillOurs(ticket)) return;
        this.storageKey = key;
        this.unread = probe === null;
        this.pins = sanitize(probe?.value);
        this.isInitialized = true;
        addStyles(CSS, STYLE_ID);

        const onListings = (data) => {
            this._syncSeen(data?.endMarketListings);
            for (const table of this.tables.keys()) this._queue(table);
        };
        dataManager.on('market_listings_updated', onListings);
        this.cleanupRegistry.registerCleanup(() => dataManager.off('market_listings_updated', onListings));

        const detached = new MutationObserver(() => this._prune());
        detached.observe(document.body, { childList: true, subtree: true });
        this.cleanupRegistry.registerObserver(detached);

        this.cleanupRegistry.registerCleanup(
            domObserver.onClass('ListingPins', TABLE_CLASS, (table) => this._watch(table))
        );
        this.cleanupRegistry.registerCleanup(
            domObserver.onReady('ListingPinsCatchUp', () => {
                const table = document.querySelector(`[class*="${TABLE_CLASS}"]`);
                if (table) this._watch(table);
            })
        );
        this._syncSeen();
    }

    /** @param {HTMLElement} table */
    _watch(table) {
        const tbody = table.querySelector('tbody');
        if (!tbody) return;

        if (this.tables.get(table)?.tbody !== tbody) {
            this._release(table);
            const resources = createCleanupRegistry();
            const observer = new MutationObserver(() => this._queue(table));
            observer.observe(tbody, { childList: true, subtree: true });
            resources.registerObserver(observer);
            resources.registerListener(tbody, 'click', (event) => {
                const button = event.target?.closest?.(`.${PIN_CLASS}`);
                if (!button) return;
                // The press is ours alone: not the row's, not the game's
                event.preventDefault();
                event.stopPropagation();
                this._toggle(button.dataset.mwiPinKey);
            });
            this.tables.set(table, { tbody, resources });
        }
        this._apply(table);
    }

    /** @param {HTMLElement} table */
    _release(table) {
        this.tables.get(table)?.resources.cleanupAll();
        this.tables.delete(table);
    }

    _prune() {
        for (const table of this.tables.keys()) {
            if (!table.isConnected) this._release(table);
        }
    }

    /** @param {HTMLElement} table */
    _queue(table) {
        if (this.queued.has(table)) return;
        this.queued.add(table);
        const ticket = captureOwner(this);
        queueMicrotask(() => {
            this.queued.delete(table);
            if (table.isConnected && this.isInitialized && stillOurs(ticket)) this._apply(table);
        });
    }

    /**
     * What each row's pin would belong to. A row's listing id never changes, so it is read from the game once.
     * @param {HTMLElement} tbody
     * @param {HTMLElement[]} rows
     * @returns {Map<HTMLElement, string>} Rows nothing can name are left out
     */
    _rowKeys(tbody, rows) {
        if (rows.some((row) => !this.rowIds.has(row))) {
            for (const [row, id] of listingIdsByRow(tbody)) this.rowIds.set(row, id);
        }
        const byId = new Map((dataManager.getMarketListings() || []).map((l) => [String(l?.id), l]));
        const keys = new Map();
        for (const row of rows) {
            const listing = byId.get(String(this.rowIds.get(row) ?? row.dataset.listingId));
            // An expired listing is no longer held, but the price display may have stamped its row
            const { itemHrid, enhancementLevel, isSell } = row.dataset;
            if (listing?.itemHrid) {
                keys.set(row, pinKey(listing.itemHrid, listing.enhancementLevel, listing.isSell));
            } else if (itemHrid && (isSell === 'true' || isSell === 'false')) {
                keys.set(row, pinKey(itemHrid, enhancementLevel, isSell === 'true'));
            }
        }
        return keys;
    }

    /**
     * Mark, decorate and lift the rows. Running it again moves nothing.
     * @param {HTMLElement} table
     */
    _apply(table) {
        const tbody = table.querySelector('tbody');
        // A row being dragged must stay under the pointer; the drop sorts pinned-first itself
        if (!tbody || tbody.querySelector('tr.mwi-listing-dragging')) return;

        const rows = Array.from(tbody.querySelectorAll('tr'));
        const keys = this._rowKeys(tbody, rows);
        let changed = false;
        for (const row of rows) {
            const key = keys.get(row);
            const pinned = key !== undefined && Object.hasOwn(this.pins, key);
            if (pinned !== isRowPinned(row)) changed = true;
            if (pinned) row.dataset[PIN_MARK] = 'true';
            else delete row.dataset[PIN_MARK];
            this._decorate(row, key, pinned);
        }
        // Otherwise the pinned rows would stand in the order they were pinned, not the order in force
        if (changed) this._restoreOrder(table);
        this._reorder(tbody, pinnedFirst(Array.from(tbody.querySelectorAll('tr'))));
    }

    /**
     * @param {HTMLElement} row
     * @param {string|undefined} key - What the row's pin belongs to
     * @param {boolean} pinned
     */
    _decorate(row, key, pinned) {
        const statusCell = row.children[0];
        let button = row.querySelector(`.${PIN_CLASS}`);
        if (!key || !statusCell) {
            button?.remove();
            return;
        }
        if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.className = PIN_CLASS;
            const handle = statusCell.querySelector('.mwi-listing-drag-handle');
            if (handle) handle.after(button);
            else statusCell.prepend(button);
        }
        const side = key.endsWith('|sell') ? 'sell' : 'buy';
        const together = `all your ${side} listings of this item at this level pin together`;
        button.dataset.mwiPinKey = key;
        button.setAttribute('aria-pressed', String(pinned));
        button.setAttribute('aria-label', 'Pin this listing to the top');
        button.title = pinned ? `Unpin: ${together}.` : `Pin to the top: ${together}.`;
    }

    /** @param {HTMLElement} tbody @param {HTMLElement[]} desired */
    _reorder(tbody, desired) {
        const rows = Array.from(tbody.querySelectorAll('tr'));
        if (desired.every((row, index) => row === rows[index])) return;
        for (const row of desired) tbody.appendChild(row);
    }

    /**
     * Put rows whose pin changed back where the order in force has them: the column sort, else the game's order,
     * over which the dragged order and collectable-first sort again as the rows move.
     * @param {HTMLElement} table
     */
    _restoreOrder(table) {
        if (listingPriceDisplay.reapplySort(table)) return;
        const tbody = table.querySelector('tbody');
        const rows = tbody && gameOrderRows(tbody);
        if (rows) this._reorder(tbody, pinnedFirst(rows));
    }

    _applyAll() {
        for (const table of this.tables.keys()) {
            if (table.isConnected) this._apply(table);
        }
    }

    /** @param {string} key - Pin key from the pressed button */
    _toggle(key) {
        if (!key) return;
        const unpin = Object.hasOwn(this.pins, key);
        const now = Date.now();
        const change = (pins) => {
            const next = { ...pins };
            if (unpin) delete next[key];
            else next[key] = now;
            return next;
        };
        this.pins = change(this.pins);
        this._applyAll();
        this._write((stored) => change(sanitize(stored)));
    }

    /**
     * Note which pins still have a listing, and drop those that have had none for a week
     * @param {Object[]} [changed] - Listings in the update just received, the cancelled ones too
     */
    async _syncSeen(changed = []) {
        if (this.unread) {
            const key = this.storageKey;
            const probe = await storage.tryGet(key, 'settings');
            if (!this.isInitialized || key !== this.storageKey || probe === null) return;
            this.unread = false;
            this.pins = sanitize(probe.value);
            this._applyAll();
        }
        // Another character's listings say nothing about these pins
        if (this.storageKey !== `${STORAGE_KEY_PREFIX}_${dataManager.getCurrentCharacterId()}`) return;
        const listings = dataManager.getMarketListings();
        // No listings may mean not loaded yet, which says nothing about any pin
        if (!Array.isArray(listings) || (listings.length === 0 && changed.length === 0)) return;

        // A listing cancelled just now was there a moment ago: its week starts here, not at an old last-seen time
        const live = new Set([...listings, ...changed].map((l) => pinKey(l.itemHrid, l.enhancementLevel, l.isSell)));
        const now = Date.now();
        const due = ([key, seen]) => now - seen > (live.has(key) ? SEEN_REFRESH_MS : EXPIRY_MS);
        if (!Object.entries(this.pins).some(due)) return;

        await this._write((stored) => {
            const next = sanitize(stored);
            let changed = false;
            for (const entry of Object.entries(next).filter(due)) {
                if (live.has(entry[0])) next[entry[0]] = now;
                else delete next[entry[0]];
                changed = true;
            }
            return changed ? next : undefined;
        });
    }

    /** @param {(stored: *) => (Object|undefined)} mutate - One change to the stored pins */
    async _write(mutate) {
        const ticket = captureOwner(this);
        this.pendingWrites++;
        let result = null;
        try {
            result = await storage.update(this.storageKey, mutate, 'settings');
        } catch (error) {
            console.error('[ListingPins] Saving pins failed:', error);
        }
        if (!stillOurs(ticket)) return;
        this.pendingWrites--;
        if (!result) {
            console.warn('[ListingPins] The pins are active for this page but could not be saved.');
            return;
        }
        // A later write is still on its way: its answer holds this one too
        if (this.pendingWrites > 0) return;
        this.unread = false;
        this.pins = sanitize(result.value);
        this._applyAll();
    }

    disable() {
        noteTeardown(this);
        this.isInitialized = false;
        this.cleanupRegistry.cleanupAll();
        for (const table of [...this.tables.keys()]) this._release(table);
        document.querySelectorAll(`.${PIN_CLASS}`).forEach((button) => button.remove());
        document.querySelectorAll(`[class*="${TABLE_CLASS}"]`).forEach((table) => {
            const marked = Array.from(table.querySelectorAll('tbody tr')).filter(isRowPinned);
            for (const row of marked) delete row.dataset[PIN_MARK];
            if (marked.length) this._restoreOrder(table);
        });
        removeStyles(STYLE_ID);
        this._reset();
        this.initPromise = null;
    }
}

const listingPins = new ListingPins();
export default listingPins;
