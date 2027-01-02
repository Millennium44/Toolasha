/**
 * Equipment Watch method locks: what a stored lock means, what the game shows about the craft it was for, and the
 * route table, chip and steps of a locked card. The card's module (market bundle) does the costing; this lives in the
 * utils bundle, which has the room. Nothing here buys, crafts or queues: a button only opens a screen.
 *
 * ## The stored shape
 *
 * `lock: {route, owned, level, crafted, enhance, had, base, seen, made}` beside `route`/`craft` on a target. `had` is
 * the copies of the target held at the lock, by level, listed ones included; `base` those of the recipe's base at
 * `level`; `seen` that a base bought for the lock has been held; `made` the level the craft was seen to land on;
 * `claimed` how many arrivals are another card's craft; `got` the level a bought lower copy arrived at.
 *
 * A build without locks keeps `lock` and never clears it, so `craft` carries the mark that ties it to its pin:
 * `'locked'` on a craft (truthy, so such a build reads plain Craft) and `false` on a lower copy or the Enhance row.
 * Any pin change there writes `true` or deletes `craft`, which drops the lock for good.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { buildItemHash } from './item-hash.js';
import { navigateToAction, navigateToEnhanceItem } from './item-navigation.js';
import { navigateToMarketplace } from './marketplace-tabs.js';
import { calculateMaterialRequirements, unclaimedBoughtCount } from './material-calculator.js';
import { loadoutSnapshot } from './bundle-bridge.js';
import { formatKMB, formatWithSeparator } from './formatters.js';
import { styleGameButton } from './game-look.js';
import { ROW_COLORS } from './overlay-format.js';

const LISTED = '/item_locations/market_listing';
const BAG = '/item_locations/inventory';
/** The missing-materials tabs' own claim, which their count (and so this one) leaves in */
const BILL_OWNER = 'missingMats';

/** How the reservation ledger's owner ids of this list's cards begin; the ledger reads the piece back out of one */
export const CARD_OWNERS = 'equipmentWatch:';

/**
 * Who a locked card claims its materials as.
 * @param {string} key - The target's key on the list
 * @returns {string}
 */
export const cardOwner = (key) => `${CARD_OWNERS}${key}`;

/**
 * Whose claims a card's own bill is not counted against: its own, and those of the cards after it on the list. Each
 * card has what the ones before it leave. Were two to count each other's, each would move the other's at every count.
 * @param {string} key - The target's key
 * @param {Array<string>} keys - Every key, in list order
 * @returns {Array<string>} Its own owner id first
 */
export const cardClaimants = (key, keys) => [key, ...keys.slice(keys.indexOf(key) + 1)].map(cardOwner);

/** Short names, for the table and the chip */
export const ROUTE_LABELS = {
    buy: 'Buy',
    craft: 'Craft',
    mirror: 'Mirror',
    lower: 'Enhance a lower copy',
    enhance: 'Enhance',
    ladder: 'Ladder',
};

/**
 * The route a stored target is pinned to; see `routePinOf` in the card's module for the older fields.
 * @param {Object|undefined} target - A stored target
 * @returns {string|null}
 */
export function routePinOf(target) {
    if (!target) return null;
    const route = ['buy', 'craft', 'mirror', 'lower'].includes(target.route) ? target.route : null;
    if (target.craft) return 'craft';
    if (route === 'craft') return 'buy';
    if (!route && target.lock?.route === 'enhance' && target.craft === false) return 'enhance';
    return route;
}

/**
 * The starting copy a pin is locked to, or null when the stored `lock` does not belong to the pin.
 * @param {Object|undefined} target - A stored target
 * @returns {Object|null}
 */
export function lockOf(target) {
    const lock = target?.lock;
    const pin = routePinOf(target);
    if (!lock || lock.route !== pin || !Number.isFinite(lock.level)) return null;
    if (pin === 'craft') return target.craft === 'locked' ? lock : null;
    return pin === 'lower' && target.craft === false ? lock : null;
}

/**
 * @param {string} itemHrid - The piece
 * @param {number|null} [level] - Only copies at this level
 * @param {boolean} [listed] - Count listed copies too
 * @returns {number} Copies in hand, bag and worn
 */
export function copiesHeld(itemHrid, level = null, listed = false) {
    let count = 0;
    for (const item of dataManager.getInventory?.() || []) {
        if (item.itemHrid !== itemHrid || item.count === 0) continue;
        if (!listed && item.itemLocationHrid === LISTED) continue;
        if (level !== null && (item.enhancementLevel || 0) !== level) continue;
        count += item.count ?? 1;
    }
    return count;
}

/** Copies by level, listed ones included, so listing or canceling one changes nothing */
function levelCounts(itemHrid) {
    const counts = {};
    for (const item of dataManager.getInventory?.() || []) {
        if (item.itemHrid !== itemHrid || item.count === 0) continue;
        const level = item.enhancementLevel || 0;
        counts[level] = (counts[level] || 0) + (item.count ?? 1);
    }
    return counts;
}

/**
 * Write a pin, and the lock on its starting copy.
 * @param {Object} target - The stored target
 * @param {string|null} route - A pinnable route, `enhance`, or null for Auto
 * @param {Object|null} from - The starting copy, or a lock read earlier, which is put back as it was
 * @param {string|null} baseHrid - The craft's base, if it has one
 */
export function writePin(target, route, from, baseHrid) {
    delete target.lock;
    if (route === 'enhance') target.lock = { route };
    else if (from && (route === 'craft' || route === 'lower')) {
        // A base to be enhanced first changes level, so all of its copies are counted
        const base =
            route === 'craft' && baseHrid ? { base: copiesHeld(baseHrid, from.enhance ? null : from.level, true) } : {};
        target.lock = { route, had: levelCounts(target.itemHrid), ...base, ...from };
    }
    if (route && route !== 'enhance') target.route = route;
    else delete target.route;
    // The old Crafting switch, kept in step so a rollback sees a craft pin as Crafting and the rest as Buying
    if (route === 'craft') target.craft = target.lock ? 'locked' : true;
    else if (target.lock) target.craft = false;
    else delete target.craft;
}

