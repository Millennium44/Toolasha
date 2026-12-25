/**
 * Queue Snapshot
 * Captures queue state on character switch for cross-character monitoring.
 * Pre-computes per-action times while the departing character's data is still live.
 */

import connectionState from '../../core/connection-state.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { alchemyLevelRequirement } from '../../utils/alchemy-level.js';
import { compareActionQueueOrder, runningAction } from '../../utils/combat-actions.js';
import { resolveLoadoutContext } from '../../utils/action-context.js';
import { actionTimeDisplay } from '../../utils/bundle-bridge.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { normalizeLegacySnapshot } from './queue-snapshot-legacy.js';
import { projectedQueueEnd, queueSeconds } from './queue-projection.js';
import { offlineCapTrusted } from './queue-cap-trust.js';

const STORE_NAME = 'queueSnapshots';

/** How long a queue change waits for the next one before the tab writes its own snapshot */
const RECORD_DEBOUNCE_MS = 5000;

/** How often a tab checks on its own character while nothing changes */
const HEARTBEAT_MS = 60_000;

/**
 * The synced snapshot is rewritten only when the queue's shape changed or the stored one is this old.
 * Every write to it is a change the cross-device sync pushes, so a minute-by-minute stamp would keep an
 * idle device from ever skipping a push. The projection stays right in between: it counts from the
 * snapshot's own timestamp.
 */
// At least the sync clean point (sync-dirty.js CLEAN_POINT_MAX_AGE_MS, 60 min): a shorter refresh dirties every
// 15-min automatic push for a queue that has not changed. This device reads its own age from queueSeen_
const SYNC_REFRESH_MS = 60 * 60_000;

/**
 * Device-only key (see DEVICE_ONLY_STORE_KEY_PREFIXES in sync-ownership.js) holding when this device last
 * saw the character's queue as stored: `{seenAt}`. Cheap to rewrite every minute because no sync carries it.
 */
const SEEN_PREFIX = 'queueSeen_';

/**
 * Fold two copies of one character's snapshot: the newer reading wins whole. A tie goes to `incoming`
 * (the registry's contract). Not a field-by-field merge on purpose: a snapshot is one reading of one
 * queue, and mixing the rows of two readings would describe a queue nobody had.
 * @param {Object|null} local - This device's copy
 * @param {Object|null} incoming - The copy being folded in
 * @returns {Object|null} The newer of the two
 */
export function mergeQueueSnapshots(local, incoming) {
    const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(incoming)) return isObject(local) ? local : incoming;
    if (!isObject(local)) return incoming;
    const held = Number(local.timestamp);
    const fresh = Number(incoming.timestamp);
    if (Number.isFinite(held) && (!Number.isFinite(fresh) || held > fresh)) return local;
    return incoming;
}

/**
 * The part of a snapshot that says what the queue is, not how far along it is. The offline hour cap is part of
 * it, so a cap that changed (or a reading an older build wrote without one) is written at once, not an hour on.
 * @param {Object} snapshot
 * @returns {string}
 */
function shapeOf(snapshot) {
    return JSON.stringify([
        (snapshot.actions || []).map((a) => [a.actionHrid, a.maxCount, a.hasMaxCount, a.isInfinite]),
        Boolean(snapshot.hasInfiniteAction),
        Boolean(snapshot.hasUnknownAction),
        snapshot.offlineHourCap ?? null,
    ]);
}

/** How far a queue's projected end may move, either way, before the same-shaped queue counts as changed */
const RESTART_TOLERANCE_MS = 60_000;

/**
 * Whether a queue of the same shape is further from done than the held one was: a counted action
 * cancelled and queued again with the same goal (a count that went down), or an end that moved by more
 * than the tolerance either way (a buff ending or starting, new gear, a restart that kept its count), or a
 * longest end (an enhancing row's `longestSeconds`) that did the same or gained or lost its bound, so
 * another tab never shows an overstated or understated time left for up to an hour. An ordinary tick, where the
 * count rises and the end holds, and rate jitter inside the tolerance, are not restarts.
 * @param {Object} held
 * @param {Object} snapshot
 * @returns {boolean}
 */
