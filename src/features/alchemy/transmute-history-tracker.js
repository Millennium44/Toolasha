/**
 * Transmute History Tracker
 * Records transmute sessions via WebSocket and persists to IndexedDB.
 *
 * Session lifecycle:
 * - Start: actions_updated with actionHrid === '/actions/alchemy/transmute'
 * - Result: action_completed with same actionHrid
 * - End: actions_updated with no transmute action, or different input item
 *
 * Result detection:
 * - Success: a drop-table item's stack total went UP. One message can cover a
 *   batch of attempts and carries one row per changed stack, so the count delta
 *   — not the number of rows — is what says how many actions produced output
 * - Self-return: the input stack fell by less than the attempts consumed. Read
 *   against a baseline seeded from the inventory when the session starts from
 *   the queue, so the first message of a run is measured like every other
 * - Failure: no drop-table item gained
 * - Incidental drops (essences on non-essence transmutes, artisan's crates) are excluded
 *   because they are not listed in the input item's transmuteDropTable
 */

import config from '../../core/config.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { getItemPrice } from '../../utils/market-data.js';
import { createAlchemySessionStore, NO_CHARACTER } from './alchemy-session-store.js';
import { dropStampOnCatalystChange, predictedSuccessStamp } from './alchemy-success-stamp.js';
import { followPromise, promiseStamp } from './alchemy-promise-stamp.js';
import { createItemCountLedger, deltasByItem, gainedOf, seedLedgerFromInventory } from './alchemy-item-deltas.js';
import { recordCatalystUse } from './alchemy-catalyst-use.js';
import { recordInputCost, recordCatalystCost } from './alchemy-session-cost.js';
import { resolveBulk, dropItemCount } from './alchemy-cost-record.js';
import { runningAlchemyAction } from './alchemy-running-action.js';
import { mergeReloadSplitSessions } from './alchemy-session-merge.js';
import {
    captureResumePoint,
    createResumeGate,
    findResumableSession,
    gapRows,
    idleInGapMs,
    moveResumePoint,
    noteOfflineGap,
    readOfflineSpan,
    sessionCounters,
} from './alchemy-session-resume.js';
import { ALCHEMY_TRACKER_VERSION } from './alchemy-tracker-version.js';
import { ensureSessionsRepaired } from './transmute-session-repair.js';

const TRANSMUTE_ACTION_HRID = '/actions/alchemy/transmute';
const COIN_ITEM_HRID = '/items/coin';
const STORAGE_KEY = 'transmuteSessions';

/**
 * Whether a message came over this character's current connection.
 * @param {Object} [context] - Delivery context from the WebSocket hook
 * @returns {boolean} False only when dataManager can tell the message is stale
 */
function isFromActiveSocket(context) {
    return typeof dataManager.isFromActiveSocket !== 'function' || dataManager.isFromActiveSocket(context);
}

/**
 * The sessions, one record per day rather than one array rewritten per action.
 * See `alchemy-session-store.js` for what that is worth.
 */
const sessionStore = createAlchemySessionStore(STORAGE_KEY, 'TransmuteHistoryTracker');

class TransmuteHistoryTracker {
    constructor() {
        this.isInitialized = false;
        this.characterId = null;
        this.activeSession = null; // Current in-progress session object
        // `endCharacterItems` rows carry a stack's NEW total, one row per
        // changed stack — not one row per action. A count delta is the only
        // thing in the message that scales with a batch.
        this.itemCounts = createItemCountLedger();
        // Items whose every stack the ledger was seeded with at session start
        this.seededHrids = new Set();
        // Whether the ledger holds a baseline for a stack of the input
        this.inputStackKnown = false;
        // The queue action `lastCurrentCount` belongs to. A new action for the
        // same item — the next queued copy, or the player pressing Start again
        // — counts from its own zero.
        this.trackedActionId = null;
        this.lastCurrentCount = null;
        // Closed while the stored history is read for a session to resume
        this.resumeGate = createResumeGate();
        // Counts teardowns, logins and character switches; a read begun before one must not act after it
        this.epoch = 0;
        this.handlers = {
            // Held, it stands for the queue and inventory of this moment, not of the replay
            actionsUpdated: () =>
                this.whenResumed(
                    (queue) => this.handleActionsUpdated({ queue }),
                    this.resumeGate.isClosed()
                        ? { actions: dataManager.getCurrentActions(), inventory: dataManager.characterItems }
                        : undefined
                ),
            actionCompleted: (data, context) =>
                this.whenResumed((message) => this.handleActionCompleted(message, context), data),
            itemsUpdated: (data, context) =>
                this.whenResumed((message) => this.handleItemsUpdated(message, context), data),
            initCharacterData: () => this.handleReconnect(),
            characterInitialized: () => this.seedFromQueue(),
            characterSwitched: (data) => this.handleCharacterSwitched(data),
        };
    }

    /**
     * Whose sessions these are.
     * @returns {string} The character id, or the pre-login scope
     */
    getCharacterScope() {
        return this.characterId || NO_CHARACTER;
    }