/*
 * What "arrived" and "made" mean, for every card. Held at the lock: `had`, copies of the target by level, and `base`,
 * those of the recipe's base at the locked level (at every level when it is enhanced first). Held now: the same, listed copies included.
 * - Arrived: a level holds more than in `had` AND there are more copies in all, beyond those other cards claimed.
 *   A level gained with no more copies is a copy enhanced (or one sold and one got): not an arrival.
 * - Made: arrived AND the base lost (a held one fewer; a bought one seen, then gone). Recorded, and it stays.
 * - Unclear: arrived with the base not lost, or a level gained and the base lost with no more copies. It is said, the
 *   steps stay, and nothing is recorded.
 * `had` follows the copies down when there are fewer in all, so a spare sold earlier does not hide a later craft.
 *
 * The copy a lock has in hand (`ownCopy`): the one locked, the bought one (`got`) or the crafted one (`made`).
 * - Bought: more copies at the locked level or above, listed ones included, than `had` held there. Nothing else counts.
 * - Followed from one update to the next: its level one short and another up is that copy, enhanced or failed. One
 *   short with nothing up, or only listed copies left at its level, is gone: no other copy stands in for it.
 * - Not followed yet (reload, reconnect, character switch): its level at the lock if still filled, else the one level
 *   gained since. Neither: which copy is not known, until one move shows it. Gone only when no usable copy below the
 *   target is held.
 *
 * What is seen is kept beside the stored lock, never written: an enhancing run writes nothing.
 */
/** What has been seen since a lock was read, by the lock object: `had` moved down, and the followed copy */
const ratchets = new WeakMap();
const followed = new WeakMap();

const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** Copies of the target held now against those at the lock */
function gains(lock, itemHrid) {
    const levels = [];
    let moved = 0;
    const now = levelCounts(itemHrid);
    const had = ratchets.get(lock) || lock.had || {};
    for (const [level, count] of Object.entries(now)) {
        const extra = count - (had[level] || 0);
        if (extra <= 0) continue;
        moved += extra;
        levels.push(Number(level));
    }
    const claimed = lock.claimed || 0;
    const more = Math.max(0, total(now) - total(had));
    return { levels, moved: moved > claimed, arrived: levels.length > 0 && more > claimed, more, now, had };
}

/** Copies of a craft lock's base, as `lock.base` counts them */
const baseCount = (lock, baseHrid) => copiesHeld(baseHrid, lock.enhance ? null : lock.level, true);

/**
 * The copy a lock has in hand, by the rules above. Asking twice of one inventory answers the same.
 * @param {Object|null} lock - As stored
 * @param {string} itemHrid - The piece
 * @param {number} target - The level wanted
 * @returns {number|'unclear'|null|undefined} Its level; null when gone; undefined when none has been in hand
 */
export function ownCopy(lock, itemHrid, target) {
    const inHand = lock?.route === 'lower' ? lock.owned || lock.got !== undefined : lock?.made !== undefined;
    if (!lock || !inHand) return undefined;
    const from = lock.made ?? lock.got ?? lock.level;
    // An inventory not loaded says nothing
    if (!dataManager.getInventory?.()?.length) return from;
    const now = levelCounts(itemHrid);
    let state = followed.get(lock);
    const seen = state ? state.seen : lock.had || {};
    const levels = Object.keys({ ...seen, ...now }).map(Number);
    const up = levels.filter((level) => (now[level] || 0) > (seen[level] || 0));
    const short = (level) => (now[level] || 0) < (seen[level] || 0);
    if (!state) {
        const gained = up.filter((level) => level < target);
        const at = now[from] && !short(from) ? from : gained.length === 1 ? gained[0] : now[from] ? from : null;
        state = { at, gone: false };
    } else if (state.at === null) {
        if (up.length === 1 && levels.some(short)) state.at = up[0];
    } else if (state.gone) {
        // Back where it was
        state.gone = !up.includes(state.at);
    } else if (short(state.at)) {
        if (up.length) state.at = Math.max(...up);
        else state.gone = !now[state.at];
    }
    state.seen = now;
    followed.set(lock, state);
    if (state.at === null) return bestUsable(itemHrid, target) === null ? null : 'unclear';
    return state.gone || !copiesHeld(itemHrid, state.at) ? null : state.at;
}

/**
 * Whether a locked card has steps to show: its method is in force, or a copy of its own is there to enhance.
 * @param {Object} target - A costed target
 * @returns {boolean}
 */
export function walks(target) {
    if (target.inForce || target.craftMade) return true;
    const copy = ownCopy(target.lock, target.itemHrid, target.enhancementLevel);
    return copy !== undefined && copy !== null;
}

/** The level a locked craft is seen to have landed on (`made`), or one that is only `unclear` */
function craftEvidence(target, baseHrid) {
    const { lock } = target;
    const { levels, moved, arrived } = gains(lock, target.itemHrid);
    const below = levels.filter((level) => level < (target.enhancementLevel || 0));
    const base = baseHrid && lock.base !== undefined ? baseCount(lock, baseHrid) : null;
    const lost = base !== null && (lock.owned ? base < lock.base : Boolean(lock.seen) && base <= lock.base);
    const level = below.length ? Math.max(...below) : null;
    if (level === null) return { made: null, unclear: null };
    if (arrived && lost) return { made: level, unclear: null };
    return { made: null, unclear: arrived || (moved && lost) ? level : null };
}

/**
 * Record what the inventory shows of each lock: how far the copies have gone down, and each craft made. One landed
 * copy is claimed by one card only.
 *
 * @param {Object} targets - The stored list
 * @param {Function} baseHridOf - `(itemHrid) => string|undefined`, the recipe's base
 * @returns {boolean} Whether anything was recorded
 */
