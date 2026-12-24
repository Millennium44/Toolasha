/**
 * Overbid Panel
 *
 * A small floating, minimizable table of the listings of yours that are
 * currently beaten: a sell listing with a cheaper ask in front of it, or a buy
 * order with a higher bid in front of it. Each row names the item (a link to
 * its market page at the right enhancement level), the side, the price that
 * beats you and your own price. It is an extra view beside the toast alert,
 * which stays as it was.
 *
 * ## Where "beaten" comes from
 *
 * The same comparison the Market Undercut Alerts make, and the same data: your
 * active `myMarketListings` against the freshest best ask (sell) or best bid
 * (buy) the marketplace cache holds, judged by `listingBeaten`. A figure older
 * than the cache window, or no figure at all, is unknown and shows nothing.
 * The panel adds no fetching of its own; it recomputes on the events that move
 * either half (`market_listings_updated`, `character_initialized`, a
 * marketplace cache refresh) and, while open, on the panel shell's redraw
 * timer, which only reads memory.
 *
 * As in the alert: if another active listing of yours sits at a price that
 * matches or beats the market's, or the market's figure is your own listing
 * read back at the band's edge, you are only beating yourself and the row is
 * left out.
 *
 * ## Showing and hiding
 *
 * The panel opens by itself when a listing becomes beaten that it has not
 * already told you about, and closes when nothing is beaten. Closing it with
 * its X keeps it away until a different listing is beaten. A listing of the
 * item whose order book is on screen never opens it: you can see it is beaten. Position and the
 * minimized fold are remembered by the shared panel shell.
 *
 * ## Hiding an item
 *
 * Each row has a small control that hides it. What is hidden is the item at its enhancement level on one
 * side (sell or buy), not a listing id, so cancelling and relisting while flipping stays hidden. Hidden
 * rows are not counted, never open the panel and are not part of a dismissal; "Show hidden" draws them
 * dimmed with a control to bring each back. The set is remembered per character, and a key is forgotten
 * only when the full listings snapshot at login shows no active listing of that item, level and side.
 *
 * ## Silencing one listing
 *
 * Another script can quiet a single listing through `silenceListing(listingId, { beatenBy })`. Unlike a hide
 * it is per listing id (a second listing of the same item stays alerted) and it rides the same machinery: a
 * silenced row leaves the count, the announcement and the auto-open, and is drawn dimmed under "Show hidden",
 * where its undo control ends the silence. It holds until the listing is beaten by a strictly better price
 * than `beatenBy` (higher for a buy, lower for a sell; the panel's own current figure when omitted), and
 * ends when the listing closes, is cancelled or is repriced. Silences are kept per character in storage
 * (`overbidPanel_silenced_<character>`, device-local) so a reload does not alert again.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import localMarketUndercutAlerts from '../notifications/market-undercut-alerts.js';
import { marketUndercutAlerts as liveMarketUndercutAlerts } from '../../utils/bundle-bridge.js';
import { beatenByOwnListing, listingBeaten } from '../notifications/notification-predicates.js';
import { createPanel, panelNote } from '../../utils/simple-panel.js';
import { navigateToMarketplace, visibleTabsContainer, insertTabInOrder } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatKMB3Digits } from '../../utils/formatters.js';
import { clampToBand } from '../../utils/market-values.js';
import { itemLabel } from '../../utils/overlay-format.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { GAME, MARKET_TAB_WATCH_SEL } from '../../utils/selectors.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { createOwedEdits } from '../../utils/owed-edits.js';

/** Master switch for the panel */
export const SETTING = 'market_overbidPanel';

const PANEL_ID = 'overbidPanel';
/** How often the memory-only comparison is redone, so expired figures drop off */
const RECHECK_MS = 5000;
/** Wait this long for a burst of listing messages to settle before asking for sightings */
const SIGHTING_DEBOUNCE_MS = 2000;
/** The price history setting is the opt-in that lets the pooled dataset be consulted */
const POOLED_SETTING = 'market_pooledHistory';
const ACTIVE_STATUS = '/market_listing_status/active';
const ACCENT = '#ff8f6b';
const MUTED = 'rgba(232, 236, 245, 0.55)';
/** Most hidden keys remembered per character; the oldest go first */
const MAX_HIDDEN = 200;
const HIDDEN_STORE = 'settings';
const SILENCED_STORE = 'settings';

/**
 * What hiding is keyed on: the item at its level on one side, so a relisting stays hidden.
 * @param {{itemHrid: string, enhancementLevel?: number, isSell?: boolean}} row - A beaten listing
 * @returns {string}
 */
export function hiddenKey(row) {
    return `${row.itemHrid}:${row.enhancementLevel || 0}:${row.isSell === true ? 'sell' : 'buy'}`;
}

/**
 * Where a character's hidden keys are kept.
 * @param {string} owner - Character id
 * @returns {string}
 */
function hiddenStorageKey(owner) {
    return `overbidPanel_hidden_${owner}`;
}

/**
 * Where a character's silenced listings are kept: `{listingId: {beatenBy, side, ownPrice, at}}`.
 * @param {string} owner - Character id
 * @returns {string}
 */
function silencedStorageKey(owner) {
    return `overbidPanel_silenced_${owner}`;
}

/**
 * Whether a competing price is strictly better than the one a silence was recorded against: higher for a
 * buy order, lower for a sell listing. An equal price is not better.
 * @param {{beatenBy: number, side: string}} entry - The recorded silence
 * @param {number} price - The price now in front of the listing
 * @returns {boolean}
 */
export function beatsSilence(entry, price) {
    if (!Number.isFinite(price) || entry.beatenBy === null) return false;
    return entry.side === 'sell' ? price < entry.beatenBy : price > entry.beatenBy;
}

/**
 * A stored silence map read defensively; anything that is not a well-formed entry is dropped.
 * @param {*} saved - What storage returned
 * @returns {Map<string, {beatenBy: number, side: string, ownPrice: number, at: number}>}
 */
function readSilenced(saved) {
    const map = new Map();
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return map;
    for (const [id, entry] of Object.entries(saved)) {
        if (!entry || !(entry.beatenBy === null || Number.isFinite(entry.beatenBy))) continue;
        if (!Number.isFinite(entry.ownPrice)) continue;
        if (entry.side !== 'sell' && entry.side !== 'buy') continue;
        map.set(id, { beatenBy: entry.beatenBy, side: entry.side, ownPrice: entry.ownPrice, at: entry.at || 0 });
    }
    return map;
}

/**
 * Who the hidden set belongs to.
 * @returns {string} Character id, or `'default'` before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId?.() || 'default';
}

/**
 * Which of the given listings are beaten right now.
 *
 * @param {Object[]} listings - Listings as the game sends them (`id`, `status`, `isSell`, `itemHrid`,
 *   `enhancementLevel`, `price`)
 * @param {(itemHrid: string, level: number, isSell: boolean) => ({price: number, timestamp: number}|null)} observe -
 *   The freshest figure for the side of the book that matters
 * @param {number} now - Current time in ms
 * @param {number} maxAgeMs - How old a figure may be and still count
 * @returns {Array<{id: *, itemHrid: string, enhancementLevel: number, isSell: boolean, price: number,
 *   bestPrice: number, ageMs: number}>} Beaten listings, in the order given
 */