function restartedSince(held, snapshot) {
    const heldRows = held.actions || [];
    const rows = snapshot.actions || [];
    for (let i = 0; i < rows.length; i++) {
        if (Number(rows[i].currentCount) < Number(heldRows[i]?.currentCount)) return true;
    }
    // Nothing is counting down when the total is zero (an endless action first, or nothing timed), so
    // its "end" is just the clock and would always read as later
    if (!(Number(held.totalQueueSeconds) > 0) || !(Number(snapshot.totalQueueSeconds) > 0)) return false;
    const heldEnd = held.timestamp + (Number(held.totalQueueSeconds) || 0) * 1000;
    const end = snapshot.timestamp + (Number(snapshot.totalQueueSeconds) || 0) * 1000;
    if (Math.abs(end - heldEnd) > RESTART_TOLERANCE_MS) return true;
    // The bounds shrink as the row runs, so they are compared as ends, over the whole queue: a waiting row's bound
    // holds still while the clock moves. A row without one is bounded by its average
    const heldLongest = held.timestamp + queueSeconds(held, 'longest') * 1000;
    const longest = snapshot.timestamp + queueSeconds(snapshot, 'longest') * 1000;
    // Equal also covers two queues nothing bounds
    return longest !== heldLongest && Math.abs(longest - heldLongest) > RESTART_TOLERANCE_MS;
}

/**
 * An empty reading of a queue that ran out before this tab saw it (offline, or between beats) is dated at
 * the held queue's average end, not now: the briefing's "idle since" reads that date, and dating it now
 * would reset hours of idle time to the first beat after login. An enhancing queue's idle alert is keyed on the
 * later likely end (`projectedQueueEnd`); once that has passed it is kept as `idleClaimEnd`, so the re-dated
 * reading is still the spell already announced.
 * @param {Object} snapshot - The reading just built
 * @param {Object|undefined} held - The last reading for this character
 * @param {number} [seenAt] - This device's last look at the character's queue
 * @returns {Object} The reading to write
 */
function emptiedAtProjectedEnd(snapshot, held, seenAt = 0) {
    if (snapshot.actions.length !== 0 || !held?.actions?.length) return snapshot;
    const likelyEnd = projectedQueueEnd(held, seenAt, offlineCapTrusted())?.end;
    if (!likelyEnd) return snapshot;
    // The offline cap, when it is earlier, is already the likely end
    const end = Math.min(likelyEnd, held.timestamp + (Number(held.totalQueueSeconds) || 0) * 1000);
    if (!(end > held.timestamp) || !(end < snapshot.timestamp)) return snapshot;
    const claimed = likelyEnd > end && likelyEnd < snapshot.timestamp ? { idleClaimEnd: likelyEnd } : {};
    return { ...snapshot, ...claimed, timestamp: end };
}

/**
 * The longest an enhancing row can run, as a snapshot row stores it.
 * @param {Object} timing - From the engine's `calculateSingleQueueActionTime`
 * @returns {number|null|undefined} Seconds, null when nothing bounds it, undefined when the time is no average
 */
function longestOf(timing) {
    if (timing.longestSeconds === null || timing.longestSeconds === undefined) return undefined;
    if (!(timing.longestSeconds > timing.actionTimeSeconds)) return undefined;
    return Number.isFinite(timing.longestSeconds) ? timing.longestSeconds : null;
}

class QueueSnapshot {
    constructor() {
        this.persisted = new Map(); // characterId -> the snapshot last confirmed stored (or loaded)
        this.snapshots = new Map(); // characterId -> snapshot
        this._boundOnSwitching = null;
        this._boundOnQueueChange = null;
        this._boundOnInit = null;
        this._heartbeat = null;
        this.seen = new Map(); // String(characterId) -> epoch ms this device last saw the queue
        this._loadPromise = null;
        this._refreshPromise = null;
        this._recordTimer = null;
        this._recordForId = null;
        this._recordOnlyIfQueued = false;
    }