export function observeLocks(targets, baseHridOf) {
    // An inventory not loaded says nothing about what has gone
    if (!dataManager.getInventory?.()?.length) return false;
    const locked = Object.values(targets)
        .filter((target) => lockOf(target)?.had)
        .sort((a, b) => (a.enhancementLevel || 0) - (b.enhancementLevel || 0));
    let changed = false;
    for (const target of locked) {
        const { lock } = target;
        if (lock.route === 'lower') {
            ownCopy(lock, target.itemHrid, target.enhancementLevel);
            if (lock.owned || lock.got !== undefined) continue;
            // Once, when the copy to buy arrives
            const now = levelCounts(target.itemHrid);
            const above = (counts) =>
                total(Object.fromEntries(Object.entries(counts).filter(([level]) => Number(level) >= lock.level)));
            if (above(now) <= above(lock.had)) continue;
            lock.got = Math.min(
                ...Object.keys(now)
                    .map(Number)
                    .filter((level) => level >= lock.level && now[level] > (lock.had[level] || 0))
            );
            lock.had = now;
            ownCopy(lock, target.itemHrid, target.enhancementLevel);
            changed = true;
            continue;
        }
        if (lock.made !== undefined) ownCopy(lock, target.itemHrid, target.enhancementLevel);
        const { now, had, more } = gains(lock, target.itemHrid);
        if (total(now) < total(had)) ratchets.set(lock, now);
        // A claimed copy that has since gone is no longer counted against the next arrival
        if (lock.claimed > more) {
            lock.claimed = more;
            changed = true;
        }
    }
    const crafts = locked.filter((target) => target.lock.route === 'craft');
    for (const target of crafts) {
        const { lock } = target;
        const baseHrid = baseHridOf(target.itemHrid);
        if (lock.made !== undefined || !baseHrid) continue;
        if (!lock.owned && !lock.seen && baseCount(lock, baseHrid) > lock.base) {
            lock.seen = true;
            changed = true;
        }
        const { made } = craftEvidence(target, baseHrid);
        if (made === null) continue;
        lock.made = made;
        // Followed from where it landed: what is held now is what it is told apart from
        lock.had = levelCounts(target.itemHrid);
        ownCopy(lock, target.itemHrid, target.enhancementLevel);
        changed = true;
        for (const other of crafts) {
            if (other === target || other.itemHrid !== target.itemHrid || other.lock.made !== undefined) continue;
            // By count, not level: the claimed copy is enhanced next
            other.lock.claimed = (other.lock.claimed || 0) + 1;
            if (other.lock.level !== lock.level || other.lock.enhance !== lock.enhance) continue;
            // Only a base counted at that card's lock comes off its count; a bought one was never in it
            if (other.lock.base > baseCount(lock, baseHrid)) other.lock.base -= 1;
            delete other.lock.seen;
        }
    }
    return changed;
}

/** The highest copy below a level that may be enhanced: not listed, Favorite or Locked */
function bestUsable(itemHrid, below) {
    let best = null;
    for (const item of dataManager.getInventory?.() || []) {
        const level = item.enhancementLevel || 0;
        if (item.itemHrid !== itemHrid || item.count === 0 || item.itemLocationHrid === LISTED) continue;
        if (level >= below || (best !== null && level <= best)) continue;
        if (dataManager.isItemFavorite?.(itemHrid, level) || dataManager.isItemLocked?.(itemHrid, level)) continue;
        best = level;
    }
    return best;
}

/**
 * The recipe's own base alternatives a craft lock allows: the copy held first, else got the way it was locked.
 * @param {Array<Object>} options - With `upgradeBaseAcquisition`
 * @param {Object|null} lock - The lock in force
 * @returns {{options: Array<Object>, missed: boolean}} All of them, and `missed`, when none fits
 */
export function lockedAlternatives(options, lock) {
    if (lock?.route !== 'craft') return { options, missed: false };
    const held = options.filter((option) => {
        const got = option.upgradeBaseAcquisition;
        return got?.kind.startsWith('owned') && (lock.enhance || got.startLevel === lock.level);
    });
    if (held.length) return { options: held, missed: false };
    const bought = lock.owned
        ? []
        : options.filter((option) => {
              const got = option.upgradeBaseAcquisition;
              return got && !got.kind.startsWith('owned') && got.startLevel === lock.level;
          });
    return bought.length ? { options: bought, missed: false } : { options, missed: true };
}

/**
 * The row a lock stands on: one listed already, or its quote added beside them.
 * @param {Array<Object>} rows - The card's rows, each with `method`
 * @param {Object} lock - The lock in force
 * @param {Object} context - `quote` (the advisor's for this lock), `add(quote)`, `enhancing`, `ownsBase`,
 *   `fromLevel`, `craftMissed`
 * @returns {Object|undefined}
 */
export function lockedRow(rows, lock, { quote, add, enhancing, ownsBase, fromLevel, craftMissed }) {
    const from = (row) => (row.method.route === lock.route ? row.method.from : null);
    const same = (row, level, owned, crafted) =>
        from(row)?.level === level && from(row).owned === owned && Boolean(from(row).crafted) === Boolean(crafted);
    // The copy held comes first (the one locked, or the one since bought), else got the way it was locked
    // A copy held when a lower copy was to be bought is not the bought one (a bought base is taken once it is held)
    const held = lock.owned || lock.route === 'craft';
    let row =
        (held && rows.find((entry) => from(entry)?.level === lock.level && from(entry).owned)) ||
        (lock.owned ? undefined : rows.find((entry) => same(entry, lock.level, false, lock.crafted)));
    if (!row && quote) {
        const level = quote.fromLevel ?? quote.baseLevel;
        row = rows.find((entry) => same(entry, level, quote.owned, quote.crafted)) || add(quote);
    }
    // An enhancing piece's own run from the held copy is the Enhance row
    if (!row && lock.route === 'lower' && enhancing && ownsBase && fromLevel === lock.level) {
        row = rows.find((entry) => entry.id === 'enhance');
    }
    // A craft the recipe itself makes has no quote of its own: the row is the recipe's, filtered already
    if (!row && lock.route === 'craft' && !craftMissed) {
        row = rows.find((entry) => entry.id === 'craft' && !entry.start);
    }
    return row;
}

