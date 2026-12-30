/**
 * Enhancement Tracker
 * Main tracker class for monitoring enhancement attempts, costs, and statistics
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    createSession,
    recordSuccess,
    recordFailure,
    addMaterialCost,
    addCoinCost,
    addProtectionCost,
    addKeptProtection,
    addMirrorCost,
    finalizeSession,
    canExtendSession,
    extendSession,
    validateSession,
    normalizeSession,
    canResumeSession,
    resumeSession,
    planSessionMerge,
    foldSessions,
    calibrationObservation,
    SessionState,
} from './enhancement-session.js';
import enhancementCalibration from '../insights/enhancement-calibration.js';
import {
    saveSessions,
    loadSessions,
    saveCurrentSessionId,
    loadCurrentSessionId,
    sessionsLoaded,
} from './enhancement-storage.js';
import { calculateEnhancementPredictions } from './enhancement-xp.js';
import { noteEndPrice, noteStartPrice } from './enhancement-sale-prices.js';
import { priceMaterial } from '../../utils/enhancement-input-pricing.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';

/**
 * When a session last moved: its end, last attempt, last scored update or start.
 * @param {Object} session
 * @returns {number} Epoch ms
 */
function sessionActivity(session) {
    return Math.max(
        session?.endTime || 0,
        session?.lastAttempt?.timestamp || 0,
        session?.lastUpdateTime || 0,
        session?.startTime || 0
    );
}

/**
 * EnhancementTracker class manages enhancement tracking sessions
 */
class EnhancementTracker {
    constructor() {
        this.sessions = {}; // All sessions (keyed by session ID)
        this.currentSessionId = null; // Currently active session ID
        this.isInitialized = false;
        this.pendingSessionStart = false; // Start new session on next action_completed regardless of currentCount
    }

    /**
     * Initialize enhancement tracker
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('enhancementTracker')) {
            return;
        }

        const owner = captureOwner(this);
        const isCurrent = () => stillOurs(owner) && config.getSetting('enhancementTracker');
        try {
            // Keep both reads local until their owner is still current. A late
            // old ID must never be validated against the arriving session map:
            // the resulting repair would clear the arriving character's key.
            // Two separate records, read side by side: neither read waits on the other's answer.
            const [sessions, storedSessionId] = await Promise.all([loadSessions(), loadCurrentSessionId()]);
            if (!isCurrent()) return;
            let currentSessionId = storedSessionId;

            // Validate current session still exists — only against a list
            // actually read back; after a read that could not be made the
            // session may well be stored and merely not in hand
            if (currentSessionId && sessionsLoaded() && !sessions[currentSessionId]) {
                currentSessionId = null;
                await saveCurrentSessionId(null);
                if (!isCurrent()) return;
            }

            // Validate all loaded sessions
            for (const [sessionId, session] of Object.entries(sessions)) {
                if (!validateSession(session)) {
                    delete sessions[sessionId];
                } else {
                    normalizeSession(session);
                }
            }

            this.sessions = sessions;
            this.currentSessionId = currentSessionId;
            this.isInitialized = true;
        } catch (error) {
            console.error('[EnhancementTracker] Failed to initialize:', error);
        }
    }

    /**
     * Start a new enhancement session
     * @param {string} itemHrid - Item HRID being enhanced
     * @param {number} startLevel - Starting enhancement level
     * @param {number} targetLevel - Target enhancement level
     * @param {number} protectFrom - Level to start using protection (0 = never)
     * @param {string|null} [protectionItemHrid] - Item in the protection slot; a Philosopher's Mirror changes the forecast
     * @returns {Promise<string>} New session ID
     */
    async startSession(itemHrid, startLevel, targetLevel, protectFrom = 0, protectionItemHrid = null) {
        const gameData = dataManager.getInitClientData();
        if (!gameData) {
            throw new Error('Game data not available');
        }

        // Get item name
        const itemDetails = gameData.itemDetailMap[itemHrid];
        if (!itemDetails) {
            throw new Error(`Item not found: ${itemHrid}`);
        }

        const itemName = itemDetails.name;

        // Create new session
        const session = createSession(itemHrid, itemName, startLevel, targetLevel, protectFrom);

        // Calculate predictions
        const predictions = calculateEnhancementPredictions(itemHrid, startLevel, targetLevel, protectFrom, {
            protectionItemHrid,
        });
        session.predictions = predictions;
        noteStartPrice(session);

        // Store session
        this.sessions[session.id] = session;
        this.currentSessionId = session.id;

        // Save to storage. `saveCurrentSessionId` writes under whichever character is current when it runs,
        // so a switch during the sessions save skips it rather than filing this id under the arriving one.
        const owner = dataManager.getCurrentCharacterId();
        await saveSessions(this.sessions);
        if (dataManager.getCurrentCharacterId() === owner) await saveCurrentSessionId(session.id);

        return session.id;
    }

