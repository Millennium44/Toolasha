/**
 * Dots on inventory items that are worth more than their sale, after your gold rate.
 *
 * Teal: an alchemy action (transmute, coinify or decompose) beats selling. The figure is the tooltip's best
 * "Instead of selling" line, read through `alchemyBeatsSelling`. Orange: crafting the held item into a product
 * (at +0, +5 or +7), or enhancing the held copy to +5 or +7, and selling that beats selling the item, read
 * through the tooltip's craft routes (`settleCraftDotRoutes`). Each figure has one formula, never a second.
 * A player who sells by listing gets an orange dot only for a product with real buyers (`buyerBacking`).
 * A tile gets a dot for each that applies, the higher gain per hour on top; either one's hover lists both, best first.
 *
 * A price move alone is followed at most once per `PRICE_GAP_MS`; anything else is followed at once.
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
import {
    alchemySetupSignature,
    GOLD_RATE_SETTING,
    itemAlchemyActions,
    pricingSignature,
} from '../market/alchemy-instead-of-buying.js';
import { alchemyBeatsSelling, alchemyBeatsSellingText, heldCopiesGainText } from '../market/transmute-beats-selling.js';
import {
    beatsSellingHourText,
    boundCraftRouteHour,
    measureItem,
    VOLUME_DWELL_MS,
} from '../market/alchemy-hour-bound.js';
import {
    craftHeldBucket,
    craftRouteGainPerHour,
    craftSellStateParts,
    hasCraftOrEnhanceRoute,
    openCraftDotPass,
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
/** Least time between two reworks of the craft figures when only prices moved */
const PRICE_GAP_MS = 30_000;

/** hrid -> {epoch, at, characterId, settings, win: {gainPerHour, actionType}|null} */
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

/** hrid -> {base, price, bucket, characterId, settings, at, seq, best}: the last craft figure */
const craftMemo = new Map();
/** Items waiting for a craft figure */
const craftQueue = new Set();
/** The craft state the last sweep read (see `craftSellStateParts`) */
let craftStateSeen = null;
/** Bumped by every event a figure may depend on: an entry not confirmed since asks for a sweep when drawn */
let eventSeq = 0;
/** Sweeps when the price gap ends */
let gapTimer = null;
let gapDue = 0;
/** The running queue worker's token; a new one (or null) stops the old loop */
let craftWorker = null;
/** The item the worker is on, so a sweep does not queue it again under the same base state */
let craftInFlight = null;
let craftInFlightBase = null;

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
    const characterId = dataManager.getCurrentCharacterId?.();
    memo.set(hrid, { epoch, at: Date.now(), characterId, settings: settingsKey(), win });
    return win;
}

/** The settings a figure was worked out under that must match for it to be drawn */
function settingsKey() {
    return `${config.getSetting(GOLD_RATE_SETTING)}|${pricingSignature()}`;
}

/** Whether a held figure may still be drawn: this character's, under the gold rate and pricing now set */
function drawable(entry) {
    return Boolean(
        entry && entry.characterId === dataManager.getCurrentCharacterId?.() && entry.settings === settingsKey()
    );
}

