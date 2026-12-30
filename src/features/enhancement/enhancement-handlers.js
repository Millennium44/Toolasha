/**
 * Enhancement Event Handlers
 * Automatically detects and tracks enhancement events from WebSocket messages
 */

import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import enhancementTracker from './enhancement-tracker.js';
import enhancementUI from './enhancement-ui.js';
import config from '../../core/config.js';
import { calculateSuccessXP, calculateFailureXP, calculateAdjustedAttemptCount } from './enhancement-xp.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { runningAction } from '../../utils/combat-actions.js';
import { priceAtLevel, priceGuarded, priceMirror } from '../../utils/enhancement-input-pricing.js';
import {
    SessionState,
    getCurrentLegCounters,
    addGapAttempts,
    addOfflineGap,
    chargeOfflineGap,
} from './enhancement-session.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';
import { noteEndPrice } from './enhancement-sale-prices.js';

// Id of the queue action the tracker last saw running as the enhance row. Read against
// dataManager's merged queue in handleActionsUpdated so a second enhance queued behind the
// running one (present in the delta, not yet running) is never mistaken for a switch or a stop.
let trackedEnhanceActionId = null;

const ENHANCE_ACTION_HRID = '/actions/enhancing/enhance';

/** The character the page is on now (null before one is known) */
function currentCharacterId() {
    return dataManager.getCurrentCharacterId?.() ?? null;
}
const PHILOSOPHERS_MIRROR_HRID = '/items/philosophers_mirror';

// The level the running enhance stood at before its next attempt, read off the queue row
// (actions_updated, or the login snapshot) — { actionId, itemHrid, level, currentCount }.
//
// An action_completed carries only the level the attempt ended at. From that alone the level
// it started at cannot be told: +6 is a success from +5, a protected failure from +7, or a
// Blessed jump from +4, and +0 is a failure from anywhere. The queue row seen before the
// attempt says exactly where it started.
let pendingBaseline = null;
// When the row behind the baseline last handed out was seen (see takeBaseline), else null
let lastBaselineSeenAt = null;

/**
 * The baseline a queue row gives the attempt that follows it.
 * @param {Object} action - Enhance row from the queue
 * @returns {Object|null} Baseline, or null when the row names no item
 */
function baselineFrom(action) {
    const { itemHrid, level } = parseItemHash(action?.primaryItemHash);
    if (!itemHrid) return null;
    return {
        actionId: action.id ?? null,
        itemHrid,
        level,
        currentCount: Number.isFinite(action.currentCount) ? action.currentCount : null,
        // When the row was seen: the attempt that follows it began then
        seenAt: Date.now(),
    };
}

/**
 * Take the pending baseline for this attempt, if it describes it: the same item, the same
 * queue action, and the count just before this one. Consumed either way.
 * @param {Object} action - endCharacterAction of the attempt
 * @param {string} itemHrid - Item being enhanced
 * @returns {number|null} The level the attempt started from, or null when unknown
 */
function takeBaseline(action, itemHrid) {
    const baseline = pendingBaseline;
    pendingBaseline = null;
    lastBaselineSeenAt = null;
    if (!baseline || baseline.itemHrid !== itemHrid) return null;
    if (baseline.actionId != null && action.id != null && baseline.actionId !== action.id) return null;
    if (
        baseline.currentCount != null &&
        Number.isFinite(action.currentCount) &&
        action.currentCount !== baseline.currentCount + 1
    ) {
        return null;
    }
    lastBaselineSeenAt = baseline.seenAt ?? null;
    return baseline.level;
}

/**
 * Setup enhancement event handlers
 */
export function setupEnhancementHandlers() {
    // A fresh setup re-derives this from scratch via the bootstrap below rather than carrying
    // over a stale id from whatever ran before it (a previous character, or a prior setup/
    // cleanup cycle within the same one).
    trackedEnhanceActionId = null;
    pendingBaseline = null;

    // Listen for action_completed (when enhancement completes)
    webSocketHook.on('action_completed', handleActionCompleted);

    // Listen on dataManager rather than the raw socket: dataManager merges the actions_updated
    // delta into the full queue before re-emitting, so by the time this fires
    // dataManager.getCurrentActions() already reflects the merge (see handleActionsUpdated).
    dataManager.on('actions_updated', handleActionsUpdated);
    dataManager.on('character_initialized', handleReconnect);

    // TLA-043 Layer A: handlers are registered above FIRST so a completion can never land in a
    // gap between subscribing and inspecting current state. Only now do we check DataManager's
    // already-cached current action for an Enhance queue that was already running before these
    // handlers existed (setting enabled mid-run, page reload, or character switch).
    bootstrapFromCurrentEnhancingAction();
}

/**
 * TLA-043 Layer A of the mid-run bootstrap: if Enhancing is already the running action per
 * DataManager's cached current-character actions and there is no session yet, arm the same
 * pendingSessionStart flag a live actions_updated would have set, so the next action_completed
 * creates a session regardless of currentCount. Does not backfill history from the cached action.
 * Uses runningAction() (execution order, lowest ordinal) rather than array position — a requeued
 * repeat sits first in the queue with a higher ordinal, so positional reads pick the wrong entry.
 */