    /**
     * Initialize the tracker
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('alchemy_transmuteHistory')) {
            return;
        }

        this.isInitialized = true;
        this.characterId = dataManager.getCurrentCharacterId();

        // Subscribed on dataManager's re-emitted `actions_updated`, not the raw
        // websocket event: dataManager merges the delta into its cached queue
        // and only then re-emits, so `dataManager.getCurrentActions()` inside
        // `handleActionsUpdated` is guaranteed to already reflect this update.
        // Listening on the raw event instead would depend on registration
        // order between this tracker and dataManager's own websocket handler —
        // both listen for the same event name, and whichever registered first
        // runs first.
        dataManager.on('actions_updated', this.handlers.actionsUpdated);
        webSocketHook.on('action_completed', this.handlers.actionCompleted);
        webSocketHook.on('items_updated', this.handlers.itemsUpdated);
        webSocketHook.on('init_character_data', this.handlers.initCharacterData);
        dataManager.on('character_initialized', this.handlers.characterInitialized);
        dataManager.on('character_switched', this.handlers.characterSwitched);

        // A run already going when the page loads is picked up now, between
        // messages, so its first message is measured rather than floored
        this.seedFromQueue();
    }

    /**
     * Start a session from the queue if a transmute is running and none is open.
     *
     * Sound at any moment outside a message handler: dataManager writes a
     * message's inventory rows and its action's `currentCount` in the same
     * handler, so the cached pair always describes the same instant.
     *
     * @returns {Promise<void>}
     */
    async seedFromQueue() {
        const epoch = this.epoch;
        if (this.resumeGate.isClosed()) await this.resumeGate.opened();
        if (this.activeSession || epoch !== this.epoch) return;
        const gate = this.resumeGate;
        gate.close();
        try {
            await this.handleActionsUpdated({ allowResume: true });
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Could not start a session from the queue:', error);
        } finally {
            gate.open();
        }
    }

    /**
     * Abandon a read of the stored history that is still in flight, with the messages held for it.
     */
    abandonResume() {
        this.epoch++;
        this.resumeGate.open();
        this.resumeGate = createResumeGate();
    }

    /**
     * Handle a message now, or once the session it may belong to has been resumed.
     *
     * @param {Function} handle - Handles the message it is given, or the live queue when there is none
     * @param {Object} [message] - The message
     * @returns {Promise<void>|void}
     */
    whenResumed(handle, message) {
        if (!this.resumeGate.isClosed()) return handle(message);
        return this.handleHeld(handle, message);
    }

    /**
     * Handle a message that arrived while the stored history was being read.
     * @param {Function} handle - Handles the message
     * @param {Object} [message] - The message
     * @returns {Promise<void>}
     */
    async handleHeld(handle, message) {
        const epoch = this.epoch;
        // dataManager keeps a new stack's own row and changes its count in place when the next message lands
        const held = message && structuredClone(message);
        await this.resumeGate.opened();
        if (epoch !== this.epoch || !this.isInitialized) return;
        await handle(held);
    }

    /**
     * Carry on the stored session a reload interrupted, if it is the same run.
     *
     * The game kept acting while the page reloaded, and a batch completed in
     * that gap is never delivered as a message; the new page's snapshot already
     * holds it. Resuming reads the gap against the session's stored resume
     * point, as one more message, so the run stays one record and the batch is
     * counted. See `alchemy-session-resume.js` for when this is not attempted.
     *
     * @param {Object} running - The queue action running when the page started
     * @param {string} inputItemHrid - Its input item
     * @param {number} [enhancementLevel] - Its input's enhancement level
     * @param {Array<Object>} [inventory] - The inventory before the history was read
     * @returns {Promise<boolean>} True when there is nothing left to start (resumed, abandoned, or
     *   opened by a message while the history was being read)
     */
    async resumeSession(running, inputItemHrid, enhancementLevel, inventory) {
        const epoch = this.epoch;
        const stored = await this.loadStoredSessions();
        // Torn down, logged in again or switched character meanwhile: this read is about something gone
        if (epoch !== this.epoch) return true;
        // A message may have opened a session while the history was read
        if (this.activeSession) return true;

        const span = readOfflineSpan(dataManager.characterData, dataManager.getOfflineHourCap?.(), inventory);
        const session = findResumableSession(
            stored,
            {
                actionId: running.id,
                currentCount: running.currentCount,
                inputItemHrid,
                enhancementLevel,
            },
            Date.now(),
            span
        );
        if (!session) return false;

        const idleMs = idleInGapMs(session, span);
        const point = session.resumePoint;
        const before = sessionCounters(session);
        this.activeSession = session;
        this.itemCounts.reset();
        this.itemCounts.noteEach(point.stacks);
        this.seededHrids = new Set(point.hrids);
        this.lastCurrentCount = point.currentCount;
        this.trackedActionId = point.actionId;
        this.inputStackKnown = point.stacks.some((stack) => stack.itemHrid === inputItemHrid);

        if (Number(running.currentCount) > point.currentCount) {
            // Not a message, so it has no connection to check
            await this.recordCompletion({
                endCharacterAction: running,
                endCharacterItems: gapRows(point, inventory),
            });
        } else {
            session.lastActivityTime = Date.now();
            this.rebaseline({
                actionId: running.id,
                currentCount: running.currentCount,
                catalystHrid: this.extractItemHrid(running.secondaryItemHash),
                inventory,
            });
        }
        // Logged in again or switched character during that save: the session is closed, and saves go elsewhere
        if (epoch !== this.epoch) return true;
        if (noteOfflineGap(session, before, span)) {
            await this.saveSession(session);
            if (epoch !== this.epoch) return true;
        }
        if (!(idleMs > 0)) return true;

        // The game stopped at the offline limit, so the run ends there and its next stretch is a session of its
        // own: one row spanning the idle days would spread its earnings over them
        session.lastActivityTime = Date.now() - idleMs;
        await this.endSession({ finished: true });
        return epoch !== this.epoch;
    }