/**
 * How a locked method reads.
 * @param {string} pin - The pinned route
 * @param {Object|null} lock - Its starting copy, if locked to one
 * @returns {string}
 */
export function lockLabel(pin, lock) {
    if (lock?.route !== pin || !Number.isFinite(lock.level)) return ROUTE_LABELS[pin] || pin;
    if (pin === 'lower') return `${lock.owned ? 'Your' : 'Buy'} +${lock.level}, enhance`;
    if (lock.crafted && !lock.owned) return `Craft both from +${lock.level}`;
    return `Craft from ${lock.owned ? 'your' : 'a'} +${lock.level}`;
}

/** The lock to name: a base locked as crafted reads as bought where the card's Crafts choice now buys it */
function lockAsCounted(target) {
    const got = target.upgradeBaseAcquisition;
    const bought =
        target.inForce && (target.craftDepth || 'cheapest') !== 'cheapest' && got?.kind !== 'craft' && !got?.baseCrafts;
    return bought && target.lock?.crafted ? { ...target.lock, crafted: false } : target.lock;
}

/**
 * The chip beside the sell and craft switches: Auto, or the method the card is locked to. A lock that is not in force
 * keeps its label, so the player can see it is still set.
 * @param {Object} target - A costed target
 * @param {Function} onPress - Lock what Auto counts, or go back to Auto
 * @returns {HTMLElement}
 */
export function routeChip(target, onPress) {
    const button = document.createElement('button');
    const pinned = Boolean(target.pin);
    const inForce = target.route ? ROUTE_LABELS[target.route] : '';
    button.textContent = pinned
        ? `Locked: ${lockLabel(target.pin, lockAsCounted(target))}`
        : `Auto${inForce ? `: ${inForce}` : ''}`;
    button.dataset.targetRoute = target.itemHrid;
    Object.assign(button.style, {
        background: pinned ? 'rgba(100, 149, 237, 0.22)' : 'rgba(255, 255, 255, 0.06)',
        border: `1px solid ${pinned ? '#6495ed' : 'rgba(255, 255, 255, 0.12)'}`,
        borderRadius: '3px',
        color: pinned ? '#6495ed' : 'rgba(232, 236, 245, 0.55)',
        cursor: 'pointer',
        fontSize: '10px',
        padding: '1px 7px',
    });
    button.title =
        'Which route the cost, the bar and the countdown are counted along.\n' +
        'Auto takes the lowest real cost (or the route preferred in settings).\n' +
        (pinned ? 'Click to go back to Auto.' : 'Click to lock this one, or press a route below.');
    button.addEventListener('click', onPress);
    return button;
}

/**
 * Every route that applies, side by side: the coins to find and the real cost, which also counts the sale value of
 * the owned copies the route uses up. Each row is a button. Short labels and KMB figures, to fit a phone.
 *
 * @param {Object} target - A costed target
 * @param {{setRoutePin: Function, setLadder: Function}} pins - The card module's writers
 * @param {Function} redraw - After a press
 * @returns {HTMLElement}
 */
export function routeTable(target, pins, redraw) {
    const table = document.createElement('div');
    table.dataset.routeTable = target.itemHrid;
    Object.assign(table.style, {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) auto auto',
        columnGap: '10px',
        rowGap: '2px',
        fontSize: '10px',
        marginTop: '2px',
    });
    table.title =
        'Cash is the coins to find. Real cost also counts the sale value of any copy of yours the route ' +
        'uses up, net of selling the piece it replaces. The marked row is the one the bar fills against. ' +
        'Press a row to lock it.';

    const cell = (text, { color = 'rgba(232, 236, 245, 0.55)', bold = false, right = true } = {}) => {
        const element = document.createElement('span');
        element.textContent = text;
        Object.assign(element.style, {
            color,
            fontWeight: bold ? 'bold' : 'normal',
            textAlign: right ? 'right' : 'left',
            whiteSpace: 'nowrap',
        });
        return element;
    };

    const head = [cell('Route', { right: false }), cell('Cash'), cell('Real cost')];
    for (const title of head) title.style.padding = '0 5px';
    table.append(...head);
    for (const route of target.routes) {
        const color = route.chosen ? ROW_COLORS.gold : route.priced ? ROW_COLORS.neutral : ROW_COLORS.bad;
        const locked = route.id === 'ladder' ? target.mode === 'ladder' && target.enhancing : route.locked;
        const mark = locked ? '\u{1F512} ' : route.chosen ? '▸ ' : '';
        const name = cell(`${mark}${route.label}`, { color, bold: route.chosen, right: false });
        name.style.whiteSpace = 'normal';
        const plan = route.plan ? `${route.plan[0].toUpperCase()}${route.plan.slice(1)}.` : '';
        const byHand = route.byHand ? ` ${route.chosen ? 'By hand' : 'Not counted'}: ${route.byHand}` : '';
        if (plan) name.title = plan + byHand;
        // Display clamps at zero; the comparison does not. An estimated price is marked with a tilde
        const figure = (value) =>
            value === null ? 'no price' : `${route.estimated ? '~' : ''}${formatKMB(Math.max(0, value))}`;
        const row = document.createElement('button');
        row.type = 'button';
        row.dataset.routeRow = route.id;
        // The panel puts the keyboard back on the same control after a redraw
        row.dataset.panelControl = `route:${target.key}:${route.id}`;
        row.setAttribute('aria-pressed', String(Boolean(locked)));
        Object.assign(row.style, {
            gridColumn: '1 / -1',
            display: 'grid',
            gridTemplateColumns: 'subgrid',
            alignItems: 'center',
            minHeight: '32px',
            padding: '2px 4px',
            background: locked ? 'rgba(100, 149, 237, 0.18)' : 'rgba(255, 255, 255, 0.04)',
            border: `1px solid ${locked ? '#6495ed' : 'rgba(255, 255, 255, 0.10)'}`,
            borderRadius: '3px',
            cursor: 'pointer',
            font: 'inherit',
        });
        row.append(
            name,
            cell(figure(route.cash), { color, bold: route.chosen }),
            cell(figure(route.real), { color, bold: route.chosen })
        );
        row.addEventListener('click', () => {
            if (locked && route.id === 'ladder') pins.setLadder(target.itemHrid, target.enhancementLevel, false);
            else lockCard(target, locked ? null : route.method, pins);
            redraw();
        });
        table.append(row);
    }
    return table;
}

