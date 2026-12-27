/**
 * "You have not signed up" for this week's guild trials, some hours before the skilling trial starts.
 *
 * Only for players who also run TrialMaxxing: without it nothing is said.
 *
 * Checked once a minute rather than armed as one long timer, which covers a sleeping tab, a changed setting, a
 * week rolling over with the page open and TrialMaxxing starting after us with one path. Each check reads
 * everything again. What has been told is stored per character and cycle, so a reload does not say it again.
 *
 * The start is the cycle's start plus the guild's schedule hour offset; a countdown the guild panel states
 * that disagrees with it wins.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import notificationService from './notification-service.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { guildXpTracker } from '../../utils/bundle-bridge.js';
import { isTestServer } from '../../utils/game-server.js';
import { isTrialMaxxingInstalled } from '../../utils/trialmaxxing-dom.js';
import { trialSignup } from '../../utils/trial-signup.js';
import { skillingStartAt } from '../guild/guild-trial-schedule.js';

export const SIGNUP_SETTING = 'notifications_trialSignup';
export const SIGNUP_HOURS_SETTING = 'notifications_trialSignupHours';
const PARENT_SETTING = 'guildTrialsInfo';

export const DEFAULT_SIGNUP_HOURS = 12;
export const MAX_SIGNUP_HOURS = 96;

/** What has been told, per character. `toolasha_local_` keeps it on this device */
export const SIGNUP_TOLD_KEY = 'toolasha_local_trialSignupTold';

const CHECK_MS = 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A panel countdown this close to the computed start agrees with it */
const PANEL_TOLERANCE_MS = 5 * MINUTE_MS;

/**
 * @param {number} ms - Time left
 * @returns {string} "11h 40m", "12h" or "40m"
 */