    /**
     * The items whose stacks this tracker measures for a session.
     * @param {Object} session - The session
     * @param {string|null} catalystHrid - The catalyst in the action's slot
     * @returns {Array<string>} Item hrids
     */
    relevantHrids(session, catalystHrid) {
        const itemDetails = dataManager.getItemDetails(session.inputItemHrid);
        const hrids = [session.inputItemHrid, catalystHrid];
        for (const entry of itemDetails?.alchemyDetail?.transmuteDropTable || []) {
            if (entry?.itemHrid && entry.itemHrid !== COIN_ITEM_HRID) hrids.push(entry.itemHrid);
        }
        return hrids.filter(Boolean);
    }

    /**
     * Keep the ledger's baselines on stacks something other than the action moved.
     *
     * A market sale, a purchase or a collected listing changes a stack between
     * two `action_completed`s, and the next message's delta would otherwise
     * read that change as the action's doing — bought input as self-returns.
     *
     * @param {Object} data - `items_updated` message
     * @param {Object} [context] - Delivery context from the WebSocket hook
     */
    handleItemsUpdated(data, context) {
        if (!this.activeSession || !isFromActiveSocket(context)) return;
        const rows = data?.endCharacterItems || [];
        this.itemCounts.noteEach(rows);
        if (moveResumePoint(this.activeSession.resumePoint, rows)) this.saveSession(this.activeSession);
    }

    /**
     * Disable the tracker.
     *
     * Async, and the session is awaited before anything else is torn down: an
     * unawaited `endSession()` resumed after `characterId` had been nulled and
     * `sessionStore.forget()` had run, so the record was saved under the
     * 'default' scope — over whatever was already there — while the forget
     * raced the load it was meant to cancel. `handleCharacterSwitched` has
     * always awaited it; this is the same order.
     *
     * @returns {Promise<void>}
     */
    async disable() {
        this.abandonResume();
        dataManager.off('actions_updated', this.handlers.actionsUpdated);
        webSocketHook.off('action_completed', this.handlers.actionCompleted);
        webSocketHook.off('items_updated', this.handlers.itemsUpdated);
        webSocketHook.off('init_character_data', this.handlers.initCharacterData);
        dataManager.off('character_initialized', this.handlers.characterInitialized);
        dataManager.off('character_switched', this.handlers.characterSwitched);

        if (this.activeSession) {
            await this.endSession();
        }

        sessionStore.forget();
        this.isInitialized = false;
        this.characterId = null;
    }

    /**
     * Handle actions_updated — detect session start or end.
     *
     * Reads the full queue (`dataManager.getCurrentActions()`) rather than the
     * `actions_updated` delta that triggered this call: the delta only lists
     * actions that changed, so it cannot say on its own whether the transmute
     * is still the one running. See `alchemy-running-action.js` for why, and
     * `initialize()` for why this is safe to read synchronously here.
     *
     * @param {{allowResume?: boolean, queue?: {actions: Array<Object>, inventory: Array<Object>}}} [options] -
     *   `allowResume` only on a fresh page, see `resumeSession`; `queue` for an update that was held
     */
    async handleActionsUpdated(options = {}) {
        const transmuteAction = runningAlchemyAction(
            options.queue?.actions ?? dataManager.getCurrentActions(),
            TRANSMUTE_ACTION_HRID
        );

        if (transmuteAction) {
            const inputItemHrid = this.extractItemHrid(transmuteAction.primaryItemHash);
            if (!inputItemHrid) {
                return;
            }

            // Read between messages, so the cached inventory and the action's
            // count are exactly what the next action_completed moves away from
            const baseline = {
                actionId: transmuteAction.id ?? null,
                currentCount: transmuteAction.currentCount,
                catalystHrid: this.extractItemHrid(transmuteAction.secondaryItemHash),
                enhancementLevel: parseItemHash(transmuteAction.primaryItemHash).level,
            };
            // Messages held while the history is read are measured from here, and the cached rows change in place
            if (options.queue) baseline.inventory = options.queue.inventory;
            else if (options.allowResume) baseline.inventory = dataManager.characterItems?.map((row) => ({ ...row }));
            if (!this.activeSession) {
                // No active session — carry on the run a reload interrupted, or start one
                if (
                    options.allowResume &&
                    (await this.resumeSession(transmuteAction, inputItemHrid, undefined, baseline.inventory))
                )
                    return;
                if (this.activeSession) return;
                await this.startSession(inputItemHrid, Date.now(), baseline);
            } else if (this.activeSession.inputItemHrid !== inputItemHrid) {
                // Different item — end current session and start new one
                // The new session opens before the old one's save is awaited: a batch landing during that
                // save would otherwise open a session of its own, with no baseline, and then be replaced
                const closing = this.endSession({ finished: true });
                await this.startSession(inputItemHrid, Date.now(), baseline);
                await closing;
            } else {
                // Same item, same session. A different action — the next
                // queued copy, or a restart with another catalyst or count —
                // counts from its own currentCount, and its catalyst needs a baseline
                this.activeSession.lastActivityTime = Date.now();
                if (baseline.actionId !== this.trackedActionId) {
                    this.rebaseline(baseline);
                    // The point is the last action's; its id could come back after this one has run
                    delete this.activeSession.resumePoint;
                    await this.saveSession(this.activeSession);
                }
            }
        } else if (this.activeSession) {
            // No transmute action in the update — end any active session
            await this.endSession({ finished: true });
        }
    }