    /**
     * Initialize snapshot listener.
     * The character_switching listener is registered once and never removed,
     * because feature-registry disables all features during character_switching
     * which would remove the listener before it can fire.
     */
    initialize() {
        if (!this._boundOnSwitching) {
            this._boundOnSwitching = this._onCharacterSwitching.bind(this);
            dataManager.on('character_switching', this._boundOnSwitching);
        }

        // Each tab also records its own character while it plays it, so another tab (one tab per
        // character) reads a live entry instead of the one from the last in-page switch. Registered
        // once and kept for the same reason as the switching listener, and independent of the panel
        // setting: a tab with the panel off must still be readable by one with it on.
        if (!this._boundOnQueueChange) {
            this._boundOnQueueChange = () => this._scheduleRecord();
            dataManager.on('actions_updated', this._boundOnQueueChange);
            this._boundOnInit = () => this._scheduleRecord(true);
            dataManager.on('character_initialized', this._boundOnInit);
        }

        // Features start after login, so character_initialized has already fired for this
        // character (and for every re-init after a switch): record what is live right now.
        // Checked again when the timer fires, like any other scheduled write.
        this._scheduleRecord(true);

        // A running queue with no changes (an endless action) raises no event, and a write begun in
        // pagehide does not commit (checked live), so a beat stamps the live character as seen once a
        // minute: another tab reads it at most a minute behind. The beat writes the synced snapshot
        // only when its shape changed or it is old (see SYNC_REFRESH_MS). Kept for good like the
        // listeners; the id is captured now and checked when the write runs.
        if (!this._heartbeat) {
            this._heartbeat = setInterval(() => {
                const id = dataManager.getCurrentCharacterId();
                if (!id || dataManager.isCharacterSwitching || !connectionState.isConnected()) return;
                this._recordCurrent(id, false).catch((error) =>
                    console.error('[QueueSnapshot] Failed to record snapshot:', error)
                );
            }, HEARTBEAT_MS);
        }

        // Load existing snapshots from storage
        this._loadPromise = this._loadSnapshots();
    }

    /**
     * Resolves once the stored snapshots are in memory, starting the load if
     * nothing has yet. Readers that judge a snapshot at page load await this,
     * since initialize() does not
     * @returns {Promise<void>}
     */
    whenLoaded() {
        if (!this._loadPromise) this._loadPromise = this._loadSnapshots();
        return this._loadPromise;
    }

    /**
     * Disable — UI cleanup only. The switching listener persists intentionally.
     */
    disable() {
        // Intentionally keep the character_switching listener alive.
        // It must fire during the switch to capture the departing character's queue.
    }

