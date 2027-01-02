/**
 * What a locked Equipment Watch card holds back from every other plan: the materials of its bill and the copy its
 * route starts from, claimed in the reservation ledger until the piece is made, the card is unlocked or it is removed.
 *
 * The card's module (market bundle) costs the targets and says when something moved; the rest is here, in the utils
 * bundle, which has the room.
 *
 * ## What goes wrong, worst first
 *
 * 1. A claim that goes while it is still needed: the items are sold. So a card whose lock is not in force (no price
 *    for a moment, which copy is its own not known) keeps the claim it has, and a claim is let go only once the
 *    STORED list says the card is not locked, never on this tab's copy, which another tab may have moved past.
 * 2. A claim that outlives the lock. The same stored list has to say "locked" before one is made.
 * 3. A claim some seconds late, which is what the gap between two counts costs.
 */

import config from '../core/config.js';
import connectionState from '../core/connection-state.js';
import dataManager from '../core/data-manager.js';
import { savingsSaveWaiting, storedSavingsTargets } from './equipment-savings.js';
import { CARD_OWNERS, cardOwner, copiesHeld, craftBill, ownCopy, routePinOf } from './equipment-savings-lock.js';
import { styleGameButton } from './game-look.js';
import { MIRROR_ITEM_HRID } from './mirror-route.js';
import { ROW_COLORS } from './overlay-format.js';
import {
    allReservations,
    ensureReservationsLoaded,
    releaseMissing,
    RESERVATIONS_SETTING,
    reservationsEnabled,
    reservationsReadable,
    reserveMany,
    withDraftClaims,
} from './inventory-reservations.js';

/** Between two counts asked for by the game's own events; an enhancing run moves its copy on every attempt */
const GAP_MS = 5000;
/** A claim is stamped again at this age: the ledger drops one nobody has restated for seven days */
const RENEW_MS = 24 * 60 * 60 * 1000;
/** Counted again after this long even when nothing in the bag moved, for prices and teas and to renew the stamps */
const RECOUNT_MS = 60 * 60 * 1000;
/** Before another try when storage could not be read */
const RETRY_MS = 60 * 1000;

/** Whether a stored target is locked to a method, the ladder's own switch included */
const isLocked = (target) => Boolean(target) && (routePinOf(target) !== null || target.mode === 'ladder');

/** Whether the piece is in hand, bag or worn, at the level wanted or above */
function reached({ itemHrid, enhancementLevel = 0 }) {
    return (dataManager.getInventory?.() || []).some(
        (item) =>
            item.itemHrid === itemHrid &&
            item.count !== 0 &&
            item.itemLocationHrid !== '/item_locations/market_listing' &&
            (item.enhancementLevel || 0) >= enhancementLevel
    );
}

/**
 * What a locked card's method needs held.
 *
 * The full requirement, as the missing-materials tabs claim it: what is in the bag for it is spoken for too. Enhancing
 * inputs only where the card's bill counts them (a base enhanced before the craft); the run after it is an average.
 *
 * @param {Object} target - A costed target
 * @returns {{lines: Array<Object>, actions: Array<string>, enhances: string|null}|null} `copy` marks a line that is one
 *   physical copy the route uses up. No lines: nothing of it is in the bag to hold. Null: not known now
 */