    /**
     * Handle action_completed — record one attempt result
     * @param {Object} data - WebSocket message data
     */
    async handleActionCompleted(data, context) {
        // A message from a connection that is no longer this character's
        if (!isFromActiveSocket(context)) return;
        await this.recordCompletion(data);
    }

    /**
     * Record what a completion, or a gap read as one, did.
     * @param {{endCharacterAction: Object, endCharacterItems: Array<Object>}} data - The action and its stacks
     */
    async recordCompletion(data) {
        const action = data.endCharacterAction;
        if (!action || action.actionHrid !== TRANSMUTE_ACTION_HRID) {
            return;
        }

        const inputItemHrid = this.extractItemHrid(action.primaryItemHash);
        if (!inputItemHrid) {
            return;
        }

        // Ensure we have an active session for this item
        if (!this.activeSession || this.activeSession.inputItemHrid !== inputItemHrid) {
            await this.startSession(inputItemHrid, Date.now(), null, action);
        }
        const session = this.activeSession;
        session.lastActivityTime = Date.now();
        followPromise('transmute', session, this.extractItemHrid(action.secondaryItemHash));

        // bulkMultiplier defines how many items are consumed and returned per action
        const itemDetailsForBulk = dataManager.getItemDetails(inputItemHrid);
        if (!itemDetailsForBulk?.alchemyDetail?.bulkMultiplier) {
            console.error(`[TransmuteHistoryTracker] Item has no alchemyDetail.bulkMultiplier: ${inputItemHrid}`);
        }
        const bulkMultiplier = itemDetailsForBulk?.alchemyDetail?.bulkMultiplier ?? 1;

        // Build a Set of valid output HRIDs from the input item's transmute drop table.
        // This filters out incidental drops (essences, artisan's crates) that arrive even on failure,
        // while correctly preserving essence outputs when transmuting essence → essence.
        const dropTable = itemDetailsForBulk?.alchemyDetail?.transmuteDropTable || [];
        const validOutputHrids = new Set(dropTable.map((entry) => entry.itemHrid));
        // Items one success on each drop hands over: a mirror's star fragment drop is 800 of them, not one
        const itemsPerAction = new Map(
            dropTable.map((entry) => [entry.itemHrid, bulkMultiplier * dropItemCount(entry)])
        );

        // Every row is recorded so the next message has a baseline; only the
        // drop-table rows say anything about what this action produced, since
        // incidental drops (essences, artisan's crates) arrive even on failure.
        //
        // `noteEach` folds a message's repeated snapshots of one stack down to
        // the last of them, so this is one entry — and one delta — per changed
        // stack. Reading them unfolded applied the arithmetic below once per
        // snapshot and inflated self-returns well past the successes that
        // produced them.
        const noted = this.itemCounts.noteEach(data.endCharacterItems || []);
        const outputRows = noted.filter(
            ({ row }) => row.itemHrid !== COIN_ITEM_HRID && validOutputHrids.has(row.itemHrid)
        );

        // Summed per item, not per stack; see the self-return arithmetic below
        const deltaByHrid = deltasByItem(outputRows, this.seededHrids);

        // The slotted catalyst can itself be what comes out. Its stack is then both spent from and added to,
        // so its net change hides the output; the steps between the message's rows do not
        const catalystHrid = this.extractItemHrid(action.secondaryItemHash);
        const catalystsBack = validOutputHrids.has(catalystHrid) ? gainedOf(noted, catalystHrid, this.seededHrids) : 0;
        if (deltaByHrid.has(catalystHrid) && catalystHrid !== inputItemHrid) {
            deltaByHrid.set(catalystHrid, catalystsBack);
        }

        // Derive actual attempt count from currentCount delta (handles batched
        // efficiency procs). A count left by another action says nothing about this one.
        const currentCount = action.currentCount || 0;
        if (action.id !== undefined && action.id !== this.trackedActionId) {
            if (this.trackedActionId !== null) this.lastCurrentCount = null;
            this.trackedActionId = action.id;
        }
        let attemptCount;
        if (this.lastCurrentCount !== null && currentCount > this.lastCurrentCount) {
            attemptCount = currentCount - this.lastCurrentCount;
        } else {
            // No baseline: at least one attempt, and at least one per action
            // that visibly produced something other than the input. The input's
            // own row is its consumption and says nothing about how many.
            let produced = 0;
            for (const [outputItemHrid, delta] of deltaByHrid) {
                if (outputItemHrid === inputItemHrid) continue;
                produced += delta === null ? 1 : Math.max(0, Math.round(delta / itemsPerAction.get(outputItemHrid)));
            }
            attemptCount = Math.max(produced, 1);
        }
        this.lastCurrentCount = currentCount;

        session.totalAttempts += attemptCount;

        // How many actions produced each output.
        //
        // Counting rows was only ever right while one message meant one action:
        // `endCharacterItems` carries one row per changed STACK, holding that
        // stack's new absolute total, so a batch of five successes on the same
        // output still arrives as a single row. The count delta is what scales
        // with the batch, and `itemsPerAction` items arrive per successful
        // action, so the delta divided by it is the number of actions.
        //
        // Deltas are summed per item, not per stack: a stack emptied by the
        // consumption can come back under a new id, and the self-return
        // arithmetic below must see the item's net change, applied once.

        // Every attempt consumes the input, so a message that moved items but
        // not an input stack known to exist is one where every consumed input
        // was handed back. With no known stack, a missing row says nothing.
        if (deltaByHrid.has(inputItemHrid)) {
            this.inputStackKnown = true;
        } else if (this.inputStackKnown && validOutputHrids.has(inputItemHrid) && noted.length > 0) {
            deltaByHrid.set(inputItemHrid, 0);
        }

        // The input's own row is both consumed and — on a self-return — handed
        // back, so its delta is what was returned less `attempts * bulk`; adding
        // the consumption back recovers the returns. An item with no baseline (the
        // first message of a session that did not start from the queue) can
        // only be read the old way, as one action, and is capped below so it
        // cannot exceed the attempts made.
        const producedActions = new Map();
        for (const [outputItemHrid, delta] of deltaByHrid) {
            const isSelfReturn = outputItemHrid === inputItemHrid;
            const perAction = itemsPerAction.get(outputItemHrid);
            let actions;
            if (delta === null) {
                // No baseline: the row says "at least one", and nothing more.
                // A self-return row with no baseline is indistinguishable from
                // the plain consumption of the input, so it is not counted.
                actions = isSelfReturn ? 0 : 1;
            } else if (isSelfReturn && catalystHrid === inputItemHrid) {
                // One stack is input, catalyst and output at once: only its steps up are returns
                actions = Math.round(catalystsBack / perAction);
            } else if (isSelfReturn) {
                actions = Math.round((delta + attemptCount * bulkMultiplier) / perAction);
            } else {
                actions = Math.round(delta / perAction);
            }
            actions = Math.min(Math.max(actions, 0), attemptCount);
            if (actions > 0) producedActions.set(outputItemHrid, actions);
        }

        // One action produces one output, so the successes cannot outnumber the
        // attempts however the deltas came out. The excess is taken off the
        // outputs themselves rather than only off the total: recording more
        // items than there were successes is what made a session's self-returns
        // outrun its attempts, and with them its input consumption.
        //
        // A self-return is trimmed first — it is the one output inferred
        // indirectly, from what is left of the input stack rather than from a
        // gain — then the largest remaining estimate.
        let successCount = 0;
        for (const actions of producedActions.values()) successCount += actions;
        let excess = successCount - attemptCount;
        if (excess > 0) {
            const order = [...producedActions.entries()].sort(([hridA, a], [hridB, b]) => {
                if (hridA === inputItemHrid) return -1;
                if (hridB === inputItemHrid) return 1;
                return b - a;
            });
            for (const [outputItemHrid, actions] of order) {
                if (excess <= 0) break;
                const taken = Math.min(excess, actions);
                producedActions.set(outputItemHrid, actions - taken);
                excess -= taken;
            }
        }
        successCount = Math.min(successCount, attemptCount);

        if (successCount > 0) {
            session.totalSuccesses += successCount;

            for (const [outputItemHrid, actions] of producedActions) {
                // Trimmed away entirely above — nothing to record, and no empty
                // results row to leave behind
                if (actions <= 0) continue;
                const isOutputSelfReturn = outputItemHrid === inputItemHrid;

                if (!session.results[outputItemHrid]) {
                    session.results[outputItemHrid] = {
                        count: 0,
                        totalValue: 0,
                        priceEach: 0,
                        isSelfReturn: isOutputSelfReturn,
                        unpriced: false,
                    };
                }

                const received = actions * itemsPerAction.get(outputItemHrid);
                session.results[outputItemHrid].count += received;

                // Record market price at time of result. `null` means the market
                // cannot price this item at all — folding that into the total as
                // 0 would report "earned nothing" for "could not tell what this
                // was worth", so the tick is excluded from totalValue (there is
                // no number to add) and the result is marked unpriced instead.
                // Sticky across the session: once any tick could not be priced,
                // the total stays incomplete even if a later tick can be. A
                // self-return is never priced — it is the same item handed back,
                // not a sale — so it is exempt.
                if (!isOutputSelfReturn) {
                    const price = getItemPrice(outputItemHrid, { context: 'profit', side: 'sell' });
                    if (price === null) {
                        session.results[outputItemHrid].unpriced = true;
                    } else {
                        session.results[outputItemHrid].priceEach = price;
                        session.results[outputItemHrid].totalValue += price * received;
                    }
                }
            }
        }
        // Failure — totalAttempts already incremented, nothing more to record

        // What this message's input cost NOW, saved on the session — the read side used to price the lot at
        // whatever the market said on the day somebody looked. Net of the self-returns, the same arithmetic
        // `computeSessionProfit` applies to the whole session, so the parts sum to the whole. No await between
        // here and the save, so the character cannot change underneath it.
        const selfReturned = (producedActions.get(inputItemHrid) || 0) * (itemsPerAction.get(inputItemHrid) || 0);
        recordInputCost(session, {
            inputItemHrid,
            // The viewer counts attempts at the session's bulk size and takes off what the results recorded
            units: Math.max(0, attemptCount * resolveBulk(session, itemDetailsForBulk) - selfReturned),
        });

        this.recordCatalystUse(session, action, noted, successCount, attemptCount, {
            inputSpent: catalystHrid === inputItemHrid ? attemptCount * bulkMultiplier : 0,
            cameBack: catalystsBack,
        });

        // Where the next message — or the gap a reload leaves — is measured from
        session.resumePoint = captureResumePoint(
            dataManager.characterItems,
            this.relevantHrids(session, this.extractItemHrid(action.secondaryItemHash)),
            action.id,
            currentCount
        );

        await this.saveSession(session);
    }