function bootstrapFromCurrentEnhancingAction() {
    if (!config.getSetting('enhancementTracker')) return;
    if (!enhancementTracker.isInitialized) return;

    const activeEnhancingAction = runningAction(
        dataManager.getCurrentActions(),
        (action) => action.actionHrid === ENHANCE_ACTION_HRID
    );

    // A session left in progress whose run is no longer the one going ended while no page was
    // connected (target reached, materials or protection run out, stopped from another device).
    // No actions_updated will ever say so: close it now, at its last recorded attempt, rather
    // than leave it open until some later run finalizes it with that later moment as its end —
    // which stretched its duration and its gold-sources day span over the idle gap. Only
    // against a loaded character: an empty queue before the snapshot lands means nothing.
    //
    // The same item is not the same run: a new queue action for it (a different id than the
    // session's last attempt) is a run started after the stored one ended.
    let currentSession = enhancementTracker.getCurrentSession();
    let closedEndedRun = false;
    const sameRun = isSameRun(currentSession, activeEnhancingAction);
    if (currentSession && currentSession.state === SessionState.TRACKING && dataManager.characterData && !sameRun) {
        // The last attempt seen: lastUpdateTime moves only on a scored one, lastAttempt on any
        const lastSeen = Math.max(currentSession.lastUpdateTime || 0, currentSession.lastAttempt?.timestamp || 0);
        void enhancementTracker.finalizeCurrentSession(lastSeen || currentSession.startTime);
        currentSession = null;
        closedEndedRun = true;
    }

    if (!activeEnhancingAction) return;

    // The snapshot is the level the item stands at now, after anything that completed while no
    // page was connected — the one baseline the next live attempt can be scored against.
    pendingBaseline = baselineFrom(activeEnhancingAction);

    if (currentSession) {
        trackedEnhanceActionId = activeEnhancingAction.id;
        void reconcileReloadGap(currentSession, activeEnhancingAction);
        return;
    }

    // A completed session for this item near this level is meant to be picked back up by
    // extending it (see findExtendableSession below in handleEnhancementResult), not shadowed by
    // a brand-new one — the same failure mode enhancement-tracker.js's disable() already guards
    // against for a character switch that lands with pendingSessionStart still set. Leave that
    // case alone here too; the next action_completed still finds and extends it on its own.
    // Not the run just closed as ended, though: it is the same item near the same level, and
    // extending it would fold the new run into the old one after all.
    const { itemHrid, level } = parseItemHash(activeEnhancingAction.primaryItemHash);
    if (
        !closedEndedRun &&
        itemHrid &&
        enhancementTracker.findExtendableSession(itemHrid, level, activeEnhancingAction)
    ) {
        // The cached row is already the run we will extend. Remember its id so
        // a routine update of that same row cannot arm a forced new session.
        trackedEnhanceActionId = activeEnhancingAction.id;
        return;
    }

    enhancementTracker.setPendingStart();
    trackedEnhanceActionId = activeEnhancingAction.id;
}

/**
 * Whether the running enhance in a snapshot is the run a stored session was recording.
 *
 * The queue action id settles it when both sides have one. A session saved before attempts
 * carried their action id has none, and a missing id is unknown, not a match: the run is then
 * the same only if everything else the snapshot says agrees — the same target and protect-from
 * levels, a count no lower than the attempts this leg recorded (a new action counts from zero),
 * and, when both sides carry a count, a level reachable from the session's in that many
 * attempts (at most +2 each, with Blessed Tea).
 * @param {Object|null} session - The tracker's current session
 * @param {Object|null} active - The running enhance row from the snapshot
 * @returns {boolean}
 */
function isSameRun(session, active) {
    if (!session || !active) return false;
    const { itemHrid, level } = parseItemHash(active.primaryItemHash);
    if (itemHrid !== session.itemHrid) return false;

    const last = session.lastAttempt;
    if (last?.actionId != null && active.id != null) return last.actionId === active.id;

    if ((active.enhancingMaxLevel || 0) !== (session.targetLevel || 0)) return false;
    if ((active.enhancingProtectionMinLevel || 0) !== (session.protectFrom || 0)) return false;

    const count = Number.isFinite(active.currentCount) ? active.currentCount : null;
    if (count !== null && count < getCurrentLegCounters(session).attempts) return false;
    if (count !== null && Number.isFinite(last?.currentCount)) {
        const delta = count - last.currentCount;
        const from = Number.isFinite(last.level) ? last.level : session.currentLevel;
        if (delta < 0) return false;
        if (delta === 0 ? level !== from : level > from + 2 * delta) return false;
    }
    return true;
}

/**
 * The level the enhanced item went offline at, from the login's own item changes.
 *
 * The last level this page saw is not it when the run went on from another device in between: the items then
 * hold only the later part. No row for the item means its level did not move. More than one copy taken out,
 * or none beside a change (copies of the item used as protections, or crafted in the same absence), does not
 * say which one was being enhanced.
 * @param {Array<Object>} offlineItems - The login's item changes
 * @param {string} itemHrid - The enhanced item
 * @param {number} endLevel - The level the login came back with
 * @returns {number|null} The level, or null when the changes do not say
 */
function offlineStartLevel(offlineItems, itemHrid, endLevel) {
    const levelOf = (row) => row.enhancementLevel || 0;
    const rows = offlineItems.filter((row) => row?.itemHrid === itemHrid && row.offlineCount);
    if (rows.length === 0) return endLevel;
    const taken = rows.filter((row) => row.offlineCount < 0);
    const cameBack = rows.some((row) => row.offlineCount > 0 && levelOf(row) === endLevel);
    return taken.length === 1 && taken[0].offlineCount === -1 && cameBack ? levelOf(taken[0]) : null;
}

