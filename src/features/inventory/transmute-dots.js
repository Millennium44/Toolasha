/**
 * A dot on inventory items where an alchemy action (transmute, coinify or decompose) beats selling by more than
 * your gold rate.
 *
 * The figure is the tooltip's best "Instead of selling" line, read through `alchemyBeatsSelling`
 * (one formula, never a second). Only +0 items get a dot, and none when no gold rate is set or the figure is
 * partial. The work is kept off the render path: a figure is worked out once per item per price snapshot,
 * and a sweep over the grid runs in short slices after a price, setting or inventory change.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import { alchemySetupSignature, itemAlchemyActions } from '../market/alchemy-instead-of-buying.js';
import { alchemyBeatsSelling, alchemyBeatsSellingText, heldCopiesGainText } from '../market/transmute-beats-selling.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';

const SETTING = 'inventory_transmuteDots';
const DOT_CLASS = 'toolasha-transmute-dot';
const PROVIDER = 'transmute-dots';
const TILE_SELECTOR = '[class*="Inventory_items"] [class*="Item_itemContainer"]';
/** A figure older than this is worked out again, so a gear or drink change the memo cannot see ages out */
const MEMO_TTL_MS = 60_000;
/** How long a burst of price notifications waits before one sweep */
const SWEEP_DELAY_MS = 400;
/** Most one slice of a sweep works before yielding */
const SLICE_BUDGET_MS = 6;
/** The dot's colour is the Labyrinth beacon dot's */
const DOT_COLOR = '#26d0aa';

/** hrid -> {epoch, at, win: {gainPerHour, actionType}|null} */
let memo = new Map();
/** Bumped by every event that can move a figure, so the memo is read as stale */
let epoch = 0;
/** Events after which the grid or the alchemy setup may have changed */
const SETUP_EVENTS = [
    'items_updated',
    'consumables_updated',
    'skills_updated',
    'house_rooms_updated',
    'talismans_updated',
    'buffs_updated',
    'consumable_buffs_updated',
    'guild_buffs_updated',
    'community_buffs_updated',
    'personal_buffs_updated',
    'achievement_buffs_updated',
    'equipment_buffs_updated',
];
/** The alchemy setup the memo's figures were worked out on */
let setupSeen = null;
let sweepTimer = null;
let sliceTimer = null;
/** Bumped on cleanup, so a sweep in flight stops */
let generation = 0;
let unsubscribers = [];

/**
 * The figure for one item, memoized for the current epoch.
 * @param {string} hrid
 * @returns {{gainPerHour: number, actionType: string}|null} The winning action over the gold rate, null for no dot
 */
function figureFor(hrid) {
    const hit = memo.get(hrid);
    if (hit && hit.epoch === epoch && Date.now() - hit.at < MEMO_TTL_MS) return hit.win;
    let win = null;
    try {
        if (itemAlchemyActions(hrid).length > 0) win = alchemyBeatsSelling(hrid);
    } catch (error) {
        console.error('[TransmuteDots] Figure failed for', hrid, error);
    }
    memo.set(hrid, { epoch, at: Date.now(), win });
    return win;
}

/** Whether a figure is held for this item and still current, so a provider call can draw without working */
function hasFreshFigure(hrid) {
    const hit = memo.get(hrid);
    return Boolean(hit && hit.epoch === epoch && Date.now() - hit.at < MEMO_TTL_MS);
}

/**
 * How many +0 copies of an item sit in the bag (equipped and enhanced copies are not offered for this).
 * @param {string} hrid
 * @returns {number}
 */
function heldPlain(hrid) {
    let held = 0;
    for (const item of dataManager.getInventory?.() || []) {
        if (!item || item.itemHrid !== hrid) continue;
        if ((item.itemLocationHrid || '/item_locations/inventory') !== '/item_locations/inventory') continue;
        if (Number(item.enhancementLevel) > 0) continue;
        held += Number(item.count) || 0;
    }
    return held;
}

/** Whether a tile shows an enhancement level above +0 */
function isEnhanced(itemElem) {
    const text = itemElem.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '';
    return /[1-9]/.test(text);
}

function hridOf(itemElem) {
    return itemHridFromIcon(itemElem, dataManager.getInitClientData?.()?.itemDetailMap);
}

/**
 * Draw, update or remove the dot on one tile.
 * @param {HTMLElement} itemElem
 * @param {{gainPerHour: number, gainPerUnit?: number, actionType: string}|null} win
 * @param {string} [hrid] - The tile's item, for the held copies line
 */
function paint(itemElem, win, hrid = '') {
    const existing = itemElem.querySelector(`.${DOT_CLASS}`);
    if (!win) {
        existing?.remove();
        return;
    }
    // The hourly rate assumes a copy for every attempt; the held line says what the bag itself is worth doing
    const heldLine = hrid ? heldCopiesGainText(win.gainPerUnit, heldPlain(hrid)) : '';
    const title = alchemyBeatsSellingText(win.gainPerHour, win.actionType) + (heldLine ? `\n${heldLine}` : '');
    if (existing) {
        existing.title = title;
        return;
    }
    if (getComputedStyle(itemElem).position === 'static') itemElem.style.position = 'relative';
    const dot = document.createElement('div');
    dot.className = DOT_CLASS;
    dot.title = title;
    Object.assign(dot.style, {
        position: 'absolute',
        top: '3px',
        right: '3px',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        background: DOT_COLOR,
        boxSizing: 'border-box',
        // The price badges' layer: any higher and a row scrolled up under the sticky tab bar shows through it
        zIndex: '1',
    });
    itemElem.appendChild(dot);
}