    /**
     * Record the catalyst this message actually spent.
     *
     * The viewer used to price catalysts as `predictedCatalystHrid ×
     * totalSuccesses` — the catalyst that happened to be in the slot when the
     * session STARTED, multiplied by a count nobody observed. Swap the catalyst
     * mid-run and the whole session is costed against the wrong item.
     *
     * The mechanism is shared with the other two trackers now; see
     * `alchemy-catalyst-use.js` for why the observed stack decrement is
     * preferred and why `noted` has to be the folded ledger.
     *
     * @param {Object} session - The session the message belongs to
     * @param {Object} action - `endCharacterAction` from the message
     * @param {Array<{row: Object, delta: number|null}>} noted - The folded ledger entries
     * @param {number} successCount - Successes this message covered
     * @param {number} attemptCount - Attempts this message covered
     * @param {{inputSpent: number, cameBack: number}} shared - What else moved the catalyst's stack
     * @returns {void}
     */
    recordCatalystUse(session, action, noted, successCount, attemptCount, shared) {
        const catalystHrid = this.extractItemHrid(action.secondaryItemHash);
        // Another catalyst than the session was predicted with: no one rate describes it any more
        dropStampOnCatalystChange(session, catalystHrid);
        const consumed = recordCatalystUse(session, {
            catalystHrid,
            noted,
            successCount,
            attemptCount,
            ...shared,
            stackKnown: this.seededHrids.has(catalystHrid),
        });
        recordCatalystCost(session, catalystHrid, consumed);
    }