    /**
     * Build a character's snapshot from the live game data. The data must be the character's
     * own: call it only while that character is the current one (or is being switched away from).
     * @param {string} characterId
     * @param {string|null} characterName
     * @returns {Object|null} The snapshot, or null when the game data is not there yet
     */
    _buildSnapshot(characterId, characterName) {
        const actions = dataManager.getCurrentActions();
        const skills = dataManager.getSkills();
        const equipment = dataManager.getEquipment();
        const initData = dataManager.getInitClientData();
        const itemDetailMap = initData?.itemDetailMap;

        if (!actions || !skills || !itemDetailMap) {
            return null;
        }

        const snapshotActions = [];
        let totalQueueSeconds = 0;
        let hasInfiniteAction = false;
        // Counted work that could not be timed (a counted fight, an action with no rate): the
        // total leaves it out, so it is a lower bound and the queue's end is unknown. Only
        // work ahead of the first endless action matters — nothing behind that one runs.
        let hasUnknownAction = false;

        // The action bar's own walk, so a counted row stops at the materials held, as the Queue Time Left
        // tile does. The inventory is the departing character's own while the switch is awaited (the
        // teardown runs after the awaited character_switching listeners), the same data the queue and
        // gear above are read from. An empty inventory means "not loaded" rather than "holds nothing":
        // the plain count arithmetic stands, never a total cut to nothing
        const inventory = dataManager.getInventory?.() || [];
        const engine = inventory.length ? actionTimeDisplay() : null;
        const ledger = engine ? engine.buildInventoryLookup(inventory) : null;

        // Execution order is the game's queue order (party actions first,
        // then ordinal); the array is insertion order
        const ordered = [...actions].sort(compareActionQueueOrder);
        const current = runningAction(actions);
        for (const action of ordered) {
            if (action.isDone) continue;

            const actionDetails = dataManager.getActionDetails(action.actionHrid);
            if (!actionDetails) {
                // No game data to time it with: keep a placeholder row so the queue is not read as
                // empty (the monitor shows "Idle" for an empty list), with no duration
                if (!action.hasMaxCount) {
                    hasInfiniteAction = true;
                } else if (!hasInfiniteAction) {
                    hasUnknownAction = true;
                }
                snapshotActions.push({
                    actionHrid: action.actionHrid,
                    actionName: action.actionHrid || 'Unknown action',
                    maxCount: action.maxCount || null,
                    currentCount: action.currentCount || 0,
                    hasMaxCount: action.hasMaxCount,
                    estimatedSeconds: null,
                    isInfinite: !action.hasMaxCount,
                });
                continue;
            }

            const actionName = actionDetails.name || action.actionHrid;
            const isInfinite = !action.hasMaxCount;

            let estimatedSeconds = null;
            let isBounded = false;
            // An enhancing row's time is an average. The longest it can run is kept beside it (null: no bound), so
            // that a reader past the average does not call a row finished that may still be going
            let longestSeconds;
            let boundedByMaterials = false;

            if (!isInfinite) {
                // Finite action — compute remaining time. A counted fight's count is battles,
                // which have no fixed duration, so it is left untimed rather than charged at
                // the action-time floor per battle.
                const isFight = actionDetails.type === '/action_types/combat' || action.actionHrid.includes('/combat/');
                // The row runs on the gear and drinks of the loadout it was queued under, as the action
                // bar's own queue total times it; a row with no loadout id keeps worn gear and the
                // per-skill drinks
                const rowContext =
                    !isFight && typeof action.characterLoadoutID === 'number'
                        ? resolveLoadoutContext(actionDetails.type, action.characterLoadoutID, {
                              running: action === current,
                          })
                        : null;
                const stats = isFight
                    ? null
                    : calculateActionStats(actionDetails, {
                          skills,
                          equipment: rowContext?.equipment ?? equipment,
                          itemDetailMap,
                          actionHrid: action.actionHrid,
                          includeCommunityBuff: true,
                          actionContext: rowContext,
                          levelRequirementOverride: alchemyLevelRequirement(actionDetails, action, itemDetailMap),
                      });

                if (stats) {
                    const remainingCount = Math.max(0, action.maxCount - action.currentCount);
                    // Each action produces ceil(1 + efficiency/100) items on average
                    // Time = remaining / effectiveRate * actionTime
                    const effectiveRate = 1 + stats.totalEfficiency / 100;
                    estimatedSeconds = Math.ceil(remainingCount / effectiveRate) * stats.actionTime;
                    if (ledger) {
                        const timing = engine.calculateSingleQueueActionTime(action, actionDetails, ledger, {
                            limitCountedByMaterials: true,
                        });
                        // Spent before the next row is costed, as the bar does
                        engine.deductQueueActionMaterials(ledger, actionDetails, action, timing);
                        // An engine answer with nothing in it (no count, no limit, no time) is not a time
                        const answered = timing.count || timing.limitType || timing.totalTime || remainingCount === 0;
                        if (answered && Number.isFinite(timing.actionTimeSeconds)) {
                            estimatedSeconds = timing.actionTimeSeconds;
                            longestSeconds = longestOf(timing);
                        }
                    }
                    // The monitor displays this as time until the unbounded
                    // action starts. Later rows stay in the details, but cannot
                    // delay a boundary that comes before them in execution order.
                    if (!hasInfiniteAction) totalQueueSeconds += estimatedSeconds;
                } else if (!hasInfiniteAction) {
                    hasUnknownAction = true;
                }
            } else {
                // An unlimited row the materials bound ends when they run out, as a counted row capped by its
                // materials does, and an enhancing one also at its target level, so it is timed and the queue behind it
                // is reachable. One nothing bounds (a gather, a fight) stays endless. A row behind an endless one never starts, so it is not asked.
                const bounded =
                    !hasInfiniteAction && ledger ? this._bound(engine, ledger, action, actionDetails) : null;
                if (bounded) {
                    estimatedSeconds = bounded.seconds;
                    longestSeconds = longestOf(bounded.timing);
                    engine.deductQueueActionMaterials(ledger, actionDetails, action, bounded.timing);
                    totalQueueSeconds += estimatedSeconds;
                    isBounded = true;
                    boundedByMaterials = Boolean(bounded.timing.limitType);
                } else {
                    hasInfiniteAction = true;
                }
            }

            snapshotActions.push({
                actionHrid: action.actionHrid,
                actionName,
                maxCount: action.maxCount || null,
                currentCount: action.currentCount || 0,
                hasMaxCount: action.hasMaxCount,
                estimatedSeconds,
                isInfinite: isInfinite && !isBounded,
                ...(boundedByMaterials ? { endsWithMaterials: true } : {}),
                ...(longestSeconds !== undefined ? { longestSeconds } : {}),
            });
        }

        const snapshot = {
            characterId,
            characterName,
            timestamp: Date.now(),
            actions: snapshotActions,
            totalQueueSeconds,
            hasInfiniteAction,
            hasUnknownAction,
        };
        // Offline the game runs the queue only this many hours (`characterInfo.offlineHourCap`), so a switched-away
        // character's projected end stops there. Left out when the game has not sent it: a reading without the field
        // projects uncapped, as every older build's does
        const offlineHourCap = Number(dataManager.getOfflineHourCap?.());
        if (Number.isFinite(offlineHourCap) && offlineHourCap > 0) snapshot.offlineHourCap = offlineHourCap;

        return snapshot;
    }