export function findBeatenListings(listings, observe, now, maxAgeMs) {
    return classifyListings(listings, observe, now, maxAgeMs).beaten;
}

/**
 * Sort the active listings into beaten, probably beaten, settled and unknown.
 *
 * `settled` holds the ids that fresh evidence shows competitive (or only behind
 * your own order); a listing with no usable figure is in neither set, because an
 * unknown price proves nothing in either direction.
 *
 * `probable` holds listings whose figure is older than `maxAgeMs` yet still beats them (own orders excluded,
 * the same way). A figure taken before the listing was created (`createdTimestamp`) says nothing about it and
 * leaves the listing unknown; a listing without a readable creation time is not held to that rule. A stale
 * figure that does not beat the listing is unknown, never settled.
 *
 * @param {Object[]} listings - Listings as the game sends them
 * @param {Function} observe - See {@link findBeatenListings}
 * @param {number} now - Current time in ms
 * @param {number} maxAgeMs - How old a figure may be and still count as fresh
 * @param {(price: number, itemHrid: string, level: number) => number|null} [clamp] - The band clamp the
 *   figures went through, so a listing's raw price can be matched against them; applied only to an
 *   observation marked `clamped: true`, identity otherwise
 * @returns {{beaten: ReturnType<typeof findBeatenListings>, probable: ReturnType<typeof findBeatenListings>,
 *   settled: Set<*>, activeIds: Set<*>, unknown: number, unknownRows: Object[]}} `unknown` counts active
 *   listings with no usable figure, `unknownRows` names them
 */
export function classifyListings(listings, observe, now, maxAgeMs, clamp = (price) => price) {
    const active = (listings || []).filter((listing) => listing?.status === ACTIVE_STATUS && listing.itemHrid);
    const beaten = [];
    const probable = [];
    const settled = new Set();
    const activeIds = new Set(active.map((listing) => listing.id));
    const unknownRows = [];

    for (const listing of active) {
        const level = listing.enhancementLevel || 0;
        const isSell = listing.isSell === true;
        const markUnknown = () =>
            unknownRows.push({ id: listing.id, itemHrid: listing.itemHrid, enhancementLevel: level, isSell });
        const observation = observe(listing.itemHrid, level, isSell);
        if (!observation) {
            markUnknown();
            continue;
        }

        const ageMs = now - observation.timestamp;
        const stale = Number.isFinite(ageMs) && ageMs > maxAgeMs;
        // A stale figure is judged for "probably" with the age bar lifted; it never settles anything
        const { fire } = listingBeaten({
            armed: true,
            isSell,
            listingPrice: listing.price,
            bestPrice: observation.price,
            priceAgeMs: ageMs,
            maxPriceAgeMs: stale ? Infinity : maxAgeMs,
        });
        if (!fire) {
            const usable = Number.isFinite(ageMs) && ageMs <= maxAgeMs && Number.isFinite(observation.price);
            if (usable) settled.add(listing.id);
            else markUnknown();
            continue;
        }

        // The price in front of you is another listing of yours, or this one read back at the band's edge:
        // not a rival
        // The band clamp only applies to a figure that went through it; a raw pooled sighting matches exactly
        if (beatenByOwnListing(listing, active, observation.price, observation.clamped === true ? clamp : undefined)) {
            if (stale) markUnknown();
            else settled.add(listing.id);
            continue;
        }

        const row = {
            id: listing.id,
            itemHrid: listing.itemHrid,
            enhancementLevel: level,
            isSell,
            price: listing.price,
            bestPrice: observation.price,
            ageMs,
        };
        if (!stale) {
            beaten.push(row);
            continue;
        }
        // A figure from before the listing existed cannot show it beaten
        const created = Date.parse(listing.createdTimestamp);
        if (Number.isFinite(created) && observation.timestamp < created) {
            markUnknown();
            continue;
        }
        probable.push({ ...row, probable: true });
    }

    return { beaten, probable, settled, activeIds, unknown: unknownRows.length, unknownRows };
}

/**
 * The beaten listings from the live data.
 * @returns {ReturnType<typeof findBeatenListings>}
 */
export function currentBeatenListings() {
    return currentClassification().beaten;
}

/**
 * The initialized alerts singleton; this bundle's own import is only the dev-build fallback.
 * @returns {Object}
 */
function undercutAlerts() {
    return liveMarketUndercutAlerts() || localMarketUndercutAlerts;
}

/**
 * Classify the live listings against the current figures.
 * @returns {ReturnType<typeof classifyListings>}
 */
/**
 * The item whose order book the marketplace is showing, read off the page.
 * @returns {{itemHrid: string, enhancementLevel: number}|null} Null when no order book is on screen
 */
function viewedMarketItem() {
    const element = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
    if (!element) return null;
    const itemHrid = itemHridFromIcon(element, dataManager.getInitClientData?.()?.itemDetailMap);
    if (!itemHrid) return null;
    const match = element.querySelector('[class*="Item_enhancementLevel"]')?.textContent.match(/\+(\d+)/);
    return { itemHrid, enhancementLevel: match ? parseInt(match[1], 10) : 0 };
}

function currentClassification() {
    return classifyListings(
        dataManager.getMarketListings(),
        (itemHrid, level, isSell) => undercutAlerts().sideObservation(itemHrid, level, isSell),
        Date.now(),
        marketAPI.CACHE_DURATION,
        (price, itemHrid, level) => clampToBand(price, itemHrid, level, { foreign: marketAPI.liveSourced })
    );
}

/**
 * The item's display name with its enhancement level.
 * @param {{itemHrid: string, enhancementLevel: number}} row - A beaten listing
 * @returns {string}
 */
function rowLabel(row) {
    const name = dataManager.getItemDetails(row.itemHrid)?.name || row.itemHrid;
    return row.enhancementLevel > 0 ? `${name} +${row.enhancementLevel}` : name;
}

/**
 * A figure's age as the table shows it: "58m old", "2h 5m old", "3d old".
 * @param {number} ageMs - Age in ms
 * @returns {string}
 */