    /**
     * Find a completed session that can be extended
     * @param {string} itemHrid - Item HRID
     * @param {number} currentLevel - Current enhancement level
     * @param {Object|null} [action] - Queue action now running, when known
     * @returns {string|null} Session ID if found, null otherwise
     */
    findExtendableSession(itemHrid, currentLevel, action = null) {
        // The most recently active match, not the first one stored: the map keeps the oldest
        // sessions first, so an item climbed to the same level weeks ago took the new run
        // instead of the session it actually continues
        let found = null;
        for (const [sessionId, session] of Object.entries(this.sessions)) {
            if (!canExtendSession(session, itemHrid, currentLevel, action)) continue;
            if (!found || sessionActivity(session) > sessionActivity(found.session)) found = { sessionId, session };
        }

        return found ? found.sessionId : null;
    }

    /**
     * Extend a completed session to a new target level
     * @param {string} sessionId - Session ID to extend
     * @param {number} newTargetLevel - New target level
     * @param {string|null} [protectionItemHrid] - Item in the protection slot of the run
     * @returns {Promise<boolean>} True if extended successfully
     */
    async extendSessionTarget(sessionId, newTargetLevel, protectionItemHrid = null) {
        if (!this.sessions[sessionId]) {
            return false;
        }

        const session = this.sessions[sessionId];

        // Can only extend completed sessions
        if (session.state !== SessionState.COMPLETED) {
            return false;
        }

        extendSession(session, newTargetLevel);
        this.currentSessionId = sessionId;

        // Recalculate predictions for the new target level
        const predictions = calculateEnhancementPredictions(
            session.itemHrid,
            session.currentLevel,
            newTargetLevel,
            session.protectFrom,
            { protectionItemHrid }
        );
        // extendSession banked the old leg's prediction; a failed calculation leaves the new one empty
        session.predictions = predictions || null;

        const owner = dataManager.getCurrentCharacterId();
        await saveSessions(this.sessions);
        if (dataManager.getCurrentCharacterId() === owner) await saveCurrentSessionId(sessionId);

        return true;
    }

    /**
     * The most recently active stored session, ended or not.
     * @returns {Object|null}
     */
    getMostRecentSession() {
        let latest = null;
        for (const session of Object.values(this.sessions)) {
            if (session && (!latest || sessionActivity(session) > sessionActivity(latest))) latest = session;
        }
        return latest;
    }

    /**
     * The session a new run should continue, when it is the most recent one and the run picks up
     * exactly where it ended (see {@link canResumeSession}). Only with the auto-resume setting on;
     * the auto-combine setting decides whether a different protection item still counts as a match.
     * @param {Object} run - `{itemHrid, startLevel, targetLevel, protectFrom, protectionItemHrid}`
     * @returns {string|null} Session ID, or null
     */
    findResumableSession(run) {
        if (config.getSetting('enhancementTracker_autoResume') !== true) return null;
        // On unless switched off: a run that differs only in the protection item still continues
        // the session, which then keeps the protection per item
        const combineProtectionItems = config.getSetting('enhancementTracker_autoCombine') !== false;
        const latest = this.getMostRecentSession();
        return latest && canResumeSession(latest, run, { combineProtectionItems }) ? latest.id : null;
    }

