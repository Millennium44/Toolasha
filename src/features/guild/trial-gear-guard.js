/**
 * Warns when a piece of a signed-up trial loadout can no longer be worn, until that trial opens.
 *
 * Only for players who also run TrialMaxxing: without it nothing is said. (The tooltip line that goes with it
 * is drawn by `tooltip-prices.js`.)
 *
 * An inventory caught half way through a change must not warn, so a missing piece is read twice, some seconds
 * apart, before it is told. What has been told is stored per character and trial week.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import storage from '../../core/storage.js';
import notificationService from '../notifications/notification-service.js';
import guildTrialSignupAlert from '../notifications/guild-trial-signup-alert.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { guildXpTracker } from '../../utils/bundle-bridge.js';
import { isTrialMaxxingInstalled } from '../../utils/trialmaxxing-dom.js';
import { trialSignup } from '../../utils/trial-signup.js';
import { missingPieces } from '../../utils/trial-gear.js';

export const GEAR_GUARD_SETTING = 'notifications_trialGearGuard';

/** What has been told, per character. `toolasha_local_` keeps it on this device */
export const GEAR_TOLD_KEY = 'toolasha_local_trialGearTold';

/** How long after a change to look, and how long a missing piece must stay missing */
export const SETTLE_MS = 5000;

const CHECK_MS = 60_000;
const HOUR_MS = 60 * 60_000;

/**
 * @param {string} itemHrid
 * @returns {string} The item's name
 */
function itemName(itemHrid) {
    return dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop().replaceAll('_', ' ');
}

/** @returns {string} "Name +N", or the name alone at +0 */
function named(itemHrid, level) {
    return level ? `${itemName(itemHrid)} +${level}` : itemName(itemHrid);
}

/**
 * @param {string} loadoutName
 * @param {Array<Object>} missing - From `missingPieces`
 * @returns {string} What to tell
 */
export function gearMessage(loadoutName, missing) {
    const gone = missing.filter((piece) => piece.heldLevel === null);
    const parts = [];
    if (gone.length) {
        const list = gone.map((piece) => named(piece.itemHrid, piece.level)).join(', ');
        parts.push(`You no longer have ${list}, used in your ${loadoutName} trial loadout.`);
    }
    for (const piece of missing.filter((entry) => entry.heldLevel !== null)) {
        parts.push(
            `Your ${loadoutName} trial loadout needs ${itemName(piece.itemHrid)} +${piece.level}, ` +
                `but you now have it only at +${piece.heldLevel}.`
        );
    }
    return parts.join(' ');
}

class TrialGearGuard {
    constructor() {
        this.initialized = false;
        this.timers = createTimerRegistry();
        this.settleId = null;
        this.unsubscribe = [];
        this.tracker = null;
        this.checking = false;
        /** Missing set → when it was first seen, for the second look */
        this.seen = new Map();
    }

    initialize() {
        if (this.initialized) return;
        this.initialized = true;

        const changed = () => this._soon();
        for (const event of ['items_updated', 'character_initialized']) {
            dataManager.on(event, changed);
            this.unsubscribe.push(() => dataManager.off(event, changed));
        }
        webSocketHook.on('loadouts_updated', changed);
        this.unsubscribe.push(() => webSocketHook.off('loadouts_updated', changed));

        this.timers.registerInterval(setInterval(() => void this.check(), CHECK_MS));
        this._soon();
    }

    disable() {
        this.initialized = false;
        for (const off of this.unsubscribe.splice(0)) off();
        this.timers.clearAll();
        this.settleId = null;
        this.tracker = null;
        this.seen.clear();
    }

    /** Look once the change has settled. A look already waiting stays: actions report items every few seconds */
    _soon() {
        if (!this.initialized || this.settleId) return;
        this.settleId = this.timers.scheduleTimeout(() => {
            this.settleId = null;
            void this.check();
        }, SETTLE_MS);
    }