/**
 * Record the part of a reload gap that the login's Welcome Back items hold, so gold sources can leave it
 * to the Offline row.
 *
 * Read off the login's own queue row, not the queue as it stands: an attempt that finished between the
 * login and this module starting is not in those items, and a tracker switched on later in the page still
 * finds that login's payload. A login that brought no items (a quick refresh) records nothing.
 * @param {Object} session - The tracker's current session (mutated)
 * @param {Object} active - The running enhance row
 * @param {number} seenTo - The attempt count already accounted for
 * @returns {Object|null} The recorded gap
 */
function recordOfflineGap(session, active, seenTo) {
    const login = dataManager.characterData;
    if (!(login?.offlineItems?.length > 0)) return null;
    // The window exactly as the Offline row and the combat recorder name it
    const from = Date.parse(login.character?.lastOfflineTime);
    const to = Date.parse(login.currentTimestamp);
    if (!(to > from)) return null;
    const row = (login.characterActions || []).find((action) => action?.id === active.id);
    if (!row || !(row.currentCount > seenTo)) return null;
    const { itemHrid, level } = parseItemHash(row.primaryItemHash);
    if (itemHrid !== session.itemHrid) return null;
    return addOfflineGap(session, {
        from,
        to,
        startCount: seenTo,
        count: row.currentCount,
        startLevel: offlineStartLevel(login.offlineItems, itemHrid, level),
        endLevel: level,
    });
}

/**
 * A page that comes up on a session already in progress: the game kept enhancing while no page
 * was connected, and the attempt that completed in that gap was never delivered as an
 * action_completed — the login snapshot already includes it. When the snapshot is exactly one
 * attempt on from the last one recorded, on the same queue action, that attempt is known in
 * full (its start level is the one recorded, its end level the snapshot's) and is scored now.
 * A longer gap cannot be told apart attempt by attempt, so it is not charged: the session's
 * counts stay as measured and the attempts missed are recorded on it (gapAttempts), which the
 * panel states. The snapshot baseline still keeps the next live attempt from being scored
 * against the stale level.
 * @param {Object} session - The tracker's current session
 * @param {Object} active - The running enhance row from the snapshot
 * @returns {Promise<void>}
 */
async function reconcileReloadGap(session, active) {
    const { itemHrid, level } = parseItemHash(active.primaryItemHash);
    const last = session.lastAttempt;
    if (!itemHrid || session.itemHrid !== itemHrid || !last) return;
    if (last.actionId == null || last.actionId !== active.id) return;
    if (!Number.isFinite(last.currentCount) || !Number.isFinite(active.currentCount)) return;
    // Attempts already counted by an earlier reload that found the same gap (gapThrough) are
    // not counted again; the live-result path reads the same watermark
    const hasWatermark = Number.isFinite(last.gapThrough);
    const seenTo = Math.max(last.currentCount, hasWatermark ? last.gapThrough : -Infinity);
    const delta = active.currentCount - seenTo;
    if (delta > 1 || (delta === 1 && hasWatermark)) {
        // With a watermark the recorded level is stale, so even a single new attempt cannot be
        // scored. No watermark and delta 1 falls through to be scored below.
        try {
            // Remember how far the gap has been counted, so neither the next live attempt nor
            // another reload counts the same attempts again. The snapshot already includes its
            // own count, and the next live result is the one after it, so the whole delta is missed.
            recordOfflineGap(session, active, seenTo);
            session.lastAttempt = { ...last, gapThrough: active.currentCount };
            addGapAttempts(session, delta);
            await enhancementTracker.saveSessions();
            enhancementUI.scheduleUpdate();
        } catch (error) {
            console.error('[EnhancementHandlers] Recording the reload gap failed:', error);
        }
        return;
    }
    if (delta !== 1) return;

    try {
        const gap = recordOfflineGap(session, active, seenTo);
        await applyAttempt({
            session,
            action: active,
            itemHrid,
            previousLevel: last.level,
            newLevel: level,
            scored: true,
        });
        if (gap) {
            chargeOfflineGap(session, gap);
            await enhancementTracker.saveSessions();
        }
    } catch (error) {
        console.error('[EnhancementHandlers] Reconciling the reload gap failed:', error);
    }
}

/**
 * The connection dropped and came back in the same open page: the login that follows carries what was done
 * meanwhile as a page load's does, and nothing sets these handlers up again. The first attempt after it
 * arrives later than this (the socket holds messages back until the login is in place). So the same steps are
 * taken: a run still going has its gap reconciled, and one that ended meanwhile is closed at its last
 * recorded attempt. Left open, the next run's first queue update closed it at that later moment, and its
 * figures were spread over the days between. A character switch sets the handlers up afresh and is left to that.
 * @param {Object} login - The character data
 */
function handleReconnect(login) {
    if (login?._isCharacterSwitch) return;
    bootstrapFromCurrentEnhancingAction();
}

/**
 * Handle actions_updated message (detects new enhancing queue)
 * Sets pendingSessionStart so the next action_completed creates a session regardless of currentCount.
 * @param {Object} data - WebSocket message data
 */