export function formatFigureAge(ageMs) {
    const minutes = Math.max(0, Math.floor(ageMs / 60000));
    if (minutes < 60) return `${minutes}m old`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m old` : `${hours}h old`;
    return `${Math.floor(hours / 24)}d old`;
}

/** Most listing names the no-data note spells out before it says "and N more" */
const MAX_NAMED_UNKNOWN = 5;

/**
 * The note naming the listings that have no usable figure.
 * @param {Object[]} unknownRows - Listings with no usable figure (`itemHrid`, `enhancementLevel`, `isSell`)
 * @returns {string}
 */
function unknownNoteText(unknownRows) {
    const counts = new Map();
    for (const row of unknownRows) {
        const label = `${rowLabel(row)} (${row.isSell ? 'sell' : 'buy'})`;
        counts.set(label, (counts.get(label) || 0) + 1);
    }
    const names = [...counts].map(([label, n]) => (n > 1 ? `${label} x${n}` : label));
    const shown = names.slice(0, MAX_NAMED_UNKNOWN).join(', ');
    const more = names.length > MAX_NAMED_UNKNOWN ? ` and ${names.length - MAX_NAMED_UNKNOWN} more` : '';
    return `No recent price data for ${shown}${more}, so ${unknownRows.length === 1 ? 'it' : 'they'} could not be checked.`;
}

/**
 * A short label with an info mark that opens its explanation, so the explanation takes no room until asked for.
 * The whole label is pressed, for touch; a mouse can read the explanation from the hover title as well.
 * @param {string} id - Which note this is, for the caller's set of open ones
 * @param {string} label - The text before the mark
 * @param {string} text - The explanation
 * @param {Object} options - {@link drawOverbidTable}'s options: `openNotes` and `onToggleNote`
 * @returns {{button: HTMLElement, note: HTMLElement|null}} The label, and the explanation when it is open
 */
function noteToggle(id, label, text, options) {
    const open = options.openNotes?.has(id) === true;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.overbidNote = id;
    button.textContent = `${label} ⓘ`;
    button.title = text;
    button.setAttribute('aria-expanded', String(open));
    // Drawn as the text around it, not as a button
    Object.assign(button.style, {
        background: 'none',
        border: 'none',
        padding: '0',
        font: 'inherit',
        color: 'inherit',
        cursor: 'pointer',
    });
    button.addEventListener('click', () => options.onToggleNote?.(id));
    return { button, note: open ? panelNote(text) : null };
}

/**
 * Draw the table into a panel body.
 * @param {HTMLElement} body - Panel body
 * @param {Object[]} rows - Beaten listings to show (the ones not hidden)
 * @param {number} [unknown] - Active listings that could not be checked for lack of usable data
 * @param {Object} [options] - Hiding support; omitted, the table is drawn as before with no controls
 * @param {Object[]} [options.hiddenRows] - Beaten listings the player hid (fresh and probable alike; a
 *   probable one carries `probable: true`)
 * @param {Object[]} [options.probableRows] - Listings beaten by a figure older than the freshness bar, drawn
 *   in a second group with the figure's age
 * @param {Object[]} [options.unknownRows] - The listings counted in `unknown`, named in the note
 * @param {boolean} [options.loading] - The hidden and silenced rows have not been read, so nothing is judged yet
 * @param {boolean} [options.showHidden] - Draw the hidden rows (dimmed) too
 * @param {boolean} [options.unread] - The hidden or silenced rows could not be read, which the table says
 * @param {(row: Object) => void} [options.onHide] - Called with a row whose hide control was pressed
 * @param {(row: Object) => void} [options.onUnhide] - Called with a hidden row whose unhide control was pressed
 * @param {() => void} [options.onToggleHidden] - Called when the show/hide-hidden line is pressed
 * @param {Set<string>} [options.openNotes] - The explanations that are open: `unknown`, `probable`
 * @param {(id: string) => void} [options.onToggleNote] - Called when an explanation's label is pressed
 */
export function drawOverbidTable(body, rows, unknown = 0, options = {}) {
    const hiddenRows = options.hiddenRows || [];
    const probableRows = options.probableRows || [];
    const showHidden = options.showHidden === true && hiddenRows.length > 0;

    // One line above the list: the hidden toggle on the left, what could not be checked on the right
    const line = document.createElement('div');
    Object.assign(line.style, { display: 'flex', flexWrap: 'wrap', columnGap: '12px' });
    if (hiddenRows.length > 0) {
        const toggle = document.createElement('a');
        toggle.href = '#';
        toggle.dataset.overbidToggleHidden = 'true';
        toggle.textContent = showHidden ? 'Hide hidden' : `Show hidden (${hiddenRows.length})`;
        Object.assign(toggle.style, { color: ACCENT, textDecoration: 'underline', cursor: 'pointer' });
        toggle.addEventListener('click', (event) => {
            event.preventDefault();
            options.onToggleHidden?.();
        });
        line.appendChild(toggle);
    }
    let unknownNote = null;
    if (unknown > 0) {
        const { button, note } = noteToggle(
            'unknown',
            `${unknown} not checked`,
            options.unknownRows?.length
                ? unknownNoteText(options.unknownRows)
                : `Price data is old or missing for ${unknown} of your listings, so ${unknown === 1 ? 'it' : 'they'} could not be checked.`,
            options
        );
        Object.assign(button.style, { marginLeft: 'auto', color: 'rgba(232, 236, 245, 0.5)' });
        line.appendChild(button);
        unknownNote = note;
    }
    if (line.childElementCount) body.appendChild(line);
    if (options.unread) {
        const note = panelNote(
            'Your hidden and silenced rows could not be read, so some may be listed here. Nothing pops up until they are.'
        );
        note.dataset.overbidUnread = 'true';
        body.appendChild(note);
    }
    if (unknownNote) body.appendChild(unknownNote);
    const hiddenFresh = showHidden ? hiddenRows.filter((row) => !row.probable) : [];
    const hiddenProbable = showHidden ? hiddenRows.filter((row) => row.probable) : [];
    const drawn = [...rows, ...hiddenFresh];
    const drawnProbable = [...probableRows, ...hiddenProbable];
    if (!drawn.length && !drawnProbable.length) {
        body.appendChild(
            panelNote(
                options.loading
                    ? 'Checking your listings…'
                    : hiddenRows.length
                      ? 'All overbid items are hidden.'
                      : 'Nothing is undercut or outbid right now.'
            )
        );
        return;
    }

    if (drawn.length) drawGroup(body, drawn, hiddenRows, showHidden, options, false);
    if (drawnProbable.length) {
        const { button, note } = noteToggle(
            'probable',
            'Probably overbid',
            'The price in front of these is older than 15 minutes, so they may have changed since.',
            options
        );
        const heading = document.createElement('div');
        heading.dataset.overbidProbableHeading = 'true';
        heading.appendChild(button);
        Object.assign(heading.style, { marginTop: '4px', fontWeight: 'bold' });
        body.appendChild(heading);
        if (note) body.appendChild(note);
        drawGroup(body, drawnProbable, hiddenRows, showHidden, options, true);
    }
}

/**
 * Draw one table of rows.
 * @param {HTMLElement} body - Panel body
 * @param {Object[]} drawn - The rows of this group, hidden ones included when they are being shown
 * @param {Object[]} hiddenRows - Every hidden row
 * @param {boolean} showHidden - Whether hidden rows are drawn
 * @param {Object} options - See {@link drawOverbidTable}
 * @param {boolean} probable - Draw the group of old figures, with an age column
 */
function drawGroup(body, drawn, hiddenRows, showHidden, options, probable) {
    const table = document.createElement('table');
    if (probable) table.dataset.overbidProbableTable = 'true';
    else table.dataset.overbidTable = 'true';
    Object.assign(table.style, { width: '100%', borderCollapse: 'collapse' });

    const head = table.createTHead().insertRow();
    const heads = ['Item', 'Side', 'Overbid price', 'Your price'];
    if (probable) heads.push('Price age');
    for (const text of heads) {
        const cell = document.createElement('th');
        cell.textContent = text;
        Object.assign(cell.style, {
            textAlign: text === 'Item' || text === 'Side' ? 'left' : 'right',
            color: MUTED,
            fontWeight: 'normal',
            padding: '2px 6px',
        });
        head.appendChild(cell);
    }

    const tbody = table.createTBody();
    for (const row of drawn) {
        const isHidden = showHidden && hiddenRows.includes(row);
        const tr = tbody.insertRow();
        tr.dataset.listingId = String(row.id);
        if (isHidden) {
            tr.dataset.overbidHidden = 'true';
            tr.style.opacity = '0.5';
        }

        const nameCell = tr.insertCell();
        const onPress = isHidden ? options.onUnhide : options.onHide;
        if (onPress) {
            const control = document.createElement('span');
            control.setAttribute('role', 'button');
            control.dataset[isHidden ? 'overbidUnhide' : 'overbidHide'] = 'true';
            control.textContent = isHidden ? '↺' : '✕';
            control.title = isHidden
                ? row.silenced
                    ? 'Stop silencing this listing'
                    : 'Show this item in the table again'
                : 'Hide this item from the table';
            Object.assign(control.style, { color: MUTED, cursor: 'pointer', marginRight: '6px' });
            control.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                onPress(row);
            });
            nameCell.appendChild(control);
        }
        const link = document.createElement('a');
        link.appendChild(itemLabel(row.itemHrid, rowLabel(row)));
        link.href = '#';
        link.dataset.itemHrid = row.itemHrid;
        link.dataset.enhancementLevel = String(row.enhancementLevel);
        link.title = 'Open this item on the marketplace';
        Object.assign(link.style, { color: ACCENT, textDecoration: 'underline', cursor: 'pointer' });
        link.addEventListener('click', (event) => {
            event.preventDefault();
            navigateToMarketplace(row.itemHrid, row.enhancementLevel);
        });
        nameCell.appendChild(link);

        tr.insertCell().textContent = row.isSell ? 'Sell' : 'Buy';
        const best = tr.insertCell();
        best.textContent = formatKMB3Digits(row.bestPrice);
        best.title = String(row.bestPrice);
        const yours = tr.insertCell();
        yours.textContent = formatKMB3Digits(row.price);
        yours.title = String(row.price);
        best.style.textAlign = 'right';
        yours.style.textAlign = 'right';
        if (probable) {
            const age = tr.insertCell();
            age.dataset.overbidAge = 'true';
            age.textContent = formatFigureAge(row.ageMs);
            age.style.textAlign = 'right';
        }

        for (const cell of tr.cells) cell.style.padding = '2px 6px';
    }

    body.appendChild(table);
}

class OverbidPanel {
    constructor() {
        this.cleanup = createCleanupRegistry();
        this.panel = null;
        /** The beaten listings from the last update; the panel draws from this */
        this.rows = [];
        /** Listings beaten by a figure older than the freshness bar; drawn, but never announced or dismissed */
        this.probableRows = [];
        /** Active listings with no usable figure, named in the note */
        this.unknownRows = [];
        /** Beaten listings the player hid, as of the last update; not counted, not announced, not dismissed */
        this.hiddenRows = [];
        /** Hidden keys (see {@link hiddenKey}) of the character in {@link hiddenOwner}, oldest first */
        this.hidden = new Set();
        /** Whose hidden set is in memory; null until it has been loaded */
        this.hiddenOwner = null;
        /**
         * Hides and unhides not yet known to have landed, per character: key → `{hidden}`, oldest change first.
         * A save folds these into whatever is stored by the time it writes, so another tab's hides survive, and a
         * change stays until a write carrying it commits, so a refused write goes out with the next one.
         * @type {Map<string, ReturnType<typeof createOwedEdits>>}
         */
        this.hiddenUnsaved = new Map();
        /** Keys set or cleared by the player since the last storage read began; a prune never judges them */
        this.touchedKeys = new Set();
        /** Draw the hidden rows too. In memory only */
        this.showHidden = false;
        /** The explanations opened from their labels (see {@link noteToggle}). In memory only */
        this.openNotes = new Set();
        /** Silenced listings (see the module note) of {@link silencedOwner}: id string → entry */
        this.silenced = new Map();
        /** Whose silences are in memory; null until loaded or set */
        this.silencedOwner = null;
        /** The character whose silences have been read from storage; a failed read leaves it unset */
        this.silencedLoadedFor = null;
        /** The character whose silence read has answered, well or not, so the table never draws before that */
        this.silencedTriedFor = null;
        /** The character whose hidden keys have been read from storage; a failed read leaves it unset */
        this.hiddenReadFor = null;
        /** Set while a failed read is being tried again */
        this.rereading = false;
        /** Listing ids the player closed the panel on, so they are not announced again until resolved */
        this.dismissed = new Set();
        /** Whether the panel is open because this module (or the button) opened it and has not seen it close */
        this.wasOpen = false;
        /** Opened on demand: stays open when nothing is beaten */
        this.manual = false;
        /** Active listings with no usable figure, as of the last update */
        this.unknown = 0;
        /** Every Overbid tab injected, one per tab strip: the popout and the full page can each mount one */
        this.openButtons = new Set();
        this.isInitialized = false;
        this.generation = 0;
        this.sightingTimer = null;
        /** `itemHrid:level` keys already asked for, so an unknown item is not asked for again */
        this.requestedSightings = new Set();
        /**
         * The character whose hidden keys were last pruned against a login snapshot. Kept through
         * `disable()`, so turning the setting off and on again mid-session does not prune a temporarily
         * canceled listing's hide, while the first start after switching to another character still does.
         */
        this.prunedOwner = null;
        /** Whether the login watch below is attached; it outlives `disable()` on purpose */
        this.loginWatch = false;
    }

    /**
     * Forget the prune marker on every login, including those that happen while the panel is turned
     * off, so the next start for a character that logged in again prunes against its fresh listings.
     * Attached once and never removed.
     */
    watchLogins() {
        if (this.loginWatch) return;
        this.loginWatch = true;
        dataManager.on('character_initialized', () => {
            this.prunedOwner = null;
        });
    }

    /**
     * Start watching listings and prices.
     * @returns {Promise<void>}
     */
    async initialize() {
        this.watchLogins();
        if (this.isInitialized) return;
        if (!config.getSetting(SETTING)) return;
        this.isInitialized = true;

        // The tab's own toggle: opens or expands the table whether or not
        // anything is beaten, and closing is the same as pressing X
        registerCommand({
            name: 'Overbid table',
            hint: 'Your listings that someone has since beaten',
            run: () => this.toggleFromTab(),
        });

        this.panel = createPanel({
            id: PANEL_ID,
            title: 'Overbid table',
            size: { width: 400, height: 220 },
            draw: (body) => {
                drawOverbidTable(body, this.rows, this.unknown, {
                    hiddenRows: this.hiddenRows,
                    probableRows: this.probableRows,
                    loading: this.silencedTriedFor !== currentOwner(),
                    unread: this.silencedTriedFor === currentOwner() && !this.rowStateRead(),
                    unknownRows: this.unknownRows,
                    showHidden: this.showHidden,
                    onHide: (row) => this.setHidden(row, true),
                    onUnhide: (row) => {
                        if (row.silenced) this.unsilenceListing(row.id);
                        if (this.hidden.has(hiddenKey(row))) this.setHidden(row, false);
                    },
                    onToggleHidden: () => {
                        this.showHidden = !this.showHidden;
                        this.panel?.render();
                    },
                    openNotes: this.openNotes,
                    onToggleNote: (id) => {
                        if (!this.openNotes.delete(id)) this.openNotes.add(id);
                        this.panel?.render();
                        // The redraw replaced the button that was pressed; a keyboard user stays on it
                        document.querySelector(`#toolasha-${PANEL_ID}-panel [data-overbid-note="${id}"]`)?.focus();
                    },
                });
            },
        });

        const handler = () => this.update();
        const loginHandler = async () => {
            const generation = this.generation;
            // Judged against the listings as they stand now, not as they stand once the read returns
            const live = this.liveHiddenKeys();
            const loaded = await this.loadHidden();
            if (generation !== this.generation) return;
            await this.loadSilenced();
            if (generation !== this.generation) return;
            this.pruneHidden(live, loaded, this.liveHiddenKeys());
            this.prunedOwner = this.hiddenOwner;
            this.update();
        };
        const listingsHandler = () => {
            this.update();
            this.requestMissingSightings();
        };
        dataManager.on('character_initialized', loginHandler);
        dataManager.on('market_listings_updated', listingsHandler);
        marketAPI.on(handler);
        this.cleanup.registerCleanup(() => {
            dataManager.off('character_initialized', loginHandler);
            dataManager.off('market_listings_updated', listingsHandler);
            marketAPI.off(handler);
        });

        // An observation ages out without any event announcing it; reading memory is cheap
        // Turning pooled history on mid-session should fetch the missing sightings without waiting for a listing event
        // Marks made under an earlier setting say nothing about the observations now held, so a change forgets them
        const offPooled = config.onSettingChange(POOLED_SETTING, () => {
            this.requestedSightings.clear();
            this.requestMissingSightings();
        });
        this.cleanup.registerCleanup(() => offPooled?.());

        this.cleanup.registerInterval(setInterval(handler, RECHECK_MS), 'overbidPanel:recheck');

        this.addOpenButton();

        const switching = () => this.disable();
        dataManager.on('character_switching', switching);
        this.cleanup.registerCleanup(() => dataManager.off('character_switching', switching));
        this.update();
        const live = this.liveHiddenKeys();
        const generation = this.generation;
        const loaded = await this.loadHidden();
        if (!this.isInitialized || generation !== this.generation) return;
        await this.loadSilenced();
        if (!this.isInitialized || generation !== this.generation) return;
        // A start that follows a login (the registry may start this after `character_initialized` fired)
        // prunes once; a later start for the same character is a settings toggle and leaves the hides alone
        if (this.prunedOwner !== this.hiddenOwner) {
            this.pruneHidden(live, loaded, this.liveHiddenKeys());
            this.prunedOwner = this.hiddenOwner;
        }
        this.update();
    }

    /**
     * Read this character's hidden keys from storage. The character is captured before the read and checked
     * after it, so a read that resolves after a switch never lands on the new character.
     * @returns {Promise<string[]>} The keys read from storage (empty when the read failed or went stale),
     *   so a prune can judge only those and leave a hide made while the read was in flight alone
     */
    async loadHidden() {
        const owner = currentOwner();
        const generation = this.generation;
        this.touchedKeys.clear();
        try {
            const probed = await storage.tryGet(hiddenStorageKey(owner), HIDDEN_STORE);
            if (!probed) throw new Error('the read failed');
            if (generation !== this.generation || owner !== currentOwner()) return [];
            const saved = probed.found ? probed.value : [];
            const keys = Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : [];
            // Anything hidden while the read was in flight is kept
            const merged = new Set([...keys, ...(this.hiddenOwner === owner ? this.hidden : [])]);
            // A hide or unhide made here whose write has not landed is still this tab's choice
            for (const [key, hidden] of this._owedHides(owner).entries()) {
                if (hidden) merged.add(key);
                else merged.delete(key);
            }
            this.hidden = new Set([...merged].slice(-MAX_HIDDEN));
            this.hiddenOwner = owner;
            this.hiddenReadFor = owner;
            return keys.filter((key) => !this.touchedKeys.has(key));
        } catch (error) {
            console.error('[OverbidPanel] Loading hidden items failed:', error);
            // The table still works without the stored set, but says so and pops up for nothing
            if (generation === this.generation && owner === currentOwner() && this.hiddenOwner !== owner) {
                this.hidden = new Set();
                this.hiddenOwner = owner;
            }
            return [];
        }
    }

    /**
     * Read this character's silences from storage. The character and session are captured before the read
     * and checked after it, so a read resolving after a switch never lands on the new character. A silence
     * made while the read was in flight stays.
     * @returns {Promise<void>}
     */
    async loadSilenced() {
        const owner = currentOwner();
        const generation = this.generation;
        let loaded = new Map();
        let read = false;
        try {
            const probed = await storage.tryGet(silencedStorageKey(owner), SILENCED_STORE);
            if (probed) {
                read = true;
                if (probed.found) loaded = readSilenced(probed.value);
            }
        } catch (error) {
            console.error('[OverbidPanel] Loading silenced listings failed:', error);
        }
        if (generation !== this.generation || owner !== currentOwner()) return;
        const inMemory = this.silencedOwner === owner ? this.silenced : new Map();
        this.silenced = new Map([...loaded, ...inMemory]);
        this.silencedOwner = owner;
        this.silencedTriedFor = owner;
        if (read) this.silencedLoadedFor = owner;
    }

    /**
     * Whether both the hidden rows and the silences of this character have been read.
     * @returns {boolean}
     */
    rowStateRead() {
        const owner = currentOwner();
        return this.hiddenReadFor === owner && this.silencedLoadedFor === owner;
    }

    /**
     * Read again whichever of the two could not be read, and redraw once both have been.
     * @returns {Promise<void>}
     */
    async rereadRowState() {
        if (this.rereading) return;
        this.rereading = true;
        const generation = this.generation;
        try {
            if (this.hiddenReadFor !== currentOwner()) await this.loadHidden();
            if (generation !== this.generation) return;
            if (this.silencedLoadedFor !== currentOwner()) await this.loadSilenced();
            if (generation !== this.generation) return;
            if (this.rowStateRead()) this.update();
        } finally {
            this.rereading = false;
        }
    }

    /**
     * Whether {@link isListingSilenced} can answer for this character: false while the silences have not been
     * read, when a "not silenced" answer says nothing.
     * @returns {boolean}
     */
    silencesLoaded() {
        return this.silencedLoadedFor === currentOwner();
    }

    /**
     * Write silence changes for one character inside one read-modify-write, so another tab's silences
     * survive, and drop stored entries whose listing is gone.
     * @param {string} owner - Whose silences
     * @param {Array<[string, Object|null, Object?]>} edits - `[id, entry]` to set, or `[id, null]` to remove.
     *   A third item is the record this tab decided about (an automatic edit): the edit applies only while the
     *   stored record still equals it, otherwise another tab wrote a newer one and that record is adopted here.
     *   Explicit silence and unsilence carry none and are last-writer-wins.
     * @returns {Promise<void>}
     */
    async saveSilenced(owner, edits) {
        const live = this.liveActiveIds();
        const generation = this.generation;
        let mismatched = [];
        const same = (a, b) =>
            a && b && a.beatenBy === b.beatenBy && a.ownPrice === b.ownPrice && a.side === b.side && a.at === b.at;
        try {
            const result = await storage.update(
                silencedStorageKey(owner),
                (current) => {
                    const next =
                        current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
                    const touched = new Set(edits.map(([id]) => id));
                    mismatched = [];
                    for (const [id, entry, expect] of edits) {
                        if (expect && !same(next[id], expect)) {
                            mismatched.push(id);
                            continue;
                        }
                        if (entry) next[id] = entry;
                        else delete next[id];
                    }
                    if (live)
                        for (const id of Object.keys(next)) if (!touched.has(id) && !live.has(id)) delete next[id];
                    return next;
                },
                SILENCED_STORE
            );
            if (!result || !mismatched.length) return;
            if (generation !== this.generation || owner !== currentOwner() || this.silencedOwner !== owner) return;
            const stored = readSilenced(result.value);
            for (const id of mismatched) {
                if (stored.has(id)) this.silenced.set(id, stored.get(id));
                else this.silenced.delete(id);
            }
            this.update();
        } catch (error) {
            console.error('[OverbidPanel] Saving silenced listings failed:', error);
        }
    }

    /**
     * The ids (as strings) of the active listings right now, or null while the character's data has not loaded.
     * @returns {Set<string>|null}
     */
    liveActiveIds() {
        if (!dataManager.characterData) return null;
        const listings = dataManager.getMarketListings();
        if (!Array.isArray(listings)) return null;
        return new Set(listings.filter((l) => l?.status === ACTIVE_STATUS).map((l) => String(l.id)));
    }

    /**
     * Silence one listing: it leaves the count, the announcements and the auto-open, and shows only under
     * "Show hidden". It stays quiet until the listing is beaten by a strictly better price than `beatenBy`
     * (higher for a buy, lower for a sell), and ends when the listing closes, is cancelled or is repriced.
     * @param {number|string} listingId - The listing's id as the game sends it
     * @param {{beatenBy?: number}} [options] - The price it was beaten by; defaults to the panel's current figure.
     *   A listing not beaten right now and given none is held with `beatenBy: null`: the first overbid seen
     *   is recorded as its price without an alert
     * @returns {boolean} True when silenced; false for an unknown or inactive listing, a bad id or price, or
     *   when the panel is off
     */
    silenceListing(listingId, { beatenBy } = {}) {
        const isId =
            (typeof listingId === 'number' && Number.isFinite(listingId)) ||
            (typeof listingId === 'string' && listingId);
        if (!isId || !this.isInitialized || !this.panel) return false;
        const owner = currentOwner();
        if (this.silencedOwner !== null && this.silencedOwner !== owner) return false;
        if (beatenBy !== undefined && beatenBy !== null && !(Number.isFinite(beatenBy) && beatenBy > 0)) return false;
        const id = String(listingId);
        const listing = (dataManager.getMarketListings() || []).find(
            (l) => l?.status === ACTIVE_STATUS && l.itemHrid && String(l.id) === id
        );
        if (!listing || !Number.isFinite(listing.price)) return false;
        let classification;
        try {
            classification = currentClassification();
        } catch (error) {
            console.error('[OverbidPanel] Checking listings failed:', error);
            return false;
        }
        const row = [...classification.beaten, ...classification.probable].find((r) => String(r.id) === id);
        // Not beaten and nothing given: held with no price yet, the first overbid seen is recorded quietly
        const recorded = beatenBy ?? row?.bestPrice ?? null;
        const entry = {
            beatenBy: recorded,
            side: listing.isSell === true ? 'sell' : 'buy',
            ownPrice: listing.price,
            at: Date.now(),
        };
        this.silencedOwner = owner;
        this.silenced.set(id, entry);
        this.saveSilenced(owner, [[id, entry]]);
        this.update();
        return true;
    }

    /**
     * End a silence and let the listing show (and announce) again.
     * @param {number|string} listingId - The listing's id
     * @returns {boolean} True when a silence was removed
     */
    unsilenceListing(listingId) {
        const owner = currentOwner();
        const id = String(listingId);
        if (this.silencedOwner !== owner || !this.silenced.delete(id)) return false;
        this.saveSilenced(owner, [[id, null]]);
        this.update();
        return true;
    }

    /**
     * Whether a listing is silenced right now.
     * @param {number|string} listingId - The listing's id
     * @returns {boolean}
     */
    isListingSilenced(listingId) {
        return this.silencedOwner === currentOwner() && this.silenced.has(String(listingId));
    }

    /**
     * Drop the silences that have ended and answer which listings are silenced now. A silence ends when its
     * listing is no longer active (checked only once the character's data has loaded), when its own price
     * changed, or when it is beaten by a strictly better price than the recorded one.
     * @param {ReturnType<typeof classifyListings>} classification - The current classification
     * @returns {Set<string>} Ids (as strings) of the listings silenced now
     */
    applySilences(classification) {
        const quiet = new Set();
        if (!this.silenced.size) return quiet;
        const listings = dataManager.getMarketListings() || [];
        const loaded = Boolean(dataManager.characterData);
        const ended = [];
        const recorded = [];
        for (const [id, entry] of this.silenced) {
            const listing = listings.find((l) => l?.status === ACTIVE_STATUS && String(l.id) === id);
            if (!listing) {
                if (loaded) ended.push([id, entry]);
                else quiet.add(id);
                continue;
            }
            if (listing.price !== entry.ownPrice || (listing.isSell === true ? 'sell' : 'buy') !== entry.side) {
                ended.push([id, entry]);
                continue;
            }
            const row = [...classification.beaten, ...classification.probable].find((r) => String(r.id) === id);
            const fresh = classification.beaten.find((r) => String(r.id) === id);
            if (entry.beatenBy === null && fresh && Number.isFinite(fresh.bestPrice)) {
                const next = { ...entry, beatenBy: fresh.bestPrice };
                this.silenced.set(id, next);
                recorded.push([id, next, entry]);
            } else if (row && beatsSilence(entry, row.bestPrice)) {
                ended.push([id, entry]);
                continue;
            }
            quiet.add(id);
        }
        if (recorded.length) this.saveSilenced(this.silencedOwner, recorded);
        if (ended.length) {
            for (const [id] of ended) this.silenced.delete(id);
            this.saveSilenced(
                this.silencedOwner,
                ended.map(([id, entry]) => [id, null, entry])
            );
        }
        return quiet;
    }

    /**
     * One character's hides and unhides not yet known to have landed.
     * @param {string} owner - Whose hides
     * @returns {ReturnType<typeof createOwedEdits>}
     * @private
     */
    _owedHides(owner) {
        if (!this.hiddenUnsaved.has(owner)) this.hiddenUnsaved.set(owner, createOwedEdits());
        return this.hiddenUnsaved.get(owner);
    }

    /**
     * Note one hide or unhide as not yet saved, newest last.
     * @param {string} key - See {@link hiddenKey}
     * @param {boolean} hidden - True when the key was hidden, false when brought back
     */
    noteHiddenChange(key, hidden) {
        this._owedHides(this.hiddenOwner ?? currentOwner()).note(key, hidden);
    }

    /**
     * Write the hidden keys for the character they belong to: this tab's hides and unhides folded into the keys
     * stored by the time the write runs, inside the write's own transaction. The set was read once, so writing
     * the whole copy would undo a hide another tab (or a sync pull) saved since, and one written after a read
     * that failed (an empty set) would erase every stored hide.
     * @returns {Promise<void>}
     */
    async saveHidden() {
        if (this.hiddenOwner === null) return;
        const owner = this.hiddenOwner;
        const whole = [...this.hidden];
        // Nothing readable to fold into: this tab's whole set goes out, never its last change alone
        const save = this._owedHides(owner).take({
            shape: 'array',
            whole,
            apply: (held, landing) => {
                const next = held.filter((key) => typeof key === 'string' && !landing.has(key));
                for (const [key, hidden] of landing) if (hidden) next.push(key);
                return next.slice(-MAX_HIDDEN);
            },
        });
        try {
            await storage.set(hiddenStorageKey(owner), whole, HIDDEN_STORE, true, {
                fold: save.fold,
                onLanded: save.onLanded,
                retry: true,
            });
        } catch (error) {
            console.error('[OverbidPanel] Saving hidden items failed:', error);
        }
    }

    /**
     * The hidden keys of every active listing right now, or null while the character's data has not loaded
     * (before that `getMarketListings()` is an empty list too, and proves nothing).
     * @returns {Set<string>|null}
     */
    liveHiddenKeys() {
        if (!dataManager.characterData) return null;
        const listings = dataManager.getMarketListings();
        if (!Array.isArray(listings)) return null;
        return new Set(listings.filter((l) => l?.status === ACTIVE_STATUS && l.itemHrid).map((l) => hiddenKey(l)));
    }

    /**
     * Forget stored hidden keys with no active listing left. `live` is the snapshot taken before the storage
     * read began and `loaded` the keys that read returned: only loaded keys are judged, so a hide made while the
     * read was in flight (no listing was ever checked for it) and a listing canceled during it are both safe.
     * A key is forgotten only when it is absent from the listings both before and after the read: a listing
     * relisted during the read would otherwise lose its restored hide. A null snapshot (data not loaded) on
     * either side prunes nothing; a loaded empty one prunes every loaded key.
     * @param {Set<string>|null} live - Active-listing keys at snapshot time
     * @param {string[]} loaded - Keys read from storage
     * @param {Set<string>|null} liveAfter - Active-listing keys once the read returned
     */
    pruneHidden(live, loaded, liveAfter) {
        if (!live || !liveAfter || !loaded?.length || this.hiddenOwner !== currentOwner()) return;
        let changed = false;
        for (const key of loaded) {
            if (this.hidden.has(key) && !live.has(key) && !liveAfter.has(key)) {
                this.hidden.delete(key);
                this.noteHiddenChange(key, false);
                changed = true;
            }
        }
        if (changed) this.saveHidden();
    }

    /**
     * Hide or unhide an item and redraw. Not a dismissal.
     * @param {Object} row - A beaten listing
     * @param {boolean} hide - True to hide, false to bring back
     */
    setHidden(row, hide) {
        if (this.hiddenOwner === null) this.hiddenOwner = currentOwner();
        const key = hiddenKey(row);
        this.touchedKeys.add(key);
        if (hide) {
            this.hidden.delete(key);
            this.hidden.add(key);
            this.noteHiddenChange(key, true);
            while (this.hidden.size > MAX_HIDDEN) {
                const evicted = this.hidden.values().next().value;
                this.hidden.delete(evicted);
                this.noteHiddenChange(evicted, false);
            }
        } else {
            this.hidden.delete(key);
            this.noteHiddenChange(key, false);
        }
        this.saveHidden();
        this.update();
    }

    /**
     * Ask for pooled sightings of items that have none yet, after a listing change.
     *
     * Debounced so a burst of listing messages makes one refresh, and each item is asked for at most once
     * per session (an item the pooled dataset does not know would otherwise be asked for on every message).
     * The refresh itself is the shared one: it skips itself unless pooled history is on, reuses the history
     * client's cache, and does not overlap itself.
     */
    requestMissingSightings() {
        if (!config.getSetting(POOLED_SETTING)) return;
        const alerts = undercutAlerts();
        const items = alerts.distinctActiveItems();
        // A listing that left takes its mark with it, so a relisting starts a fresh life
        const activeKeys = new Set(items.map((item) => `${item.itemHrid}:${item.enhancementLevel}`));
        for (const key of this.requestedSightings) if (!activeKeys.has(key)) this.requestedSightings.delete(key);
        const now = Date.now();
        const missing = items.filter((item) => {
            const key = `${item.itemHrid}:${item.enhancementLevel}`;
            const seen = alerts.mooketObservations.get(key);
            // An old sighting proves nothing, so it counts as missing
            const usable = seen && Number.isFinite(seen.timestamp) && now - seen.timestamp <= marketAPI.CACHE_DURATION;
            return !usable && !this.requestedSightings.has(key);
        });
        if (!missing.length || this.sightingTimer !== null) return;
        this.scheduleSightingRefresh(this.generation);
    }

    /**
     * Schedule the debounced refresh. An item counts as requested only once a refresh that includes it has
     * actually started: a refresh already in flight captured its item list earlier and would skip a newer
     * item, so the call waits for it to settle and goes again.
     * @param {number} generation - The session this was scheduled in
     */
    scheduleSightingRefresh(generation) {
        this.sightingTimer = this.cleanup.scheduleTimeout(
            async () => {
                this.sightingTimer = null;
                if (generation !== this.generation) return;
                const alerts = undercutAlerts();
                if (alerts.mooketRefreshInFlight) {
                    this.scheduleSightingRefresh(generation);
                    return;
                }
                for (const item of alerts.distinctActiveItems()) {
                    this.requestedSightings.add(`${item.itemHrid}:${item.enhancementLevel}`);
                }
                try {
                    await alerts.refreshMooketObservations();
                } catch (error) {
                    console.error('[OverbidPanel] Refreshing pooled sightings failed:', error);
                }
                if (generation === this.generation) this.update();
            },
            SIGHTING_DEBOUNCE_MS,
            'overbidPanel:sightings'
        );
    }

    /**
     * Recompute who is beaten and show, refresh or hide the panel.
     */
    update() {
        // Until this character's hidden set is loaded nothing can be told apart from what the player hid
        if (!this.isInitialized || !this.panel || this.hiddenOwner !== currentOwner()) return;
        // Nor can a silenced listing be told apart from a beaten one before its silences are read
        if (this.silencedTriedFor !== currentOwner()) return;
        // A read that failed is tried again, and until it works nothing pops up
        const known = this.rowStateRead();
        if (!known) this.rereadRowState();
        const shownRows = this.rows;
        let classification;
        try {
            classification = currentClassification();
            const quiet = this.applySilences(classification);
            // A silenced listing is carried with the hidden rows, marked so its undo control ends the silence
            const isQuiet = (row) => quiet.has(String(row.id));
            const isHiddenRow = (row) => this.hidden.has(hiddenKey(row)) || isQuiet(row);
            this.rows = classification.beaten.filter((row) => !isHiddenRow(row));
            // Probable rows hide by the same key; hiding one never touches the dismissal bookkeeping
            const hiddenAmong = (list) =>
                list.filter(isHiddenRow).map((row) => (isQuiet(row) ? { ...row, silenced: true } : row));
            this.probableRows = classification.probable.filter((row) => !isHiddenRow(row));
            this.hiddenRows = [...hiddenAmong(classification.beaten), ...hiddenAmong(classification.probable)];
        } catch (error) {
            console.error('[OverbidPanel] Checking listings failed:', error);
            return;
        }

        this.unknown = classification.unknown;
        this.unknownRows = classification.unknownRows;

        // Open before and closed now, and not by us: the player closed it, which is a dismissal of what it showed
        if (this.wasOpen && !this.panel.isOpen()) {
            this.wasOpen = false;
            this.manual = false;
            for (const row of shownRows) this.dismissed.add(row.id);
        }

        // Forgotten only when the listing is gone or fresh evidence shows it competitive again, so being
        // beaten again is news. A figure gone stale or unknown proves nothing and must not reset a dismissal,
        // and a panel that hid itself for want of fresh evidence was never dismissed.
        for (const id of this.dismissed) {
            if (!classification.activeIds.has(id) || classification.settled.has(id)) this.dismissed.delete(id);
        }

        if (!this.hiddenRows.length) this.showHidden = false;
        // The title counts the fresh rows; probable and hidden ones are noted beside the count
        const notes = [];
        if (this.probableRows.length) notes.push(`${this.probableRows.length} probable`);
        if (this.hiddenRows.length) notes.push(`${this.hiddenRows.length} hidden`);
        const extra = notes.length ? `, ${notes.join(', ')}` : '';

        if (!this.rows.length) {
            this.panel.setTitle(notes.length ? `Overbid table (0${extra})` : 'Overbid table');
            // Open with only hidden rows left: stay open and offer them back rather than closing under the player.
            // Probable rows alone neither keep an auto-opened panel open nor open one: the pop-up keeps the fresh bar
            if ((this.manual || this.hiddenRows.some((row) => !row.probable)) && this.panel.isOpen()) {
                this.panel.render();
            } else {
                this.wasOpen = false;
                this.panel.hide({ remember: false });
            }
            return;
        }

        this.panel.setTitle(`Overbid table (${this.rows.length}${extra})`);
        // A listing of the item whose order book is on screen is one the player is looking at being beaten:
        // it never pops the panel and counts as seen, so leaving that page does not pop it either
        const viewed = viewedMarketItem();
        if (viewed) {
            for (const row of this.rows) {
                if (row.itemHrid === viewed.itemHrid && (row.enhancementLevel || 0) === viewed.enhancementLevel) {
                    this.dismissed.add(row.id);
                }
            }
        }
        const fresh = this.rows.some((row) => !this.dismissed.has(row.id));

        if (this.panel.isOpen()) {
            this.panel.render();
        } else if (fresh && known) {
            this.panel.show({ remember: false });
            this.wasOpen = true;
        }
    }

    /**
     * Open the table on demand, whether or not anything is beaten. Not a dismissal, and the automatic
     * pop-up keeps working afterwards.
     */
    openNow() {
        if (!this.isInitialized || !this.panel) return;
        this.manual = true;
        this.update();
        if (!this.panel.isOpen()) this.panel.show({ remember: false });
        this.panel.expand();
        this.wasOpen = true;
        this.panel.render();
    }

    /**
     * What the tab does: close the table when it is open and showing, otherwise open or expand it. Closing
     * from the tab is the same as pressing X, so it dismisses the rows currently shown.
     */
    toggleFromTab() {
        if (!this.isInitialized || !this.panel) return;
        if (this.panel.isOpen() && !this.panel.isMinimized()) {
            for (const row of this.rows) this.dismissed.add(row.id);
            this.wasOpen = false;
            this.manual = false;
            this.panel.hide({ remember: false });
            return;
        }
        this.openNow();
    }

    /**
     * Keep a small "Overbid" tab in the marketplace tab strip that opens the table.
     *
     * Cloned from one of the game's own tabs, chosen by role and by not carrying one of our markers rather
     * than by its label; the strip itself is found by the shared `visibleTabsContainer`.
     */
    addOpenButton() {
        const ensure = () => {
            const container = visibleTabsContainer();
            if (!container) return;
            if (container.querySelector('[data-mwi-overbid-tab="true"]')) return;
            const reference = Array.from(container.querySelectorAll('[role="tab"]')).find(
                (tab) => !tab.matches('[data-mwi-custom-tab], [data-mwi-tab-key], [data-mwi-shrine-tab]')
            );
            if (!reference) return;

            const tab = reference.cloneNode(true);
            tab.setAttribute('data-mwi-overbid-tab', 'true');
            tab.setAttribute('data-mwi-custom-tab', 'true');
            tab.classList.remove('Mui-selected');
            tab.setAttribute('aria-selected', 'false');
            tab.setAttribute('tabindex', '-1');
            const badge = tab.querySelector('[class*="TabsComponent_badge"]');
            if (badge) badge.textContent = 'Overbid';
            else tab.textContent = 'Overbid';
            tab.title = 'Show the listings of yours that are undercut or outbid';
            tab.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.toggleFromTab();
            });
            insertTabInOrder(container, tab, 'overbid');
            this.openButtons.add(tab);
        };

        // ensure() searches for the visible tab strip, so only wake for a change to a tab strip, or to the
        // marketplace itself (a strip that was mounted hidden shows up through its own content changing)
        const unwatch = createMutationWatcher(
            document.body,
            (mutations) => {
                if (mutationsTouchSelector(mutations, MARKET_TAB_WATCH_SEL)) ensure();
            },
            { childList: true, subtree: true }
        );
        this.cleanup.registerCleanup(() => {
            unwatch();
            for (const injected of this.openButtons) injected.remove();
            this.openButtons.clear();
        });
        ensure();
    }

    /**
     * Tear everything down.
     */
    disable() {
        unregisterCommand('Overbid table');
        this.cleanup.cleanupAll();
        this.panel?.destroy();
        this.panel = null;
        this.rows = [];
        this.probableRows = [];
        this.unknownRows = [];
        this.hiddenRows = [];
        this.hidden = new Set();
        this.hiddenOwner = null;
        // Stored silences stay; only the in-memory copy goes, and a re-enable reads them again
        this.silenced = new Map();
        this.silencedOwner = null;
        this.silencedLoadedFor = null;
        this.silencedTriedFor = null;
        this.hiddenReadFor = null;
        this.rereading = false;
        this.touchedKeys = new Set();
        this.showHidden = false;
        this.openNotes.clear();
        this.dismissed.clear();
        this.wasOpen = false;
        this.manual = false;
        this.unknown = 0;
        this.requestedSightings.clear();
        this.sightingTimer = null;
        this.generation += 1;
        this.isInitialized = false;
    }
}

const overbidPanel = new OverbidPanel();

config.onSettingChange(SETTING, (value) => {
    if (value) {
        overbidPanel.initialize();
    } else {
        overbidPanel.disable();
    }
});

export default overbidPanel;