    /**
     * Handle reconnect — finalize any open session
     */
    async handleReconnect() {
        this.abandonResume();
        if (this.activeSession) {
            await this.endSession();
        }
    }

    /**
     * Handle character switch — update character ID and clear active session
     * @param {Object} data - { newId, newName }
     */
    async handleCharacterSwitched(data) {
        this.abandonResume();
        if (this.activeSession) {
            await this.endSession();
        }
        sessionStore.forget();
        this.characterId = data.newId || null;
    }

    /**
     * Start a new session
     * @param {string} inputItemHrid - Input item HRID
     * @param {number} timestamp - Start timestamp in ms
     * @param {{actionId: *, currentCount: number, catalystHrid: string|null}|null} [baseline] - Present
     *   only when the session starts from the queue, between messages, so the
     *   cached inventory and the action's count predate every message it will read
     * @param {Object|null} [action] - The message's action, when the session
     *   starts from an `action_completed` instead
     */
    async startSession(inputItemHrid, timestamp, baseline = null, action = null) {
        // Recorded, not recomputed at read time: the coin fee that was actually
        // billed scales with the bulk size the item had while the session ran,
        // and a later game change to that number would otherwise silently
        // restate every past session's profit.
        const itemDetails = dataManager.getItemDetails(inputItemHrid);
        // What the model says this run will succeed at, taken NOW — the tea,
        // the catalyst in the action's slot and the level penalty are the ones
        // this run is played with, and every one of them will have moved by the
        // time anybody reads the record back. A session with no stamp is
        // excluded from calibration rather than judged against a later model.
        const stamp = predictedSuccessStamp('transmute', inputItemHrid, timestamp, this.stampOptions(baseline, action));
        // And the profit the panel quotes for it at today's prices, so the history can say later what became of it
        const promise = promiseStamp('transmute', inputItemHrid, {
            enhancementLevel: this.inputLevel(baseline, action),
            ...this.stampOptions(baseline, action),
            now: timestamp,
            inventory: baseline ? (baseline.inventory ?? dataManager.characterItems) : null,
        });
        this.activeSession = {
            id: `transmute_${timestamp}`,
            startTime: timestamp,
            // Which counting rules produced this record; see alchemy-tracker-version.js
            trackerVersion: ALCHEMY_TRACKER_VERSION,
            // The last moment this run was seen acting. A multi-day AFK grind
            // is one session, and the gold attribution spreads its net over
            // [startTime, lastActivityTime] rather than dropping the lot on the
            // day it began. Sessions recorded before this field existed have
            // none, and are read as their start instant — exactly as before.
            lastActivityTime: timestamp,
            inputItemHrid,
            totalAttempts: 0,
            totalSuccesses: 0,
            bulkMultiplier: itemDetails?.alchemyDetail?.bulkMultiplier ?? 1,
            predictedRate: stamp?.predictedRate ?? null,
            predictedAt: stamp?.predictedAt ?? null,
            predictedCatalystHrid: stamp?.predictedCatalystHrid ?? null,
            promise,
            // What was actually spent, hrid → count, recorded per message as
            // the run goes. Kept ALONGSIDE the prediction above rather than
            // replacing it: the prediction is still the only answer a session
            // saved before this existed has. See `recordCatalystUse`.
            catalystsUsed: {},
            results: {},
        };
        this.itemCounts.reset();
        this.inputStackKnown = false;
        this.seededHrids = new Set();
        this.lastCurrentCount = null;
        this.trackedActionId = baseline ? baseline.actionId : (action?.id ?? null);
        if (baseline) this.rebaseline(baseline);
    }

    /**
     * The catalyst the run is actually played with, for the success stamp.
     * @param {{catalystHrid: string|null}|null} baseline - The queued action's slots
     * @param {Object|null} action - The message's action
     * @returns {Object} Stamp options; empty, so the action panel is read, when neither is known
     */
    stampOptions(baseline, action) {
        if (baseline) return { catalystHrid: baseline.catalystHrid };
        if (action) return { catalystHrid: this.extractItemHrid(action.secondaryItemHash) };
        return {};
    }