    /**
     * Every signed-up loadout with a piece missing, whose trial has not opened.
     * @param {number} now - Clock
     * @returns {{id: string, week: string, found: Array<{signature: string, message: string}>}|null} Null when
     *   it cannot be told
     */
    _read(now) {
        if (!isTrialMaxxingInstalled()) return null;
        if (config.isSettingsReloading?.() || !config.getSetting(GEAR_GUARD_SETTING, false)) return null;

        const id = dataManager.getCurrentCharacterId?.();
        const tracker = guildXpTracker();
        if (tracker && tracker !== this.tracker && tracker.onMetaChanged) {
            this.tracker = tracker;
            this.unsubscribe.push(tracker.onMetaChanged(() => this._soon()));
        }
        if (!id || !tracker?.getOwnGuildName?.()) return null;

        const week = tracker.getCurrentWeekStartAt?.() ?? null;
        const signup = trialSignup(tracker.getMemberMeta?.(String(id)), week);
        const start = signup ? guildTrialSignupAlert.startAt(week) : null;
        // An inventory not yet loaded owns nothing, which would read as everything missing
        const items = dataManager.characterItems;
        const loadouts = dataManager.characterData?.characterLoadoutMap;
        if (start === null || !items?.length || !loadouts) return null;

        const open = new Set();
        if (signup.skillingLoadoutId && now < start) open.add(signup.skillingLoadoutId);
        if (signup.combatLoadoutId && now < start + HOUR_MS) open.add(signup.combatLoadoutId);

        const found = [];
        for (const loadoutId of open) {
            const loadout = loadouts[loadoutId];
            // Deleted, or another character's map still held
            if (!loadout || (loadout.characterID && String(loadout.characterID) !== String(id))) continue;
            const missing = missingPieces(loadout, items);
            if (!missing.length) continue;
            const pieces = missing.map((piece) => `${piece.itemHrid}+${piece.level}`).sort();
            found.push({
                signature: `${loadoutId}|${pieces.join('|')}`,
                message: gearMessage(loadout.name || 'unnamed', missing),
            });
        }
        return { id: String(id), week, found };
    }

    /**
     * Tell what has stayed missing and has not been told this week.
     * @param {number} [now] - Clock
     * @returns {Promise<void>}
     */
    async check(now = Date.now()) {
        if (this.checking) return;
        this.checking = true;
        try {
            const state = this._read(now);
            const present = new Set((state?.found || []).map((entry) => `${state.id}|${entry.signature}`));
            for (const key of [...this.seen.keys()]) if (!present.has(key)) this.seen.delete(key);
            if (!state) return;

            for (const entry of state.found) {
                const seenKey = `${state.id}|${entry.signature}`;
                if (!this.seen.has(seenKey)) this.seen.set(seenKey, now);
                if (now - this.seen.get(seenKey) < SETTLE_MS) this._soon();
                else await this._tell(state, entry, now);
            }
        } catch (error) {
            console.error('[TrialGearGuard] Check failed:', error);
        } finally {
            this.checking = false;
        }
    }

    /** Claim the set in storage, look again, and send it; a notice that reached nobody is given back */
    async _tell({ id, week }, { signature }, now) {
        const key = `${GEAR_TOLD_KEY}_${id}`;
        let before = [];
        let claimed = false;
        const stored = await storage.update(key, (current) => {
            before = current?.week === week ? current.sets || [] : [];
            claimed = !before.includes(signature);
            return claimed ? { week, sets: [...before, signature] } : undefined;
        });
        if (!stored || !claimed) return;

        const still = this._read(now);
        const entry = still?.id === id && still.found.find((candidate) => candidate.signature === signature);
        const fired =
            entry &&
            notificationService.notify(`trial-gear:${id}:${week}:${signature}`, entry.message, {
                title: 'Trial gear missing',
                setting: GEAR_GUARD_SETTING,
            })?.fired;
        // Take back only what this call claimed: another tab may have written since
        if (!fired) {
            await storage.update(key, (current) =>
                current?.week === week
                    ? { week, sets: (current.sets || []).filter((held) => held !== signature) }
                    : undefined
            );
        }
    }
}

const trialGearGuard = new TrialGearGuard();

export default trialGearGuard;
export { trialGearGuard };