export function claimLines(target) {
    const { itemHrid, lock, route } = target;
    const one = (hrid, enhancementLevel, copy) => ({ itemHrid: hrid, enhancementLevel, count: 1, copy });
    const plan = (lines, more = {}) => ({ lines, actions: [], enhances: itemHrid, ...more });

    // A copy in hand is all that is left of the method: the materials went into it
    const copy = ownCopy(lock, itemHrid, target.enhancementLevel);
    if (copy !== undefined) return Number.isFinite(copy) ? plan([one(itemHrid, copy, true)]) : null;
    if (!target.inForce) return null;

    // The piece itself, or a copy still to buy: no unit in the bag is the card's yet
    if (route === 'buy') return plan([]);
    if (route === 'lower') return plan(target.start?.owned ? [one(itemHrid, target.start.fromLevel, true)] : []);
    if (route === 'enhance') return plan(target.ownsBase ? [one(itemHrid, target.fromLevel, true)] : []);
    if (route === 'ladder') {
        const used = target.ladder?.consumed;
        return plan(used ? [one(used.itemHrid, used.level, true)] : []);
    }
    if (route === 'mirror' && target.mirrorBuild?.inputs) {
        const inputs = target.mirrorBuild.inputs.map((input) => one(input.itemHrid, input.level, input.owned));
        return plan([...inputs, one(MIRROR_ITEM_HRID, 0, false)]);
    }
    if (route !== 'craft' || !target.recipe?.actionHrid) return null;

    const bill = craftBill(target);
    if (!bill?.length) return null;
    const lines = bill
        .filter((line) => line.itemHrid !== '/items/coin')
        .flatMap((line) => {
            const enhanced = line.enhancedCopies || [];
            const count = line.required - enhanced.reduce((sum, copies) => sum + copies.count, 0);
            const owned = Boolean(line.acquisition?.kind.startsWith('owned'));
            return [
                ...enhanced.map((copies) => ({ itemHrid: line.itemHrid, ...copies })),
                { itemHrid: line.itemHrid, enhancementLevel: line.enhancementLevel || 0, count, copy: owned },
            ];
        });
    const got = target.upgradeBaseAcquisition;
    const crafts = Object.values({ ...got?.inputCrafts, ...got?.baseCrafts });
    return {
        lines,
        actions: [target.recipe.actionHrid, ...new Set(crafts)],
        enhances: got?.kind.endsWith('-enhance') ? got.itemHrid : null,
    };
}

/** One line per item and level, in one order, in whole units (the ledger would round a part of one away) */
function merged(lines) {
    const counts = new Map();
    for (const { itemHrid, enhancementLevel = 0, count } of lines) {
        const key = `${itemHrid}@${enhancementLevel}`;
        const line = counts.get(key) || { itemHrid, enhancementLevel, count: 0 };
        line.count += count;
        counts.set(key, line);
    }
    return [...counts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, line]) => ({ ...line, count: Math.ceil(line.count - 1e-9) }))
        .filter((line) => line.count > 0);
}

/** Whether a claim in the ledger already says what this one would, and is not due to be stamped again */
function stands(held, { lines, label, enhances }) {
    if (!held || Date.now() - Number(held.updatedAt) > RENEW_MS) return false;
    return (
        held.label === label &&
        (held.enhances || null) === enhances &&
        JSON.stringify(merged(held.lines || [])) === JSON.stringify(lines)
    );
}

/**
 * How a target is locked, everything its bill follows from: two that differ have different bills.
 * @param {Object|undefined} target - A stored target
 * @returns {string}
 */
function lockedAs(target) {
    const { mode, route, craft, craftDepth, noSell, lock } = target || {};
    return JSON.stringify([mode, route, craft, craftDepth, Boolean(noSell), lock].map((value) => value ?? null));
}

/**
 * Keep the claims of the locked cards, whether or not a card is on screen.
 *
 * @param {Object} card - The card module's side
 * @param {() => Object} card.targets - The list in memory, by key
 * @param {(characterId: string) => boolean} card.loadedFor - Whether that list is this character's
 * @param {(key: string) => Object} card.cost - One target, costed now
 * @returns {{loaded: Function, recount: Function, moved: Function}} `loaded()` once the list was read back.
 *   `recount(soon)` counts again: at once for a press, after the gap for the game's events. `moved()` is for the bag: only when something a
 *   locked card needs did
 */
