/**
 * A dot on the left of each inventory tile the action queue will use: crafting inputs, the item upgraded, enhanced
 * or alchemized, catalysts, protections, enhancing materials, coin fees and dungeon entry keys.
 *
 * Counted rows come from `calculateQueuedMaterialsForAction` and rows without a max count from
 * `unlimitedRowInputs`; the alchemy coin fee and the entry key are added here, since neither of those reads them.
 * A key gets no figure: one is spent per chest, and a run pays a varying number of chests.
 * The queue is read once per change; a tile costs one lookup. An enhanced copy is its own stock, so a +5 row dots
 * the +5 tile only.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import { calculateQueuedMaterialsForAction, unlimitedRowInputs } from '../../utils/material-calculator.js';
import { getAlchemyCoinCost, getAlchemyTypeFromActionHrid } from '../../utils/alchemy-fees.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { entryKeyFor } from '../../utils/key-ledger.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { formatWithSeparator } from '../../utils/formatters.js';

const SETTING = 'inventory_queueDots';
const DOT_CLASS = 'toolasha-queue-dot';
const PROVIDER = 'queue-dots';
const TILE_SELECTOR = '[class*="Inventory_items"] [class*="Item_itemContainer"]';
/** Not the teal or orange of the other item dots, the watchlist's green, or gray */
const DOT_COLOR = '#ff4fa3';
const COIN_HRID = '/items/coin';
/** One finished action sends several messages; they share one redraw */
const SWEEP_DELAY_MS = 100;
const EVENTS = [
    'actions_updated',
    'action_completed',
    'items_updated',
    'consumables_updated',
    'character_initialized',
    'character_switched',
];

/** {need: Map, atMost: Set, keys: Set, endless: Set, held: Map}, all keyed `hrid` or `hrid@level`; null until a tile asks after a change */
let stock = null;
let sweepTimer = null;
let unsubscribers = [];

/** What the queue will use and what the bag holds, read now; a failed read is logged once and marks nothing */
function readStockSafely() {
    try {
        return readStock();
    } catch (error) {
        console.error('[QueueDots] Reading the queue failed:', error);
        return { need: new Map(), atMost: new Set(), keys: new Set(), endless: new Set(), held: new Map() };
    }
}

function readStock() {
    const need = new Map(calculateQueuedMaterialsForAction(null));
    const endless = unlimitedRowInputs({ upgradeStackOnly: true });
    /** Stacks whose counted figure is a ceiling: a catalyst or protection is not spent every action */
    const atMost = new Set();
    /** Entry keys: one goes per chest, so a run's count is not known ahead */
    const keys = new Set();

    for (const action of dataManager.getCurrentActions?.() || []) {
        if (!action || action.isDone) continue;
        const left = action.hasMaxCount ? action.maxCount - action.currentCount : Infinity;
        if (!(left > 0)) continue;
        const add = (hrid, perAction) => {
            if (!hrid || !(perAction > 0)) return;
            if (left === Infinity) endless.add(hrid);
            else need.set(hrid, (need.get(hrid) || 0) + perAction * left);
        };
        const { itemHrid } = parseItemHash(action.primaryItemHash);
        const alchemy = String(action.actionHrid).startsWith('/actions/alchemy/');
        const enhancing = String(action.actionHrid).startsWith('/actions/enhancing/');
        if (alchemy || enhancing) {
            const spare = parseItemHash(action.secondaryItemHash);
            if (spare.itemHrid) atMost.add(stockKey(spare.itemHrid, spare.level));
        }
        // An enhance stops at its target, so its materials are a ceiling too
        if (enhancing) {
            for (const cost of dataManager.getItemDetails?.(itemHrid)?.enhancementCosts || [])
                atMost.add(cost.itemHrid);
        }
        const type = alchemy ? getAlchemyTypeFromActionHrid(action.actionHrid) : null;
        if (type && itemHrid) add(COIN_HRID, getAlchemyCoinCost(dataManager.getItemDetails?.(itemHrid), type));
        const dungeon = dataManager.getActionDetails?.(action.actionHrid)?.combatZoneInfo?.dungeonInfo;
        const key = dungeon && (dungeon.keyItemHrid || entryKeyFor(action.actionHrid));
        if (key) keys.add(key);
    }

    const held = new Map();
    for (const item of dataManager.getInventory?.() || []) {
        if (!item || (item.itemLocationHrid || '/item_locations/inventory') !== '/item_locations/inventory') continue;
        const key = stockKey(item.itemHrid, Number(item.enhancementLevel) || 0);
        held.set(key, (held.get(key) || 0) + (Number(item.count) || 0));
    }
    return { need, atMost, keys, endless, held };
}