    /**
     * How long an unlimited row runs before its materials run out or, enhancing, before it reaches its target level,
     * by the action bar's own costing.
     * @param {Object} engine - The action time display engine
     * @param {Object} ledger - The running inventory ledger the queue walk spends from
     * @param {Object} action - The queued action
     * @param {Object} actionDetails - Its game data
     * @returns {{seconds: number, timing: Object}|null} Null when nothing bounds the row (it is endless)
     */
    _bound(engine, ledger, action, actionDetails) {
        if (actionDetails.type === '/action_types/combat' || action.actionHrid.includes('/combat/')) return null;
        const timing = engine.calculateSingleQueueActionTime(action, actionDetails, ledger, {
            limitCountedByMaterials: true,
        });
        if (!timing || timing.isTrulyInfinite) return null;
        // An enhancing row stopped by its target names no material limit
        if (!timing.limitType && !(timing.isEnhancing && timing.count > 0)) return null;
        if (!Number.isFinite(timing.actionTimeSeconds) || timing.actionTimeSeconds < 0) return null;
        return { seconds: timing.actionTimeSeconds, timing };
    }

    /**
     * Handle character_switching event — snapshot departing character's queue
     * At this point, departing character's data is still live in dataManager
     * @param {Object} event - { oldId, newId, oldName, newName }
     * @returns {Promise<void>} Resolves once the snapshot has been written
     */
    async _onCharacterSwitching(event) {
        try {
            const { oldId, oldName } = event;
            if (!oldId) return;

            // The departing character's own write supersedes anything still waiting on the timer
            this._cancelRecord();

            const snapshot = this._buildSnapshot(oldId, oldName);
            if (!snapshot) return;

            // Persisted *awaited*: this must land before _loadSnapshots re-runs on re-init.
            // dataManager awaits the character_switching listeners for this reason.
            await this._persist(snapshot, { force: true });
        } catch (error) {
            console.error('[QueueSnapshot] Failed to create snapshot:', error);
        }
    }

    /**
     * Whether writing `snapshot` over `held` would change nothing worth syncing: an empty queue over
     * an empty one (that would move "idle since" later and hide when it ran out), or, unless forced,
     * the same queue shape inside the refresh window.
     * @param {Object|null} held - What is stored or in memory
     * @param {Object} snapshot - The candidate
     * @param {boolean} force - A departing character's final reading is always written
     * @returns {boolean}
     */
    _isRedundant(held, snapshot, force) {
        if (!held || held.timestamp > snapshot.timestamp) return false;
        if (snapshot.actions.length === 0 && held.actions?.length === 0) return true;
        if (force) return false;
        return (
            shapeOf(held) === shapeOf(snapshot) &&
            snapshot.timestamp - held.timestamp < SYNC_REFRESH_MS &&
            !restartedSince(held, snapshot)
        );
    }

