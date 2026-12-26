/**
 * Task Reroll Cost Tracker
 * Tracks and displays reroll costs for tasks using WebSocket messages
 */

import { formatKMB } from '../../utils/formatters.js';
import { coinRerollSpent } from './task-reroll-prices.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import {
    armConfirmSettleWatch,
    onConfirmFlowSettled,
    shouldSkipConfirmingCard,
    noteCardTaskDrawn,
} from './task-card-state.js';
import { GAME, TOOLASHA } from '../../utils/selectors.js';
import { createCuratedRecord, createPersistedRecord } from '../../utils/persisted-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { addStyles } from '../../utils/dom.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';

/**
 * Retired tasks live alongside the live map in the same store.
 *
 * Both keys are scoped per character and resolved at each read and write, since
 * the user switches characters without reloading. The pre-scoping global values
 * are adopted by the main character: the live map is keyed by task id and the
 * history is a flat list, so neither carries anything that could tell one
 * character's rows from another's — a merged record cannot be partitioned after
 * the fact, and giving the whole of it to the main character is the closest to
 * true that is still available.
 *
 * Both are kept through persisted records (`utils/persisted-record.js`), so a
 * read that cannot be made does not come back as an empty map or list and get
 * written over the stored one. The history folds stored entries under new
 * ones by task — a task retires once — so a second tab's entries survive. The
 * live map folds too ({@link mergeLiveMap}): its counters only ever rise, so
 * the higher of two copies is right, and a task this tab dropped on purpose
 * when it retired is the one row a stored copy may not bring back.
 */
const DATA_KEY = 'taskRerollData';
const HISTORY_KEY = 'taskRerollHistory';
/**
 * Retired tasks kept. A row is about 220 bytes: measured, 2000 rows are 435 KB of JSON and 28 KB gzipped
 * (500 rows were 109 KB and 7 KB). The completion tracker keeps eight weeks of claims; a history that
 * runs out sooner leaves the older claims with no spend to net against, and the gold-sources reroll row
 * silently starts later. Nothing sums the whole list into a lifetime figure: the week tile reads seven
 * days, the payout analysis reads one row per claim (a missing row is "unknown", never zero), and the
 * gold-sources row reports where its coverage begins.
 */
export const HISTORY_CAP = 2000;
const STORE_NAME = 'rerollSpending';

/** How long a task the server has just named is held back from retirement. */
const RECENT_TASK_GRACE_MS = 5 * 60 * 1000;

/**
 * Cumulative gold spent from a coin reroll count.
 * Formula: 10K, 20K, 40K, 80K, 160K, 320K, then 320K each (the game's own ladder, summed).
 *
 * A module-level function rather than only a method, so anything that needs
 * to price a reroll count — the badge that sums it across the board, a test —
 * can do so without an instance.
 *
 * @param {number} rerollCount - Number of gold rerolls
 * @returns {number} Total gold spent
 */
export function calculateGoldSpent(rerollCount) {
    return coinRerollSpent(rerollCount);
}

/**
 * Cumulative cowbells spent from a cowbell reroll count.
 * Formula: 1, 2, 4, 8, 16, 32 (doubles, caps at 32)
 *
 * @param {number} rerollCount - Number of cowbell rerolls
 * @returns {number} Total cowbells spent
 */
export function calculateCowbellSpent(rerollCount) {
    if (rerollCount === 0) return 0;

    let total = 0;
    let cost = 1; // Start at 1

    for (let i = 0; i < rerollCount; i++) {
        total += cost;
        // Double the cost, but cap at 32
        cost = Math.min(cost * 2, 32);
    }

    return total;
}

/**
 * Two records of one task's retirement as one. A task retires once, so the earliest time is when it did and a later
 * row is the same task seen again: a stale copy of the live map can bring it back with lower counts, and retire it a
 * second time. Spend only ever rises, so the highest counts stand.
 * @param {Object} held - One row
 * @param {Object} row - The other, whose other fields win where it has them
 * @returns {Object} The row to keep
 */