/**
 * One tile: its dot follows the memoized figure. A tile whose figure is not held yet is left for the sweep.
 * @param {HTMLElement} itemElem
 * @param {boolean} [work=false] - Work the figure out here (a sweep slice) rather than waiting for one
 * @returns {boolean} False when the figure was missing and not worked out
 */
function markTile(itemElem, work = false) {
    if (!config.getSetting(SETTING)) {
        itemElem.querySelector(`.${DOT_CLASS}`)?.remove();
        return true;
    }
    const hrid = hridOf(itemElem);
    if (!hrid || isEnhanced(itemElem)) {
        itemElem.querySelector(`.${DOT_CLASS}`)?.remove();
        return true;
    }
    if (!work && !hasFreshFigure(hrid)) return false;
    paint(itemElem, figureFor(hrid), hrid);
    return true;
}

/** Provider for the badge manager: tiles React rebuilt are drawn from the memo, or left to the sweep */
function provide(itemElem) {
    if (!markTile(itemElem)) scheduleSweep();
}

/** Run a sweep after a short wait; a burst of events shares one */
function scheduleSweep() {
    if (sweepTimer !== null) return;
    sweepTimer = setTimeout(() => {
        sweepTimer = null;
        sweep();
    }, SWEEP_DELAY_MS);
}

/** Work through the grid in short slices, so a first pass over hundreds of items never blocks a frame */
function sweep() {
    if (sliceTimer !== null) {
        clearTimeout(sliceTimer);
        sliceTimer = null;
    }
    // Gear, drinks, level or buffs moved: every figure in the memo is from the old setup
    const setup = alchemySetupSignature();
    if (setup !== setupSeen) {
        setupSeen = setup;
        epoch += 1;
    }
    const mine = generation;
    const tiles = [...document.querySelectorAll(TILE_SELECTOR)];
    let i = 0;
    const slice = () => {
        sliceTimer = null;
        if (mine !== generation) return;
        const started = Date.now();
        while (i < tiles.length) {
            const tile = tiles[i++];
            if (tile.isConnected) markTile(tile, true);
            if (Date.now() - started > SLICE_BUDGET_MS && i < tiles.length) {
                sliceTimer = setTimeout(slice, 0);
                return;
            }
        }
    };
    slice();
}

/** Something a figure depends on moved: the memo is stale, redraw after a pause */
function invalidate() {
    epoch += 1;
    scheduleSweep();
}

function removeAllDots() {
    document.querySelectorAll(`.${DOT_CLASS}`).forEach((dot) => dot.remove());
}

export default {
    name: 'Transmute Dots',
    initialize: () => {
        if (!config.getSetting(SETTING)) return;
        epoch += 1;
        inventoryBadgeManager.registerProvider(PROVIDER, provide, 160);
        const onPrices = () => invalidate();
        if (typeof marketAPI.on === 'function') {
            marketAPI.on(onPrices);
            unsubscribers.push(() => marketAPI.off?.(onPrices));
        }
        dataManager.on('market_item_values_updated', onPrices);
        unsubscribers.push(() => dataManager.off('market_item_values_updated', onPrices));
        // The inventory or the setup changed: new stacks and rebuilt tiles want a dot, and the sweep re-reads
        // the alchemy setup (worn gear, drinks, level, buffs) and drops every figure if it moved
        const onItems = () => scheduleSweep();
        for (const event of SETUP_EVENTS) {
            dataManager.on(event, onItems);
            unsubscribers.push(() => dataManager.off(event, onItems));
        }
        // The gold rate, the pricing mode and every other setting a figure reads
        const onSettings = () => {
            if (!config.getSetting(SETTING)) removeAllDots();
            invalidate();
        };
        const offSettings = config.onAnySettingChange?.(onSettings);
        if (offSettings) unsubscribers.push(offSettings);
        // A whole-map reload (sync pull, copying another character's settings, a character switch) fires no
        // per-key change, so the gold rate or pricing mode can move without the listener above hearing it
        const offLoaded = config.onSettingsLoaded?.(onSettings);
        if (offLoaded) unsubscribers.push(offLoaded);
        scheduleSweep();
    },
    cleanup: () => {
        generation += 1;
        clearTimeout(sweepTimer);
        clearTimeout(sliceTimer);
        sweepTimer = null;
        sliceTimer = null;
        unsubscribers.forEach((off) => off());
        unsubscribers = [];
        inventoryBadgeManager.unregisterProvider(PROVIDER);
        memo = new Map();
        setupSeen = null;
        removeAllDots();
    },
};
