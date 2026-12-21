/**
 * One dot on inventory items that are worth more than their sale, after your gold rate.
 *
 * Teal: an alchemy action (transmute, coinify or decompose) beats selling. The figure is the tooltip's best
 * "Instead of selling" line, read through `alchemyBeatsSelling`. Orange: crafting the held item into a product
 * (at +0, +5 or +7), or enhancing the held copy to +5 or +7, and selling that beats selling the item, read
 * through the tooltip's craft routes (`settleCraftDotRoutes`). Each figure has one formula, never a second.
 * A tile gets one dot: the higher gain per hour picks its color and the hover lists both, best first.
 *
 * Only +0 items get a dot, and none when no gold rate is set or a figure is partial. The work is kept off the
 * render path: an alchemy figure is worked out once per item per price snapshot in short slices; craft figures
 * are worked out one item at a time in the background, and a tile keeps its last dot until the new figure is in.
 * Each half has its own setting.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import estimatedListingAge from '../market/estimated-listing-age.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import { alchemySetupSignature, GOLD_RATE_SETTING, itemAlchemyActions } from '../market/alchemy-instead-of-buying.js';
import { alchemyBeatsSelling, alchemyBeatsSellingText, heldCopiesGainText } from '../market/transmute-beats-selling.js';
import {
    craftHeldBucket,
    craftRouteGainPerHour,
    craftSellState,
    hasCraftOrEnhanceRoute,
    settleCraftDotRoutes,
} from '../market/craft-instead-of-selling.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { formatKMB } from '../../utils/formatters.js';
import { queueAt } from '../../utils/order-book.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { yieldToEventLoop } from '../../utils/background-work.js';

const SETTING = 'inventory_transmuteDots';
const CRAFT_SETTING = 'inventory_craftDots';
const DOT_CLASS = 'toolasha-transmute-dot';
const PROVIDER = 'transmute-dots';
const TILE_SELECTOR = '[class*="Inventory_items"] [class*="Item_itemContainer"]';
/** A figure older than this is worked out again, so a gear or drink change the memo cannot see ages out */
const MEMO_TTL_MS = 60_000;
/** How long a burst of price notifications waits before one sweep */
const SWEEP_DELAY_MS = 400;
/** Most one slice of a sweep works before yielding */
const SLICE_BUDGET_MS = 6;
/** The alchemy dot's color is the Labyrinth beacon dot's */
const DOT_COLOR = '#26d0aa';
const CRAFT_DOT_COLOR = '#ff8c1a';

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

/** hrid -> {state, bucket, characterId, at, best}: the last craft figure, drawn until a newer one is in */
let craftMemo = new Map();
/** Items waiting for a craft figure */
const craftQueue = new Set();
/** The craft state the last sweep read (see `craftSellState`) */
let craftStateSeen = null;
/** The running queue worker's token; a new one (or null) stops the old loop */
let craftWorker = null;
/** The item the worker is on, so a sweep does not queue it again under the same state */
let craftInFlight = null;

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

/** Whether the orange half has anything to do at all: its setting, a market to sell on, a gold rate */
function wantsCraft() {
    return (
        Boolean(config.getSetting(CRAFT_SETTING)) &&
        !isIronCowCharacter() &&
        Number(config.getSetting(GOLD_RATE_SETTING)) > 0
    );
}

/** The craft figure held for an item of the character now playing, current or not */
function craftWinFor(hrid) {
    const entry = craftMemo.get(hrid);
    return entry && entry.characterId === dataManager.getCurrentCharacterId?.() ? entry.best : null;
}

/** The route with the most gain per hour, or null */
function bestPerHour(routes) {
    let best = null;
    for (const route of routes) {
        const gainPerHour = craftRouteGainPerHour(route);
        if (gainPerHour !== null && (!best || gainPerHour > best.gainPerHour)) best = { route, gainPerHour };
    }
    return best;
}

/** The hover's first line for a craft or enhance route */
function craftHeadline({ route, gainPerHour }) {
    const name = dataManager.getInitClientData?.()?.itemDetailMap?.[route.productHrid]?.name || 'its product';
    const what =
        route.kind === 'enhance'
            ? `Enhance to +${route.level}`
            : `Craft into ${name}${route.level > 0 ? `, enhance to +${route.level}` : ''}`;
    return `${what}: +${formatKMB(gainPerHour)}/hr over your gold rate`;
}

/**
 * What the held copies earn over selling them, only as far as they go: one craft takes several units, and a
 * stack short of one craft buys the rest.
 */