/**
 * Open Enhancing on a copy in the bag, saying on the button why it did not.
 * @param {HTMLElement} button - The button pressed
 * @param {string} itemHrid - The piece
 * @param {number} level - The copy's level
 */
export function openEnhancingOn(button, itemHrid, level) {
    // The copy may have been sold, worn or enhanced since this card was drawn
    const copy = (dataManager.getInventory?.() || []).find(
        (item) =>
            item.itemHrid === itemHrid &&
            (item.enhancementLevel || 0) === level &&
            item.count !== 0 &&
            item.itemLocationHrid === BAG
    );
    const hash = copy && (copy.hash || buildItemHash(dataManager.getCurrentCharacterId?.(), BAG, itemHrid, level));
    if (!copy) button.textContent = `Put your +${level} in the bag first`;
    else if (!hash || !navigateToEnhanceItem(hash)) button.textContent = 'Could not open Enhancing';
}

/** Buy orders for one item and level: `bought` not yet collected above +0, and units still `open` */
function ordersFor(itemHrid, level) {
    let bought = 0;
    let open = 0;
    for (const listing of dataManager.getMarketListings?.() || []) {
        if (!listing || listing.isSell || listing.itemHrid !== itemHrid) continue;
        if ((Number(listing.enhancementLevel) || 0) !== level) continue;
        // At +0 the bought units are counted by the calculator's own reading
        if (level > 0) bought += Math.max(0, Number(listing.unclaimedItemCount) || 0);
        if (listing.status === '/market_listing_status/active') {
            open += Math.max(0, Number(listing.orderQuantity) - Number(listing.filledQuantity || 0) || 0);
        }
    }
    return { bought, open };
}

/** A purchase counted from the bag and what is bought, for the routes with no recipe bill */
function ownLine(itemHrid, level, required, fresh = false) {
    // `fresh`: a copy still to buy, so none in the bag counts
    const inBag = (fresh ? [] : dataManager.getInventory?.() || [])
        .filter(
            (item) =>
                item.itemHrid === itemHrid &&
                (item.enhancementLevel || 0) === level &&
                (item.itemLocationHrid || BAG) === BAG
        )
        .reduce((sum, item) => sum + (item.count ?? 1), 0);
    const have = inBag + (level > 0 ? 0 : unclaimedBoughtCount?.(itemHrid) || 0);
    return { itemHrid, enhancementLevel: level, required, missing: Math.max(0, required - have), isTradeable: true };
}

/** The lines the missing-materials tabs would be built from for this card, or null when they cannot be counted */
export function craftBill(target) {
    try {
        return calculateMaterialRequirements(
            target.recipe.actionHrid,
            1,
            !config.getSetting('actions_missingMaterialsButton_ignoreQueue'),
            {
                // Its own claim is for this bill; that of a card before it on the list is not
                ownerId: [BILL_OWNER, ...target.claimants],
                upgradeItemLevel: target.upgradeBaseLevel || 0,
                upgradeBaseAcquisition: target.upgradeBaseAcquisition || null,
                loadoutId: null,
            }
        );
    } catch (error) {
        console.error('[EquipmentSavings] Counting the materials failed:', error);
        return null;
    }
}

/**
 * One line per item and level (an item can be an input and the base, or an enhancing material too), with what is
 * still to buy, what is on order and what is promised elsewhere.
 */
function purchases(lines) {
    const merged = new Map();
    for (const line of lines) {
        if (line.crafted || line.itemHrid === '/items/coin') continue;
        const level = line.enhancementLevel || 0;
        const key = `${line.itemHrid}@${level}`;
        const row = merged.get(key) || {
            itemHrid: line.itemHrid,
            level,
            required: 0,
            missing: 0,
            promised: 0,
            stock: line.have ?? 0,
            tradeable: false,
        };
        row.required += line.required;
        row.missing += line.missing;
        row.promised = Math.max(row.promised, (line.reserved || 0) + (line.queued || 0));
        row.tradeable ||= line.isTradeable !== false;
        merged.set(key, row);
    }
    // Nothing needed is no line (and rounding 0 down would print "-0")
    return [...merged.values()]
        .filter((row) => row.required > 1e-6)
        .map((row) => {
            const { bought, open } = ordersFor(row.itemHrid, row.level);
            const missing = Math.max(0, Math.ceil(row.missing - bought - 1e-9));
            return { ...row, required: Math.ceil(row.required - 1e-9), missing, open };
        });
}