    /**
     * Reopen an ended session as the current one, counting only active time from here on.
     * @param {string} sessionId - Session ID
     * @param {number|null} [startedAt] - When the new run's first attempt began, when known
     * @param {string|null} [protectionItemHrid] - Item in the protection slot of the new run
     * @returns {Promise<boolean>} True when resumed
     */
    async resumeSessionById(sessionId, startedAt = null, protectionItemHrid = null) {
        const session = this.sessions[sessionId];
        if (!session || session.state !== SessionState.COMPLETED) return false;
        // The resumed run is its own leg, predicted from the stats the player has now; when that
        // cannot be computed it has none rather than the old run's. A run that picks up at the
        // level its leg began at under unchanged stats stays that leg (see resumeSession).
        let predictions = null;
        try {
            predictions =
                calculateEnhancementPredictions(
                    session.itemHrid,
                    session.currentLevel,
                    session.targetLevel,
                    session.protectFrom,
                    { protectionItemHrid }
                ) || null;
        } catch (error) {
            console.error('[EnhancementTracker] Predicting the resumed leg failed:', error);
        }
        resumeSession(session, Date.now(), { newPredictions: predictions, startedAt });
        if (!session.predictions) session.predictions = predictions;
        this.currentSessionId = sessionId;
        const owner = dataManager.getCurrentCharacterId();
        await saveSessions(this.sessions);
        if (dataManager.getCurrentCharacterId() === owner) await saveCurrentSessionId(sessionId);
        return true;
    }

    /**
     * Whether the picked sessions can be merged, without changing anything.
     * @param {string[]} sessionIds - Picked session IDs
     * @returns {{ok: boolean, reason?: string, ordered?: Array<Object>, settingsDiffer?: boolean}}
     */
    planMerge(sessionIds) {
        if (!sessionsLoaded()) {
            return { ok: false, reason: 'The stored sessions have not finished loading; try again in a moment.' };
        }
        // Named in a refusal as the panel numbers them: #N in the session list
        const ids = Object.keys(this.sessions);
        const labelOf = (session) => '#' + (ids.indexOf(session.id) + 1);
        return planSessionMerge(
            (sessionIds || []).map((id) => this.sessions[id]),
            { labelOf }
        );
    }

    /**
     * Merge the picked sessions into one persisted session; the originals are removed.
     *
     * The most recently active session absorbs the others (see {@link foldSessions}), so when it
     * is the run in progress it stays the current session and keeps receiving attempts. Only runs
     * that continue each other can merge (planSessionMerge).
     *
     * No combined prediction is stored: one computed now would use today's stats for attempts made
     * on the stats the player had then. The merged session is not calibrated; each run's own
     * prediction stays in `legPredictions` and the panel rebuilds the combined forecast from them
     * (mergedExpectation).
     * @param {string[]} sessionIds - Picked session IDs
     * @returns {Promise<{ok: boolean, reason?: string, id?: string}>}
     */
    async mergeSessionsIntoOne(sessionIds) {
        const plan = this.planMerge(sessionIds);
        if (!plan.ok) return { ok: false, reason: plan.reason };

        const { ordered } = plan;
        const merged = foldSessions(ordered);
        for (const session of ordered.slice(0, -1)) delete this.sessions[session.id];

        // The pointer only ever names a running session; a removed one cannot be current
        if (this.currentSessionId && !this.sessions[this.currentSessionId]) {
            this.currentSessionId = merged.state === SessionState.TRACKING ? merged.id : null;
            await saveCurrentSessionId(this.currentSessionId);
        }
        await saveSessions(this.sessions);
        return { ok: true, id: merged.id };
    }

