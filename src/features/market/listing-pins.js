/**
 * My Listings Pins
 *
 * A pin button on each row of the game's My Listings table. Pinned rows stand above a column sort, a
 * dragged order and collectable rows; those sorters rank by the row mark (listing-pin-mark.js) first, so
 * they and this module agree and none of them moves a row back.
 *
 * A pin belongs to an item, its enhancement level and the side, not to a listing id: players cancel and
 * relist all day.
 *
 * Two records per character. The synced one, `marketListingPins_<id>`, holds only the player's presses,
 * `{ pinKey: { pinned, at } }`: an unpin is kept as a tombstone for 30 days, and two copies merge per key
 * with the newest press winning. The other stays on this device: when it last looked, and since when it has
 * seen no listing for a pin. A pin absent for seven days of looking is dropped, which writes a tombstone; a
 * gap in the looking starts the count again, since another device may have relisted in it.
 * Every write is a `storage.update` folding its own change over what is stored, so another tab's pins are
 * not written over and a failed read writes nothing.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { serverNow } from '../../core/server-clock.js';
import { onSyncPullApplied, registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { captureOwner, noteTeardown, stillOurs } from '../../utils/init-ownership.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import { PIN_MARK, gameOrderRows, isRowPinned, listingsTableOf, pinnedFirst } from '../../utils/listing-pin-mark.js';
import listingPriceDisplay from './listing-price-display.js';
import listingDragOrder from './listing-drag-order.js';
import collectableListingsSort from './collectable-listings-sort.js';

const TABLE_CLASS = 'MarketplacePanel_myListingsTable';
// The class is matched by substring, so the table's container (`...TableContainer`) carries it too
const TABLE_SEL = `table[class*="${TABLE_CLASS}"]`;
const STORAGE_KEY_PREFIX = 'marketListingPins';
/** `toolasha_local_` keys are never synced */
const SEEN_KEY_PREFIX = 'toolasha_local_marketListingPinSeen';
const STYLE_ID = 'mwi-listing-pin-styles';
const PIN_CLASS = 'mwi-listing-pin';
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;
/** Looks further apart than this leave a gap in which this device knows nothing */
const LOOK_GAP_MS = 36 * 60 * 60 * 1000;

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

/**
 * @param {*} value - A stored or downloaded record
 * @returns {Object<string, {pinned: boolean, at: number}>} Its readable entries
 */
function sanitize(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
        Object.entries(value)
            .filter(([, entry]) => typeof entry?.pinned === 'boolean' && Number.isFinite(entry.at))
            .map(([key, { pinned, at }]) => [key, { pinned, at }])
    );
}

/**
 * Two copies of the pins as one: per key the newest press wins, a tie keeps the pin, and an unpin older
 * than 30 days is forgotten.
 * @param {*} local - One copy
 * @param {*} incoming - The other
 * @returns {Object<string, {pinned: boolean, at: number}>} Keys in a fixed order, so equal records compare equal
 */
export function mergeListingPins(local, incoming) {
    const a = sanitize(local);
    const b = sanitize(incoming);
    const now = serverNow();
    const out = {};
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        const [x, y] = [a[key], b[key]];
        let entry = x || y;
        if (x && y) entry = y.at > x.at || (y.at === x.at && y.pinned) ? y : x;
        if (entry.pinned || now - entry.at <= TOMBSTONE_MS) out[key] = entry;
    }
    return out;
}

// Nothing here writes its memory over storage unfolded, so a pull is adopted by the open page: no reload
registerSyncMerge({
    store: 'settings',
    base: STORAGE_KEY_PREFIX,
    merge: mergeListingPins,
    label: 'Listing pins',
    liveSafe: true,
});

/** @param {*} value @returns {Object<string, number>} */
function sanitizeTimes(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, at]) => Number.isFinite(at)));
}