export function timeLeft(ms) {
    const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (!hours) return `${rest}m`;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** @returns {number} How many hours before the start to speak */
function alertHours() {
    const value = Number(config.getSettingValue?.(SIGNUP_HOURS_SETTING, DEFAULT_SIGNUP_HOURS));
    if (!Number.isFinite(value)) return DEFAULT_SIGNUP_HOURS;
    return Math.min(MAX_SIGNUP_HOURS, Math.max(1, value));
}

/**
 * @param {string[]} missing - 'combat' and/or 'skilling'
 * @returns {string} How the message names them
 */
function missingText(missing) {
    return missing.length > 1 ? 'either trial' : `a ${missing[0]} trial`;
}

class GuildTrialSignupAlert {
    constructor() {
        this.started = false;
        this.timers = createTimerRegistry();
        this.intervalId = null;
        this.unsubscribe = [];
        this.tracker = null;
        this.checking = false;
        /** What this tab knows was told (character, week, kind), so storage is not asked again */
        this.told = new Set();
        /** The start the guild panel last counted down to: `{week, startsInMs, at, kind}` */
        this.panel = null;
    }

    /** Begin watching. Safe to call again. */
    start() {
        if (this.started) return;
        this.started = true;
        for (const key of [SIGNUP_SETTING, SIGNUP_HOURS_SETTING, PARENT_SETTING]) {
            const off = config.onSettingChange?.(key, () => this._follow());
            if (off) this.unsubscribe.push(off);
        }
        if (typeof document !== 'undefined' && document.addEventListener) {
            const onVisible = () => void this.check();
            document.addEventListener('visibilitychange', onVisible);
            this.unsubscribe.push(() => document.removeEventListener('visibilitychange', onVisible));
        }
        this._follow();
    }

    /** Stop watching: no timer, no listener. */
    stop() {
        this.started = false;
        this._stopTimer();
        for (const off of this.unsubscribe.splice(0)) off();
        this.tracker = null;
        this.panel = null;
        this.told.clear();
    }

    /** Another character or guild: the panel's countdown was the last one's */
    reset() {
        this.panel = null;
        this.told.clear();
    }

    /**
     * The guild panel's countdown to the next trial.
     * @param {Object} status - `{startsInMs, kind, at}`
     */
    notePanel({ startsInMs = null, kind = null, at = Date.now() } = {}) {
        const week = this._tracker()?.getCurrentWeekStartAt?.() ?? null;
        if (!week || !Number.isFinite(startsInMs) || startsInMs <= 0) return;
        this.panel = { week, startsInMs, kind, at };
        void this.check(at);
    }

    /**
     * When the skilling trial of a cycle starts, the panel's countdown preferred where it disagrees.
     * @param {string} week - The guild's `currentWeekStartAt`
     * @returns {number|null} Epoch ms, or null when neither source says
     */
    startAt(week) {
        const computed = skillingStartAt(week);
        const panel = this.panel;
        if (!panel || panel.week !== week) return computed;

        let stated = panel.at + panel.startsInMs;
        // Combat starts an hour after skilling. A header naming no kind is read as combat's when it fits that
        const combat =
            panel.kind === 'combat' ||
            (!panel.kind && computed !== null && Math.abs(stated - computed - HOUR_MS) <= PANEL_TOLERANCE_MS);
        if (combat) stated -= HOUR_MS;
        // A countdown past this cycle (a day on the test server, a week live) is to the next one's trials
        const cycleStart = Date.parse(week);
        const cycleMs = isTestServer() ? DAY_MS : 7 * DAY_MS;
        if (!(stated >= cycleStart && stated < cycleStart + cycleMs)) return computed;
        if (computed === null) return stated;

        const apart = Math.abs(stated - computed);
        if (apart <= PANEL_TOLERANCE_MS) return computed;
        // A countdown of a day or more is stated in days and hours, so under an hour apart is its rounding
        if (panel.startsInMs >= 24 * HOUR_MS && apart < HOUR_MS) return computed;
        return stated;
    }

    /** Start or stop the minute check with the setting */
    _follow() {
        if (!this.started) return;
        if (!config.getSetting(SIGNUP_SETTING, false) || !config.getSetting(PARENT_SETTING, true)) {
            this._stopTimer();
            return;
        }
        if (!this.intervalId) {
            this.intervalId = setInterval(() => void this.check(), CHECK_MS);
            this.timers.registerInterval(this.intervalId);
        }
        void this.check();
    }

    _stopTimer() {
        this.timers.clearAll();
        this.intervalId = null;
    }

    /** The tracker, subscribed to the first time it is there */
    _tracker() {
        const tracker = guildXpTracker();
        if (this.started && tracker && tracker !== this.tracker && tracker.onMetaChanged) {
            this.tracker = tracker;
            this.unsubscribe.push(tracker.onMetaChanged(() => void this.check()));
        }
        return tracker;
    }

    /**
     * What there is to say now, read from scratch.
     * @param {number} now - Clock
     * @returns {{id: string, week: string, missing: string[], start: number}|null} Null when nothing
     */
    _due(now) {
        if (!isTrialMaxxingInstalled()) return null;
        if (config.isSettingsReloading?.()) return null;
        if (!config.getSetting(SIGNUP_SETTING, false) || !config.getSetting(PARENT_SETTING, true)) return null;

        const id = dataManager.getCurrentCharacterId?.();
        const tracker = this._tracker();
        if (!id || !tracker?.getOwnGuildName?.()) return null;
        const week = tracker.getCurrentWeekStartAt?.() ?? null;
        const meta = tracker.getMemberMeta?.(String(id));
        const signup = trialSignup(meta, week);
        if (!signup) return null;

        // Live, only members who joined before the cycle started may take part (`joinTime < weekStart`)
        if (!isTestServer() && Date.parse(meta.joinTime ?? '') >= Date.parse(week)) return null;

        const missing = ['combat', 'skilling'].filter((kind) => !signup[kind]);
        if (!missing.length) return null;

        const start = this.startAt(week);
        if (start === null || now >= start || now < start - alertHours() * HOUR_MS) return null;
        return { id: String(id), week, missing, start };
    }

    /**
     * Say it if it is due and not yet said. What is told is claimed in storage before it is sent, and given
     * back if it reached no channel.
     * @param {number} [now] - Clock
     * @returns {Promise<void>}
     */
    async check(now = Date.now()) {
        if (this.checking) return;
        this.checking = true;
        try {
            const due = this._due(now);
            if (!due) return;
            const toldKey = (kind) => `${due.id}|${due.week}|${kind}`;
            if (due.missing.every((kind) => this.told.has(toldKey(kind)))) return;

            const key = `${SIGNUP_TOLD_KEY}_${due.id}`;
            let before = [];
            let claimed = null;
            const stored = await storage.update(key, (current) => {
                before = current?.week === due.week ? current.kinds || [] : [];
                const untold = due.missing.filter((kind) => !before.includes(kind));
                claimed = untold.length ? [...before, ...untold] : null;
                return claimed ? { week: due.week, kinds: claimed } : undefined;
            });
            if (!stored) return;
            if (!claimed) {
                for (const kind of due.missing) this.told.add(toldKey(kind));
                return;
            }

            // Signed up, switched off or switched away during the write
            const still = this._due(now);
            let fired = false;
            if (still && still.id === due.id && still.week === due.week) {
                const message =
                    `Guild trials start in ${timeLeft(still.start - now)}. ` +
                    `You have not signed up for ${missingText(still.missing)}.`;
                fired = notificationService.notify(
                    `guild-trial-signup:${due.id}:${due.week}:${still.missing.join('+')}`,
                    message,
                    { title: 'Not signed up for guild trials', setting: SIGNUP_SETTING }
                )?.fired;
            }
            if (fired) for (const kind of claimed) this.told.add(toldKey(kind));
            // Take back only what this call claimed: another tab may have written since
            if (!fired) {
                await storage.update(key, (current) => {
                    if (current?.week !== due.week) return undefined;
                    const kinds = (current.kinds || []).filter(
                        (kind) => before.includes(kind) || !claimed.includes(kind)
                    );
                    return { week: due.week, kinds };
                });
            }
        } catch (error) {
            console.error('[GuildTrialSignupAlert] Check failed:', error);
        } finally {
            this.checking = false;
        }
    }
}

const guildTrialSignupAlert = new GuildTrialSignupAlert();

export default guildTrialSignupAlert;
export { guildTrialSignupAlert };
