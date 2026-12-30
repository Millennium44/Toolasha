/**
 * Coinify History Tracker
 * Records coinify sessions via WebSocket and persists to IndexedDB.
 *
 * Session lifecycle:
 * - Start: actions_updated with actionHrid === '/actions/alchemy/coinify'
 * - Result: action_completed with same actionHrid
 * - End: actions_updated with no coinify action, or different input item/enhancement level
 *
 * Result detection:
 * - Success: coins gained, read as a delta on the coin stack's total — one
 *   message can carry a batch of attempts, and coins are a single stack, so the
 *   presence of a coin row says only "at least one", never how many. Read
 *   against a baseline seeded from the inventory when the session starts from
 *   the queue, so the first message of a run is measured like every other
 * - Failure: no coins gained
 *
 * Coins earned per success: itemDetails.sellPrice * 5 * bulkMultiplier
 */

import config from '../../core/config.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { createAlchemySessionStore, NO_CHARACTER } from './alchemy-session-store.js';
import { dropStampOnCatalystChange, predictedSuccessStamp } from './alchemy-success-stamp.js';
import { followPromise, promiseStamp } from './alchemy-promise-stamp.js';
import { createItemCountLedger, deltasByItem, seedLedgerFromInventory } from './alchemy-item-deltas.js';
import { recordCatalystUse } from './alchemy-catalyst-use.js';
import { recordInputCost, recordCatalystCost } from './alchemy-session-cost.js';
import { resolveBulk } from './alchemy-cost-record.js';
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

const COINIFY_ACTION_HRID = '/actions/alchemy/coinify';
const COIN_ITEM_HRID = '/items/coin';
const CATALYST_OF_COINIFICATION_HRID = '/items/catalyst_of_coinification';
const PRIME_CATALYST_HRID = '/items/prime_catalyst';
const STORAGE_KEY = 'coinifySessions';

/**
 * Whether a message came over this character's current connection.
 * @param {Object} [context] - Delivery context from the WebSocket hook
 * @returns {boolean} False only when dataManager can tell the message is stale
 */
function isFromActiveSocket(context) {
    return typeof dataManager.isFromActiveSocket !== 'function' || dataManager.isFromActiveSocket(context);
}

/**
 * The two catalysts this tracker has always had a dedicated field for, kept
 * populated so the viewer and the gold attribution keep reading them. Any OTHER
 * catalyst is still recorded, under its own hrid in `catalystsUsed` — see
 * `alchemy-catalyst-use.js` for why an allowlist on its own records an unknown
 * catalyst as free.
 */
const LEGACY_CATALYST_FIELDS = {
    [CATALYST_OF_COINIFICATION_HRID]: 'catalystOfCoinificationUsed',
    [PRIME_CATALYST_HRID]: 'primeCatalystUsed',
};

/**
 * The sessions, one record per day rather than one array rewritten per action.
 * See `alchemy-session-store.js` for what that is worth.
 */
const sessionStore = createAlchemySessionStore(STORAGE_KEY, 'CoinifyHistoryTracker');

class CoinifyHistoryTracker {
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

