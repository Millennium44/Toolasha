/**
 * The player's own lists, for another script on the page.
 *
 * Published as `Toolasha.Market.playerLists`. It reads and edits the Watchlist, the price targets on the price
 * panel's pins, and the route an Equipment Watch target is pinned to. Every edit goes through the code the
 * panels' own buttons run, so an open panel redraws, and the save folds into what another tab has stored since
 * instead of replacing it. What another tab stored shows here only after a reload, as it does in the panels.
 *
 * - Every call names the character it is about. A list that is another character's, or not read back from
 *   storage yet, is refused as `not loaded`: an edit made then could stand in for what is stored.
 * - A check and its edit happen in one call with nothing awaited between them.
 * - An edit answers with what was there before, so the caller can put it back.
 *
 * Answers are plain data: `{ok: true, ...}` or `{ok: false, why}`. An `ok` edit is in memory and its save is on
 * the way; it does not say that the save has landed.
 */

import config from '../../core/config.js';
import { lockOf } from '../../utils/equipment-savings-lock.js';
import dataManager from '../../core/data-manager.js';
import { maxEnhancementLevel } from '../../utils/game-maximums.js';
import { sameItemHrid } from '../../utils/talisman-belt-aliases.js';
import marketHistoryPanel, { watchedPriceTargets } from '../market/mooket/index.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import {
    equipmentSavingsPanel,
    isLaddering,
    isTargeted,
    PINNABLE_ROUTES,
    routePin,
    savingsLoadedFor,
    savingsTargets,
    setLadder,
    setRoutePin,
} from './equipment-savings-row.js';
import { unwatchItem, watchItem, watchlistEntries, watchlistLoadedFor, watchlistPanel } from './watchlist.js';

const NOT_LOADED = 'not loaded';
/** The routes a target can be pinned to; null is Auto. `enhance` is answered for a lock on the Enhance row */
const ROUTES = [null, ...PINNABLE_ROUTES, 'enhance'];

const no = (why) => ({ ok: false, why });

/**
 * @param {string} characterId - Who the caller means
 * @returns {boolean} Whether that is the character logged in here
 */
function isCurrent(characterId) {
    const who = dataManager.getCurrentCharacterId?.();
    return (
        typeof characterId === 'string' &&
        Boolean(who) &&
        String(who) === characterId &&
        dataManager.getIsCharacterSwitching?.() !== true
    );
}

/**
 * @param {string} itemHrid - The item
 * @param {number} level - Its enhancement level
 * @returns {boolean} Whether the game has such an item
 */
function isItem(itemHrid, level) {
    return (
        typeof itemHrid === 'string' &&
        Boolean(dataManager.getItemDetails?.(itemHrid)) &&
        Number.isInteger(level) &&
        level >= 0 &&
        level <= maxEnhancementLevel()
    );
}

const levelOf = (entry) => Number(entry?.enhancementLevel) || 0;
/** The row that is this item, under either name of a renamed belt */
const watchRow = (itemHrid, level) =>
    watchlistEntries().find((entry) => sameItemHrid(entry.hrid, itemHrid) && levelOf(entry) === level) || null;
const pinOf = (itemHrid, level) =>
    watchedPriceTargets().find((pin) => pin.itemHrid === itemHrid && pin.enhancementLevel === level) || null;
function routeOf(itemHrid, level) {
    const stored = savingsTargets().find(
        (target) => target.itemHrid === itemHrid && (target.enhancementLevel || 0) === level
    );
    const lock = lockOf(stored);
    return { route: routePin(itemHrid, level), ladder: isLaddering(itemHrid, level), ...(lock ? { lock } : {}) };
}

/** Why the price targets cannot be used, or null */
function pinsRefusal(characterId) {
    if (!isCurrent(characterId)) return NOT_LOADED;
    if (!config.getSetting('market_pooledHistory')) return 'price history is off';
    return marketHistoryPanel.pinsReadyFor(characterId) ? null : NOT_LOADED;
}

/** Why the Watchlist cannot be used, or null */
function watchlistRefusal(characterId) {
    if (!isCurrent(characterId)) return NOT_LOADED;
    if (!config.getSetting('watchlist')) return 'the Watchlist is off';
    return watchlistLoadedFor(characterId) ? null : NOT_LOADED;
}

/** What the panels' own Track button does after an edit */
function drawWatchlist() {
    inventoryBadgeManager.invalidateCache?.();
    if (watchlistPanel.panel) watchlistPanel._render();
}

/**
 * All three lists as they are held now.
 * @param {string} characterId - Whose lists
 * @returns {Object} `{ok, watchlist, savings, priceTargets}`, each `{ok: true, rows}` or `{ok: false, why}`
 */
function read(characterId) {
    if (!isCurrent(characterId)) return no(NOT_LOADED);
    const pinsWhy = pinsRefusal(characterId);
    const watchWhy = watchlistRefusal(characterId);
    return {
        ok: true,
        watchlist: watchWhy ? no(watchWhy) : { ok: true, rows: watchlistEntries().map((entry) => ({ ...entry })) },
        savings: savingsLoadedFor(characterId) ? { ok: true, rows: savingsTargets() } : no(NOT_LOADED),
        priceTargets: pinsWhy ? no(pinsWhy) : { ok: true, rows: watchedPriceTargets() },
    };
}