    /**
     * Get current active session
     * @returns {Object|null} Current session or null
     */
    getCurrentSession() {
        if (!this.currentSessionId) return null;
        return this.sessions[this.currentSessionId] || null;
    }

    /** Whether an asynchronous continuation still belongs to this session list. */
    _ownsSessions(sessions, owner) {
        return this.sessions === sessions && dataManager.getCurrentCharacterId() === owner;
    }

    /**
     * Finalize current session (mark as completed)
     * @param {number} [endTime] - When the run ended, when that was not now (a run that ended
     *   while no page was connected ended at some point after its last recorded attempt)
     * @returns {Promise<void>}
     */
    async finalizeCurrentSession(endTime) {
        const session = this.getCurrentSession();
        if (!session) {
            return;
        }

        const sessions = this.sessions;
        const owner = dataManager.getCurrentCharacterId();
        finalizeSession(session, endTime);
        await saveSessions(sessions);

        // A new session (or an extension of this one) may have started while
        // saving. Only clear the finished session that this call captured.
        if (
            this._ownsSessions(sessions, owner) &&
            this.getCurrentSession() === session &&
            session.state === SessionState.COMPLETED
        ) {
            this.currentSessionId = null;
            await saveCurrentSessionId(null);
        }
    }

    /**
     * Record a successful enhancement attempt
     * @param {number} previousLevel - Level before success
     * @param {number} newLevel - New level after success
     * @param {boolean} wasBlessed - Whether this success jumped +2 or more levels (Blessed Tea)
     * @returns {Promise<void>}
     */
    async recordSuccess(previousLevel, newLevel, wasBlessed = false) {
        const session = this.getCurrentSession();
        if (!session) {
            return;
        }

        const sessions = this.sessions;
        const owner = dataManager.getCurrentCharacterId();
        recordSuccess(session, previousLevel, newLevel, wasBlessed);
        noteEndPrice(session);
        // An extension mutates this same object and its prediction. Preserve
        // the completed leg before yielding so calibration sees that draw.
        const completed = session.state === SessionState.COMPLETED ? structuredClone(session) : null;
        await saveSessions(sessions);

        // Check if target reached
        if (completed && this._ownsSessions(sessions, owner)) {
            if (this.getCurrentSession() === session && session.state === SessionState.COMPLETED) {
                this.currentSessionId = null;
                await saveCurrentSessionId(null);
            }
            if (!this._ownsSessions(sessions, owner)) return;
            // A merged session that reaches a target one of its folded-in runs already reached (and
            // was recorded for) is measured on its own leg alone, or not at all (calibrationObservation)
            const observation = calibrationObservation(completed);
            if (!observation) return;

            // The run just became one finished draw from the distribution its
            // prediction quoted; the recorder declines anything that is not
            // (no distribution stored, target not actually reached). Errors
            // stay its problem — a calibration ledger must never break a run.
            try {
                await enhancementCalibration.recordCompletion(observation);
            } catch (error) {
                console.error('[EnhancementTracker] Recording the calibration observation failed:', error);
            }
        }
    }

    /**
     * Record a failed enhancement attempt
     * @param {number} previousLevel - Level that failed
     * @param {number} newLevel - Actual level after failure
     * @returns {Promise<void>}
     */
    async recordFailure(previousLevel, newLevel) {
        const session = this.getCurrentSession();
        if (!session) {
            return;
        }

        recordFailure(session, previousLevel, newLevel);
        noteEndPrice(session);
        await saveSessions(this.sessions);
    }

