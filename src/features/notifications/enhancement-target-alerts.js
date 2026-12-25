/**
 * Enhancement Target Alerts
 *
 * Says so when an item reaches the level you told the game to stop at.
 *
 * Enhancing is the longest unattended thing in the game and the one whose
 * ending is easiest to miss: the queue does not empty, no action completes in
 * any visible sense, the item simply stops changing. So this is the moment
 * worth a message.
 *
 * ## Read from the game, not from the tracker
 *
 * The target comes off the action itself. Every `action_completed` for
 * `/actions/enhancing/enhance` carries `enhancingMaxLevel` — the "enhance until
 * +N" the player set in the game's own panel — and `primaryItemHash`, whose
 * last segment is the level the item is at *after* that attempt. Those two are
 * the whole feature.
 *
 * Toolasha's enhancement tracker knows the same thing, and asking it would have
 * been the obvious move. It is the wrong one twice over. Its session state is
 * mutated from a handler on the same message this one listens to, so which of
 * the two runs first would decide whether the completing attempt is visible —
 * a race whose losing side is silence at exactly the moment that matters. And
 * the tracker is a feature that can be switched off, which would take this
 * notification off with it for no reason the player could see. The game's own
 * numbers are on the wire either way.
 *
 * ## Re-arming
 *
 * An item/target pair is announced once and then stays quiet, because the
 * server keeps describing the finished action for a while and every one of
 * those messages still reads as "at target". Seeing that same pair *below* its
 * target again — a fresh item, or a target raised and the grind resumed — is
 * what arms it for the next ending.
 *
 * ## A target reached during a disconnect
 *
 * No attempt message arrives for it, and the finished action is gone from the
 * login queue, as it also is when it ran out of materials or was cancelled. What
 * tells them apart is the login message's `offlineItems`: the stacks that changed
 * while the character was offline. An item at the target level with a positive
 * `offlineCount` was made then. Only actions this page saw running below their
 * target when the connection dropped are looked for, so a fresh load says nothing.
 *
 * A target of zero means no target: the game was told to enhance until stopped,
 * and there is no ending to announce.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import connectionState from '../../core/connection-state.js';
import notificationService from './notification-service.js';
import { parseItemHash } from '../../utils/item-hash.js';

/** Master switch; nothing below it is consulted while this is off */
export const MASTER_SETTING = 'notifications_enhancementTarget';

/** The one action this cares about */
export const ENHANCE_ACTION_HRID = '/actions/enhancing/enhance';

/** Prefix for the notification service's event keys */
const EVENT_KEY_PREFIX = 'enhancement-target';

class EnhancementTargetAlerts {
    constructor() {
        /** `itemHrid:target` pairs already announced, until seen below target again */
        this.announced = new Set();
        this.unregisterHandlers = [];
        this.characterSwitchingHandler = null;
        /** Enhancing actions that were short of their target when the connection dropped, by action id */
        this.awaiting = new Map();
        /** Whether the listeners and timers are already up; a second initialize would double them */
        this.isInitialized = false;
    }

    /**
     * Start watching enhancing actions for their target.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(MASTER_SETTING)) {
            return;
        }
        this.isInitialized = true;

        this.registerWebSocketListeners();
        this.registerReconnectListeners();

        this.characterSwitchingHandler = () => {
            this.disable();
        };
        dataManager.on('character_switching', this.characterSwitchingHandler);
    }

    /** Listen for finished enhancing attempts */
    registerWebSocketListeners() {
        const handler = (data, context) => {
            try {
                // After a switch the departing character's socket can still deliver: its attempt is not ours
                if (dataManager.isFromActiveSocket?.(context) === false) return;
                this.check(data?.endCharacterAction);
            } catch (error) {
                console.error('[EnhancementTargetAlerts] Reading an enhancing attempt failed:', error);
            }
        };

        webSocketHook.on('action_completed', handler);
        this.unregisterHandlers.push(() => webSocketHook.off('action_completed', handler));
    }

    /** Note what was still being enhanced when the connection dropped, and look for it at the next login */
    registerReconnectListeners() {
        const dropped = () => this.noteRunning();
        const loggedIn = (data) => {
            try {
                this.checkOffline(data);
            } catch (error) {
                console.error('[EnhancementTargetAlerts] Reading the offline changes failed:', error);
            }
        };

        connectionState.on('disconnected', dropped);
        dataManager.on('character_initialized', loggedIn);
        this.unregisterHandlers.push(
            () => connectionState.off('disconnected', dropped),
            () => dataManager.off('character_initialized', loggedIn)
        );
    }