export function createCardClaims({ targets, loadedFor, cost }) {
    let timer = null;
    let due = 0;
    let running = false;
    let again = false;
    let lastRun = 0;
    /** What the last count read from the bag, and the items it read */
    let watched = new Set();
    let seen = '';
    /** The cards last swept for, while the setting is off and the ledger cannot be listed */
    let swept = null;
    /** Whether a card was locked when the list was last looked at */
    let hadLocked = false;

    const who = () => dataManager.getCurrentCharacterId?.() || null;
    const locked = () => Object.entries(targets()).filter(([, target]) => isLocked(target));
    const bagRows = () =>
        (dataManager.getInventory?.() || []).map((item) => [
            item.itemHrid,
            `${item.itemHrid}@${item.enhancementLevel || 0}:${item.itemLocationHrid}:${item.count}`,
        ]);
    const stampOf = (rows) =>
        rows
            .filter(([itemHrid]) => watched.has(itemHrid))
            .map(([, row]) => row)
            .sort()
            .join('|');

    /**
     * Let go of every claim whose card the stored list does not say is locked and unfinished.
     * @returns {Promise<Object|null>} The stored list; null when it cannot be relied on
     */
    async function sweep(gone) {
        const stored = await storedSavingsTargets();
        // Nothing stored under cards locked here is a save that has not landed, not a list emptied
        if (gone() || !stored || (locked().length && !Object.keys(stored).length)) return null;
        const stays = Object.keys(stored).filter((key) => isLocked(stored[key]) && !reached(stored[key]));
        await releaseMissing(CARD_OWNERS, stays.map(cardOwner));
        return stored;
    }

    /** @returns {Promise<boolean>} False when storage was not read, or not up to date, and it has to be tried again */
    async function count() {
        const character = who();
        const gone = () => who() !== character || !loadedFor(character);
        // A bag not loaded says nothing about what is held, and a tab cut off from the game holds an old one
        if (!character || gone() || connectionState.getState() === 'disconnected') return true;
        const rows = bagRows();
        if (!rows.length) return true;
        lastRun = Date.now();
        const on = reservationsEnabled();
        hadLocked = locked().length > 0;

        await ensureReservationsLoaded();
        if (gone()) return true;
        if (!reservationsReadable()) return false;
        const live = locked().filter(([, target]) => !reached(target));
        const owners = new Set(live.map(([key]) => cardOwner(key)));
        const sweepFor = `${character}|${[...owners].join('|')}`;
        const orphaned = on
            ? Object.keys(allReservations()).some((id) => id.startsWith(CARD_OWNERS) && !owners.has(id))
            : sweepFor !== swept;
        // First, so that no card is counted against a claim that is on its way out
        if (orphaned) {
            const stored = await sweep(gone);
            if (gone()) return true;
            if (!stored) return false;
        }
        swept = on ? null : sweepFor;
        const needs = new Set(locked().map(([, target]) => target.itemHrid));
        watched = needs;
        seen = stampOf(rows);
        if (!on) return true;

        // In list order, each card against the claims of the ones before it as they come out of this count
        const settled = new Map();
        const taken = new Map();
        const changed = [];
        const same = [];
        for (const [key] of live) {
            // One card a task: costing a long list in one go freezes the page
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (gone()) return true;
            if (!isLocked(targets()[key])) continue;
            const as = lockedAs(targets()[key]);
            const ownerId = cardOwner(key);
            const held = allReservations()[ownerId];
            try {
                const costed = cost(key);
                const plan = withDraftClaims(settled, () => claimLines(costed));
                const got = costed.upgradeBaseAcquisition;
                const parts = Object.keys({ ...got?.inputCrafts, ...got?.baseCrafts });
                for (const hrid of [costed.recipe?.upgradeItemHrid, ...parts]) needs.add(hrid);
                for (const line of plan?.lines || held?.lines || []) needs.add(line.itemHrid);
                if (!plan) {
                    if (held && Date.now() - Number(held.updatedAt) > RENEW_MS)
                        changed.push({ key, as, ownerId, ...held });
                    continue;
                }
                // One copy is one card's: the first on the list has it, and the next claims the rest of its bill
                const lines = merged(
                    plan.lines.filter((line) => {
                        if (!line.copy) return true;
                        const copy = `${line.itemHrid}@${line.enhancementLevel}`;
                        const used = taken.get(copy) || 0;
                        if (used >= copiesHeld(line.itemHrid, line.enhancementLevel)) return false;
                        taken.set(copy, used + 1);
                        return true;
                    })
                );
                const name = `${costed.name}${costed.enhancementLevel ? ` +${costed.enhancementLevel}` : ''}`;
                const { actions, enhances } = plan;
                const entry = { key, as, ownerId, label: `${name} (Equipment Watch)`, lines, actions, enhances };
                settled.set(ownerId, entry);
                if (stands(held, entry)) same.push({ ownerId, actions, actionsOnly: true });
                else if (held || lines.length) changed.push(entry);
            } catch (error) {
                console.error('[EquipmentSavings] Counting what a locked card needs failed:', error);
            }
        }
        seen = stampOf(rows);

        let claims = [];
        if (changed.length) {
            const stored = await sweep(gone);
            if (gone()) return true;
            if (!stored) return false;
            // Another tab may have locked the card another way: its claim is not replaced by the bill counted here
            claims = changed.filter(
                ({ key, as }) =>
                    isLocked(stored[key]) &&
                    isLocked(targets()[key]) &&
                    lockedAs(stored[key]) === as &&
                    lockedAs(targets()[key]) === as
            );
        }
        await reserveMany([...claims, ...same], { abandoned: gone });
        // A lock this tab has yet to save is claimed for once it is; one another tab took away is not waited for
        const left = changed.some(({ key }) => isLocked(targets()[key]) && !claims.some((claim) => claim.key === key));
        return !(left && savingsSaveWaiting());
    }

    async function run() {
        if (running) {
            again = true;
            return;
        }
        running = true;
        let read = true;
        try {
            read = await count();
        } catch (error) {
            console.error('[EquipmentSavings] Holding the items of the locked cards failed:', error);
        } finally {
            running = false;
        }
        if (again) arm(0);
        else if (!read) arm(RETRY_MS);
        again = false;
    }

    function arm(delay) {
        const at = Date.now() + delay;
        if (timer !== null && due <= at) return;
        clearTimeout(timer);
        due = at;
        timer = setTimeout(() => {
            timer = null;
            run();
        }, delay);
    }

    config.onSettingChange?.(RESERVATIONS_SETTING, () => arm(0));

    return {
        loaded: () => arm(0),
        recount: (soon = false) => {
            const any = locked().length > 0;
            // Nothing locked and nothing unlocked since: nothing to claim or let go
            if (any || hadLocked) arm(soon ? 0 : GAP_MS);
            hadLocked = any;
        },
        moved: () => {
            if (!locked().length) return;
            if (Date.now() - lastRun > RECOUNT_MS || stampOf(bagRows()) !== seen) arm(GAP_MS);
        },
    };
}

/**
 * The line of a locked card whose items nothing holds, because the setting is off.
 * @param {Object} target - A costed target
 * @param {Function} redraw - After the press
 * @returns {HTMLElement|null} Null when they are held, or there is nothing to hold
 */
export function holdNote(target, redraw) {
    if (!target.pin || target.done || reservationsEnabled() || !claimLines(target)?.lines.length) return null;
    const row = document.createElement('div');
    row.dataset.holdNote = target.itemHrid;
    Object.assign(row.style, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '11px' });
    const text = document.createElement('span');
    text.textContent = 'Its items are not being held.';
    Object.assign(text.style, { color: ROW_COLORS.accent, flex: '1' });
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Hold them';
    button.dataset.panelControl = `hold:${target.key}`;
    button.title =
        'Turns on "Share one inventory between plans": Bulk Sell and other plans leave what locked cards, goals ' +
        'and crafting plans need.';
    styleGameButton(button, 'primary', true);
    Object.assign(button.style, { height: 'auto', minHeight: '32px' });
    button.addEventListener('click', () => {
        config.setSetting(RESERVATIONS_SETTING, true);
        redraw();
    });
    row.append(text, button);
    return row;
}