    /**
     * Track material costs for current session
     * @param {string} itemHrid - Material item HRID
     * @param {number} count - Quantity used
     * @param {number} [unitCost] - Price per unit, for a cost the material price rules do not
     *   cover (a Philosopher's Mirror attempt's enhanced base-item copy)
     * @returns {Promise<void>}
     */
    async trackMaterialCost(itemHrid, count, unitCost) {
        const session = this.getCurrentSession();
        if (!session) return;

        // Same pricing rules the tooltip and XPH calculator use, so a tracked run and its
        // prediction cost the same materials the same way
        const price = Number.isFinite(unitCost) ? unitCost : priceMaterial(itemHrid).price || 0;

        addMaterialCost(session, itemHrid, count, price);
        await saveSessions(this.sessions);
    }

    /**
     * Track coin cost for current session
     * @param {number} amount - Coin amount spent
     * @returns {Promise<void>}
     */
    async trackCoinCost(amount) {
        const session = this.getCurrentSession();
        if (!session) return;

        addCoinCost(session, amount);
        await saveSessions(this.sessions);
    }

    /**
     * Track protection item cost for current session
     * @param {string} protectionItemHrid - Protection item HRID
     * @param {number} cost - Protection item cost
     * @returns {Promise<void>}
     */
    async trackProtectionCost(protectionItemHrid, cost) {
        const session = this.getCurrentSession();
        if (!session) return;

        addProtectionCost(session, protectionItemHrid, cost);
        await saveSessions(this.sessions);
    }

    /**
     * Record a protected failure whose protection item was kept (nothing spent)
     * @returns {Promise<void>}
     */
    async trackKeptProtection() {
        const session = this.getCurrentSession();
        if (!session) return;

        addKeptProtection(session);
        await saveSessions(this.sessions);
    }

    /**
     * Track one consumed Philosopher's Mirror for the current session. It is a consumable cost of its
     * own: it adds to the total cost but not to the protection count.
     * @param {number} cost - Mirror cost
     * @returns {Promise<void>}
     */
    async trackMirrorCost(cost) {
        const session = this.getCurrentSession();
        if (!session) return;

        addMirrorCost(session, cost);
        await saveSessions(this.sessions);
    }

    /**
     * Get all sessions
     * @returns {Object} All sessions
     */
    getAllSessions() {
        return this.sessions;
    }

    /**
     * Get session by ID
     * @param {string} sessionId - Session ID
     * @returns {Object|null} Session or null
     */
    getSession(sessionId) {
        return this.sessions[sessionId] || null;
    }

    /**
     * Save sessions to storage (can be called directly)
     * @returns {Promise<void>}
     */
    async saveSessions() {
        await saveSessions(this.sessions);
    }

    /**
     * Set flag so the next action_completed starts a new session regardless of currentCount.
     * Used when the tracker is cleared mid-session or when a new action queue is detected.
     */
    setPendingStart() {
        this.pendingSessionStart = true;
    }

    /**
     * Clear all sessions and flag that the next attempt should start a new session.
     * @returns {Promise<void>}
     */
    async clearSessions() {
        this.sessions = {};
        this.currentSessionId = null;
        this.pendingSessionStart = true;
        await saveSessions(this.sessions);
        await saveCurrentSessionId(null);
    }

    /**
     * Disable and cleanup
     */
    disable() {
        noteTeardown(this);
        // Clear in-memory session data (will be reloaded from storage on next init)
        this.sessions = {};
        this.currentSessionId = null;
        this.isInitialized = false;

        // A character switch can land while actions_updated has flagged a pending
        // start but the action_completed that would consume it hasn't arrived yet
        // (the queue was mid-attempt when the user switched away). Left set, that
        // flag survives into the next character: its first "no active session"
        // attempt then takes the shouldStartNew path — which always creates a
        // fresh session — instead of the normal !currentSession path, which tries
        // findExtendableSession() first. A character resuming a COMPLETED session
        // at a matching level would get a brand-new fragment instead of its
        // existing session extended, losing the extension baseline the leg
        // counters and predictions depend on.
        this.pendingSessionStart = false;
    }
}

const enhancementTracker = new EnhancementTracker();

export default enhancementTracker;