function craftHeldLine({ route }, held) {
    if (!(held > 0)) return '';
    if (route.kind === 'enhance') return heldCopiesGainText(route.margin, held);
    const perCraft = route.heldPerCraft;
    const short = route.boughtHeldPerProduct > 0;
    let used;
    if (short) {
        used = Math.min(held, perCraft * (route.coveredPerProduct / route.heldUnitsPerProduct));
    } else {
        used = Math.floor(held / perCraft + 1e-9) * perCraft;
    }
    if (!(used > 0)) return '';
    const gain = `+${formatKMB(route.margin * used)}`;
    const yours = `Your ${held.toLocaleString('en-US')}`;
    if (short) {
        const bought = Math.ceil(perCraft - used - 1e-9);
        return `${yours}: ${gain} over selling them (buying ${bought.toLocaleString('en-US')} more)`;
    }
    // Artisan makes the units per craft fractional; the count is a floor
    const whole = Math.floor(used + 1e-9);
    if (whole >= held) return `${yours}: ${gain} over selling them`;
    return `${yours}: ${gain} over selling the ${whole.toLocaleString('en-US')} used`;
}

/**
 * How many the product's best bid wants, only when an order book already in memory shows the same bid the
 * figure was worked out on. Nothing is requested.
 */
function bidWantedLine({ route }) {
    const listings = estimatedListingAge.cachedBookSide?.(route.productHrid, route.level, false)?.listings;
    const top = listings?.[0]?.price;
    if (!(top > 0) || calculatePriceAfterTax(top) !== route.productSale) return '';
    // The same depth reading the queue length display makes; past the visible window it is an estimate
    const { quantity, estimated } = queueAt(listings, top);
    if (!(quantity > 0)) return '';
    // A saved book keeps only its first rows: all of them at the bid means there may be more
    const cut = !estimated && listings.length >= 10 && listings[listings.length - 1].price === top;
    const how = estimated ? 'about ' : cut ? 'at least ' : '';
    return `Best bid last seen wants ${how}${Math.round(quantity).toLocaleString('en-US')}`;
}

/**
 * Draw, update or remove the dot on one tile.
 * @param {HTMLElement} itemElem
 * @param {{gainPerHour: number, gainPerUnit?: number, actionType: string}|null} win - The alchemy figure
 * @param {{route: Object, gainPerHour: number}|null} craft - The craft or enhance figure
 * @param {string} hrid - The tile's item, for the held copies line
 */
function paint(itemElem, win, craft, hrid) {
    const existing = itemElem.querySelector(`.${DOT_CLASS}`);
    if (!win && !craft) {
        existing?.remove();
        return;
    }
    // The hourly rate assumes a copy for every attempt; the held line says what the bag itself is worth doing
    const held = hrid ? heldPlain(hrid) : 0;
    const figures = [];
    if (win) {
        figures.push({
            gain: win.gainPerHour,
            color: DOT_COLOR,
            lines: [
                alchemyBeatsSellingText(win.gainPerHour, win.actionType),
                heldCopiesGainText(win.gainPerUnit, held),
            ],
        });
    }
    if (craft) {
        figures.push({
            gain: craft.gainPerHour,
            color: CRAFT_DOT_COLOR,
            lines: [craftHeadline(craft), craftHeldLine(craft, held), bidWantedLine(craft)],
        });
    }
    // Best first; the winner colors the dot
    figures.sort((a, b) => b.gain - a.gain);
    const title = figures
        .flatMap((figure) => figure.lines)
        .filter(Boolean)
        .join('\n');
    if (existing) {
        existing.title = title;
        existing.style.background = figures[0].color;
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
        background: figures[0].color,
        boxSizing: 'border-box',
        // The price badges' layer: any higher and a row scrolled up under the sticky tab bar shows through it
        zIndex: '1',
    });
    itemElem.appendChild(dot);
}

/**
 * One tile: its dot follows the figures held for its item.
 * @param {HTMLElement} itemElem
 * @param {'draw'|'sweep'|'repaint'} [mode='draw'] - `draw` never works a figure out; `sweep` works the alchemy
 *   figure out and queues a stale craft one; `repaint` draws a figure that has just arrived
 * @returns {boolean} False when a figure was missing and left for a sweep
 */
function markTile(itemElem, mode = 'draw') {
    const alchemy = Boolean(config.getSetting(SETTING));
    const craft = wantsCraft();
    const hrid = alchemy || craft ? hridOf(itemElem) : null;
    if (!hrid || isEnhanced(itemElem)) {
        itemElem.querySelector(`.${DOT_CLASS}`)?.remove();
        return true;
    }
    if (mode === 'draw' && alchemy && !hasFreshFigure(hrid)) return false;
    if (mode === 'sweep' && craft) queueCraft(hrid);
    paint(itemElem, alchemy ? figureFor(hrid) : null, craft ? craftWinFor(hrid) : null, hrid);
    const missing = craft && !craftMemo.has(hrid) && !craftQueue.has(hrid) && craftInFlight !== hrid;
    return !(mode === 'draw' && missing && hasCraftOrEnhanceRoute(hrid));
}