async function handleActionsUpdated(data) {
    if (!config.getSetting('enhancementTracker')) return;
    if (!enhancementTracker.isInitialized) return;

    const actions = data.endCharacterActions;
    if (!Array.isArray(actions)) return;
    // Decide from the merged queue (dataManager has already folded this delta into it before
    // emitting), not the delta rows — the delta lists only what changed, so a second enhance
    // queued behind the running one would otherwise be mistaken for the row actually running
    // and wrongly end the live session's stats/history.
    const enhancingAction = runningAction(
        dataManager.getCurrentActions(),
        (action) => action.actionHrid === ENHANCE_ACTION_HRID
    );
    // A mid-run pickup may first see action_completed, with no queue update or
    // login snapshot to initialize the module-local id. That attempt still
    // records the running id on the session before the next queue update.
    const currentSession = enhancementTracker.getCurrentSession();
    const observedActionId = trackedEnhanceActionId ?? currentSession?.lastAttempt?.actionId ?? null;

    // Nothing about enhancing changed — unless an enhance queued behind something else has just
    // come to the front. The delta then carries only the row that finished ahead of it, and
    // this is the one message that says the run has started (and at what level).
    const deltaHasEnhance = actions.some((a) => a?.actionHrid === ENHANCE_ACTION_HRID);
    if (!deltaHasEnhance && (!enhancingAction || enhancingAction.id === observedActionId)) return;

    if (enhancingAction && enhancingAction.id === observedActionId) {
        // Same run still executing (e.g. a differently-targeted enhance queued behind it) —
        // nothing to react to.
        trackedEnhanceActionId = observedActionId;
        return;
    }
    const previousActionId = observedActionId;
    trackedEnhanceActionId = enhancingAction?.id ?? null;
    pendingBaseline = enhancingAction ? baselineFrom(enhancingAction) : null;

    if (!enhancingAction) {
        // No enhance action is running anymore — a real stop.
        if (currentSession) {
            await enhancementTracker.finalizeCurrentSession();
        }
        return;
    }

    enhancementTracker.setPendingStart();

    // If the target level or protection level changed, finalize the current session so the
    // next action_completed starts a fresh one instead of continuing the old one.
    if (currentSession) {
        // A new queue id is a new run even when the player queues the same item with
        // the same target and protection settings again. Keep its attempts and XP separate.
        const runChanged =
            previousActionId != null && enhancingAction.id != null && previousActionId !== enhancingAction.id;
        const targetChanged = enhancingAction.enhancingMaxLevel !== currentSession.targetLevel;
        const protectionChanged =
            (enhancingAction.enhancingProtectionMinLevel || 0) !== (currentSession.protectFrom || 0);
        if (runChanged || targetChanged || protectionChanged) {
            await enhancementTracker.finalizeCurrentSession();
        }
    }
}

/**
 * Handle action_completed message (detects enhancement results)
 * @param {Object} data - WebSocket message data
 */
async function handleActionCompleted(data) {
    if (!config.getSetting('enhancementTracker')) return;
    if (!enhancementTracker.isInitialized) return;

    const action = data.endCharacterAction;
    if (!action) return;

    // Check if this is an enhancement action
    // Ultimate Enhancement Tracker checks: actionHrid === "/actions/enhancing/enhance"
    if (action.actionHrid !== ENHANCE_ACTION_HRID) {
        return;
    }

    // Handle the enhancement
    await handleEnhancementResult(action, data);
}

/**
 * Extract protection item HRID from action data
 * @param {Object} action - Enhancement action data
 * @returns {string|null} Protection item HRID or null
 */
function getProtectionItemHrid(action) {
    // Check if protection is enabled
    if (!action.enhancingProtectionMinLevel || action.enhancingProtectionMinLevel < 2) {
        return null;
    }

    const { itemHrid } = parseItemHash(action.secondaryItemHash);
    if (itemHrid) return itemHrid;

    // Fallback: check if there's a direct enhancingProtectionItemHrid field
    if (action.enhancingProtectionItemHrid) {
        return action.enhancingProtectionItemHrid;
    }

    return null;
}

/**
 * Whether a protected failure kept its protection item (Conservation talisman).
 *
 * Nothing in the message flags it. `endCharacterItems` lists only the stacks that changed, so a
 * consumed protection shows its own stack (the one `secondaryItemHash` names) with the new count,
 * and a kept one leaves it out. The stack is told apart from the enhanced item by its hash, or by
 * item and enhancement level: the protection may be the same item type as the one enhanced.
 * Kept only when the list is a non-empty array with no such row; a missing or empty list is an
 * unknown shape (a reload-gap attempt carries no message), counted as consumed as before. The
 * Philosopher's Mirror is never kept.
 * @param {Object} action - Enhance action
 * @param {string} protectionItemHrid - The protection item
 * @param {Array|undefined} changedItems - The message's endCharacterItems
 * @param {string} enhancedItemHrid - The item being enhanced
 * @param {number} newLevel - Level the failed attempt ended at
 * @returns {boolean}
 */