    /**
     * Write a snapshot, never replacing a newer stored entry for the same character (another
     * tab on the same character may have written since) and skipping a write that changes nothing
     * worth syncing. The decision is made again inside the storage transaction, against what is
     * stored then.
     * @param {Object} snapshot
     * @param {{force?: boolean}} [options]
     * @returns {Promise<void>}
     */
    async _persist(snapshot, { force = false } = {}) {
        const id = snapshot.characterId;
        // Judged against what is known to be stored, not against memory: a write that failed left its
        // candidate in memory, and comparing with that would suppress the retry. A forced write always
        // goes to storage, which decides again inside the transaction.
        if (!force && this._isRedundant(this.persisted.get(id), snapshot, false)) return;

        const existing = this.snapshots.get(id);
        if (!existing || existing.timestamp <= snapshot.timestamp) this.snapshots.set(id, snapshot);

        const result = await storage.update(
            `queueSnapshot_${id}`,
            (current) => {
                if (!current) return snapshot;
                if (current.timestamp > snapshot.timestamp) return undefined;
                if (this._isRedundant(current, snapshot, force)) return undefined;
                return snapshot;
            },
            STORE_NAME
        );
        // A newer entry from another tab is what is stored; take it rather than keep ours
        const stored = result?.value;
        if (stored?.characterId === id) this._notePersisted(id, stored);
        if (stored?.characterId === id && stored.timestamp > snapshot.timestamp) {
            const mine = this.snapshots.get(id);
            if (!mine || mine.timestamp < stored.timestamp) this.snapshots.set(id, normalizeLegacySnapshot(stored));
        }
        // Nothing was written because storage already holds this reading's equivalent (an empty queue over an empty
        // one): memory takes the stored entry back, or "idle since" would read as now in this tab only, and the
        // idle alert would be claimed for a spell other tabs know by its stored start
        if (result && !result.written && stored?.characterId === id && this.snapshots.get(id) === snapshot) {
            this.snapshots.set(id, normalizeLegacySnapshot(stored));
        }
    }

    /**
     * Remember what is known to be in storage for a character; the newer reading is kept.
     * @param {string|number} id
     * @param {Object} snapshot
     */
    _notePersisted(id, snapshot) {
        const held = this.persisted.get(id);
        if (!held || held.timestamp <= snapshot.timestamp) this.persisted.set(id, snapshot);
    }

    /**
     * Note that this device has just seen the character's queue as it is stored. Device-only, so it
     * is written every beat without touching the sync.
     * @param {string|number} characterId
     * @param {number} at - When the queue was read
     */
    _markSeen(characterId, at) {
        const key = String(characterId);
        if ((this.seen.get(key) || 0) >= at) return;
        this.seen.set(key, at);
        storage.set(`${SEEN_PREFIX}${key}`, { seenAt: at }, STORE_NAME);
    }

    /** Drop a pending debounced write */
    _cancelRecord() {
        if (this._recordTimer) clearTimeout(this._recordTimer);
        this._recordTimer = null;
        this._recordForId = null;
    }

    /**
     * Queue a write of the current character's snapshot after a quiet spell. The character id
     * is captured now and checked again when the timer fires: a switch in between leaves the
     * switching write to cover the departing character and writes nothing for the arriving one.
     * @param {boolean} [onlyIfQueued] - Skip an empty queue (login: an empty queue there would
     *   overwrite when the queue ran out, which the arrival briefing projects from)
     */
    _scheduleRecord(onlyIfQueued = false) {
        const id = dataManager.getCurrentCharacterId();
        if (!id || dataManager.isCharacterSwitching || !connectionState.isConnected()) return;
        // One already waiting for this character fires on its own clock: resetting it on every change
        // would starve it while actions keep reporting. A plain change lifts a login's empty-queue skip.
        if (this._recordTimer && this._recordForId === id) {
            if (!onlyIfQueued) this._recordOnlyIfQueued = false;
            return;
        }
        this._cancelRecord();
        this._recordForId = id;
        this._recordOnlyIfQueued = onlyIfQueued;
        this._recordTimer = setTimeout(() => {
            const wanted = this._recordForId;
            const onlyQueued = this._recordOnlyIfQueued;
            this._recordTimer = null;
            this._recordForId = null;
            this._recordCurrent(wanted, onlyQueued).catch((error) =>
                console.error('[QueueSnapshot] Failed to record snapshot:', error)
            );
        }, RECORD_DEBOUNCE_MS);
    }