class ListingPins {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.initPromise = null;
        this._reset();
    }

    _reset() {
        /** What is shown: the stored record with the presses not yet saved over it */
        this.pins = {};
        /** Presses a write has not confirmed, tried again with the next one */
        this.unsaved = {};
        this.characterId = null;
        this.storageKey = null;
        this.unread = false;
        /** Order of reads and writes, so an older answer never replaces a newer one */
        this.asked = 0;
        this.adopted = 0;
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
        this.characterId = characterId;
        this.storageKey = key;
        this.unread = probe === null;
        this.pins = sanitize(probe?.value);
        this.isInitialized = true;
        addStyles(CSS, STYLE_ID);

        const onListings = () => {
            this._flush();
            this._syncSeen();
            for (const table of this.tables.keys()) this._queue(table);
        };
        dataManager.on('market_listings_updated', onListings);
        this.cleanupRegistry.registerCleanup(() => dataManager.off('market_listings_updated', onListings));

        // A sync pull, or another tab's press, changes the record under this page
        this.cleanupRegistry.registerCleanup(
            onSyncPullApplied((written) => {
                if (written?.settings?.includes(this.storageKey)) return this._reload();
            })
        );
        this.cleanupRegistry.registerCleanup(
            storage.onWrite(({ storeName, keys, origin } = {}) => {
                const remote = origin === 'remote' && storeName === 'settings';
                if (origin === 'resumed' || (remote && (keys?.includes(this.storageKey) ?? true))) this._reload();
            })
        );

        const detached = new MutationObserver(() => this._prune());
        detached.observe(document.body, { childList: true, subtree: true });
        this.cleanupRegistry.registerObserver(detached);

        this.cleanupRegistry.registerCleanup(
            domObserver.onClass('ListingPins', TABLE_CLASS, (table) => this._watch(table))
        );
        this.cleanupRegistry.registerCleanup(
            domObserver.onReady('ListingPinsCatchUp', () => {
                const table = document.querySelector(TABLE_SEL);
                if (table) this._watch(table);
            })
        );
        this._syncSeen();
    }

    /** @param {HTMLElement} node - The table or its container */
    _watch(node) {
        // Keyed by the table: watching its container too would give one tbody two click listeners
        const table = listingsTableOf(node);
        const tbody = table?.querySelector('tbody');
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
        // Moving a row takes the focus off its pin
        const focused = tbody.contains(document.activeElement) ? document.activeElement : null;
        let changed = false;
        for (const row of rows) {
            const key = keys.get(row);
            const pinned = key !== undefined && this.pins[key]?.pinned === true;
            if (pinned !== isRowPinned(row)) changed = true;
            if (pinned) row.dataset[PIN_MARK] = 'true';
            else delete row.dataset[PIN_MARK];
            this._decorate(row, key, pinned);
        }
        // Otherwise the pinned rows would stand in the order they were pinned, not the order in force
        if (changed) this._restoreOrder(table);
        this._reorder(tbody, pinnedFirst(Array.from(tbody.querySelectorAll('tr'))));
        if (focused?.classList.contains(PIN_CLASS) && focused.isConnected) focused.focus({ preventScroll: true });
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
     * Put rows whose pin changed back where the order in force has them: the column sort, else the game's
     * order with the dragged order and collectable-first applied again over it, moved rows or not.
     * @param {HTMLElement} table
     */
    _restoreOrder(table) {
        if (listingPriceDisplay.reapplySort(table)) return;
        const tbody = table.querySelector('tbody');
        const rows = tbody && gameOrderRows(tbody);
        if (rows) this._reorder(tbody, pinnedFirst(rows));
        listingDragOrder.reapply(table);
        collectableListingsSort.reapply(table);
    }

    _applyAll() {
        for (const table of this.tables.keys()) {
            if (table.isConnected) this._apply(table);
        }
    }

    /** @param {string} key - Pin key from the pressed button */
    _toggle(key) {
        if (!key) return;
        const held = this.pins[key];
        // Later than what was on screen, whatever the clock that wrote it said
        const entry = { pinned: !held?.pinned, at: Math.max(serverNow(), (held?.at ?? 0) + 1) };
        this.unsaved[key] = entry;
        this.pins = mergeListingPins(this.pins, { [key]: entry });
        this._applyAll();
        this._flush();
    }

    /** Save the presses not yet saved */
    async _flush() {
        const batch = { ...this.unsaved };
        if (!Object.keys(batch).length) return;
        const ticket = captureOwner(this);
        const asked = ++this.asked;
        const result = await this._update(this.storageKey, (stored) => mergeListingPins(stored, batch));
        if (!stillOurs(ticket)) return;
        if (!result) {
            console.warn('[ListingPins] Could not save the pins; trying again with the next change.');
            return;
        }
        for (const [key, entry] of Object.entries(batch)) {
            if (this.unsaved[key] === entry) delete this.unsaved[key];
        }
        this._adopt(result.value, asked);
    }

    /** @param {string} key @param {Function} mutate @returns {Promise<Object|null>} */
    async _update(key, mutate) {
        try {
            return await storage.update(key, mutate, 'settings');
        } catch (error) {
            console.error('[ListingPins] Saving failed:', error);
            return null;
        }
    }

    /** Read the record again: a pull or another tab wrote it, or the first read failed */
    async _reload() {
        const ticket = captureOwner(this);
        const asked = ++this.asked;
        const probe = await storage.tryGet(this.storageKey, 'settings');
        if (!stillOurs(ticket) || !this.isInitialized || probe === null) return;
        this._adopt(probe.value, asked);
    }

    /** @param {*} value - The stored record @param {number} asked - When it was asked for */
    _adopt(value, asked) {
        if (asked < this.adopted) return;
        this.adopted = asked;
        this.unread = false;
        this.pins = mergeListingPins(value, this.unsaved);
        this._applyAll();
    }

    /** Note since when each pin has had no listing here, and drop those absent for a week */
    async _syncSeen() {
        const ticket = captureOwner(this);
        if (this.unread) {
            await this._reload();
            if (!stillOurs(ticket) || this.unread) return;
        }
        // Another character's listings say nothing about these pins
        if (this.characterId !== dataManager.getCurrentCharacterId()) return;
        const listings = dataManager.getMarketListings();
        // No listings may mean not loaded yet, which says nothing about any pin
        if (!Array.isArray(listings) || listings.length === 0) return;

        const pinned = Object.keys(this.pins).filter((key) => this.pins[key].pinned);
        if (!pinned.length) return;
        const live = new Set(listings.map((l) => pinKey(l.itemHrid, l.enhancementLevel, l.isSell)));
        const now = serverNow();
        const seen = await this._update(`${SEEN_KEY_PREFIX}_${this.characterId}`, (stored) => {
            // Times from before a gap in the looking say nothing about what happened in it
            const held = now - stored?.looked <= LOOK_GAP_MS ? sanitizeTimes(stored.absent) : {};
            const absent = pinned.filter((key) => !live.has(key)).map((key) => [key, held[key] ?? now]);
            return { looked: now, absent: Object.fromEntries(absent) };
        });
        if (!stillOurs(ticket) || !seen) return;

        const absent = sanitizeTimes(seen.value?.absent);
        // A week since the later of the press and the first look that found nothing
        const due = (pins, key) =>
            Boolean(pins[key]?.pinned) && key in absent && now - Math.max(pins[key].at, absent[key]) > EXPIRY_MS;
        const gone = pinned.filter((key) => due(this.pins, key));
        if (!gone.length) return;

        const asked = ++this.asked;
        const result = await this._update(this.storageKey, (stored) => {
            const next = mergeListingPins(stored, {});
            const drop = gone.filter((key) => due(next, key));
            for (const key of drop) next[key] = { pinned: false, at: now };
            return drop.length ? next : undefined;
        });
        if (!stillOurs(ticket) || !result) return;
        this._adopt(result.value, asked);
    }

    disable() {
        noteTeardown(this);
        this.isInitialized = false;
        this.cleanupRegistry.cleanupAll();
        for (const table of [...this.tables.keys()]) this._release(table);
        document.querySelectorAll(`.${PIN_CLASS}`).forEach((button) => button.remove());
        document.querySelectorAll(TABLE_SEL).forEach((table) => {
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