function foldHistoryRow(held, row) {
    const times = [held.retiredAt, row.retiredAt].filter((at) => at > 0);
    const merged = { ...held, ...row };
    for (const field of ['coinRerollCount', 'cowbellRerollCount', 'goldSpent', 'cowbellsSpent']) {
        merged[field] = Math.max(held[field] || 0, row[field] || 0);
    }
    for (const field of ['monsterHrid', 'actionHrid', 'goalCount']) {
        merged[field] = row[field] || held[field] || merged[field];
    }
    if (times.length > 0) merged.retiredAt = Math.min(...times);
    return merged;
}

/**
 * Fold a stored history under the in-memory one: one row per task, oldest
 * first, capped at {@link HISTORY_CAP}. The same answer whichever copy is which, and on a replay.
 * @param {Array} stored - Entries as read back
 * @param {Array} memory - Entries as held
 * @returns {Array} The merged, capped history
 */
function mergeHistory(stored, memory) {
    const byTask = new Map();
    for (const list of [stored, memory]) {
        for (const entry of Array.isArray(list) ? list : []) {
            const taskId = entry?.taskId;
            if (taskId === null || taskId === undefined) continue;
            const held = byTask.get(taskId);
            byTask.set(taskId, held ? foldHistoryRow(held, entry) : entry);
        }
    }
    const merged = [...byTask.values()].sort((a, b) => (a.retiredAt || 0) - (b.retiredAt || 0));
    return merged.length > HISTORY_CAP ? merged.slice(merged.length - HISTORY_CAP) : merged;
}

/**
 * Fold one copy of the live map under another, so a second tab holding an older copy adds to the stored one rather
 * than writing over it. Per task the higher counters stand, since a count only ever rises; the rest is the newer
 * copy's. A stored task this tab does not hold is kept (the other tab drew it) unless this tab dropped it.
 * @param {Object} stored - The map as read back
 * @param {Object} memory - The map as held
 * @param {Set<string>} dropped - Task ids this tab has taken off the map on purpose
 * @returns {Object} The merged map
 */
export function mergeLiveMap(stored, memory, dropped = new Set()) {
    const merged = {};
    const held = memory && typeof memory === 'object' ? memory : {};
    for (const [taskId, row] of Object.entries(stored && typeof stored === 'object' ? stored : {})) {
        if (!Object.hasOwn(held, taskId) && !dropped.has(taskId)) merged[taskId] = row;
    }
    for (const [taskId, row] of Object.entries(held)) {
        const other = stored?.[taskId];
        if (!other) {
            merged[taskId] = row;
            continue;
        }
        const seenAt = Math.max(other.seenAt || 0, row.seenAt || 0);
        merged[taskId] = {
            ...other,
            ...row,
            coinRerollCount: Math.max(other.coinRerollCount || 0, row.coinRerollCount || 0),
            cowbellRerollCount: Math.max(other.cowbellRerollCount || 0, row.cowbellRerollCount || 0),
            ...(seenAt > 0 ? { seenAt } : {}),
        };
    }
    return merged;
}

/*
 * Registered so a cross-device sync PULL combines the retired-task history
 * instead of overwriting it. The history only ever gains rows — a task retires
 * once — so the whole-key write `importEverything` would otherwise do throws
 * away every reroll the receiving device paid for and the sending one never
 * saw, which is the entire point of a spend tracker. The live map stays a
 * whole-key write on a pull: tasks are dropped from it deliberately when they
 * retire, and a fold in sync could not tell which side dropped one. The next
 * save here folds what the pull wrote, as it does a second tab's write.
 *
 * Registration runs at import time, which is long before the earliest pull (the
 * staggered startup pull, 20s+ after load), so the registry is complete by the
 * time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE_NAME,
    base: HISTORY_KEY,
    merge: mergeHistory,
    label: 'Task reroll history',
    // The only writer is `historyRecord`, a plain persisted record that folds stored under memory
    liveSafe: true,
});

/**
 * Does this quest row name a different task from the one the record holds?
 *
 * A reroll keeps the quest id and replaces what it stands for. A paid reroll also raises a count, which is
 * what the handlers below used to wait for; a free one replaces the task and raises neither, so the record
 * kept describing the task it replaced. The card is found by that description ({@link
 * TaskRerollTracker#getTaskIdFromElement}), so the spend line of a task paid for twice vanished once a free
 * reroll swapped it.
 * @param {Object} held - The record
 * @param {Object} quest - The quest row from the server
 * @returns {boolean}
 */