    /**
     * The enhancement level of the item put in, which a transmute session does not record.
     * @param {{enhancementLevel?: number}|null} baseline - The queued action's slots
     * @param {Object|null} action - The message's action
     * @returns {number}
     */
    inputLevel(baseline, action) {
        return baseline?.enhancementLevel ?? (action ? parseItemHash(action.primaryItemHash).level : 0);
    }

    /**
     * Measure the next message against the queue as it stands now.
     *
     * Only sound between messages. A stack already in the ledger is re-noted at
     * the total the inventory holds, which is the same value unless something
     * other than the action moved it.
     *
     * @param {{actionId: *, currentCount: number, catalystHrid: string|null}} baseline - The running action
     */
    rebaseline(baseline) {
        const startCount = Number(baseline.currentCount);
        this.lastCurrentCount = Number.isFinite(startCount) ? startCount : null;
        this.trackedActionId = baseline.actionId;
        const inputItemHrid = this.activeSession.inputItemHrid;
        const seeded = this.seedItemCounts(
            inputItemHrid,
            dataManager.getItemDetails(inputItemHrid),
            baseline.catalystHrid,
            baseline.inventory
        );
        this.seededHrids = new Set([...this.seededHrids, ...seeded]);
    }

    /**
     * Give the ledger a baseline for the input, every drop-table item and the catalyst.
     *
     * Without one, the first message's input row has no delta, and a
     * self-return there cannot be told apart from plain consumption — a run
     * begun with a single refined cape recorded its first self-return as a
     * failure and charged the cape a second time.
     *
     * Every stack of these items is seeded, so one the ledger later meets
     * without a baseline did not exist at the start.
     *
     * @param {string} inputItemHrid - Input item HRID
     * @param {Object|null} itemDetails - The input's item details
     * @param {string|null} [catalystHrid] - The catalyst in the action's slot
     * @param {Array<Object>} [inventory] - The rows to seed from; the cached inventory by default
     * @returns {Set<string>} The items whose every stack is now in the ledger;
     *   empty when the inventory is not loaded
     */
    seedItemCounts(inputItemHrid, itemDetails, catalystHrid = null, inventory = dataManager.characterItems) {
        if (!Array.isArray(inventory)) return new Set();

        const hrids = new Set([inputItemHrid]);
        if (catalystHrid) hrids.add(catalystHrid);
        for (const entry of itemDetails?.alchemyDetail?.transmuteDropTable || []) {
            if (entry?.itemHrid && entry.itemHrid !== COIN_ITEM_HRID) hrids.add(entry.itemHrid);
        }
        const seeded = seedLedgerFromInventory(this.itemCounts, inventory, hrids);
        this.inputStackKnown = inventory.some((row) => row?.itemHrid === inputItemHrid);
        return seeded;
    }

    /**
     * End the active session
     * @param {{finished?: boolean}} [options] - `finished` when its action left the front of the queue, so that
     *   it is not resumed; not for a lost connection, which it may outlive
     */
    async endSession({ finished = false } = {}) {
        const session = this.activeSession;
        if (!session) {
            return;
        }
        if (finished) delete session.resumePoint;

        // Closed before the save is awaited: a session the queue starts while
        // the save is in flight must not be the one that gets closed
        this.activeSession = null;
        await this.saveSession(session);
    }

    /**
     * Save the active session to storage (upsert by id).
     * Skips persist if no attempts recorded yet (avoids empty sessions from queue changes).
     */
    async saveActiveSession() {
        await this.saveSession(this.activeSession);
    }

    /**
     * Save one session (upsert by id) under the character it was recorded for.
     *
     * The session and the scope are taken before the load is awaited, so a
     * session started, or a character switched to, while it is in flight is not
     * what gets written.
     *
     * @param {Object|null} session - The session to save
     */
    async saveSession(session) {
        if (!session || session.totalAttempts === 0) {
            return;
        }

        const scope = this.getCharacterScope();
        try {
            // The UNMERGED history: the reload merge is a reader's view, and
            // upserting into it would write a merged record back over the parts
            // it was made from
            const sessions = await this.loadStoredSessions(scope);
            const index = sessions.findIndex((s) => s.id === session.id);

            if (index !== -1) {
                sessions[index] = session;
            } else {
                sessions.push(session);
            }

            // Only the record for the day this session started is written;
            // every earlier day is settled and never touched again
            await sessionStore.save(scope, sessions);
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Failed to save session:', error);
        }
    }

    /**
     * Load the sessions as they are stored, one record per run as recorded.
     *
     * The one-time self-return repair runs here, on the way out, so every
     * reader — the viewer, the totals table, the gold attribution — sees the
     * same corrected history without any of them having to know the repair
     * exists. It is a no-op after the first load of a scope whose write landed;
     * see `transmute-session-repair.js`.
     *
     * @param {string} [scope] - Whose sessions; the current character's by default
     * @returns {Promise<Array>} Array of session objects
     */
    async loadStoredSessions(scope = this.getCharacterScope()) {
        try {
            this.failedScope = null;
            const sessions = await sessionStore.load(scope);
            return await ensureSessionsRepaired(scope, sessions, (repaired) => sessionStore.save(scope, repaired));
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Failed to load sessions:', error);
            this.failedScope = scope;
            return [];
        }
    }