function protectionWasKept(action, protectionItemHrid, changedItems, enhancedItemHrid, newLevel) {
    if (protectionItemHrid === PHILOSOPHERS_MIRROR_HRID) return false;
    if (!Array.isArray(changedItems) || changedItems.length === 0) return false;
    const hash = action.secondaryItemHash;
    const { level } = parseItemHash(hash);
    // A hash without an explicit level names the item only: its stack may be at any level
    const lastPart = typeof hash === 'string' ? hash.split('::').pop() : '';
    const explicitLevel = Number.isFinite(Number.parseInt(lastPart, 10)) && !lastPart.startsWith('/');
    // The protection is the very stack the failed item lands on: that stack loses one copy and
    // gains one, so it may be absent from the list whether or not the protection was spent
    if (protectionItemHrid === enhancedItemHrid && (!explicitLevel || level === newLevel)) return false;
    const inInventory = (row) => row.itemLocationHrid == null || row.itemLocationHrid === '/item_locations/inventory';
    // Evidence the list covers this attempt: the failed item's new stack always changes
    const covered = changedItems.some(
        (row) =>
            row &&
            typeof row === 'object' &&
            row.itemHrid === enhancedItemHrid &&
            (row.enhancementLevel || 0) === newLevel &&
            inInventory(row)
    );
    if (!covered) return false;
    const touched = changedItems.some((row) => {
        if (!row || typeof row !== 'object') return true;
        if (typeof hash === 'string' && row.hash === hash) return true;
        if (row.itemHrid !== protectionItemHrid) return false;
        if (explicitLevel && (row.enhancementLevel || 0) !== level) return false;
        return inInventory(row);
    });
    return !touched;
}

/**
 * Get enhancement materials and costs for an item
 * Based on Ultimate Enhancement Tracker's getEnhancementMaterials function
 * @param {string} itemHrid - Item HRID
 * @returns {Array|null} Array of [hrid, count] pairs or null
 */
function getEnhancementMaterials(itemHrid) {
    try {
        const gameData = dataManager.getInitClientData();
        const itemData = gameData?.itemDetailMap?.[itemHrid];

        if (!itemData) {
            return null;
        }

        // Get the costs array
        const costs = itemData.enhancementCosts;

        if (!costs) {
            return null;
        }

        let materials = [];

        // Case 1: Array of objects (current format)
        if (Array.isArray(costs) && costs.length > 0 && typeof costs[0] === 'object') {
            materials = costs.map((cost) => [cost.itemHrid, cost.count]);
        }
        // Case 2: Already in correct format [["/items/foo", 30], ["/items/bar", 20]]
        else if (Array.isArray(costs) && costs.length > 0 && Array.isArray(costs[0])) {
            materials = costs;
        }
        // Case 3: Object format {"/items/foo": 30, "/items/bar": 20}
        else if (typeof costs === 'object' && !Array.isArray(costs)) {
            materials = Object.entries(costs);
        }

        // Filter out any invalid entries
        materials = materials.filter(
            (m) => Array.isArray(m) && m.length === 2 && typeof m[0] === 'string' && typeof m[1] === 'number'
        );

        return materials.length > 0 ? materials : null;
    } catch {
        return null;
    }
}

/**
 * Track material costs for current attempt
 * Based on Ultimate Enhancement Tracker's trackMaterialCosts function
 * @param {string} itemHrid - Item HRID
 * @returns {Promise<void>}
 */
async function trackMaterialCosts(itemHrid, live = () => true) {
    const materials = getEnhancementMaterials(itemHrid) || [];

    for (const [resourceHrid, count] of materials) {
        // Each charge yields; the rest of the attempt belongs to the session it started on, or to none
        if (!live()) return;
        if (resourceHrid.includes('/items/coin')) {
            await enhancementTracker.trackCoinCost(count);
        } else {
            await enhancementTracker.trackMaterialCost(resourceHrid, count);
        }
    }
}

/**
 * What a copy at an enhancement level costs to buy. A level nobody lists is 0 when the mode buys at the ask,
 * even with a bid on it: that bid is what somebody offers, not a price a copy can be had for.
 * @param {string} itemHrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number} Unit price, 0 when unpriced
 */
function copyPriceAt(itemHrid, level) {
    const priced = priceAtLevel(itemHrid, level);
    return priced.bidOnly ? 0 : priced.price || 0;
}

/**
 * Price of one unit of an item at an enhancement level, through the shared enhancement input rule
 * (the same figures the panel, the tooltip and the advisor quote): the Philosopher's Mirror and the
 * +0 base item at their guarded profit-mode price, an enhanced copy at what that level costs to buy.
 * No quote is 0 (unpriced), never the vendor price: the tracker flags the session rather than
 * booking a figure far below what the item costs to buy.
 * @param {string} itemHrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number} Unit price (0 when nothing prices it)
 */
function unitPrice(itemHrid, level = 0) {
    if (itemHrid === PHILOSOPHERS_MIRROR_HRID) return priceMirror().price || 0;
    return copyPriceAt(itemHrid, level);
}

/**
 * Price of the protection item one protected failure consumed. A spare loaded at an enhancement
 * level (the last segment of its item hash) is that stack, and is charged what that level costs
 * to buy, not the +0 price. A level nobody lists (or only a bid stands on) falls back to the +0 price. An item
 * with no market quote at all is 0 (unpriced), never the vendor price.
 * @param {Object} action - Enhance action
 * @param {string} protectionItemHrid - The protection item consumed
 * @returns {number} Unit price, 0 when unpriced
 */
function protectionUnitPrice(action, protectionItemHrid) {
    const loaded = parseItemHash(action?.secondaryItemHash);
    if (loaded.itemHrid === protectionItemHrid && loaded.level > 0) {
        const price = copyPriceAt(protectionItemHrid, loaded.level);
        if (price > 0) return price;
    }
    // The +0 price is the shared guarded protection price: the figure the panel's table and the
    // tooltip quote for the same item
    return priceGuarded(protectionItemHrid).price || 0;
}