/**
 * Put an item on the Watchlist. One already there, by hand or from a ticked zone or chest, is left as it is.
 * @param {string} characterId - Whose list
 * @param {string} itemHrid - The item
 * @param {number} [level] - Its enhancement level
 * @returns {Object} `{ok, added, row}`
 */
function watch(characterId, itemHrid, level = 0) {
    const why = watchlistRefusal(characterId);
    if (why) return no(why);
    if (!isItem(itemHrid, level)) return no('no such item');
    const held = watchRow(itemHrid, level);
    if (held) return { ok: true, added: false, row: { ...held } };
    watchItem(itemHrid, undefined, level);
    drawWatchlist();
    return { ok: true, added: true, row: { ...watchRow(itemHrid, level) } };
}

/**
 * Take an item off the Watchlist.
 * @param {string} characterId - Whose list
 * @param {string} itemHrid - The item
 * @param {number} [level] - Its enhancement level
 * @param {number|null} [addedAt] - Only the row put on by hand at this time (the `row.addedAt` of `watch`):
 *   one the player has asked for since, or a ticked set holds, stays
 * @returns {Object} `{ok, removed, was}`
 */
function unwatch(characterId, itemHrid, level = 0, addedAt = null) {
    const why = watchlistRefusal(characterId);
    if (why) return no(why);
    const held = watchRow(itemHrid, level);
    if (!held) return { ok: true, removed: false, was: null };
    if (addedAt !== null && (held.addedAt !== addedAt || held.source)) return no('changed');
    unwatchItem(held.hrid, level);
    drawWatchlist();
    return { ok: true, removed: true, was: { ...held } };
}

/**
 * Set an item's price target, pinning the item when it is not pinned. Replaces the target it has.
 * @param {string} characterId - Whose pins
 * @param {string} itemHrid - The item
 * @param {number} level - Its enhancement level
 * @param {'ask'|'bid'} side - `ask`: reached at or under the price; `bid`: at or over it
 * @param {number} price - Coins
 * @returns {Object} `{ok, pinAdded, was}`; `was` is the earlier target or null
 */
function setPriceTarget(characterId, itemHrid, level, side, price) {
    const why = pinsRefusal(characterId);
    if (why) return no(why);
    if (!isItem(itemHrid, level)) return no('no such item');
    if ((side !== 'ask' && side !== 'bid') || !(Number.isFinite(price) && price > 0)) return no('no such target');
    const held = pinOf(itemHrid, level);
    if (!marketHistoryPanel.setPriceTarget(itemHrid, level, { side, price })) return no('full');
    return { ok: true, pinAdded: !held, was: held?.target || null };
}

/**
 * Take an item's price target off.
 * @param {string} characterId - Whose pins
 * @param {string} itemHrid - The item
 * @param {number} level - Its enhancement level
 * @param {boolean} [unpin] - Also remove the pin, for undoing a `setPriceTarget` that answered `pinAdded`
 * @returns {Object} `{ok, removed, was}`; `was` is the target that went
 */
function removePriceTarget(characterId, itemHrid, level, unpin = false) {
    const why = pinsRefusal(characterId);
    if (why) return no(why);
    const held = pinOf(itemHrid, level);
    if (!held || (!held.target && !unpin)) return { ok: true, removed: false, was: null };
    marketHistoryPanel.clearPriceTarget(itemHrid, level, unpin === true);
    return { ok: true, removed: true, was: held.target };
}

/**
 * Pin the route an Equipment Watch target is costed along. `(null, false)` clears it to Auto.
 * @param {string} characterId - Whose list
 * @param {string} itemHrid - The target
 * @param {number} level - Its enhancement level
 * @param {string|null} route - `buy`, `craft`, `mirror`, `lower` (enhance a lower copy), `enhance`, or null for Auto
 * @param {boolean} [ladder] - Whether enhancing is costed along the ladder
 * @param {Object|null} [lock] - A `lock` answered earlier, to put back with its route
 * @returns {Object} `{ok, was, now}`, each `{route, ladder}` and, on a route locked to a starting copy, `lock`
 */
function setSavingsRoute(characterId, itemHrid, level, route, ladder = false, lock = null) {
    if (!isCurrent(characterId) || !savingsLoadedFor(characterId)) return no(NOT_LOADED);
    if (!ROUTES.includes(route) || typeof ladder !== 'boolean') return no('no such route');
    if (lock !== null && !(lock?.route === route && Number.isFinite(lock.level))) return no('no such route');
    if (!isTargeted(itemHrid, level)) return no('not on the list');
    const was = routeOf(itemHrid, level);
    if (was.route !== route || lock) setRoutePin(itemHrid, level, route, lock && structuredClone(lock));
    if (was.ladder !== ladder) setLadder(itemHrid, level, ladder);
    if (equipmentSavingsPanel.panel) equipmentSavingsPanel.render();
    return { ok: true, was, now: routeOf(itemHrid, level) };
}

export default {
    /** Raised when a call changes what it takes or answers */
    version: 1,
    read,
    watch,
    unwatch,
    setPriceTarget,
    removePriceTarget,
    setSavingsRoute,
};