function namesAnotherTask(held, quest) {
    // Only a field the row carries speaks: a row that names none of them describes nothing new
    return ['monsterHrid', 'actionHrid', 'goalCount'].some(
        (field) => quest[field] !== undefined && quest[field] !== null && quest[field] !== (held[field] ?? quest[field])
    );
}

class TaskRerollTracker {
    constructor() {
        this.taskRerollData = new Map(); // key: taskId, value: { coinRerollCount, cowbellRerollCount }
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.storeName = STORE_NAME;
        /** The task ids the map held when last read or written, to notice one this tab has since dropped */
        this.knownTaskIds = new Set();
        /** Task ids this tab has taken off the map, which a stored copy may not bring back */
        this.droppedTaskIds = new Set();
        /** Task ids whose history write is in flight, so a second cleanup does not queue the same rows */
        this.retiringTaskIds = new Set();
        this.dataRecord = createCuratedRecord({
            base: DATA_KEY,
            store: STORE_NAME,
            empty: () => ({}),
            merge: (stored, memory) => mergeLiveMap(stored, memory, this.droppedTaskIds),
            keepMerging: true,
            immediate: true,
            label: 'TaskRerollTracker',
        });
        this.historyRecord = createPersistedRecord({
            base: HISTORY_KEY,
            store: STORE_NAME,
            empty: () => [],
            merge: mergeHistory,
            immediate: true,
            label: 'TaskRerollTracker',
        });
        this.timerRegistry = createTimerRegistry();
    }

    /**
     * Initialize the tracker
     */
    async initialize() {
        if (this.isInitialized) return;

        // Taken before the read, checked after it. A `character_switching`
        // teardown landing inside `loadFromStorage()` used to leave the WS
        // listeners, the DOM observers, the injected `<style>` and
        // `isInitialized = true` behind it, and the switch's own re-initialise
        // then early-returned on that flag — reroll spend went unrecorded for
        // the arriving character until the page was reloaded.
        const ticket = captureOwner(this);
        // Load saved data from IndexedDB
        await this.loadFromStorage();
        if (!stillOurs(ticket)) return;

        // Register WebSocket listener
        this.registerWebSocketListeners();

        // Register DOM observer for display updates
        this.registerDOMObservers();

        // Normalize task action area height so combat (1 compact row) and
        // non-combat (3 stat rows) cards stay the same overall height
        addStyles(`${GAME.TASK_ACTION} { min-height: 72px; }`, 'mwi-task-action-min-height');

        this.isInitialized = true;
    }

    /** @returns {Object} The live map as a plain object, for storage */
    _dataToSave() {
        const dataToSave = {};
        for (const [taskId, data] of this.taskRerollData.entries()) {
            dataToSave[taskId] = data;
        }
        return dataToSave;
    }

    /**
     * Load task reroll data from IndexedDB.
     *
     * Starts the record over — whatever it held was a previous load's — and
     * reads this character's map. When the read cannot be made the map in
     * hand stays as it is.
     */
    async loadFromStorage() {
        try {
            this.dataRecord.reset();
            this.droppedTaskIds.clear();
            this.dataRecord.set(this._dataToSave());
            const readable = await this.dataRecord.load();
            if (!readable) return;

            // Convert saved object back to Map
            for (const [taskId, data] of Object.entries(this.dataRecord.get())) {
                this.taskRerollData.set(parseInt(taskId), data);
            }
            this.knownTaskIds = new Set(Object.keys(this._dataToSave()));
        } catch (error) {
            console.error('[Task Reroll Tracker] Failed to load from storage:', error);
        }
    }

