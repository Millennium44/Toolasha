/**
 * Empty Queue Notification
 *
 * Says so when the logged-in character stops having anything to do.
 *
 * The deciding and the telling used to be one thing here: this file requested
 * notification permission, built a `Notification`, and gave up entirely when
 * permission was refused. All three of those are now the notification service's
 * problem, and what is left is the only part that is about queues — the
 * transition from having actions to having none.
 *
 * Two behaviours changed in the move, both for the better. Permission is no
 * longer requested at initialize: it is asked for when the player ticks a
 * notification setting, which is a gesture that means yes. And a refused
 * permission no longer means silence — a visible tab gets a toast and a hidden
 * one gets a marked tab title.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import notificationService from './notification-service.js';

/** One key for the whole feature, so the service's cooldown applies to it */
const EVENT_KEY = 'empty-queue';
/** Its own key: a threshold alert is not an empty-queue alert, and each gets its own cooldown */
const THRESHOLD_EVENT_KEY = 'queue-threshold';
const THRESHOLD_SETTING = 'notifiQueueThresholds';

/**
 * Parse the "5, 10" setting into the counts to alert at.
 *
 * Blanks, non-integers and negatives are dropped, the list is de-duplicated,
 * and 0 is dropped too: an empty queue already has its own notification, and a
 * 0 here would announce the same moment twice.
 * @param {*} raw - Setting value
 * @returns {number[]} Ascending positive integers
 */
export function parseQueueThresholds(raw) {
    const seen = new Set();
    for (const part of String(raw ?? '').split(',')) {
        const text = part.trim();
        if (!/^\d+$/.test(text)) continue;
        const value = Number(text);
        if (value > 0 && Number.isSafeInteger(value)) seen.add(value);
    }
    return [...seen].sort((a, b) => a - b);
}

class EmptyQueueNotification {
    constructor() {
        this.wasEmpty = false;
        // Queue length at the last update of this session; null until a login
        // message or an initial read has seeded it, so a queue that has not
        // loaded is never "low"
        this.lastCount = null;
        /** A reconnect found the queue empty after it last had actions; looked at once the data is installed */
        this.ranOutOffline = false;
        this.unregisterHandlers = [];
        this.characterSwitchingHandler = null;
        /** Whether the listeners and timers are already up; a second initialize would double them */
        this.isInitialized = false;
    }

    /**
     * Initialize empty queue notification
     */
    async initialize() {
        if (this.isInitialized) return;
        // The same test as the registry's gate (either setting truthy): a threshold field holding only ignored
        // entries ("0") still wires the listeners, so fixing it to "5" later works without a reload. Each
        // event re-reads both settings, so an inert field costs nothing.
        if (!config.getSetting('notifiEmptyAction') && !config.getSetting(THRESHOLD_SETTING)) {
            return;
        }
        this.isInitialized = true;

        this.lastCount = dataManager.getCurrentActions().length;
        this.registerWebSocketListeners();

        // A queue that ran out while the tab was disconnected sends no actions_updated: look once the
        // reconnect's data is installed
        const onInstalled = () => {
            if (!this.ranOutOffline) return;
            this.ranOutOffline = false;
            this.checkActionQueue();
        };
        dataManager.on('character_initialized', onInstalled);
        this.unregisterHandlers.push(() => dataManager.off('character_initialized', onInstalled));

        this.characterSwitchingHandler = () => {
            this.disable();
        };

        dataManager.on('character_switching', this.characterSwitchingHandler);
    }

    /**
     * Register WebSocket message listeners
     */
    registerWebSocketListeners() {
        const actionsHandler = (data) => {
            this.checkActionQueue(data);
        };

        webSocketHook.on('actions_updated', actionsHandler);

        // A login or reconnect replaces the whole queue: reseed from it so the
        // jump from the old length to the new one is not read as a drop
        const initHandler = (data) => {
            const before = this.lastCount;
            this.lastCount = Array.isArray(data?.characterActions) ? data.characterActions.length : null;
            this.ranOutOffline = before > 0 && this.lastCount === 0;
            // The queue was refilled while this tab was away (no actions_updated reaches it): the next empty is
            // a fresh transition, not the one already announced before the drop
            if (this.lastCount > 0) this.wasEmpty = false;
        };

        webSocketHook.on('init_character_data', initHandler);

        this.unregisterHandlers.push(() => {
            webSocketHook.off('actions_updated', actionsHandler);
            webSocketHook.off('init_character_data', initHandler);
        });
    }

    /**
     * Check if action queue is empty and send notification
     * @param {Object} _data - WebSocket data (unused, but kept for handler signature)
     */
    checkActionQueue(_data) {
        // From dataManager rather than the payload: it is the source of truth for
        // every queued action, and the payload is only the part that changed
        const count = dataManager.getCurrentActions().length;

        this.checkThresholds(count);

        const isEmpty = count === 0;

        if (!config.getSetting('notifiEmptyAction')) {
            // Followed while the notice is off, so switching it back on later does not inherit an "already
            // announced" bit from before the queue refilled
            this.wasEmpty = isEmpty;
            return;
        }

        // Only notify on transition from not-empty to empty
        if (isEmpty && !this.wasEmpty) {
            const result = notificationService.notify(EVENT_KEY, 'Your action queue is empty!', {
                setting: 'notifiEmptyAction',
            });
            // Only a delivered notice counts as seen. Marking the transition
            // seen regardless — no toast host mounted yet, most likely, right
            // after a fresh load — left an empty queue that fired into no
            // channel un-retried until the queue filled and emptied again,
            // which for a queue nobody is tending is never.
            this.wasEmpty = result?.fired === true;
            return;
        }

        this.wasEmpty = isEmpty;
    }

    /**
     * Notify once when the queue length falls from above a chosen count to at or
     * below it. The count includes the running action, as the empty check does.
     * Several thresholds crossed by one update give one notice. Going back up
     * re-arms, since arming is just "was above last time".
     * @param {number} count - Current queue length
     */
    checkThresholds(count) {
        const previous = this.lastCount;
        const thresholds = parseQueueThresholds(config.getSetting(THRESHOLD_SETTING));

        if (thresholds.length === 0 || previous === null) {
            this.lastCount = count;
            return;
        }

        // An emptied queue is the empty-queue notice's to report when that is on: one notice, not two
        const emptyNoticeCovers = count === 0 && config.getSetting('notifiEmptyAction');

        if (!emptyNoticeCovers && thresholds.some((threshold) => previous > threshold && count <= threshold)) {
            const noun = count === 1 ? 'action' : 'actions';
            const result = notificationService.notify(
                THRESHOLD_EVENT_KEY,
                `Your action queue is down to ${count} ${noun}.`,
                { setting: THRESHOLD_SETTING }
            );
            // An undelivered notice leaves the old length in place, so the next
            // update retries it, as the empty-queue notice does
            if (result?.fired !== true) return;
        }

        this.lastCount = count;
    }

    /**
     * Cleanup
     */
    disable() {
        if (this.characterSwitchingHandler) {
            dataManager.off('character_switching', this.characterSwitchingHandler);
            this.characterSwitchingHandler = null;
        }

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.wasEmpty = false;
        this.lastCount = null;
        this.ranOutOffline = false;
    }
}

const emptyQueueNotification = new EmptyQueueNotification();

export default emptyQueueNotification;