/** What else wants the held copy a craft is about to use up. Nothing is said while a second copy would be left. */
function copyWarnings(target, baseHrid, level, { targets, key, baseHridOf, nameOf }) {
    if (copiesHeld(baseHrid, level) > 1) return [];
    const warnings = [];
    try {
        const store = loadoutSnapshot();
        const names = [];
        for (const snapshot of store?.getAllSnapshots?.() || []) {
            const pieces = [...(snapshot?.equipment || []), ...(store.resolveEquipment?.(snapshot) || [])];
            if (pieces.some((piece) => piece?.itemHrid === baseHrid && (piece.enhancementLevel || 0) === level)) {
                names.push(snapshot.name || 'unnamed');
            }
        }
        if (names.length) warnings.push(`Used by your ${names.join(', ')} loadout${names.length > 1 ? 's' : ''}.`);
    } catch (error) {
        console.error('[EquipmentSavings] Reading the saved loadouts failed:', error);
    }
    for (const [otherKey, other] of Object.entries(targets)) {
        const lock = lockOf(other);
        if (otherKey === key || lock?.route !== 'craft' || !lock.owned || lock.level !== level) continue;
        if (lock.made !== undefined || baseHridOf(other.itemHrid) !== baseHrid) continue;
        const name = `${nameOf(other.itemHrid)}${other.enhancementLevel ? ` +${other.enhancementLevel}` : ''}`;
        warnings.push(`Your ${name} card is locked to this same copy.`);
    }
    return warnings;
}

/**
 * Whether a craft's materials can all be used now: bought and not yet collected does not count
 * @param {string} actionHrid - The craft
 * @param {string} itemHrid - What it makes
 * @param {number} units - How many are wanted
 * @returns {boolean}
 */
function materialsHeld(actionHrid, itemHrid, units) {
    try {
        const made = dataManager.getActionDetails(actionHrid)?.outputItems?.find((item) => item.itemHrid === itemHrid);
        return calculateMaterialRequirements(actionHrid, Math.ceil(units / (made?.count || 1)), false).every(
            (line) =>
                line.itemHrid === '/items/coin' ||
                line.available - (line.enhancementLevel ? 0 : unclaimedBoughtCount?.(line.itemHrid) || 0) >=
                    line.required
        );
    } catch (error) {
        console.error('[EquipmentSavings] Counting a craft step failed:', error);
        return false;
    }
}

/**
 * The steps of a locked card's method: buy, craft first, enhance, craft, whichever it has.
 * @param {Object} target - A costed target
 * @param {Object} context - `nameOf`, `targets`, `baseHridOf`, `highestHeld(itemHrid, max)`, `matsButton(label)`,
 *   `mirrorButton(label)`
 * @returns {Array<{text: string, done: boolean, warnings?: string[], next: Function|null, ready?: boolean,
 *   waiting?: string}>} `next` builds the button that opens the step, null when nothing here can open it; `ready` can
 *   be done while a purchase is still on order; `waiting` is what a buy step with no button says
 */