    /**
     * Save task reroll data to IndexedDB. Skipped when storage cannot be read
     * first; the map in hand is kept and the next save retries.
     *
     * The save folds this tab's map with the stored one, so a second tab's rows and higher counts survive
     * and are taken in here, where the badges read them. A task that was known and is gone from the map was
     * dropped on purpose and stays dropped.
     */
    async saveToStorage() {
        try {
            const current = this._dataToSave();
            for (const taskId of this.knownTaskIds) {
                if (!Object.hasOwn(current, taskId)) this.droppedTaskIds.add(taskId);
            }
            for (const taskId of Object.keys(current)) this.droppedTaskIds.delete(taskId);
            this.knownTaskIds = new Set(Object.keys(current));
            this.dataRecord.set(current);
            if (!(await this.dataRecord.save())) return;
            this._adoptSaved();
        } catch (error) {
            console.error('[Task Reroll Tracker] Failed to save to storage:', error);
        }
    }

    /**
     * Take in what a save folded from the stored map: only ever adds a row or raises a count, so a save that a
     * character switch overtook, whose record has been emptied since, changes nothing.
     * @private
     */
    _adoptSaved() {
        for (const [taskId, row] of Object.entries(this.dataRecord.get() || {})) {
            const id = parseInt(taskId);
            const held = this.taskRerollData.get(id);
            if (
                !held ||
                (row.coinRerollCount || 0) > (held.coinRerollCount || 0) ||
                (row.cowbellRerollCount || 0) > (held.cowbellRerollCount || 0)
            ) {
                this.taskRerollData.set(id, row);
                this.knownTaskIds.add(taskId);
            }
        }
    }

    /**
     * Clean up observers and handlers
     */
    cleanup() {
        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
        this.timerRegistry.clearAll();
        // The map is one character's tasks. Cleared so the re-initialize that
        // follows a character switch loads the arriving character's rows rather
        // than writing the departing character's out under their key.
        this.taskRerollData.clear();
        this.knownTaskIds.clear();
        this.droppedTaskIds.clear();
        this.retiringTaskIds.clear();
        this.dataRecord.reset();
        this.historyRecord.reset();
        document.getElementById('mwi-task-action-min-height')?.remove();
        document.querySelectorAll(TOOLASHA.REROLL_COST_DISPLAY).forEach((el) => el.remove());
        this.isInitialized = false;
    }

