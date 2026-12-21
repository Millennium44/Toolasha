/**
 * Queue Alerts
 *
 * Tells you when one of your *other* characters has stopped.
 *
 * ## What this can and cannot know
 *
 * There is no live feed for a character you are not logged into. What exists is
 * a snapshot, taken by `queue-snapshot.js` at the moment you switch away, which
 * records how many seconds of work were queued. Everything here is a projection
 * from that: the snapshot said four hours, four hours have passed, the character
 * has presumably stopped.
 *
 * That makes the alert honest but not omniscient, and the setting's help text
 * says so rather than implying a live check. Concretely it cannot see: actions
 * queued from another browser, a character that ran out early because an action
 * was slower than estimated, or one that never started. What it *is* reliably
 * right about is the useful case — you queued eight hours on an alt, switched
 * away, and eight hours later nobody told you.
 *
 * ## Why a poll rather than an event
 *
 * The event this wants does not exist. Nothing happens when a queue quietly
 * finishes on a character nobody is watching; the only thing that changes is the
 * wall clock. So the clock is what gets watched, slowly — a minute's resolution
 * on something that was already measured in hours costs nothing.
 */

import config from '../../core/config.js';
import notificationService from '../notifications/notification-service.js';
import { newlyIdleCharacters } from '../notifications/notification-predicates.js';
import queueSnapshot from './queue-snapshot.js';
import { offlineCapTrusted } from './queue-cap-trust.js';
import { claimAlertWithToken, releaseAlert } from '../../utils/alert-claims.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';

/** How often to compare the snapshots against the clock */
const CHECK_INTERVAL_MS = 60 * 1000;

/**
 * A hidden tab waits this long before trying to claim an alert, so a tab the
 * player can see claims (and announces) first. With no visible tab, a hidden one
 * still claims after the wait.
 */
export const HIDDEN_CLAIM_DELAY_MS = 4 * 1000;

/**
 * This device's last look at a character's queue, which dates when it went offline for the offline cap
 * @param {string} characterId
 * @returns {number} Epoch ms, 0 when never
 */
function seenAtOf(characterId) {
    return queueSnapshot.getSeenAt?.(characterId) || 0;
}

/** @returns {boolean} True when this tab's document is in the background */
function isTabHidden() {
    return typeof document !== 'undefined' && document.hidden === true;
}

class QueueAlerts {
    constructor() {
        /** characterId → the idle spell (`idleSince`, when the queue ran out) already announced for it */
        this.announced = new Map();
        /** characterId → the idle spell a pass is currently claiming (not yet announced) */
        this.claiming = new Map();
        this.timers = createTimerRegistry();
        this.running = false;
    }

    /** Start polling, if the setting is on */
    initialize() {
        if (this.running) return;
        if (!config.getSetting('notifications_otherCharacterIdle')) return;

        this.running = true;
        this.timers.registerInterval(
            setInterval(async () => {
                await queueSnapshot.refresh();
                this.check();
            }, CHECK_INTERVAL_MS)
        );

        // Once immediately: an alt that ran out while the page was closed is
        // exactly the thing worth being told about on the way back in
        this.check();
    }

    /**
     * Compare every other character's snapshot against the clock.
     *
     * Each stopped character is announced by one tab only: the tab that wins the
     * device-only claim for that character's idle spell (when its queue ran out).
     * A reload finds the claim and stays quiet; a new spell ends at a new time.
     * @returns {Promise<Array<Object>>} The characters this tab announced this pass
     */
    async check() {
        if (!config.getSetting('notifications_otherCharacterIdle')) return [];

        try {
            const idle = newlyIdleCharacters(
                queueSnapshot.getOtherCharacterSnapshots(),
                Date.now(),
                this.announced,
                seenAtOf,
                offlineCapTrusted()
            );
            const mine = idle.filter((c) => this.claiming.get(c.characterId) !== c.idleSince);
            // Held while the claim is pending so an overlapping pass cannot claim the same spell twice.
            // `announced` is set only once the claim resolves, so a pass that dies keeps the alert due.
            for (const character of mine) this.claiming.set(character.characterId, character.idleSince);

            const results = await Promise.all(mine.map((character) => this._claimAndAnnounce(character)));
            return results.filter(Boolean);
        } catch (error) {
            console.error('[QueueAlerts] Failed to check snapshots:', error);
            return [];
        }
    }

    /**
     * Claim one idle spell and announce it if this tab won.
     * @param {{characterId: string, characterName: string, idleSince: number}} character
     * @returns {Promise<Object|null>} The character when announced, else null
     */
    async _claimAndAnnounce(character) {
        const { characterId, idleSince } = character;
        try {
            if (isTabHidden()) {
                await new Promise((resolve) => setTimeout(resolve, HIDDEN_CLAIM_DELAY_MS));
                // Still due after the wait? A visible tab may have announced it, or the setting or snapshot moved on
                if (!this._stillDue(characterId, idleSince)) return null;
            }

            const { won, key, token } = await claimAlertWithToken('character-idle', characterId, idleSince);
            if (!won) {
                // Another tab holds the claim. Not marked announced: if that tab's notify reaches no channel it
                // releases the claim, and a later pass here must still be able to win it. A claim its owner
                // fired stays in the record, so this retry keeps losing and cannot announce twice.
                return null;
            }
            // Delivery can have been cancelled while the claim was in flight (setting off, character
            // switched). Give the claim back and leave `announced` unset so the alert stays recoverable.
            if (!this._stillDue(characterId, idleSince)) {
                await releaseAlert(key, token);
                return null;
            }

            // A queue the offline hour cap cut short still has work in it: the character stopped, it did not finish
            const message = character.offlineCap
                ? `${character.characterName} has probably reached its offline progress limit.`
                : `${character.characterName} has probably run out of queued actions.`;
            const result = notificationService.notify(`character-idle:${characterId}`, message, {
                setting: 'notifications_otherCharacterIdle',
            });
            if (result?.fired !== true) {
                // Reached no channel (no toast host yet, permission refused, or inside the notify cooldown): give the claim back and leave the
                // spell unannounced, so the next pass retries it rather than losing it for good
                await releaseAlert(key, token);
                return null;
            }
            this.announced.set(characterId, idleSince);
            return character;
        } catch (error) {
            console.error('[QueueAlerts] Failed to claim alert:', error);
            return null;
        } finally {
            if (this.claiming.get(characterId) === idleSince) this.claiming.delete(characterId);
        }
    }

    /** Is this spell still unannounced, with the setting on and the same idle spell still due? */
    _stillDue(characterId, idleSince) {
        if (!config.getSetting('notifications_otherCharacterIdle')) return false;
        const due = newlyIdleCharacters(
            queueSnapshot.getOtherCharacterSnapshots(),
            Date.now(),
            this.announced,
            seenAtOf,
            offlineCapTrusted()
        );
        return due.some((c) => c.characterId === characterId && c.idleSince === idleSince);
    }

    /**
     * Stop polling. `announced` is deliberately kept: features are disabled and
     * re-initialized on every character switch, and initialize() checks at once,
     * so clearing it would re-announce every already-announced idle alt on each
     * switch once the notification cooldown had lapsed.
     */
    disable() {
        this.timers.clearAll();
        this.running = false;
    }
}

const queueAlerts = new QueueAlerts();
export default queueAlerts;