    /**
     * Load all sessions for reading, with reload splits rejoined.
     *
     * Every page load ends the open session — `init_character_data` calls
     * `handleReconnect()` — so one grind interrupted by five reloads was
     * recorded as five runs. Parts too close together to have hidden a completed
     * action are shown as the one run they were; see `alchemy-session-merge.js`
     * for the threshold and why it is measured rather than chosen. Nothing is
     * rewritten: the stored records stay split.
     *
     * @returns {Promise<Array>} Array of session objects
     */
    async loadSessions() {
        return mergeReloadSplitSessions(await this.loadStoredSessions());
    }

    /**
     * Clear all history from storage.
     * The in-progress session is only dropped once the stored ones are gone: a
     * refused clear deleted nothing, so discarding it would lose the attempts
     * recorded since it started while leaving on disk exactly the history the
     * user asked to delete.
     * @returns {Promise<boolean>} Whether the sessions are gone; false when the
     *   store could not be listed and they are therefore still on disk
     */
    async clearHistory() {
        try {
            const cleared = await sessionStore.clear(this.getCharacterScope());
            if (cleared && this.activeSession) {
                this.activeSession = null;
                // The run is still going: its next message is measured from here, not counted as one attempt
                if (this.isInitialized) await this.handleActionsUpdated();
            }
            return cleared;
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Failed to clear history:', error);
            return false;
        }
    }

    /**
     * Delete the named sessions (the viewer's single-row delete).
     *
     * The caller was shown the MERGED view, so it names every stored part behind the row it deleted (its id and
     * its `mergedFrom`). Only those ids are removed, from the list as it stands in the store right now, and only
     * those are tombstoned: a session another device's pull brought in since the caller last looked is not in
     * the caller's list and must not be read as a deletion. Deleting by ids rather than saving "what the caller
     * wants kept" is what keeps that true.
     *
     * @param {Array<string>} ids - Ids of the stored sessions to delete
     */
    async deleteSessions(ids) {
        try {
            const doomed = new Set(ids || []);
            if (doomed.size === 0) return;
            const scope = this.getCharacterScope();
            // Reads (and, for a first load, repairs) the history; the list to write is taken after it, with
            // nothing awaited between that read and the save, so a pull landing during the repair is in it
            await this.loadStoredSessions(scope);
            const current = await sessionStore.load(scope);
            const deleted = current.filter((session) => doomed.has(session?.id));
            if (deleted.length === 0) return;
            await sessionStore.save(
                scope,
                current.filter((session) => !doomed.has(session?.id)),
                { deleted }
            );
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Failed to save sessions after delete:', error);
        }
    }

    /**
     * Be told when the stored history changes: a run recording, a delete, an import, a clear, a sync pull.
     * @param {() => void} listener
     * @returns {(() => void)|undefined} Unsubscribe
     */
    onSessionsChanged(listener) {
        return sessionStore.onChanged?.(listener);
    }

    /**
     * @returns {boolean} Whether the last read of the stored history failed, so an empty list means nothing
     */
    storedHistoryUnreadable() {
        const scope = this.getCharacterScope();
        return this.failedScope === scope || Boolean(sessionStore.wasUnreadable?.(scope));
    }

    /**
     * Persist a merged sessions array from a JSON backup import (see
     * `alchemy-session-import.js`). The caller has already computed the merge
     * against `loadStoredSessions()`'s result, so this writes the merged array
     * whole, the same way a delete writes its kept list.
     *
     * @param {Array} sessions - The merged sessions to store
     * @param {Array<string>} [restore] - Ids of the sessions the file holds (see `save`'s `restore`)
     * @returns {Promise<boolean|string>} Whether the write landed; `'partial'` when only the sessions did
     */
    async importSessions(sessions, restore) {
        try {
            return await sessionStore.save(this.getCharacterScope(), sessions, { restore });
        } catch (error) {
            console.error('[TransmuteHistoryTracker] Failed to save imported sessions:', error);
            return false;
        }
    }

    /**
     * Extract item HRID from a primaryItemHash string
     * Accepts the shared item-hash formats, including hashes without a character id or level.
     * @param {string} hash - Primary item hash
     * @returns {string|null} Item HRID or null
     */
    extractItemHrid(hash) {
        return parseItemHash(hash).itemHrid;
    }

    /**
     * Get the item name from HRID via dataManager
     * @param {string} itemHrid - Item HRID
     * @returns {string} Item display name
     */
    getItemName(itemHrid) {
        const details = dataManager.getItemDetails(itemHrid);
        return details?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
    }
}

const transmuteHistoryTracker = new TransmuteHistoryTracker();

export { transmuteHistoryTracker };

export default {
    name: 'Transmute History Tracker',
    // The calibration panel (ui bundle) imports this record and reads sessions through it: the published global
    // is this record, not the instance (rollup.config.js singletonOwnership)
    loadSessions: () => transmuteHistoryTracker.loadSessions(),
    // Beside it, so that a reader of this record can tell a history that could not be read from an empty one
    storedHistoryUnreadable: () => transmuteHistoryTracker.storedHistoryUnreadable(),
    initialize: () => transmuteHistoryTracker.initialize(),
    // Awaited, so a rejection from the now-async disable is caught here rather
    // than escaping as an unhandled promise
    cleanup: async () => {
        try {
            await transmuteHistoryTracker.disable();
        } catch (error) {
            console.error('[Transmute History Tracker] Disable failed part-way:', error);
        } finally {
            transmuteHistoryTracker.isInitialized = false;
        }
    },
};