/** The alchemy figure held for an item, current or not */
function heldAlchemyFigure(hrid) {
    const entry = memo.get(hrid);
    return drawable(entry) ? entry.win : null;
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

/** The craft figure held for an item, current or not */
function craftWinFor(hrid) {
    const entry = craftMemo.get(hrid);
    return drawable(entry) ? entry.best : null;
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

/** The hover's first line for a craft or enhance route; held to supply when `hrid` is given */
function craftHeadline({ route, gainPerHour }, hrid = null) {
    const name = dataManager.getInitClientData?.()?.itemDetailMap?.[route.productHrid]?.name || 'its product';
    const what =
        route.kind === 'enhance'
            ? `Enhance to +${route.level}`
            : `Craft into ${name}${route.level > 0 ? `, enhance to +${route.level}` : ''}`;
    const bound = hrid ? boundCraftRouteHour(hrid, route, gainPerHour) : { perHour: gainPerHour, label: '' };
    const mark = bound.label ? ` (${bound.label})` : '';
    if (bound.perHour === null) return `${what}${mark}`;
    return `${what}: +${formatKMB(bound.perHour)}/hr over your gold rate${mark}`;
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
    // Artisan makes the units per craft fractional (0.887 ore a craft): the nearest whole unit, never 0
    const shown = Math.max(1, Math.round(used));
    if (shown >= held) return `${yours}: ${gain} over selling them`;
    return `${yours}: ${gain} over selling the ${shown.toLocaleString('en-US')} used`;
}

/** What the figure's sale rests on: a bid's size where one is known, or that it takes a sell listing */
function saleLine({ route }) {
    if (route.saleSide === 'ask') return 'Sale priced as a sell listing, not an instant sale';
    return route.saleSide === 'bid' ? bidWantedLine(route) : '';
}

/**
 * How many the product's best bid wants, only when an order book already in memory shows the same bid the
 * figure was worked out on. Nothing is requested.
 */
function bidWantedLine(route) {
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
 * Draw, update or remove the dots on one tile.
 * @param {HTMLElement} itemElem
 * @param {{gainPerHour: number, gainPerUnit?: number, actionType: string}|null} win - The alchemy figure
 * @param {{route: Object, gainPerHour: number}|null} craft - The craft or enhance figure
 * @param {string} hrid - The tile's item, for the held copies line
 */
function paint(itemElem, win, craft, hrid) {
    if (!win && !craft) {
        clearDots(itemElem);
        return;
    }
    // The hourly rate assumes a copy for every attempt; the held line says what the bag itself is worth doing
    const held = hrid ? heldPlain(hrid) : 0;
    const figures = [];
    if (win) {
        figures.push({
            gain: win.gainPerHour,
            color: DOT_COLOR,
            lines: (bounded) => [
                bounded ? beatsSellingHourText(hrid, win) : alchemyBeatsSellingText(win.gainPerHour, win.actionType),
                heldCopiesGainText(win.gainPerUnit, held),
            ],
        });
    }
    if (craft) {
        figures.push({
            gain: craft.gainPerHour,
            color: CRAFT_DOT_COLOR,
            lines: (bounded) => [
                craftHeadline(craft, bounded ? hrid : null),
                craftHeldLine(craft, held),
                saleLine(craft),
            ],
        });
    }
    // Best first, and on top
    figures.sort((a, b) => b.gain - a.gain);
    const titleOf = (bounded) =>
        figures
            .flatMap((figure) => figure.lines(bounded))
            .filter(Boolean)
            .join('\n');
    // Drawing works nothing extra out: the hourly figures are held to supply when a hover asks for them
    const title = titleOf(false);
    const dots = [...itemElem.querySelectorAll(`.${DOT_CLASS}`)];
    dots.splice(figures.length).forEach((dot) => dot.remove());
    // Only a tile getting a new dot: the style read forces a recalculation, and a sweep repaints every dotted tile
    if (dots.length < figures.length && getComputedStyle(itemElem).position === 'static') {
        itemElem.style.position = 'relative';
    }
    figures.forEach((figure, i) => {
        const dot = dots[i] ?? itemElem.appendChild(createDot(i));
        dot.title = title;
        const showBounded = () => {
            try {
                dot.title = titleOf(true);
            } catch (error) {
                console.error('[TransmuteDots] Hover figure failed for', hrid, error);
            }
        };
        dot.onpointerenter = () => {
            showBounded();
            // Resting on the dot looks that one item's volume up, as resting on its tooltip does
            const timer = setTimeout(async () => {
                try {
                    if (await measureItem(hrid)) showBounded();
                } catch (error) {
                    console.error('[TransmuteDots] Measuring volume failed for', hrid, error);
                }
            }, VOLUME_DWELL_MS);
            dot.onpointerleave = () => clearTimeout(timer);
        };
        dot.style.background = figure.color;
    });
}

/** @param {ParentNode} root */
function clearDots(root) {
    root.querySelectorAll(`.${DOT_CLASS}`).forEach((dot) => dot.remove());
}

/** @param {number} place - 0 for the top dot, 1 for the one under it */
function createDot(place) {
    const dot = document.createElement('div');
    dot.className = DOT_CLASS;
    Object.assign(dot.style, {
        position: 'absolute',
        // Below the stack price in that corner, above the count
        top: `${15 + place * 8}px`,
        right: '3px',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        boxSizing: 'border-box',
        // The price badges' layer: any higher and a row scrolled up under the sticky tab bar shows through it
        zIndex: '1',
    });
    return dot;
}

/**
 * One tile: its dots follow the figures held for its item.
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
        clearDots(itemElem);
        return true;
    }
    if (mode === 'draw') {
        const stale = alchemy && !hasFreshFigure(hrid);
        const win = alchemy ? heldAlchemyFigure(hrid) : null;
        const craftWin = craft ? craftWinFor(hrid) : null;
        // A rebuilt tile gets what is held at once; with nothing to show yet, the sweep decides
        if (!stale || win || craftWin) paint(itemElem, win, craftWin, hrid);
        return !(stale || (craft && craftOwesSweep(hrid)));
    }
    if (mode === 'sweep' && craft) queueCraft(hrid);
    paint(itemElem, alchemy ? figureFor(hrid) : null, craft ? craftWinFor(hrid) : null, hrid);
    return true;
}

/** Whether an item's craft figure has not been looked at since the last event that could move it */
function craftOwesSweep(hrid) {
    if (craftQueue.has(hrid) || craftInFlight === hrid) return false;
    const entry = craftMemo.get(hrid);
    return (!entry || entry.seq !== eventSeq) && hasCraftOrEnhanceRoute(hrid);
}

/** One tile's failure must not stop the others */
function markTileSafely(tile, mode) {
    try {
        markTile(tile, mode);
    } catch (error) {
        console.error('[TransmuteDots] Tile failed:', error);
    }
}

function clearGapTimer() {
    clearTimeout(gapTimer);
    gapTimer = null;
}

/** Sweep again once a price-stale figure is old enough; the earliest wait wins */
function armGapTimer(wait) {
    const due = Date.now() + Math.max(0, wait);
    if (gapTimer !== null && gapDue <= due) return;
    clearGapTimer();
    gapDue = due;
    gapTimer = setTimeout(() => {
        gapTimer = null;
        // Tiles not on screen when this runs ask for a sweep when they are drawn
        eventSeq += 1;
        scheduleSweep();
    }, due - Date.now());
}

/** Forget every craft figure and whatever was waiting to work one out */
function dropCraftFigures() {
    clearGapTimer();
    craftQueue.clear();
    craftMemo.clear();
}

/** Provider for the badge manager: tiles React rebuilt are drawn from the memo, or left to the sweep */
function provide(itemElem) {
    if (!markTile(itemElem)) scheduleSweep();
}

/**
 * Queue an item whose craft figure is missing, or was worked out on another state or stack. A figure that only
 * the prices moved under waits until it is `PRICE_GAP_MS` old.
 */
function queueCraft(hrid) {
    if (!craftStateSeen || !hasCraftOrEnhanceRoute(hrid)) return;
    const held = heldPlain(hrid);
    if (!(held >= 1)) return;
    const entry = craftMemo.get(hrid);
    if (drawable(entry) && entry.base === craftStateSeen.base && entry.bucket === craftHeldBucket(hrid, held)) {
        entry.seq = eventSeq;
        if (entry.price === craftStateSeen.price) return;
        const wait = entry.at + PRICE_GAP_MS - Date.now();
        if (wait > 0) {
            armGapTimer(wait);
            return;
        }
    }
    if (craftInFlight === hrid && craftInFlightBase === craftStateSeen.base) return;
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
        try {
            if (hridOf(tile) === hrid) markTile(tile, 'repaint');
        } catch (error) {
            console.error('[TransmuteDots] Tile failed:', error);
        }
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
    const pass = openCraftDotPass();
    try {
        for (;;) {
            await yieldToEventLoop();
            if (craftWorker !== token || !wantsCraft()) return;
            const hrid = nextQueued();
            if (!hrid) return;
            craftQueue.delete(hrid);
            const characterId = dataManager.getCurrentCharacterId?.();
            const settings = settingsKey();
            const { base } = craftSellStateParts();
            const bucket = craftHeldBucket(hrid, heldPlain(hrid));
            let result;
            craftInFlight = hrid;
            craftInFlightBase = base;
            try {
                result = await settleCraftDotRoutes(hrid, pass, PRICE_GAP_MS);
            } catch (error) {
                console.error('[TransmuteDots] Craft figure failed for', hrid, error);
                result = { routes: [], price: craftSellStateParts().price, at: Date.now() };
            }
            if (craftWorker !== token) return;
            craftInFlight = null;
            if (!wantsCraft() || dataManager.getCurrentCharacterId?.() !== characterId) return;
            const now = craftSellStateParts();
            // Superseded: the tile keeps its last dot and a sweep queues the item again
            if (result === null || now.base !== base) {
                scheduleSweep();
                continue;
            }
            const before = craftMemo.get(hrid)?.best;
            const best = bestPerHour(result.routes);
            const { price, at } = result;
            craftMemo.set(hrid, { base, price, at, bucket, characterId, settings, seq: eventSeq, best });
            // Worked out on prices that have since moved: no further move may come, so arrange the next look now
            if (price !== now.price) armGapTimer(at + PRICE_GAP_MS - Date.now());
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
        craftStateSeen = wantsCraft() ? craftSellStateParts() : null;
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
            if (tile.isConnected) markTileSafely(tile, 'sweep');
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
    eventSeq += 1;
    scheduleSweep();
}

function removeAllDots() {
    clearDots(document);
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
        const onItems = () => {
            eventSeq += 1;
            scheduleSweep();
        };
        for (const event of SETUP_EVENTS) {
            dataManager.on(event, onItems);
            unsubscribers.push(() => dataManager.off(event, onItems));
        }
        const onSwitching = () => dropCraftFigures();
        dataManager.on('character_switching', onSwitching);
        unsubscribers.push(() => dataManager.off('character_switching', onSwitching));
        // The gold rate, the pricing mode and every other setting a figure reads
        const onSettings = () => {
            if (!config.getSetting(CRAFT_SETTING)) dropCraftFigures();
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
        dropCraftFigures();
        craftStateSeen = null;
        craftWorker = null;
        craftInFlight = null;
        craftInFlightBase = null;
        removeAllDots();
    },
};