/**
 * Whether the action's protection slot holds a Philosopher's Mirror.
 * @param {Object} action - Enhance action
 * @returns {boolean}
 */
function usesPhilosophersMirror(action) {
    // The loaded item's hash first; the configured field when the action carries no hash, the
    // same precedence getProtectionItemHrid and the queue display use
    const loaded = parseItemHash(action?.secondaryItemHash).itemHrid || action?.enhancingProtectionItemHrid || null;
    return loaded === PHILOSOPHERS_MIRROR_HRID;
}

/**
 * The protection item the run is set up with: the mirror when one is loaded, else the protection
 * item when protect-from is on, else null.
 * @param {Object} action - Enhance action
 * @returns {string|null}
 */
function configuredProtectionItem(action) {
    return usesPhilosophersMirror(action) ? PHILOSOPHERS_MIRROR_HRID : getProtectionItemHrid(action);
}

/**
 * Charge one Philosopher's Mirror attempt. The game replaces the enhancement costs of a mirror
 * attempt with one copy of the base item at one level below the item, and the mirror itself is
 * consumed every attempt (game client: getPhilosophersMirrorCost, and the mirror's item
 * description). None of the item's normal materials or coins are spent.
 * @param {string} itemHrid - Item being enhanced
 * @param {number} fromLevel - Level the attempt started at
 * @param {() => boolean} [live] - Whether the attempt's session is still the tracker's current one
 * @returns {Promise<void>}
 */
async function trackMirrorCosts(itemHrid, fromLevel, live = () => true) {
    const baseHrid = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.baseItemHrids?.[0] || itemHrid;
    const copyLevel = Math.max(0, fromLevel - 1);
    const copyPrice = unitPrice(baseHrid, copyLevel);
    if (!live()) return;
    await enhancementTracker.trackMaterialCost(baseHrid, 1, copyPrice);
    if (!live()) return;
    await enhancementTracker.trackMirrorCost(unitPrice(PHILOSOPHERS_MIRROR_HRID));
}

/**
 * Charge and, when its start level is known, score one attempt against the session.
 *
 * The level baseline is claimed and handed on in one synchronous step at the top. websocket.js
 * calls handlers fire-and-forget — it never awaits the promise an async handler returns — so a
 * second action_completed runs while the first is still suspended on the cost writes below.
 * Reading lastAttempt after those awaits, and writing it after them too, let a slower handler
 * stamp its own older level over a newer one.
 *
 * Game rules (client guide text): a success raises the level by 1 (Blessed Tea: 2); a failure
 * resets it to 0, or, protected, drops it by exactly 1 and consumes one protection item.
 * Protection is effective from +2. A Philosopher's Mirror attempt always succeeds.
 *
 * @param {Object} p
 * @param {Object} p.session - The session the attempt belongs to (the tracker's current one)
 * @param {Object} p.action - The enhance action as it stood after the attempt
 * @param {string} p.itemHrid - Item being enhanced
 * @param {number|null} p.previousLevel - Level the attempt started at, null when unknown
 * @param {number} p.newLevel - Level the attempt ended at
 * @param {boolean} p.scored - False when the start level is not known: costs only
 * @param {Array} [p.changedItems] - The message's endCharacterItems, when this attempt came from one
 * @param {*} [p.owner] - The character the attempt was played on (the current one when omitted)
 * @returns {Promise<void>}
 */