function methodSteps(target, context) {
    const { itemHrid, enhancementLevel, recipe, route } = target;
    const { nameOf, highestHeld } = context;
    const name = (hrid, level) => `${nameOf(hrid)}${level > 0 ? ` +${level}` : ''}`;
    const opener = (label, open) => () => {
        const button = document.createElement('button');
        button.textContent = label;
        styleGameButton(button, 'primary', true);
        Object.assign(button.style, { marginTop: '4px', width: '100%', height: 'auto', minHeight: '32px' });
        button.addEventListener('click', () => open(button));
        return button;
    };
    const market = (hrid, level) => opener(`Next: buy ${name(hrid, level)}`, () => navigateToMarketplace(hrid, level));
    // `exact`: the button opens one copy, so the upgrade table's by-hand guard has nothing to guard
    const enhancing = (hrid, level) =>
        Object.assign(
            opener(`Next: enhance your +${level}`, (button) => openEnhancingOn(button, hrid, level)),
            { exact: true }
        );
    const craftAction = (actionHrid, label) =>
        opener(`Next: craft ${label}`, (button) => {
            if (!navigateToAction(actionHrid)) button.textContent = 'Could not open the craft';
        });
    const steps = [];
    const step = (text, done, next = null, warnings = [], more = {}) =>
        steps.push({ text, done, next, warnings, ...more });
    // `open` builds the button for the first thing still to buy: none while orders cover what is short
    const buyStep = (rows, open) => {
        if (!rows.length) return;
        const text = rows.map(({ itemHrid: hrid, level, required, missing, open: ordered, stock, promised }) => {
            const have = formatWithSeparator(required - Math.min(required, missing));
            const reserved = missing > 0 && stock >= required && promised > 0;
            return (
                `${name(hrid, level)} ${have}/${formatWithSeparator(required)}` +
                (missing > 0 && ordered > 0 ? ` (${formatWithSeparator(ordered)} ordered)` : '') +
                (reserved ? ` (${formatWithSeparator(Math.ceil(promised))} reserved)` : '')
            );
        });
        const short = rows.find((row) => row.tradeable && row.missing > row.open);
        const left = rows.filter((row) => row.missing > 0);
        const names = (list) => list.map((row) => name(row.itemHrid, row.level)).join(', ');
        const unsold = left.filter((row) => row.missing > row.open);
        const waiting = unsold.length
            ? `Not sold on the market: ${names(unsold)}`
            : `Waiting for your orders: ${names(left)}`;
        step(`Buy: ${text.join(' · ')}`, !left.length, short ? open(short) : null, [], { waiting });
    };
    const single = (hrid, level, fresh) =>
        buyStep(purchases([ownLine(hrid, level, 1, fresh)]), () => market(hrid, level));
    const label = (row) => `Next: buy ${name(row.itemHrid, row.level)}`;

    // A copy in hand: failing and succeeding only move it, and nothing is to be bought or crafted again
    const copy = ownCopy(target.lock, itemHrid, enhancementLevel);
    if (copy !== undefined) {
        if (target.craftMade) step('Craft: made', true);
        else if (!target.lock.owned) step(`Buy: ${name(itemHrid, target.lock.level)} 1/1`, true);
        if (copy === null) step('That copy is gone (sold or listed). Unlock to start again.', false);
        else if (copy === 'unclear') {
            const any = opener('Next: open Enhancing', (button) => {
                if (!navigateToAction('/actions/enhancing/enhance')) {
                    button.textContent = 'By hand: pick your copy in Enhancing';
                }
            });
            step(`Enhance your copy to +${enhancementLevel}`, false, Object.assign(any, { exact: true }));
        } else if (dataManager.isItemFavorite?.(itemHrid, copy) || dataManager.isItemLocked?.(itemHrid, copy)) {
            step(`Enhance your +${copy} to +${enhancementLevel} (Favorite or Locked: unmark it first)`, false);
        } else step(`Enhance your +${copy} to +${enhancementLevel}`, false, enhancing(itemHrid, copy));
        return steps;
    }
    if (route === 'buy') {
        single(itemHrid, enhancementLevel);
    } else if (route === 'mirror' && target.mirrorBuild) {
        const rows = target.mirrorBuild.bill.map((line) =>
            ownLine(line.itemHrid, line.enhancementLevel || 0, line.count)
        );
        buyStep(purchases(rows), (row) => () => context.mirrorButton(label(row)));
        step("Build it with the Philosopher's Mirror at Enhancing", false);
    } else if (route === 'craft' && recipe?.actionHrid) {
        const got = target.upgradeBaseAcquisition;
        const baseHrid = recipe.upgradeItemHrid;
        const lines = craftBill(target);
        if (!lines) {
            step('Buy: open the marketplace to see what is short', false, () => context.matsButton('Next: buy'));
        } else {
            // The base in hand is not a purchase, unless the recipe takes the same item as an input too
            const bought = lines.filter(
                (line) =>
                    !(line.acquisition?.kind.startsWith('owned') && line.missing === 0) ||
                    lines.some((other) => other !== line && other.itemHrid === line.itemHrid)
            );
            buyStep(purchases(bought), (row) => () => context.matsButton(label(row)));
            const crafts = { ...got?.inputCrafts, ...got?.baseCrafts };
            // Every crafted line carries the whole plan
            const first = lines.find((line) => line.craftSteps?.length)?.craftSteps || [];
            for (const { itemHrid: hrid, count } of first) {
                if (!crafts[hrid] || !(count > 0)) continue;
                const what = `${formatWithSeparator(Math.ceil(count))} × ${nameOf(hrid)}`;
                step(`Craft ${what} first`, false, craftAction(crafts[hrid], what), [], {
                    ready: materialsHeld(crafts[hrid], hrid, count),
                });
            }
        }
        if (got?.kind.endsWith('-enhance') && highestHeld(baseHrid, got.targetLevel) !== got.targetLevel) {
            const level = highestHeld(baseHrid, got.targetLevel);
            const stocked = lines?.every((line) => !line.enhancementRequired || line.missing === 0);
            step(
                `Enhance ${nameOf(baseHrid)} to +${got.targetLevel}`,
                false,
                level === null ? null : enhancing(baseHrid, level),
                [],
                { ready: Boolean(stocked) }
            );
        }
        const owned = got?.kind.startsWith('owned');
        const used = owned ? (got.kind === 'owned' ? got.startLevel : got.targetLevel) : null;
        step(
            owned
                ? `Craft with your ${name(baseHrid, used)}`
                : `Craft ${nameOf(itemHrid)}${baseHrid ? ` from the ${name(baseHrid, target.upgradeBaseLevel)}` : ''}`,
            false,
            craftAction(recipe.actionHrid, nameOf(itemHrid)),
            // The copy a loadout holds is the one in hand now, before any enhancing
            owned ? copyWarnings(target, baseHrid, got.startLevel, { ...context, key: target.key }) : []
        );
        if (target.start?.landing?.finish > 0) step(`Enhance it to +${enhancementLevel}`, false);
    } else if (route === 'lower' && target.start) {
        const { fromLevel, owned } = target.start;
        // A bought lock whose copy had arrived would have it in hand
        if (!owned) single(itemHrid, fromLevel, target.lock?.route === 'lower');
        const got = owned || steps[0]?.done;
        step(
            `Enhance ${owned ? 'your' : 'it from'} +${fromLevel} to +${enhancementLevel}`,
            false,
            got ? enhancing(itemHrid, fromLevel) : null
        );
    } else if (route === 'enhance') {
        const from = target.ownsBase ? target.fromLevel : 0;
        if (!target.ownsBase) single(itemHrid, 0);
        const got = target.ownsBase || steps[0]?.done;
        step(
            `Enhance ${target.ownsBase ? 'your' : 'it from'} +${from} to +${enhancementLevel}`,
            false,
            got ? enhancing(itemHrid, from) : null
        );
    }
    return steps;
}

/**
 * The numbered steps of a locked card and the one button that opens the next.
 * @param {Object} target - A costed target
 * @param {Object} context - As for {@link methodSteps}
 * @returns {HTMLElement}
 */