    /**
     * Snapshot the character this tab is playing, if it is still the one asked for.
     * @param {string} characterId - The character the write was scheduled for
     * @param {boolean} onlyIfQueued - Skip an empty queue
     * @returns {Promise<void>}
     */
    async _recordCurrent(characterId, onlyIfQueued) {
        if (
            !characterId ||
            dataManager.getCurrentCharacterId() !== characterId ||
            dataManager.isCharacterSwitching ||
            !connectionState.isConnected()
        ) {
            return;
        }
        const built = this._buildSnapshot(characterId, dataManager.getCurrentCharacterName?.() ?? null);
        if (!built || (onlyIfQueued && built.actions.length === 0)) return;
        const snapshot = emptiedAtProjectedEnd(
            built,
            this.persisted.get(characterId) || this.snapshots.get(characterId),
            this.getSeenAt(characterId)
        );
        await this._persist(snapshot);
        this._markSeen(characterId, built.timestamp);
    }

    /**
     * Re-read the stored snapshots, so entries other tabs wrote show up. One read at a time; a
     * stored entry older than the one in memory never replaces it.
     * @returns {Promise<void>}
     */
    refresh() {
        if (!this._refreshPromise) {
            this._refreshPromise = this._loadSnapshots().finally(() => {
                this._refreshPromise = null;
            });
        }
        return this._refreshPromise;
    }

    /**
     * Load all snapshots from IndexedDB
     */
    async _loadSnapshots() {
        try {
            // One transaction for the whole store rather than one read per
            // key: this runs on every re-init, including every character switch.
            const snapshots = await storage.getAll(STORE_NAME);
            for (const [key, value] of Object.entries(snapshots)) {
                if (key.startsWith(SEEN_PREFIX)) {
                    const seenAt = Number(value?.seenAt);
                    const id = key.slice(SEEN_PREFIX.length);
                    if (Number.isFinite(seenAt) && seenAt > (this.seen.get(id) || 0)) this.seen.set(id, seenAt);
                }
            }
            for (let snapshot of Object.values(snapshots)) {
                if (snapshot?.characterId) {
                    snapshot = normalizeLegacySnapshot(snapshot);
                    this._notePersisted(snapshot.characterId, snapshot);
                    const existing = this.snapshots.get(snapshot.characterId);
                    if (!existing || existing.timestamp <= snapshot.timestamp) {
                        this.snapshots.set(snapshot.characterId, snapshot);
                    }
                }
            }
        } catch (error) {
            console.error('[QueueSnapshot] Failed to load snapshots:', error);
        }
    }

    /**
     * Get all snapshots for characters other than the current one
     * @returns {Array<Object>} Array of snapshot objects
     */
    getOtherCharacterSnapshots() {
        const currentId = dataManager.getCurrentCharacterId();
        const results = [];
        for (const [id, snapshot] of this.snapshots) {
            if (id !== currentId) {
                results.push(snapshot);
            }
        }
        return results;
    }

    /**
     * When this device last saw a character's queue as stored (0 when never). A caller showing "last
     * seen" takes the later of this and the snapshot's timestamp; anything projected from the queue
     * (time left, idle since) keeps counting from the snapshot's own timestamp.
     * @param {string|number} characterId
     * @returns {number} Epoch ms, 0 if none
     */
    getSeenAt(characterId) {
        return this.seen.get(String(characterId)) || 0;
    }

    /**
     * Get a specific character's snapshot
     * @param {string} characterId
     * @returns {Object|null}
     */
    getSnapshot(characterId) {
        return this.snapshots.get(characterId) || null;
    }

    /**
     * Delete a snapshot
     * @param {string} characterId
     */
    async deleteSnapshot(characterId) {
        this.snapshots.delete(characterId);
        this.persisted.delete(characterId);
        await storage.delete(`queueSnapshot_${characterId}`, STORE_NAME);
    }
}

/*
 * A pull combines two readings by taking the newer instead of overwriting whole keys, so an older
 * value in the gist never wins and the pull has no reason to ask for a reload. Live-safe: every
 * writer here (`_persist`) re-reads the stored entry inside its transaction and keeps a newer one, and
 * `refresh()` folds storage under what is in memory by the same newer-wins rule. The device-only
 * `queueSeen_` keys are outside this prefix and outside the sync.
 */
registerSyncMerge({
    store: STORE_NAME,
    prefix: 'queueSnapshot_',
    merge: mergeQueueSnapshots,
    label: 'Queue snapshots',
    liveSafe: true,
});

const queueSnapshot = new QueueSnapshot();
export default queueSnapshot;