/** Provider for the badge manager: tiles React rebuilt are drawn from the memo, or left to the sweep */
function provide(itemElem) {
    if (!markTile(itemElem)) scheduleSweep();
}

/** Queue an item whose craft figure is missing or was worked out on another state or stack */
function queueCraft(hrid) {
    if (!hasCraftOrEnhanceRoute(hrid)) return;
    const held = heldPlain(hrid);
    if (!(held >= 1)) return;
    const entry = craftMemo.get(hrid);
    const current =
        entry &&
        entry.state === craftStateSeen &&
        entry.bucket === craftHeldBucket(hrid, held) &&
        entry.characterId === dataManager.getCurrentCharacterId?.();
    if (current || (craftInFlight === hrid && craftStateSeen === craftSellState())) return;
    craftQueue.add(hrid);
}

/** Never-worked-out items first, then the oldest figure, so frequent price updates cannot starve any */
function nextQueued() {
    let next = null;
    let oldest = Infinity;
    for (const hrid of craftQueue) {
        const entry = craftMemo.get(hrid);
        if (!entry) return hrid;
        if (entry.at < oldest) {
            oldest = entry.at;
            next = hrid;
        }
    }
    return next;
}

/** Redraw the tiles showing an item */
function repaint(hrid) {
    for (const tile of document.querySelectorAll(TILE_SELECTOR)) {
        if (hridOf(tile) === hrid) markTile(tile, 'repaint');
    }
}

function startCraftWorker() {
    if (craftWorker || craftQueue.size === 0) return;
    craftWorker = {};
    runCraftQueue(craftWorker);
}

/**
 * Work the queued items out one at a time, handing the main thread back before each.
 * @param {Object} token - This run's identity; cleanup drops it
 */
async function runCraftQueue(token) {
    try {
        for (;;) {
            await yieldToEventLoop();
            if (craftWorker !== token || !wantsCraft()) return;
            const hrid = nextQueued();
            if (!hrid) return;
            craftQueue.delete(hrid);
            const characterId = dataManager.getCurrentCharacterId?.();
            const state = craftSellState();
            const bucket = craftHeldBucket(hrid, heldPlain(hrid));
            let routes;
            craftInFlight = hrid;
            try {
                routes = await settleCraftDotRoutes(hrid);
            } catch (error) {
                console.error('[TransmuteDots] Craft figure failed for', hrid, error);
                routes = [];
            }
            if (craftWorker !== token) return;
            craftInFlight = null;
            if (!wantsCraft() || dataManager.getCurrentCharacterId?.() !== characterId) return;
            // Superseded: the tile keeps its last dot and a sweep queues the item again
            if (routes === null || craftSellState() !== state) {
                scheduleSweep();
                continue;
            }
            const before = craftMemo.get(hrid)?.best;
            const best = bestPerHour(routes);
            craftMemo.set(hrid, { state, bucket, characterId, at: Date.now(), best });
            if (before || best) repaint(hrid);
        }
    } catch (error) {
        console.error('[TransmuteDots] Craft queue failed:', error);
    } finally {
        if (craftWorker === token) craftWorker = null;
    }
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
    if (config.getSetting(SETTING)) {
        // Gear, drinks, level or buffs moved: every figure in the memo is from the old setup
        const setup = alchemySetupSignature();
        if (setup !== setupSeen) {
            setupSeen = setup;
            epoch += 1;
        }
    }
    try {
        craftStateSeen = wantsCraft() ? craftSellState() : null;
    } catch (error) {
        console.error('[TransmuteDots] Craft state failed:', error);
        craftStateSeen = null;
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
            if (tile.isConnected) markTile(tile, 'sweep');
            if (Date.now() - started > SLICE_BUDGET_MS && i < tiles.length) {
                sliceTimer = setTimeout(slice, 0);
                return;
            }
        }
        startCraftWorker();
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
        if (!config.getSetting(SETTING) && !config.getSetting(CRAFT_SETTING)) return;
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
            if (!config.getSetting(CRAFT_SETTING)) {
                craftQueue.clear();
                craftMemo.clear();
            }
            if (!config.getSetting(SETTING) && !config.getSetting(CRAFT_SETTING)) removeAllDots();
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
        craftMemo = new Map();
        craftQueue.clear();
        craftStateSeen = null;
        craftWorker = null;
        craftInFlight = null;
        removeAllDots();
    },
};