async function applyAttempt({
    session,
    action,
    itemHrid,
    previousLevel,
    newLevel,
    scored,
    changedItems,
    owner = currentCharacterId(),
}) {
    // The tracker's cost and outcome calls each book onto whatever session is current when they run.
    // A character switch between two of them swaps the session list, and the rest of this attempt
    // would land on the arriving character's run; so every call first checks the session is still
    // this one. Dropping the remainder of one departing attempt is the mild failure.
    const live = () => currentCharacterId() === owner && enhancementTracker.getCurrentSession() === session;

    session.lastAttempt = {
        attemptNumber: calculateAdjustedAttemptCount(session),
        level: newLevel,
        timestamp: Date.now(),
        actionId: action.id ?? null,
        currentCount: Number.isFinite(action.currentCount) ? action.currentCount : null,
        // The protection item this run is set up with, whether or not one has been consumed yet —
        // auto-resume compares the next run against it
        protectionItemHrid: configuredProtectionItem(action),
    };

    const knownStart = scored && Number.isFinite(previousLevel);
    const mirror = usesPhilosophersMirror(action);
    // The mirror is spent on an item at +1 or higher and at protect-from or higher; below protect-from
    // the attempt is an ordinary one that keeps the mirror and the copy. A +0 item makes no attempt at
    // all with a mirror loaded (measured on the test server 2026-12-12: +1 and +4 with protect-from 0
    // and +3 with protect-from 3 spent it, +3 with protect-from 5 spent materials).
    //
    // With no known start the result has to say it. The Blessed buff is "+2 instead of +1 on
    // enhancing success" and nothing in the client excludes a mirror success from it (the roll
    // is server-side), so a mirror result N came from N-1 or N-2. The mirror certainly applied when
    // N-2 is in its range too, or is +0 or below, where no attempt starts; the copy is then priced at
    // the un-Blessed reading. Otherwise a Blessed ordinary attempt fits and it stays ordinary.
    const mirrorMin = Math.max(1, action.enhancingProtectionMinLevel || 0);
    const certain = newLevel - 1 >= mirrorMin && (newLevel - 2 >= mirrorMin || newLevel - 2 < 1);
    const mirrorFrom = knownStart ? previousLevel : certain ? newLevel - 1 : -1;
    if (mirror && mirrorFrom >= mirrorMin) {
        await trackMirrorCosts(itemHrid, mirrorFrom, live);
    } else {
        await trackMaterialCosts(itemHrid, live);
    }
    if (!live()) return;

    if (!knownStart) {
        // Not scored — the level it started from is unknown, so it is no success or failure at
        // any level — but where the item now stands, and when that was seen, are known. Left
        // stale, the tile showed the pre-gap level, worth-it and gold sources valued the item
        // at it, and the extend guard compared a later run against it. Milestones stay as they
        // are: they record levels crossed, and the path to this one was not seen.
        session.currentLevel = newLevel;
        session.lastUpdateTime = Date.now();
        noteEndPrice(session);
        await enhancementTracker.saveSessions();
        enhancementUI.scheduleUpdate();
        return;
    }

    const wasSuccess = newLevel > previousLevel;
    // A failure resets to 0 or, protected, drops exactly one level. Level unchanged above 0 is
    // not an outcome the game produces — it means the baseline was wrong, so it is not scored.
    const wasFailure = newLevel < previousLevel || (previousLevel === 0 && newLevel === 0);
    const wasProtectedFailure = wasFailure && previousLevel >= 2 && newLevel === previousLevel - 1;

    if (wasProtectedFailure && !mirror) {
        const protectionItemHrid = getProtectionItemHrid(action);
        // getProtectionItemHrid and the price reads are synchronous: the check above still holds
        if (protectionItemHrid && protectionWasKept(action, protectionItemHrid, changedItems, itemHrid, newLevel)) {
            await enhancementTracker.trackKeptProtection();
        } else if (protectionItemHrid) {
            await enhancementTracker.trackProtectionCost(
                protectionItemHrid,
                protectionUnitPrice(action, protectionItemHrid)
            );
        }
    }

    if (!live()) return;
    if (wasSuccess) {
        session.totalXP += calculateSuccessXP(previousLevel, itemHrid);
        await enhancementTracker.recordSuccess(previousLevel, newLevel, newLevel - previousLevel >= 2);
        enhancementUI.scheduleUpdate();
    } else if (wasFailure) {
        session.totalXP += calculateFailureXP(previousLevel, itemHrid);
        await enhancementTracker.recordFailure(previousLevel, newLevel);
        enhancementUI.scheduleUpdate();
    }
}

/**
 * Start a session for the attempt in hand.
 * @param {Object} action - endCharacterAction
 * @param {string} itemHrid - Item being enhanced
 * @param {number} newLevel - Level the attempt ended at
 * @param {number|null} baselineLevel - Level it started at, when known
 * @param {number|null} [baselineSeenAt] - When the queue row behind that level was seen
 * @returns {Promise<Object|null>} The new session
 */
async function startSessionFor(action, itemHrid, newLevel, baselineLevel, baselineSeenAt = null) {
    const protectFrom = action.enhancingProtectionMinLevel || 0;
    let startLevel = baselineLevel;
    if (startLevel == null) {
        // No queue row was seen before this attempt. Best guess only — the attempt is not
        // scored — so the session tile has a level to show: below the protection threshold a
        // non-zero result most likely came from one level down.
        startLevel = newLevel;
        if (newLevel > 0 && newLevel < Math.max(2, protectFrom)) {
            startLevel = newLevel - 1;
        }
    }
    const targetLevel = action.enhancingMaxLevel || Math.min(newLevel + 5, ENHANCEMENT_SOLVER_MAX_LEVEL);

    // Auto-resume (off by default): the most recent session ended short of its target, and this
    // run is the same item, target and protection setup and starts exactly where it ended — the
    // level read off the queue row before this attempt, never a guess. Continue that session.
    //
    // That baseline is only the run's start when this is the run's first attempt: on a page load
    // after the new run has already done several, it is the level before the next one. The
    // action's own count says which — currentCount is 1 after the first attempt, and the
    // baseline was only taken when the row it came from counted one fewer (takeBaseline), i.e. 0.
    const firstAttempt = action.currentCount === 1;
    const resumableId = enhancementTracker.findResumableSession?.({
        itemHrid,
        startLevel: firstAttempt ? baselineLevel : null,
        targetLevel,
        protectFrom,
        protectionItemHrid: configuredProtectionItem(action),
    });
    if (
        resumableId &&
        (await enhancementTracker.resumeSessionById(
            resumableId,
            firstAttempt ? baselineSeenAt : null,
            configuredProtectionItem(action)
        ))
    ) {
        enhancementUI.switchToSession(resumableId);
        enhancementUI.scheduleUpdate();
        return enhancementTracker.getCurrentSession();
    }

    const sessionId = await enhancementTracker.startSession(
        itemHrid,
        startLevel,
        targetLevel,
        protectFrom,
        configuredProtectionItem(action)
    );
    enhancementUI.switchToSession(sessionId);
    enhancementUI.scheduleUpdate();
    return enhancementTracker.getCurrentSession();
}

/**
 * Handle enhancement result (success or failure)
 * @param {Object} action - Enhancement action data
 * @param {Object} data - Full WebSocket message data
 */