export function stepsBlock(target, context) {
    const wrap = document.createElement('div');
    wrap.dataset.routeSteps = target.itemHrid;
    Object.assign(wrap.style, { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px' });
    const steps = methodSteps(target, context);
    const line = (text, color) => {
        const element = document.createElement('div');
        element.textContent = text;
        Object.assign(element.style, { color, whiteSpace: 'normal', overflowWrap: 'anywhere' });
        wrap.appendChild(element);
        return element;
    };
    steps.forEach((step, index) => {
        const text = `${index + 1}. ${step.done ? '\u2713 ' : ''}${step.text}`;
        line(text, step.done ? ROW_COLORS.good : ROW_COLORS.neutral).dataset.stepDone = String(step.done);
        for (const warning of step.warnings) line(warning, ROW_COLORS.bad).dataset.stepWarning = 'true';
    });
    const current = steps.find((step) => !step.done);
    // A method only the player's hand can follow gets no button: one would open another method's shopping
    if (target.byHand && !current?.next?.exact) line(`By hand: ${target.byHand}`, ROW_COLORS.accent);
    else if (current?.next) wrap.appendChild(current.next());
    else if (current?.waiting) {
        // What can be done meanwhile, else why there is no button
        const meanwhile = steps.find((step) => !step.done && step.ready && step.next);
        if (meanwhile) wrap.appendChild(meanwhile.next());
        else line(current.waiting, ROW_COLORS.accent);
    }
    return wrap;
}

/**
 * The lock a card is costed with: once a copy is in hand (bought, crafted or locked), the enhancing of that copy.
 * @param {Object|null} lock - As stored
 * @param {string} itemHrid - The piece
 * @param {number} target - The level wanted
 * @returns {Object|null} With `gone` when the copy is (null for a crafted one), `unheld` when which one it is is not
 *   known: it is then costed from the lock's level, with nothing to buy
 */
export function lockInForce(lock, itemHrid, target) {
    const copy = ownCopy(lock, itemHrid, target);
    if (copy === undefined) return lock;
    const held = { route: 'lower', owned: true };
    if (copy === null) return lock.made !== undefined ? null : { ...held, level: -1, gone: true };
    if (copy === 'unclear') return { ...held, level: lock.made ?? lock.level, unheld: true };
    return { ...held, level: copy };
}

/**
 * Why a pin is not in force, or which other copy the lock is counted from.
 * @param {Object} context - `pin`, `stored` (the lock as kept), `lock` (in force), `missed`, `unavailable`, `applies`,
 *   `chosen` (the row counted), `itemHrid`, `level` (the target's), `baseHrid`, `nameOf`
 * @returns {string} Empty when there is nothing to say
 */
export function lockNote(context) {
    const { pin, stored, itemHrid, level, baseHrid, nameOf } = context;
    if (!pin) return '';
    const notes = [pinNote(context)];
    if (stored?.route === 'craft' && stored.had && stored.made === undefined) {
        const target = { itemHrid, enhancementLevel: level, lock: stored };
        const { unclear } = craftEvidence(target, baseHrid);
        if (unclear !== null) {
            notes.push(`You hold a new ${nameOf(itemHrid)} +${unclear}. Not clear it is this craft; unlock if it is.`);
        }
    }
    return notes.filter(Boolean).join(' ');
}

/** The part of {@link lockNote} about the pin itself */
function pinNote({ pin, stored, lock, missed, unavailable, applies, chosen, itemHrid, baseHrid, nameOf }) {
    const label = lockLabel(pin, stored);
    const meanwhile = ` Counted along ${chosen?.label || 'no route'} meanwhile.`;
    if (lock?.gone || (stored?.made !== undefined && !lock)) {
        return `${label} is locked but that copy is gone (sold or listed).${meanwhile} Unlock to start again.`;
    }
    if (lock?.unheld) return `Not clear which copy is yours after the reload.${missed ? meanwhile : ''}`;
    const copyHrid = lock?.route === 'craft' ? baseHrid : itemHrid;
    if (missed) {
        const why =
            lock.owned && !copiesHeld(copyHrid, lock.level)
                ? `needs your ${nameOf(copyHrid)} +${lock.level}, which you no longer have`
                : 'cannot be priced right now';
        return `${label} is locked but ${why}.${meanwhile}`;
    }
    if (unavailable) {
        const why = applies ? 'has no price right now' : "doesn't apply to this item";
        return `${label} is locked but ${why}.${meanwhile}`;
    }
    const level = chosen?.method.from?.level;
    if (stored?.route !== 'lower' || level === undefined || level === stored.level) return '';
    return `Locked on ${stored.owned ? 'your' : 'buy'} +${stored.level}; counted from your +${level}.`;
}

/**
 * Lock a card to a method from its table, or, given none, back to Auto. The ladder is its own switch (`mode`).
 * @param {Object} target - A costed target
 * @param {{route: string, from?: Object}|null} method - The row's method
 * @param {{setRoutePin: Function, setLadder: Function}} pins - The card module's writers
 */
export function lockCard(target, method, { setRoutePin, setLadder }) {
    const { itemHrid, enhancementLevel } = target;
    if (method?.route === 'ladder') {
        setRoutePin(itemHrid, enhancementLevel, null);
        setLadder(itemHrid, enhancementLevel, true);
        return;
    }
    if (target.mode === 'ladder' && method) setLadder(itemHrid, enhancementLevel, false);
    setRoutePin(itemHrid, enhancementLevel, method?.route || null, method?.from || null);
}

/**
 * Lock an Auto card to what it shows when a buying button is pressed. The chip alone is redrawn, so the pressed button
 * stays to say how its opening went.
 * @param {HTMLElement} button - The card's button
 * @param {Object} target - A costed target
 * @param {HTMLElement} card - The card it sits on
 * @param {Object} context - `stored()`, the record as kept, `lock(method)` and `chip(target)`
 * @returns {HTMLElement} The button
 */
export function lockOnPress(button, target, card, { stored, lock, chip }) {
    button.addEventListener('click', () => {
        const record = stored();
        if (!record || routePinOf(record) || record.mode === 'ladder' || !target.method) return;
        if (target.method.route === 'ladder' || target.method.route === 'enhance') return;
        lock(target.method);
        const pin = routePinOf(record);
        card.querySelector('[data-target-route]')?.replaceWith(
            chip({ ...target, pin, lock: lockOf(record), inForce: true })
        );
    });
    return button;
}

/**
 * A lock handed in from outside, reduced to the fields this module writes.
 * @param {*} lock - As given
 * @returns {Object|null} Null when it is not a craft or lower-copy lock
 */
export function cleanLock(lock) {
    if (!['craft', 'lower'].includes(lock?.route) || !Number.isFinite(lock.level)) return null;
    const clean = { route: lock.route, owned: lock.owned === true, level: lock.level };
    for (const key of ['crafted', 'enhance', 'seen']) {
        if (typeof lock[key] === 'boolean') clean[key] = lock[key];
    }
    for (const key of ['base', 'made', 'claimed', 'got']) {
        if (Number.isFinite(lock[key])) clean[key] = lock[key];
    }
    if (lock.had && typeof lock.had === 'object') {
        clean.had = Object.fromEntries(Object.entries(lock.had).filter(([, count]) => Number.isFinite(count)));
    }
    return clean;
}