function stockKey(hrid, level) {
    return level > 0 ? `${hrid}@${level}` : hrid;
}

/** The hover's one line, or null when the queue does not use this stack */
function lineFor(key) {
    if (stock.endless.has(key)) return 'Your queue uses this until it runs out.';
    const need = Math.ceil(stock.need.get(key) || 0);
    if (!(need > 0)) return stock.keys.has(key) ? "Your queue's dungeon runs use this." : null;
    const held = stock.held.get(key) || 0;
    const figure = `${stock.atMost.has(key) ? 'up to ' : ''}${formatWithSeparator(need)}`;
    return need > held
        ? `Your queue needs ${figure}, you hold ${formatWithSeparator(held)}.`
        : `Your queue uses ${figure} of the ${formatWithSeparator(held)} you hold.`;
}

function createDot() {
    const dot = document.createElement('div');
    dot.className = DOT_CLASS;
    Object.assign(dot.style, {
        position: 'absolute',
        // Below the enhancement level and the watchlist dot, above the price badge
        top: '15px',
        left: '3px',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        background: DOT_COLOR,
        // The price badges' layer: any higher and a row scrolled up under the sticky tab bar shows through it
        zIndex: '1',
    });
    return dot;
}

/** @param {HTMLElement} tile - One inventory tile */
function markTile(tile) {
    const existing = tile.querySelector(`.${DOT_CLASS}`);
    const hrid = itemHridFromIcon(tile, dataManager.getInitClientData?.()?.itemDetailMap);
    let line = null;
    if (hrid) {
        stock ??= readStockSafely();
        const shown = tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '';
        line = lineFor(stockKey(hrid, Number(shown.replace(/\D/g, '')) || 0));
    }
    if (!line) {
        existing?.remove();
        return;
    }
    let dot = existing;
    if (!dot) {
        // Inside the clickable item, so a click on the dot opens the item as it did
        const host = tile.querySelector('[class*="Item_item__"]') || tile;
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        dot = host.appendChild(createDot());
    }
    if (dot.title !== line) dot.title = line;
}

function markTileSafely(tile) {
    try {
        markTile(tile);
    } catch (error) {
        console.error('[QueueDots] Tile failed:', error);
    }
}

function removeAllDots() {
    document.querySelectorAll(`.${DOT_CLASS}`).forEach((dot) => dot.remove());
}

/** The queue or the bag moved: read them again and redraw, after a pause */
function invalidate() {
    stock = null;
    if (sweepTimer !== null) return;
    sweepTimer = setTimeout(() => {
        sweepTimer = null;
        stock = null;
        document.querySelectorAll(TILE_SELECTOR).forEach(markTileSafely);
    }, SWEEP_DELAY_MS);
}

export default {
    name: 'Queue Dots',
    initialize: () => {
        if (!config.getSetting(SETTING) || unsubscribers.length) return;
        inventoryBadgeManager.registerProvider(PROVIDER, markTileSafely, 161);
        for (const event of EVENTS) {
            dataManager.on(event, invalidate);
            unsubscribers.push(() => dataManager.off(event, invalidate));
        }
        const onSwitching = () => {
            stock = null;
            removeAllDots();
        };
        dataManager.on('character_switching', onSwitching);
        unsubscribers.push(() => dataManager.off('character_switching', onSwitching));
        // The artisan rounding mode and the like move a counted row's figure
        for (const subscribe of [config.onAnySettingChange, config.onSettingsLoaded]) {
            const off = subscribe?.call(config, invalidate);
            if (off) unsubscribers.push(off);
        }
        invalidate();
    },
    cleanup: () => {
        clearTimeout(sweepTimer);
        sweepTimer = null;
        stock = null;
        unsubscribers.forEach((off) => off());
        unsubscribers = [];
        inventoryBadgeManager.unregisterProvider(PROVIDER);
        removeAllDots();
    },
};