async function handleEnhancementResult(action, data) {
    try {
        const { itemHrid, level: newLevel } = parseItemHash(action.primaryItemHash);
        const rawCount = action.currentCount || 0;

        if (!itemHrid) {
            return;
        }

        // Taken first and synchronously, before anything below can yield to another attempt
        const baselineLevel = takeBaseline(action, itemHrid);
        const baselineSeenAt = lastBaselineSeenAt;
        // The character this attempt was played on: a switch during one of the awaits below swaps the
        // tracker's session list, and nothing after it may start, extend or charge a session there
        const owner = currentCharacterId();
        const sameCharacter = () => currentCharacterId() === owner;

        let currentSession = enhancementTracker.getCurrentSession();
        let isNewSession = false;
        let isExtended = false;

        // A session for a different item ends here; this attempt starts the next one. So does one
        // recorded on a different queue action: that run changed where no actions_updated reached
        // this page (a dropped connection), and it ended when it was last seen, not now
        const last = currentSession?.lastAttempt;
        const otherRun = last?.actionId != null && action.id != null && last.actionId !== action.id;
        if (currentSession && (currentSession.itemHrid !== itemHrid || otherRun)) {
            const lastSeen = otherRun
                ? Math.max(currentSession.lastUpdateTime || 0, last.timestamp || 0) || undefined
                : undefined;
            await enhancementTracker.finalizeCurrentSession(lastSeen);
            if (!sameCharacter()) return;
            currentSession = await startSessionFor(action, itemHrid, newLevel, baselineLevel, baselineSeenAt);
            if (!currentSession) return;
            isNewSession = true;
        }

        // On first attempt (rawCount === 1) OR after a clear/new-queue (pendingSessionStart),
        // start a session if none is active yet.
        if (!currentSession && (rawCount === 1 || enhancementTracker.pendingSessionStart)) {
            enhancementTracker.pendingSessionStart = false;
            currentSession = await startSessionFor(action, itemHrid, newLevel, baselineLevel, baselineSeenAt);
            if (!currentSession) return;
            isNewSession = true;
        }

        // If no active session, check if we can extend a completed session
        if (!currentSession) {
            const extendableSessionId = enhancementTracker.findExtendableSession(
                itemHrid,
                baselineLevel ?? newLevel,
                action
            );
            if (extendableSessionId) {
                const newTarget = action.enhancingMaxLevel || Math.min(newLevel + 5, ENHANCEMENT_SOLVER_MAX_LEVEL);
                await enhancementTracker.extendSessionTarget(
                    extendableSessionId,
                    newTarget,
                    configuredProtectionItem(action)
                );
                if (!sameCharacter()) return;
                currentSession = enhancementTracker.getCurrentSession();
                isExtended = true;

                enhancementUI.switchToSession(extendableSessionId);
                enhancementUI.scheduleUpdate();
            } else {
                // Mid-run pickup: the script came up after the queue started (a page load
                // during a run) with nothing flagging a pending start.
                enhancementTracker.pendingSessionStart = false;
                currentSession = await startSessionFor(action, itemHrid, newLevel, baselineLevel, baselineSeenAt);
                if (!currentSession) return;
                isNewSession = true;
            }
        }
        if (!currentSession || !sameCharacter()) return;
        // The session now belongs to this attempt's run. A queue id left over from before a dropped
        // connection would read at the next actions_updated as a new run and end it mid-run
        if (isNewSession || isExtended) trackedEnhanceActionId = action.id ?? null;

        // The level the attempt started from: the queue row seen just before it when there was
        // one, else the level the session's previous attempt ended at — provided that attempt
        // was the one just before this on the same queue action. A count that skipped ahead
        // means attempts completed unseen (a dropped connection), and the stored level is stale.
        if (!isNewSession) {
            // Attempts that completed unseen since the last one recorded (counted already up to
            // gapThrough when a reload snapshot found them): flagged, not charged
            const last = currentSession.lastAttempt;
            const seenTo = Math.max(last?.currentCount ?? -Infinity, last?.gapThrough ?? -Infinity);
            if (
                last?.actionId != null &&
                action.id != null &&
                last.actionId === action.id &&
                Number.isFinite(seenTo) &&
                Number.isFinite(action.currentCount) &&
                action.currentCount - seenTo > 1
            ) {
                addGapAttempts(currentSession, action.currentCount - seenTo - 1);
            }
        }
        let previousLevel = baselineLevel;
        if (previousLevel == null && !isNewSession) {
            const last = currentSession.lastAttempt;
            const skipped =
                last?.actionId != null &&
                action.id != null &&
                last.actionId === action.id &&
                Number.isFinite(last.currentCount) &&
                Number.isFinite(action.currentCount) &&
                action.currentCount - last.currentCount > 1;
            if (!skipped) previousLevel = last?.level ?? currentSession.startLevel;
        }

        await applyAttempt({
            session: currentSession,
            action,
            itemHrid,
            previousLevel,
            newLevel,
            scored: previousLevel != null,
            changedItems: data?.endCharacterItems,
            owner,
        });
    } catch (error) {
        console.error('[EnhancementHandlers] Enhancement result handler failed:', error);
    }
}

/**
 * Cleanup event handlers
 */
export function cleanupEnhancementHandlers() {
    webSocketHook.off('action_completed', handleActionCompleted);
    dataManager.off('actions_updated', handleActionsUpdated);
    dataManager.off('character_initialized', handleReconnect);
    trackedEnhanceActionId = null;
    pendingBaseline = null;
}