    disable() {
        noteTeardown(this);
        try {
            this.cleanup();
        } catch (error) {
            console.error('[Task Reroll Tracker] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Load the reroll history — the tasks that have already left the board.
     * @param {Object} [options]
     * @param {boolean} [options.strict=false] - Answer null when storage could not be read and nothing has
     *   been read before, so a caller summing spend can tell "no history" from "history not available"
     * @returns {Promise<Array<Object>|null>} History entries, oldest first
     */
    async loadHistory({ strict = false } = {}) {
        try {
            // Folds the stored history under any entries held since a read
            // that could not be made; an unreadable read keeps those
            const readable = await this.historyRecord.load();
            if (strict && !readable && !this.historyRecord.isLoaded()) return null;
            const held = this.historyRecord.get();
            return Array.isArray(held) ? held : [];
        } catch (error) {
            console.error('[Task Reroll Tracker] Failed to load reroll history:', error);
            return strict ? null : [];
        }
    }

    /**
     * Append retired tasks to the reroll history.
     *
     * A task that completes or is discarded is the only moment its reroll spend
     * can ever be set against what it paid out, and the live map is about to
     * drop it. The history is capped so it cannot grow without bound.
     *
     * @param {Array<Object>} entries - Retired task records
     * @returns {Promise<boolean>} True when the history write landed (or there was nothing to write);
     *   false when it failed, so the caller keeps the live rows
     * @private
     */
    async appendToHistory(entries) {
        if (!entries.length) return true;

        try {
            // The save re-reads and folds the stored history under these, capped,
            // so nothing another tab retired is lost; it is skipped — the entries
            // kept in hand for the next one — when storage cannot be read first
            const landed = await this.historyRecord.update((history) => {
                history.push(...entries);
                return mergeHistory([], history);
            });
            return landed === true;
        } catch (error) {
            console.error('[Task Reroll Tracker] Failed to append reroll history:', error);
            return false;
        }
    }

    /**
     * Clean up old task data that's no longer active
     * Keeps only tasks that are currently in characterQuests; everything it
     * drops is written to the history first so the spend stays analysable.
     * A task leaves the live map only after its history row was saved: a failed
     * write keeps it there, and the next cleanup retries (history is one row per
     * task, so a repeat folds into the same row rather than doubling the spend).
     * @returns {Promise<void>} Settles once retirement finished or was given up
     */
    async cleanupOldTasks() {
        // `dataManager.characterQuests` is the live list — the claimed-quest
        // filter rebinds it to a NEW array, and `characterData.characterQuests`
        // keeps pointing at the array as it stood when the character loaded.
        // Reading the frozen snapshot made every task drawn after the first
        // claim look retired: bogus history rows, live tasks dropped from the
        // map, and the spend summed into the statistics tiles.
        const activeQuests = dataManager.characterQuests;
        if (!Array.isArray(activeQuests)) {
            return;
        }

        const activeTaskIds = new Set(activeQuests.map((quest) => quest.id));

        const retired = [];
        const retiredAt = Date.now();

        for (const [taskId, taskData] of this.taskRerollData.entries()) {
            if (activeTaskIds.has(taskId)) continue;
            // Already on its way to the history from an earlier cleanup
            if (this.retiringTaskIds.has(taskId)) continue;
            // A task the server named moments ago is live whatever this list
            // says: cleanup can run from the same message that introduced it,
            // before the data manager has folded it in.
            if (taskData.seenAt && retiredAt - taskData.seenAt < RECENT_TASK_GRACE_MS) continue;

            retired.push({
                taskId,
                retiredAt,
                coinRerollCount: taskData.coinRerollCount || 0,
                cowbellRerollCount: taskData.cowbellRerollCount || 0,
                goldSpent: this.calculateGoldSpent(taskData.coinRerollCount || 0),
                cowbellsSpent: this.calculateCowbellSpent(taskData.cowbellRerollCount || 0),
                monsterHrid: taskData.monsterHrid || '',
                actionHrid: taskData.actionHrid || '',
                goalCount: taskData.goalCount || 0,
            });
        }

        if (retired.length === 0) return;

        const ticket = captureOwner(this);
        const snapshots = new Map(
            retired.map((entry) => {
                const held = this.taskRerollData.get(entry.taskId);
                return [entry.taskId, { row: held, coin: held.coinRerollCount, cowbell: held.cowbellRerollCount }];
            })
        );
        for (const entry of retired) this.retiringTaskIds.add(entry.taskId);

        let landed = false;
        try {
            landed = await this.appendToHistory(retired);
        } finally {
            for (const entry of retired) this.retiringTaskIds.delete(entry.taskId);
        }

        // Kept on the map, for the next cleanup to retry, when the history write failed or a disable or
        // character switch overtook it: removing the row then would leave the spend in no saved record
        if (!landed || !stillOurs(ticket)) return;

        let removed = false;
        for (const [taskId, snapshot] of snapshots) {
            const held = this.taskRerollData.get(taskId);
            // A task counted again, or named by the server again, while the write was out is live: leave it,
            // the history row folds to the highest counts when it retires for good
            if (
                held !== snapshot.row ||
                (held.coinRerollCount || 0) !== (snapshot.coin || 0) ||
                (held.cowbellRerollCount || 0) !== (snapshot.cowbell || 0) ||
                (held.seenAt && Date.now() - held.seenAt < RECENT_TASK_GRACE_MS)
            ) {
                continue;
            }
            this.taskRerollData.delete(taskId);
            removed = true;
        }
        if (removed) await this.saveToStorage();
    }

    /**
     * Register WebSocket message listeners
     */
    registerWebSocketListeners() {
        const questsHandler = (data, context) => {
            // A late message from the departing character's socket must not save its tasks under the arriving one
            if (dataManager.isFromInitializedCharacter?.(context) === false) return;
            if (!data.endCharacterQuests) {
                return;
            }

            let hasChanges = false;

            // Update our task reroll data from server data
            const seenAt = Date.now();
            for (const quest of data.endCharacterQuests) {
                const existingData = this.taskRerollData.get(quest.id);
                const newCoinCount = quest.coinRerollCount || 0;
                const newCowbellCount = quest.cowbellRerollCount || 0;

                // Only update if counts increased or task is new
                if (
                    !existingData ||
                    newCoinCount > existingData.coinRerollCount ||
                    newCowbellCount > existingData.cowbellRerollCount ||
                    namesAnotherTask(existingData, quest)
                ) {
                    this.taskRerollData.set(quest.id, {
                        coinRerollCount: Math.max(existingData?.coinRerollCount || 0, newCoinCount),
                        cowbellRerollCount: Math.max(existingData?.cowbellRerollCount || 0, newCowbellCount),
                        monsterHrid: quest.monsterHrid || '',
                        actionHrid: quest.actionHrid || '',
                        goalCount: quest.goalCount || 0,
                        seenAt,
                    });
                    hasChanges = true;
                } else {
                    // Not a change worth a write, but it is proof the task is live
                    existingData.seenAt = seenAt;
                }
            }

            // Save to storage if data changed
            if (hasChanges) {
                this.saveToStorage();
            }

            // Clean up old tasks periodically (every 10th update)
            if (Math.random() < 0.1) {
                this.cleanupOldTasks();
            }

            // Wait for game to update DOM before updating displays
            this.timerRegistry.scheduleTimeout(() => {
                this.updateAllTaskDisplays();
            }, 250);
        };

        webSocketHook.on('quests_updated', questsHandler);

        this.unregisterHandlers.push(() => {
            webSocketHook.off('quests_updated', questsHandler);
        });

        // Load existing quest data from DataManager (which receives init_character_data early)
        const initHandler = (data) => {
            if (!data.characterQuests) {
                return;
            }

            let hasChanges = false;

            // Load all quest data into the map
            const seenAt = Date.now();
            for (const quest of data.characterQuests) {
                const existingData = this.taskRerollData.get(quest.id);
                const newCoinCount = quest.coinRerollCount || 0;
                const newCowbellCount = quest.cowbellRerollCount || 0;

                // Only update if counts increased or task is new
                if (
                    !existingData ||
                    newCoinCount > existingData.coinRerollCount ||
                    newCowbellCount > existingData.cowbellRerollCount ||
                    namesAnotherTask(existingData, quest)
                ) {
                    this.taskRerollData.set(quest.id, {
                        coinRerollCount: Math.max(existingData?.coinRerollCount || 0, newCoinCount),
                        cowbellRerollCount: Math.max(existingData?.cowbellRerollCount || 0, newCowbellCount),
                        monsterHrid: quest.monsterHrid || '',
                        actionHrid: quest.actionHrid || '',
                        goalCount: quest.goalCount || 0,
                        seenAt,
                    });
                    hasChanges = true;
                } else {
                    existingData.seenAt = seenAt;
                }
            }

            // Save to storage if data changed
            if (hasChanges) {
                this.saveToStorage();
            }

            // Clean up old tasks after loading character data
            this.cleanupOldTasks();

            // Wait for DOM to be ready before updating displays
            this.timerRegistry.scheduleTimeout(() => {
                this.updateAllTaskDisplays();
            }, 500);
        };

        dataManager.on('character_initialized', initHandler);

        // Check if character data already loaded (in case we missed the event)
        if (dataManager.characterData && dataManager.characterData.characterQuests) {
            // The quests as they are now, not `characterData`'s login-time rows: those name the task a later
            // reroll replaced, and a tracker switched on mid-session would put that name back on the record
            initHandler({ characterQuests: dataManager.characterQuests ?? dataManager.characterData.characterQuests });
        }

        this.unregisterHandlers.push(() => {
            dataManager.off('character_initialized', initHandler);
        });
    }

    /**
     * Register DOM observers for display updates
     */
    registerDOMObservers() {
        // Watch for task list appearing
        const unregisterTaskList = domObserver.onClass('TaskRerollTracker-TaskList', 'TasksPanel_taskList', () => {
            this.updateAllTaskDisplays();
        });
        this.unregisterHandlers.push(unregisterTaskList);

        // Watch for individual tasks appearing
        const unregisterTask = domObserver.onClass('TaskRerollTracker-Task', 'RandomTask_randomTask', () => {
            // Small delay to let task data settle
            this.timerRegistry.scheduleTimeout(() => this.updateAllTaskDisplays(), 100);
        });
        this.unregisterHandlers.push(unregisterTask);

        // Closing a reroll chooser adds an action row, not a card, so no
        // observer above ever fires for it — this is the only thing that runs
        // the pass the mid-flow skip turned down
        this.unregisterHandlers.push(onConfirmFlowSettled(() => this.updateAllTaskDisplays()));
    }

    /**
     * Calculate cumulative gold spent from coin reroll count
     * @param {number} rerollCount - Number of gold rerolls
     * @returns {number} Total gold spent
     */
    calculateGoldSpent(rerollCount) {
        return calculateGoldSpent(rerollCount);
    }

    /**
     * Calculate cumulative cowbells spent from cowbell reroll count
     * @param {number} rerollCount - Number of cowbell rerolls
     * @returns {number} Total cowbells spent
     */
    calculateCowbellSpent(rerollCount) {
        return calculateCowbellSpent(rerollCount);
    }

    /**
     * Get task ID from DOM element by matching task description
     * @param {Element} taskElement - Task DOM element
     * @param {Set<number>} [claimedIds] - Task IDs already matched to other DOM elements this pass
     * @returns {number|null} Task ID or null if not found
     */
    getTaskIdFromElement(taskElement, claimedIds) {
        // Get task description and goal count from DOM
        const nameEl = taskElement.querySelector(GAME.TASK_NAME);
        const description = nameEl ? nameEl.textContent.trim() : '';

        if (!description) {
            return null;
        }

        // Get quantity from progress text
        const progressDivs = taskElement.querySelectorAll('div');
        let goalCount = 0;
        for (const div of progressDivs) {
            const text = div.textContent.trim();
            if (text.startsWith('Progress:')) {
                const match = text.match(/Progress:\s*\d+\s*\/\s*(\d+)/);
                if (match) {
                    goalCount = parseInt(match[1]);
                    break;
                }
            }
        }

        // Match against stored task data. Names overlap ("Cow" is inside
        // "Verdant Cow", "Tree" inside "Birch Tree"), so every record that fits
        // is collected and the one with the longest name wins; if that record is
        // already taken by another card this pass, the card matches nothing
        // rather than falling back to a shorter name that is a different task.
        const descLower = description.toLowerCase();
        const gameData = dataManager.getInitClientData();
        let best = null;
        for (const [taskId, taskData] of this.taskRerollData.entries()) {
            if (taskData.goalCount !== goalCount) continue;

            let name = '';
            if (taskData.monsterHrid) {
                const monsterDetail = gameData?.combatMonsterDetailMap?.[taskData.monsterHrid];
                const monsterName =
                    monsterDetail?.name || taskData.monsterHrid.replace('/monsters/', '').replace(/_/g, ' ');
                if (descLower.includes(monsterName.toLowerCase())) name = monsterName;
            }
            if (!name && taskData.actionHrid) {
                const actionParts = taskData.actionHrid.split('/');
                const actionName = actionParts[actionParts.length - 1].replace(/_/g, ' ');
                if (descLower.includes(actionName.toLowerCase())) name = actionName;
            }
            if (!name) continue;

            const claimed = Boolean(claimedIds?.has(taskId));
            // Longest name first; among equal names an unclaimed record is preferred
            if (!best || name.length > best.length || (name.length === best.length && best.claimed && !claimed)) {
                best = { taskId, length: name.length, claimed };
            }
        }

        if (!best || best.claimed) return null;
        claimedIds?.add(best.taskId);
        return best.taskId;
    }

    /**
     * Update display for a specific task
     * @param {Element} taskElement - Task DOM element
     * @param {Set<number>} [claimedIds] - Task IDs already matched to other DOM elements this pass
     */
    updateTaskDisplay(taskElement, claimedIds) {
        // A card showing the reroll chooser or the discard confirmation is
        // waiting on the player's second click; inserting the spend line into
        // it now rebuilds the card under that click. The one exception is a card
        // whose task has changed since the line was drawn — paying for a reroll
        // leaves the chooser open over a brand new task — because the spend line
        // would otherwise report the previous task's rerolls until Back is
        // pressed.
        if (shouldSkipConfirmingCard(taskElement, 'rerollSpend')) {
            armConfirmSettleWatch();
            return;
        }
        noteCardTaskDrawn(taskElement, 'rerollSpend');

        // Always ensure placeholder element exists to reserve layout space,
        // regardless of whether this task has been rerolled yet
        let displayElement = taskElement.querySelector(TOOLASHA.REROLL_COST_DISPLAY);
        if (!displayElement) {
            displayElement = document.createElement('div');
            displayElement.className = 'mwi-reroll-cost-display';
            displayElement.style.cssText = `
                color: ${config.COLOR_TEXT_SECONDARY};
                font-size: 0.75rem;
                margin-top: 4px;
                padding: 2px 4px;
                border-radius: 3px;
                background: rgba(0, 0, 0, 0.3);
                visibility: hidden;
            `;
            displayElement.textContent = 'Reroll spent: –';

            const taskContent = taskElement.querySelector(GAME.TASK_CONTENT);
            if (taskContent) {
                taskContent.insertBefore(displayElement, taskContent.firstChild);
            } else {
                taskElement.insertBefore(displayElement, taskElement.firstChild);
            }
        }

        // No record for this card hides the line too: the game reuses cards, and
        // what the node still says belongs to the task it showed before
        const taskId = this.getTaskIdFromElement(taskElement, claimedIds);
        const taskData = taskId ? this.taskRerollData.get(taskId) : null;
        if (!taskData) {
            displayElement.style.visibility = 'hidden';
            return;
        }

        // Calculate totals
        const goldSpent = this.calculateGoldSpent(taskData.coinRerollCount);
        const cowbellSpent = this.calculateCowbellSpent(taskData.cowbellRerollCount);

        // Format display text
        const parts = [];
        if (cowbellSpent > 0) {
            parts.push(`${cowbellSpent}🔔`);
        }
        if (goldSpent > 0) {
            parts.push(`${formatKMB(goldSpent)}💰`);
        }

        if (parts.length > 0) {
            displayElement.textContent = `Reroll spent: ${parts.join(' + ')}`;
            displayElement.style.visibility = 'visible';
        } else {
            displayElement.style.visibility = 'hidden';
        }
    }

    /**
     * Update all task displays
     */
    updateAllTaskDisplays() {
        const allTasks = document.querySelectorAll(GAME.TASK_CARD);
        if (allTasks.length === 0) {
            return;
        }

        const claimedIds = new Set();
        allTasks.forEach((task) => {
            this.updateTaskDisplay(task, claimedIds);
        });
    }
}

const taskRerollTracker = new TaskRerollTracker();

export default taskRerollTracker;