    /** Remember the queued enhancing actions that have a target still ahead of them */
    noteRunning() {
        try {
            for (const action of dataManager.getCurrentActions?.() || []) {
                if (action?.actionHrid !== ENHANCE_ACTION_HRID) continue;
                const target = Math.floor(Number(action.enhancingMaxLevel) || 0);
                const { itemHrid, level } = parseItemHash(action.primaryItemHash);
                if (!(target > 0) || !itemHrid || level >= target) continue;
                this.awaiting.set(action.id, { itemHrid, target });
                // Below the target again: the pair may be announced once more
                this.announced.delete(`${itemHrid}:${target}`);
            }
        } catch (error) {
            console.error('[EnhancementTargetAlerts] Reading the queue failed:', error);
        }
    }

    /**
     * Announce the targets that were reached while disconnected.
     * @param {Object} data - `init_character_data`
     */
    checkOffline(data) {
        const awaiting = [...this.awaiting];
        this.awaiting.clear();
        if (!config.getSetting(MASTER_SETTING)) return;

        const stillQueued = new Set((data?.characterActions || []).map((action) => action?.id));
        for (const [id, { itemHrid, target }] of awaiting) {
            // Still queued: the next attempt message decides
            if (stillQueued.has(id)) continue;
            const made = (data?.offlineItems || []).find(
                (row) =>
                    row?.itemHrid === itemHrid && Number(row.offlineCount) > 0 && Number(row.enhancementLevel) >= target
            );
            if (made) this.announce(itemHrid, Number(made.enhancementLevel), target);
        }
    }

    /**
     * The name the game gives an item, falling back to the tail of its hrid.
     * @param {string} itemHrid - Item hrid
     * @returns {string} Display name
     */
    itemName(itemHrid) {
        try {
            const name = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.name;
            if (name) return name;
        } catch (error) {
            console.error('[EnhancementTargetAlerts] Reading an item name failed:', error);
        }
        return itemHrid.split('/').pop() || itemHrid;
    }

    /**
     * Decide whether one finished attempt was the last one, and say so.
     * @param {Object} action - `action_completed`'s `endCharacterAction`
     */
    check(action) {
        if (!config.getSetting(MASTER_SETTING)) return;
        if (action?.actionHrid !== ENHANCE_ACTION_HRID) return;

        const target = Math.floor(Number(action.enhancingMaxLevel) || 0);
        // No target is not a target of zero — it is "keep going", which has no
        // ending to announce
        if (!(target > 0)) return;

        const { itemHrid, level } = parseItemHash(action.primaryItemHash);
        if (!itemHrid) return;

        const pair = `${itemHrid}:${target}`;
        if (level < target) {
            // Below the target again: whatever was announced for this pair is
            // over and a new grind is under way
            this.announced.delete(pair);
            return;
        }
        this.announce(itemHrid, level, target);
    }

    /**
     * Say that an item reached its target, once per item/target pair.
     * @param {string} itemHrid - The enhanced item
     * @param {number} level - The level it reached
     * @param {number} target - The level asked for
     */
    announce(itemHrid, level, target) {
        const pair = `${itemHrid}:${target}`;
        if (this.announced.has(pair)) return;

        const name = this.itemName(itemHrid);
        const overshot = level > target ? ` (+${level}, past your +${target})` : ` (+${target})`;
        const result = notificationService.notify(
            `${EVENT_KEY_PREFIX}:${pair}`,
            `${name} has reached your enhancement target${overshot}.`,
            {
                title: 'Enhancement target reached',
                setting: MASTER_SETTING,
                // `announced` is what stops a repeat. The service's ten-minute window on this item/target key
                // would also swallow the next copy of the same item reaching the same target
                cooldownMs: 0,
            }
        );

        // Only a delivered alert counts as told; an undelivered one is left
        // un-announced so the next attempt message can retry it
        if (result?.fired) this.announced.add(pair);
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
        this.announced.clear();
        this.awaiting.clear();
    }
}

const enhancementTargetAlerts = new EnhancementTargetAlerts();

export default enhancementTargetAlerts;