        if (!config.getSetting('alchemy_coinifyHistory')) {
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
     * Start a session from the queue if a coinify is running and none is open.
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
            console.error('[CoinifyHistoryTracker] Could not start a session from the queue:', error);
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
     * @param {Object} _session - The session
     * @param {string|null} catalystHrid - The catalyst in the action's slot
     * @returns {Array<string>} Item hrids
     */
    relevantHrids(_session, catalystHrid) {
        return [COIN_ITEM_HRID, catalystHrid].filter(Boolean);
    }

    /**
     * Keep the ledger's baselines on stacks something other than the action moved.
     *
     * A market sale, a collected listing or a purchase changes the coin stack
     * between two `action_completed`s, and the next message's delta would
     * otherwise read the proceeds as coinify successes.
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
     * actions that changed, so it cannot say on its own whether the coinify
     * is still the one running. See `alchemy-running-action.js` for why, and
     * `initialize()` for why this is safe to read synchronously here.
     *
     * @param {{allowResume?: boolean, queue?: {actions: Array<Object>, inventory: Array<Object>}}} [options] -
     *   `allowResume` only on a fresh page, see `resumeSession`; `queue` for an update that was held
     */
    async handleActionsUpdated(options = {}) {
        const coinifyAction = runningAlchemyAction(
            options.queue?.actions ?? dataManager.getCurrentActions(),
            COINIFY_ACTION_HRID
        );

        if (coinifyAction) {
            const inputItemHrid = this.extractItemHrid(coinifyAction.primaryItemHash);
            const enhancementLevel = this.extractEnhancementLevel(coinifyAction.primaryItemHash);

            if (!inputItemHrid) {
                return;
            }

            // Read between messages, so the cached inventory and the action's
            // count are exactly what the next action_completed moves away from
            const baseline = {
                actionId: coinifyAction.id ?? null,
                currentCount: coinifyAction.currentCount,
                catalystHrid: this.extractItemHrid(coinifyAction.secondaryItemHash),
            };
            // Messages held while the history is read are measured from here, and the cached rows change in place
            if (options.queue) baseline.inventory = options.queue.inventory;
            else if (options.allowResume) baseline.inventory = dataManager.characterItems?.map((row) => ({ ...row }));
            if (!this.activeSession) {
                // No active session — carry on the run a reload interrupted, or start one
                if (
                    options.allowResume &&
                    (await this.resumeSession(coinifyAction, inputItemHrid, enhancementLevel, baseline.inventory))
                ) {
                    return;
                }
                if (this.activeSession) return;
                await this.startSession(inputItemHrid, enhancementLevel, Date.now(), baseline);
            } else if (
                this.activeSession.inputItemHrid !== inputItemHrid ||
                this.activeSession.enhancementLevel !== enhancementLevel
            ) {
                // Different item or enhancement level — end current session and start new one
                // The new session opens before the old one's save is awaited: a batch landing during that
                // save would otherwise open a session of its own, with no baseline, and then be replaced
                const closing = this.endSession({ finished: true });
                await this.startSession(inputItemHrid, enhancementLevel, Date.now(), baseline);
                await closing;
            } else {
                // Same item and level, same session. A different action — the
                // next queued copy, or a restart with another catalyst or count
                // — counts from its own currentCount, and its catalyst needs a baseline
                this.activeSession.lastActivityTime = Date.now();
                if (baseline.actionId !== this.trackedActionId) {
                    this.rebaseline(baseline);
                    // The point is the last action's; its id could come back after this one has run
                    delete this.activeSession.resumePoint;
                    await this.saveSession(this.activeSession);
                }
            }
        } else if (this.activeSession) {
            // No coinify action in the update — end any active session
            await this.endSession({ finished: true });
        }
    }

    /**
     * Handle action_completed — record one attempt result
     * @param {Object} data - WebSocket message data
     * @param {Object} [context] - Delivery context from the WebSocket hook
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
        if (!action || action.actionHrid !== COINIFY_ACTION_HRID) {
            return;
        }

        const inputItemHrid = this.extractItemHrid(action.primaryItemHash);
        const enhancementLevel = this.extractEnhancementLevel(action.primaryItemHash);

        if (!inputItemHrid) {
            return;
        }

        // Ensure we have an active session for this item and level
        if (
            !this.activeSession ||
            this.activeSession.inputItemHrid !== inputItemHrid ||
            this.activeSession.enhancementLevel !== enhancementLevel
        ) {
            await this.startSession(inputItemHrid, enhancementLevel, Date.now(), null, action);
        }
        const session = this.activeSession;
        session.lastActivityTime = Date.now();
        followPromise('coinify', session, this.extractItemHrid(action.secondaryItemHash));

        // Derive actual attempt count from currentCount delta (handles batched efficiency procs)
        const currentCount = action.currentCount || 0;
        // EVERY row is noted, not just the coins: the catalyst's own stack is in
        // here too, and it can only be read as a spend once the ledger has a
        // baseline for it. `noteEach` folds a message's repeated snapshots of one
        // stack down to the last of them, so this is one entry — and one delta —
        // per changed stack however many actions the message packed.
        const noted = this.itemCounts.noteEach(data.endCharacterItems || []);
        const coinEntries = noted.filter(({ row }) => row.itemHrid === COIN_ITEM_HRID);
        const coinsGained = deltasByItem(coinEntries, this.seededHrids).get(COIN_ITEM_HRID) ?? null;

        // Successes come from the coins actually gained, not from the number of
        // changed stacks: coins are ONE stack, so counting rows could only ever
        // answer 0 or 1 while the attempt count exists precisely because the
        // game batches several attempts into one message. A batch of five
        // successes was recorded as one, and the session's success rate with it.
        //
        // Coinify has no coin fee (see utils/alchemy-fees.js), so the gain is
        // exactly successes x coinsPerSuccess. Without a baseline for the coin
        // stack — the first message of a session that did not start from the
        // queue — there is no delta to read and the row itself is all there is;
        // it is a floor, and marked as one by being capped at the attempts it
        // cannot exceed.
        const coinsPerSuccess = session.coinsPerSuccess;
        let successCount;
        if (coinsGained !== null && coinsPerSuccess > 0) {
            successCount = Math.max(Math.round(coinsGained / coinsPerSuccess), 0);
        } else {
            successCount = coinEntries.length;
        }

        // A count left by another action says nothing about this one
        if (action.id !== undefined && action.id !== this.trackedActionId) {
            if (this.trackedActionId !== null) this.lastCurrentCount = null;
            this.trackedActionId = action.id;
        }
        let attemptCount;
        if (this.lastCurrentCount !== null && currentCount > this.lastCurrentCount) {
            attemptCount = currentCount - this.lastCurrentCount;
        } else {
            // No baseline (a session first seen through action_completed) or a
            // counter reset: at least one attempt, and at least the successes seen
            attemptCount = Math.max(successCount, 1);
        }
        this.lastCurrentCount = currentCount;

        successCount = Math.min(successCount, attemptCount);

        session.totalAttempts += attemptCount;

        if (successCount > 0) {
            session.totalSuccesses += successCount;
            session.totalCoinsEarned += session.coinsPerSuccess * successCount;
        }

        // What the slot actually spent — whatever catalyst is in it, measured
        // from its own stack where the message gives a baseline to measure
        // against. The two known catalysts keep their dedicated fields.
        const catalystHrid = this.extractItemHrid(action.secondaryItemHash);
        // Another catalyst than the session was predicted with: no one rate describes it any more
        dropStampOnCatalystChange(session, catalystHrid);
        const consumed = recordCatalystUse(session, {
            catalystHrid,
            noted,
            successCount,
            attemptCount,
            legacyFields: LEGACY_CATALYST_FIELDS,
            // A catalyst can be the input too: its stack then falls by both
            inputSpent:
                catalystHrid === session.inputItemHrid
                    ? attemptCount * resolveBulk(session, dataManager.getItemDetails(session.inputItemHrid))
                    : 0,
            stackKnown: this.seededHrids.has(catalystHrid),
        });
        recordCatalystCost(session, catalystHrid, consumed);

        // What this message's input cost NOW, saved on the session rather than priced when somebody looks.
        // No await between here and the save, so the character cannot change underneath it.
        recordInputCost(session, {
            inputItemHrid: session.inputItemHrid,
            enhancementLevel: session.enhancementLevel || 0,
            units: attemptCount * resolveBulk(session, dataManager.getItemDetails(session.inputItemHrid)),
        });

        // Where the next message — or the gap a reload leaves — is measured from
        session.resumePoint = captureResumePoint(
            dataManager.characterItems,
            this.relevantHrids(session, catalystHrid),
            action.id,
            currentCount
        );

        await this.saveSession(session);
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
     * @param {number} enhancementLevel - Enhancement level of input item
     * @param {number} timestamp - Start timestamp in ms
     * @param {{actionId: *, currentCount: number, catalystHrid: string|null}|null} [baseline] - Present
     *   only when the session starts from the queue, between messages, so the
     *   cached inventory and the action's count predate every message it will read
     * @param {Object|null} [action] - The message's action, when the session
     *   starts from an `action_completed` instead
     */
    async startSession(inputItemHrid, enhancementLevel, timestamp, baseline = null, action = null) {
        const itemDetails = dataManager.getItemDetails(inputItemHrid);

        if (!itemDetails?.alchemyDetail?.bulkMultiplier) {
            console.error(`[CoinifyHistoryTracker] Item has no alchemyDetail.bulkMultiplier: ${inputItemHrid}`);
        }
        if (!itemDetails?.sellPrice) {
            // With no sellPrice, coinsPerSuccess comes out 0 and the coin-delta
            // path below can no longer tell successes from failures, silently
            // degrading to counting the coin row itself — which is 0 or 1
            // regardless of how many attempts a batched message covers.
            console.error(`[CoinifyHistoryTracker] Item has no sellPrice: ${inputItemHrid}`);
        }
        const bulkMultiplier = itemDetails?.alchemyDetail?.bulkMultiplier ?? 1;
        const coinsPerSuccess = (itemDetails?.sellPrice || 0) * 5 * bulkMultiplier;
        // The model's prediction for this run, taken at the start: the tea, the
        // catalyst in the slot and the under-level penalty are what this run is
        // played with, and all three drift. A session with no stamp is excluded
        // from calibration rather than judged against a model it never saw.
        const stamp = predictedSuccessStamp('coinify', inputItemHrid, timestamp, this.stampOptions(baseline, action));
        // And the profit the panel quotes for it at today's prices, so the history can say later what became of it
        const promise = promiseStamp('coinify', inputItemHrid, {
            enhancementLevel,
            ...this.stampOptions(baseline, action),
            now: timestamp,
            inventory: baseline ? (baseline.inventory ?? dataManager.characterItems) : null,
        });

        this.activeSession = {
            id: `coinify_${timestamp}`,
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
            enhancementLevel,
            totalAttempts: 0,
            totalSuccesses: 0,
            totalCoinsEarned: 0,
            catalystOfCoinificationUsed: 0,
            primeCatalystUsed: 0,
            // What was actually spent, hrid → count, recorded per message as the
            // run goes. Kept ALONGSIDE the two fields above rather than
            // replacing them: they are what stored sessions and the existing
            // readers have. This record is the one that can hold a catalyst
            // nobody listed.
            catalystsUsed: {},
            coinsPerSuccess,
            bulkMultiplier,
            predictedRate: stamp?.predictedRate ?? null,
            predictedAt: stamp?.predictedAt ?? null,
            predictedCatalystHrid: stamp?.predictedCatalystHrid ?? null,
            promise,
        };
        this.itemCounts.reset();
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
     * Measure the next message against the queue as it stands now.
     *
     * Only sound between messages. The coin stack is where the successes are
     * read and the catalyst's stack is where its spend is; without their
     * baselines a first message packing several actions was recorded as one
     * attempt and one success. A stack already in the ledger is re-noted at the
     * total the inventory holds, which is the same value unless something other
     * than the action moved it.
     *
     * @param {{actionId: *, currentCount: number, catalystHrid: string|null}} baseline - The running action
     */
    rebaseline(baseline) {
        const startCount = Number(baseline.currentCount);
        this.lastCurrentCount = Number.isFinite(startCount) ? startCount : null;
        this.trackedActionId = baseline.actionId;
        const seeded = seedLedgerFromInventory(
            this.itemCounts,
            baseline.inventory ?? dataManager.characterItems,
            this.relevantHrids(this.activeSession, baseline.catalystHrid)
        );
        this.seededHrids = new Set([...this.seededHrids, ...seeded]);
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
            console.error('[CoinifyHistoryTracker] Failed to save session:', error);
        }
    }

    /**
     * Load the sessions as they are stored, one record per run as recorded
     * @param {string} [scope] - Whose sessions; the current character's by default
     * @returns {Promise<Array>} Array of session objects
     */
    async loadStoredSessions(scope = this.getCharacterScope()) {
        try {
            this.failedScope = null;
            return await sessionStore.load(scope);
        } catch (error) {
            console.error('[CoinifyHistoryTracker] Failed to load sessions:', error);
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
            console.error('[CoinifyHistoryTracker] Failed to clear history:', error);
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
            console.error('[CoinifyHistoryTracker] Failed to save sessions after delete:', error);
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
            console.error('[CoinifyHistoryTracker] Failed to save imported sessions:', error);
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
     * Extract enhancement level from a primaryItemHash string
     * The level is the last segment after :: if it is a non-negative integer
     * @param {string} hash - Primary item hash
     * @returns {number} Enhancement level (0 if not present or not a number)
     */
    extractEnhancementLevel(hash) {
        // History has always treated a negative level as an unenhanced input.
        return Math.max(0, parseItemHash(hash).level);
    }
}

const coinifyHistoryTracker = new CoinifyHistoryTracker();

export { coinifyHistoryTracker };

export default {
    name: 'Coinify History Tracker',
    // The calibration panel (ui bundle) imports this record and reads sessions through it: the published global
    // is this record, not the instance (rollup.config.js singletonOwnership)
    loadSessions: () => coinifyHistoryTracker.loadSessions(),
    // Beside it, so that a reader of this record can tell a history that could not be read from an empty one
    storedHistoryUnreadable: () => coinifyHistoryTracker.storedHistoryUnreadable(),
    initialize: () => coinifyHistoryTracker.initialize(),
    // Awaited, so a rejection from the now-async disable is caught here rather
    // than escaping as an unhandled promise
    cleanup: async () => {
        try {
            await coinifyHistoryTracker.disable();
        } catch (error) {
            console.error('[Coinify History Tracker] Disable failed part-way:', error);
        } finally {
            coinifyHistoryTracker.isInitialized = false;
        }
    },
};
