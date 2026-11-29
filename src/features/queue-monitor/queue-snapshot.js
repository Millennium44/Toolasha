/**
 * Queue Snapshot
 * Captures queue state on character switch for cross-character monitoring.
 * Pre-computes per-action times while the departing character's data is still live.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { alchemyLevelRequirement } from '../../utils/alchemy-level.js';
import { compareActionQueueOrder } from '../../utils/combat-actions.js';
import { normalizeLegacySnapshot } from './queue-snapshot-legacy.js';

const STORE_NAME = 'queueSnapshots';

/** How long a queue change waits for the next one before the tab writes its own snapshot */
const RECORD_DEBOUNCE_MS = 5000;

/** How often a tab re-stamps its own character while nothing changes */
const HEARTBEAT_MS = 60_000;

class QueueSnapshot {
    constructor() {
        this.snapshots = new Map(); // characterId -> snapshot
        this._boundOnSwitching = null;
        this._boundOnQueueChange = null;
        this._boundOnInit = null;
        this._unsubscribeTeardown = null;
        this._heartbeat = null;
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
        if (!this._unsubscribeTeardown && typeof storage.onBeforeTeardown === 'function') {
            this._unsubscribeTeardown = storage.onBeforeTeardown(() => this._recordOnTeardown());
        }

        // Features start after login, so character_initialized has already fired for this
        // character (and for every re-init after a switch): record what is live right now.
        // Checked again when the timer fires, like any other scheduled write.
        this._scheduleRecord(true);

        // A running queue with no changes (an endless action) raises no event, and the page-close
        // write is best effort — live, a write begun in pagehide did not commit. So re-stamp the
        // live character on a slow beat: another tab reads it at most a minute behind. Kept for
        // good like the listeners; the id is captured now and checked when the write runs.
        if (!this._heartbeat) {
            this._heartbeat = setInterval(() => {
                const id = dataManager.getCurrentCharacterId();
                if (!id || dataManager.isCharacterSwitching) return;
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

        // Execution order is the game's queue order (party actions first,
        // then ordinal); the array is insertion order
        const ordered = [...actions].sort(compareActionQueueOrder);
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

            if (!isInfinite) {
                // Finite action — compute remaining time. A counted fight's count is battles,
                // which have no fixed duration, so it is left untimed rather than charged at
                // the action-time floor per battle.
                const isFight = actionDetails.type === '/action_types/combat' || action.actionHrid.includes('/combat/');
                const stats = isFight
                    ? null
                    : calculateActionStats(actionDetails, {
                          skills,
                          equipment,
                          itemDetailMap,
                          actionHrid: action.actionHrid,
                          includeCommunityBuff: true,
                          levelRequirementOverride: alchemyLevelRequirement(actionDetails, action, itemDetailMap),
                      });

                if (stats) {
                    const remainingCount = Math.max(0, action.maxCount - action.currentCount);
                    // Each action produces ceil(1 + efficiency/100) items on average
                    // Time = remaining / effectiveRate * actionTime
                    const effectiveRate = 1 + stats.totalEfficiency / 100;
                    estimatedSeconds = Math.ceil(remainingCount / effectiveRate) * stats.actionTime;
                    // The monitor displays this as time until the unbounded
                    // action starts. Later rows stay in the details, but cannot
                    // delay a boundary that comes before them in execution order.
                    if (!hasInfiniteAction) totalQueueSeconds += estimatedSeconds;
                } else if (!hasInfiniteAction) {
                    hasUnknownAction = true;
                }
            } else {
                hasInfiniteAction = true;
            }

            snapshotActions.push({
                actionHrid: action.actionHrid,
                actionName,
                maxCount: action.maxCount || null,
                currentCount: action.currentCount || 0,
                hasMaxCount: action.hasMaxCount,
                estimatedSeconds,
                isInfinite,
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

        return snapshot;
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
            await this._persist(snapshot);
        } catch (error) {
            console.error('[QueueSnapshot] Failed to create snapshot:', error);
        }
    }

    /**
     * Write a snapshot, never replacing a newer stored entry for the same character (another
     * tab on the same character may have written since), and never replacing an empty queue
     * with another empty one — that would move "idle since" later and hide when it ran out.
     * @param {Object} snapshot
     * @returns {Promise<void>}
     */
    async _persist(snapshot) {
        const id = snapshot.characterId;
        const existing = this.snapshots.get(id);
        const emptyOverEmpty = snapshot.actions.length === 0 && existing && existing.actions?.length === 0;
        if (emptyOverEmpty && existing.timestamp <= snapshot.timestamp) return;

        if (!existing || existing.timestamp <= snapshot.timestamp) this.snapshots.set(id, snapshot);

        const result = await storage.update(
            `queueSnapshot_${id}`,
            (current) => {
                if (!current) return snapshot;
                if (current.timestamp > snapshot.timestamp) return undefined;
                if (snapshot.actions.length === 0 && current.actions?.length === 0) return undefined;
                return snapshot;
            },
            STORE_NAME
        );
        // A newer entry from another tab is what is stored; take it rather than keep ours
        const stored = result?.value;
        if (stored?.characterId === id && stored.timestamp > snapshot.timestamp) {
            const mine = this.snapshots.get(id);
            if (!mine || mine.timestamp < stored.timestamp) this.snapshots.set(id, normalizeLegacySnapshot(stored));
        }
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
        if (!id || dataManager.isCharacterSwitching) return;
        // A login must not let a plain queue change's pending write lose its empty-queue allowance
        const keepEmptyAllowed = this._recordTimer && this._recordForId === id && !this._recordOnlyIfQueued;
        this._cancelRecord();
        this._recordForId = id;
        this._recordOnlyIfQueued = onlyIfQueued && !keepEmptyAllowed;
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
        if (!characterId || dataManager.getCurrentCharacterId() !== characterId || dataManager.isCharacterSwitching) {
            return;
        }
        const snapshot = this._buildSnapshot(characterId, dataManager.getCurrentCharacterName?.() ?? null);
        if (!snapshot || (onlyIfQueued && snapshot.actions.length === 0)) return;
        await this._persist(snapshot);
    }

    /**
     * Page is closing: write now. Runs synchronously up to the storage call, which opens its
     * transaction before its first await — nothing after that point is guaranteed to run.
     */
    _recordOnTeardown() {
        try {
            const id = dataManager.getCurrentCharacterId();
            if (!id || dataManager.isCharacterSwitching) return;
            this._cancelRecord();
            const snapshot = this._buildSnapshot(id, dataManager.getCurrentCharacterName?.() ?? null);
            if (!snapshot) return;
            const existing = this.snapshots.get(id);
            if (snapshot.actions.length === 0 && existing?.actions?.length === 0) return;
            this.snapshots.set(id, snapshot);
            // A plain put, issued now. storage.update reads first and writes from the read's
            // callback, which a page that is closing never runs (the live teardown write never
            // landed); a put already queued on the transaction commits after the page is gone.
            // The entry is stamped now, so it is not older than anything this tab has seen.
            storage.set(`queueSnapshot_${id}`, snapshot, STORE_NAME, true);
        } catch (error) {
            console.error('[QueueSnapshot] Failed to record snapshot on teardown:', error);
        }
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
            for (let snapshot of Object.values(snapshots)) {
                if (snapshot?.characterId) {
                    snapshot = normalizeLegacySnapshot(snapshot);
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
        await storage.delete(`queueSnapshot_${characterId}`, STORE_NAME);
    }
}

const queueSnapshot = new QueueSnapshot();
export default queueSnapshot;
