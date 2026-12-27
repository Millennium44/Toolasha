/**
 * XP/hr Tracker
 * Shows live XP/hr rates on skill bars and time-to-level-up in skill tooltips
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { formatKMB } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { getSkillHridFromIconHref, getIconHref } from '../../utils/game-lookups.js';
import { createPersistedRecord, mergeById } from '../../utils/persisted-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { foldXPSeriesForPull } from '../../utils/xp-series-sync.js';
import { monthToDateFor } from './skill-checkpoints.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { runningCombatAction } from '../../utils/combat-actions.js';
import { serverNow } from '../../core/server-clock.js';

const STORE_NAME = 'xpHistory';
const WINDOW_10M = 10 * 60 * 1000;
const WINDOW_1H = 60 * 60 * 1000;
/** A gap between two completions is a break, not a slow action, past this many times the gaps beside it and this long */
const BREAK_GAPS = 3;
const BREAK_MIN_MS = 60 * 1000;
const WINDOW_1W = 7 * 24 * 60 * 60 * 1000;
/**
 * How often the sidebar rates are redrawn with no game event behind it. A rate is only recomputed when an
 * action completes, so without this the last figure of a finished action stays on screen for good.
 */
const NAV_REFRESH_MS = 15 * 1000;

/**
 * Skill definitions matching game skill HRIDs
 */
const SKILLS = [
    { id: 'total_level', hrid: '/skills/total_level', name: 'Total Level' },
    { id: 'milking', hrid: '/skills/milking', name: 'Milking' },
    { id: 'foraging', hrid: '/skills/foraging', name: 'Foraging' },
    { id: 'woodcutting', hrid: '/skills/woodcutting', name: 'Woodcutting' },
    { id: 'cheesesmithing', hrid: '/skills/cheesesmithing', name: 'Cheesesmithing' },
    { id: 'crafting', hrid: '/skills/crafting', name: 'Crafting' },
    { id: 'tailoring', hrid: '/skills/tailoring', name: 'Tailoring' },
    { id: 'cooking', hrid: '/skills/cooking', name: 'Cooking' },
    { id: 'brewing', hrid: '/skills/brewing', name: 'Brewing' },
    { id: 'alchemy', hrid: '/skills/alchemy', name: 'Alchemy' },
    { id: 'enhancing', hrid: '/skills/enhancing', name: 'Enhancing' },
    { id: 'stamina', hrid: '/skills/stamina', name: 'Stamina' },
    { id: 'intelligence', hrid: '/skills/intelligence', name: 'Intelligence' },
    { id: 'attack', hrid: '/skills/attack', name: 'Attack' },
    { id: 'melee', hrid: '/skills/melee', name: 'Melee' },
    { id: 'defense', hrid: '/skills/defense', name: 'Defense' },
    { id: 'ranged', hrid: '/skills/ranged', name: 'Ranged' },
    { id: 'magic', hrid: '/skills/magic', name: 'Magic' },
];

const SKILL_NAME_TO_ID = {};
SKILLS.forEach((s) => (SKILL_NAME_TO_ID[s.name.toLowerCase()] = s.id));

// Also map hrid → skill for reverse lookups
const SKILL_HRID_TO_ID = {};
SKILLS.forEach((s) => (SKILL_HRID_TO_ID[s.hrid] = s.id));

/**
 * The tracked skill id behind a nav bar entry (or anything inside one). The entry's icon sprite
 * names the skill whatever the game language; the English label is only the fallback.
 * @param {Element|null|undefined} navEl
 * @returns {string|null}
 */
/**
 * The nav entry a skill tooltip was opened from. A tooltip rendered inside its entry is found by
 * ancestry; a portaled one by the trigger that names it in `aria-describedby`, else by the entry the
 * pointer is over (the tooltip opens on hover).
 * @param {HTMLElement} tooltipEl - The tooltip
 * @returns {HTMLElement|null}
 */
function tooltipNavEntry(tooltipEl) {
    const NAV = '[class*="NavigationBar_nav"]';
    const inside = tooltipEl.closest(NAV);
    if (inside) return inside;

    const tooltipId = tooltipEl.closest('[role="tooltip"]')?.id || tooltipEl.id;
    if (tooltipId) {
        const trigger = document.querySelector(`[aria-describedby~="${CSS.escape(tooltipId)}"]`);
        const fromTrigger = trigger?.closest(NAV);
        if (fromTrigger) return fromTrigger;
    }

    const hovered = document.querySelectorAll(`${NAV}:hover`);
    return hovered.length ? hovered[hovered.length - 1] : null;
}

function skillIdForNavEntry(navEl) {
    const hrid = getSkillHridFromIconHref(getIconHref(navEl, 'skills_sprite'));
    if (hrid && SKILL_HRID_TO_ID[hrid]) return SKILL_HRID_TO_ID[hrid];
    const label = navEl?.querySelector('[class*="NavigationBar_label"]')?.textContent.trim().toLowerCase();
    return (label && SKILL_NAME_TO_ID[label]) || null;
}

const SKILL_ID_TO_HRID = {};
SKILLS.forEach((s) => (SKILL_ID_TO_HRID[s.id] = s.hrid));

const COMBAT_SKILL_IDS = new Set(['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic']);

/**
 * Append an XP data point to a skill's history array, compacting as needed.
 * Ported from XP-Per-Hr.txt pushXP() with identical compaction rules.
 * @param {Array} arr - Existing history array (mutated in place)
 * @param {{t: number, xp: number}} d - New data point
 */
function pushXP(arr, d) {
    if (arr.length === 0 || d.xp >= arr[arr.length - 1].xp) {
        arr.push(d);
    } else {
        // XP should never decrease within the same character session
        return;
    }

    if (arr.length <= 2) return;

    // Rule 1: within the last 10 minutes, keep only first + last
    let recentLength = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (d.t - arr[i].t <= WINDOW_10M) {
            recentLength++;
        } else {
            break;
        }
    }
    if (recentLength > 2) {
        arr.splice(arr.length - recentLength + 1, recentLength - 2);
    }

    // Rule 2: collapse consecutive same-XP entries that are within 1 hour apart
    let sameLength = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].xp === d.xp && d.t - arr[i].t <= WINDOW_1H) {
            sameLength++;
        } else {
            break;
        }
    }
    if (sameLength > 1) {
        arr.splice(arr.length - sameLength, sameLength - 1);
    }

    // Rule 3: drop entries older than 1 week
    let oldLength = 0;
    for (let i = 0; i < arr.length; i++) {
        if (d.t - arr[i].t > WINDOW_1W) {
            oldLength++;
        } else {
            break;
        }
    }
    if (oldLength > 0) {
        arr.splice(0, oldLength);
    }
}

/** Union of one skill's stored and held samples by timestamp, the held copy winning, in time order */
const unionSamples = mergeById(
    (sample) => sample?.t,
    (a, b) => a.t - b.t
);

/**
 * Whether folding a stored series under the held one gives back the held one, sample for sample.
 *
 * With the same timestamps on both sides the union is the held series. Replaying that through {@link pushXP}
 * drops nothing when each sample passes every rule on arrival; the checks below are those rules read
 * from the sample being added. Anything else (a gap, a repeat, an odd value) answers false and is replayed.
 * @param {*} stored - One skill's samples as read back
 * @param {*} memory - The same skill's samples as held
 * @returns {boolean}
 */
function foldsToItself(stored, memory) {
    if (!Array.isArray(stored) || !Array.isArray(memory) || stored.length !== memory.length) return false;
    for (let i = 0; i < memory.length; i++) {
        const sample = memory[i];
        if (typeof sample?.t !== 'number' || stored[i]?.t !== sample.t) return false;
        if (i === 0) continue;
        const previous = memory[i - 1];
        if (!(sample.t > previous.t && sample.xp >= previous.xp)) return false;
        // pushXP thins nothing until a series holds more than two samples
        if (i === 1) continue;
        if (sample.t - memory[i - 2].t <= WINDOW_10M) return false;
        if (sample.xp === previous.xp && sample.t - previous.t <= WINDOW_1H) return false;
        if (sample.t - memory[0].t > WINDOW_1W) return false;
    }
    return true;
}

/**
 * Fold a stored skill map under the in-memory one, series by series.
 *
 * The union of samples per skill, by timestamp, then replayed through
 * {@link pushXP} so the thinning rules (and the "XP never falls" guard) hold
 * over the merged series exactly as they would over one recorded in a single
 * tab. An action moves one skill, so every other skill's series is recognized
 * as already folded ({@link foldsToItself}) and copied.
 * @param {Object} stored - skillId → samples, as read back
 * @param {Object} memory - skillId → samples, as held
 * @returns {Object} The merged map
 */
function mergeXPHistory(stored, memory) {
    const out = {};
    for (const skillId of new Set([...Object.keys(stored || {}), ...Object.keys(memory || {})])) {
        if (foldsToItself(stored?.[skillId], memory?.[skillId])) {
            out[skillId] = [...memory[skillId]];
            continue;
        }
        const replayed = [];
        for (const sample of unionSamples(stored?.[skillId], memory?.[skillId])) pushXP(replayed, sample);
        out[skillId] = replayed;
    }
    return out;
}

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE_NAME,
    base: 'xpHistory',
    merge: mergeXPHistory,
    // A pull takes only what can be news: the replayed union handed back every
    // sample this device had thinned since it uploaded them (see the module)
    pull: (local, incoming) => foldXPSeriesForPull(local, incoming, { windowMs: WINDOW_1W, recentMs: WINDOW_10M }),
    label: 'Skill XP history',
    // The only writer is `this.history`, an atomic persisted record that folds stored under memory (inside the write transaction)
    liveSafe: true,
});

/**
 * Filter history to only entries within the given interval from now.
 *
 * Exported for its test: it is the one piece of the rate calculation that used to
 * depend on the series being in time order, which a cross-device merge does not
 * guarantee at the point this runs.
 * @param {Array} arr
 * @param {number} interval - ms
 * @returns {Array}
 */
export function inLastInterval(arr, interval) {
    // The samples carry the server's stamps: a device clock that is wrong must not age them all out
    const now = serverNow();
    // A filter, not a walk back until something is too old: the series is normally in time
    // order, but a cross-device sync merge folds another tab's samples in, and a stop at the
    // first old entry would have to trust that ordering completely. A filter is right either way.
    return (arr || []).filter((sample) => sample && now - sample.t <= interval);
}

/**
 * Calculate XP/hr between two data points.
 * @param {{t: number, xp: number}} prev
 * @param {{t: number, xp: number}} cur
 * @returns {number} XP per hour
 */
function calcXPH(prev, cur) {
    const xpDelta = cur.xp - prev.xp;
    const tDeltaMs = cur.t - prev.t;
    if (tDeltaMs <= 0) return 0;
    return (xpDelta / tDeltaMs) * 3600000;
}

/**
 * XP/hr over the time a skill was being trained: a stretch with no completion for far longer than the ones beside
 * it (the queue was empty, or another skill ran) is left out, its time and its XP both. Judged against its
 * neighbors, not the whole window, so a switch to a slower action of the same skill is not a row of breaks.
 * @param {Array<{t: number, xp: number}>} samples - Completions, oldest first
 * @returns {number} 0 with nothing to measure
 */
function trainingXPH(samples) {
    const steps = samples.slice(1).map((cur, i) => ({ ms: cur.t - samples[i].t, xp: cur.xp - samples[i].xp }));
    const isBreak = ({ ms }, i) => {
        const beside = Math.max(steps[i - 1]?.ms ?? 0, steps[i + 1]?.ms ?? 0);
        return steps.length > 1 && ms > Math.max(BREAK_MIN_MS, BREAK_GAPS * beside);
    };
    const worked = steps.filter((step, i) => !isBreak(step, i));
    const ms = worked.reduce((sum, step) => sum + step.ms, 0);
    return ms > 0 ? (worked.reduce((sum, step) => sum + step.xp, 0) / ms) * 3600000 : 0;
}

/**
 * Format a time-to-level duration in ms to a human-readable string.
 * @param {number} ms
 * @returns {string}
 */
function formatTimeLeft(ms) {
    const m1 = 60 * 1000;
    const h1 = 60 * 60 * 1000;
    const d1 = 24 * 60 * 60 * 1000;
    const w1 = 7 * 24 * 60 * 60 * 1000;

    // Under six hours the minutes are shown, and they round up: carry the rounding into the hours
    // first, or 1h59.5m reads "1 hour 60 minutes"
    const shownMinutes = ms < 6 * h1;
    const base = shownMinutes ? Math.ceil(ms / m1) * m1 : ms;

    const w = Math.floor(base / w1);
    const d = Math.floor((base % w1) / d1);
    const h = Math.floor((base % d1) / h1);
    const m = Math.ceil((base % h1) / m1);

    const s = (n) => (n === 1 ? '' : 's');
    const parts = [];

    if (w >= 1) parts.push(`${w} week${s(w)}`);
    if (d >= 1) parts.push(`${d} day${s(d)}`);
    if (ms < w1 && h >= 1) parts.push(`${h} hour${s(h)}`);
    if (ms < 6 * h1 && m >= 1) parts.push(`${m} minute${s(m)}`);

    return parts.join(' ') || '< 1 minute';
}

/**
 * How often the history is written while XP comes in. A week of it is several hundred KB, rewritten whole each
 * time; a browser that dies without closing the page loses at most this much of the newest samples.
 */
const SAVE_EVERY_MS = 30_000;

class XPTracker {
    constructor() {
        this.initialized = false;
        this.characterId = null;
        // skillId → [{t, xp}], kept in IndexedDB through a record that a
        // failed read cannot blank and a second tab cannot overwrite
        this.history = createPersistedRecord({
            base: 'xpHistory',
            store: STORE_NAME,
            empty: () => ({}),
            merge: mergeXPHistory,
            // One save per action_completed would be a probe and a merge each time; atomic folds
            // and writes in a single transaction after a coalescing delay, and lands the
            // waiting save on page close, hide and character switch
            atomic: true,
            deferMs: SAVE_EVERY_MS,
            label: 'XPTracker',
        });
        this.combatSession = {}; // skillId → { startExp, startTime, lastExp }
        // skillId → every sample of the last ten minutes, in memory only. The stored series keeps the first and
        // last of them, so each time the first aged out the rate was left resting on a single completion
        this.recentXP = {};
        // Id of the combat queue action combatSession is currently accruing for; see
        // _resetCombatSession's caller in actionsUpdatedHandler.
        this.combatActionId = null;
        this.timerRegistry = createTimerRegistry();
        this.unregisterObservers = [];
        this.tooltipObserver = null;
    }

    /** @returns {Object} skillId → [{t, xp}] — the live in-memory record */
    get xpHistory() {
        return this.history.get();
    }

    async initialize() {
        if (this.initialized) return;
        if (!config.getSetting('xpTracker', true) && !config.getSetting('xpTracker_timeTillLevel', true)) return;

        // The game's sidebar level cell is display:block with normal
        // white-space, and "150 +9" fits it with only a few pixels to spare —
        // font metrics (Firefox vs Chrome) or a small game tweak wrap the tea
        // boost onto its own line. Nothing of ours causes it, but one nowrap
        // keeps the boost beside the level everywhere. Injected here because
        // this feature already owns the sidebar rows it decorates.
        if (!document.getElementById('mwi-nav-level-nowrap')) {
            const style = document.createElement('style');
            style.id = 'mwi-nav-level-nowrap';
            style.textContent = '[class*="NavigationBar_level"] { white-space: nowrap; }';
            document.head.appendChild(style);
        }

        // Taken before the character-init read below, checked after it. A
        // `character_switching` teardown landing inside `_onCharacterInit()`
        // used to leave the tooltip observer and `initialized = true` behind
        // it, and the switch's own re-initialise then early-returned on that
        // flag — no XP rate, time-till-level or month gain was shown for the
        // arriving character until the page was reloaded.
        const ticket = captureOwner(this);

        const characterInitHandler = async (data) => {
            await this._onCharacterInit(data);
        };

        const actionCompletedHandler = (data) => {
            this._onActionCompleted(data);
        };

        dataManager.on('character_initialized', characterInitHandler);
        dataManager.on('action_completed', actionCompletedHandler);

        const actionsUpdatedHandler = (data) => {
            if (!Array.isArray(data.endCharacterActions)) return;
            const combatDone = data.endCharacterActions.some(
                (a) => a?.actionHrid?.startsWith('/actions/combat/') && a.isDone === true
            );
            if (!combatDone) return;

            // The delta lists only what changed, so removing a queued zone while still
            // fighting the running one also produces a finished combat row here. Reset
            // only when the fight combatSession has been accruing for is no longer the
            // one actually running, per dataManager's merged queue (already folded in by
            // the time this fires, since this listens on dataManager rather than the raw
            // socket — see the dataManager.on() call below).
            const running = runningCombatAction(dataManager.getCurrentActions());
            const sameFightRunning = this.combatActionId != null && running?.id === this.combatActionId;
            if (!sameFightRunning) this._resetCombatSession();
        };

        dataManager.on('actions_updated', actionsUpdatedHandler);

        this.unregisterObservers.push(() => {
            dataManager.off('character_initialized', characterInitHandler);
            dataManager.off('action_completed', actionCompletedHandler);
            dataManager.off('actions_updated', actionsUpdatedHandler);
        });

        // If character data is already loaded, initialize immediately. Read as of now: the skills on
        // `characterData` are kept current in place, so pairing them with the login message's own
        // timestamp dated today's experience back to the login, and a tracker switched on a few
        // minutes after logging in under-read the rate by the whole gap until that reading aged out.
        if (dataManager.characterData) {
            await this._onCharacterInit(dataManager.characterData, { readNow: true });
        }
        // The handlers registered above are already off — `disable()` ran the
        // unregisters while this was suspended — so returning here leaves
        // nothing behind and, crucially, no flag set
        if (!stillOurs(ticket)) return;

        // Watch for skill tooltip appearing
        this._watchSkillTooltip();

        // The sidebar rate otherwise changes only when an action completes: an action that stopped (queue
        // finished, cancelled, fight over) left its last rate on the bar until some other skill completed one
        this.timerRegistry.registerInterval(
            setInterval(() => this._expireNavRates(), NAV_REFRESH_MS),
            'xpTracker-nav'
        );

        this.initialized = true;
    }

    /**
     * Handle init_character_data — record starting XP snapshot.
     * @param {Object} data - The init_character_data message, or `dataManager.characterData`
     * @param {Object} [options]
     * @param {boolean} [options.readNow] - The skills are the live ones rather than the message's own, so the
     *   reading is stamped with the clock instead of the message's `currentTimestamp`
     */
    async _onCharacterInit(data, { readNow = false } = {}) {
        const charId = data?.character?.id;
        if (!charId) return;

        // Another character's history must not be folded under this one's
        if (this.characterId !== charId) {
            this.history.reset();
            this.recentXP = {};
        }
        this.characterId = charId;
        this.combatSession = {};
        this.combatActionId = null;

        // Load persisted history for this character. An unreadable store
        // leaves whatever is in memory standing rather than blanking it.
        await this.history.load();

        // `character_initialized` is fired unawaited, so a second switch's
        // init can start — and finish — while this one is still awaiting the
        // load above (a player tabbing between characters faster than one
        // IndexedDB round trip). `this.history` itself guards its own memory
        // against that (a stale load is a no-op), but this call would still
        // push `charId`'s reading into whatever record is now live and save
        // it under the *new* character's key. Two characters' XP do not
        // belong on the same series — `pushXP`'s "XP never falls" rule reads
        // one of them as the other going backwards and silently drops it, so
        // this does not just mislabel data, it deletes some of it.
        //
        // Asked of the data manager rather than of `this.characterId`. The
        // record's key comes from `characterKey()`, which reads
        // `getCurrentCharacterId()` — and that moves the moment the switch
        // settles, whereas `this.characterId` only moves when the ARRIVING
        // character's own `_onCharacterInit` gets a turn. Between those two
        // points the two disagree, and a load that resumes there (a reconnect
        // init for the same character, which takes neither reset branch above,
        // so nothing bumps the record's generation either) passed the old check
        // and saved this character's series under the other one's key.
        if (dataManager.getCurrentCharacterId() !== charId) return;

        const t = !readNow && data.currentTimestamp ? +new Date(data.currentTimestamp) : serverNow();

        const characterSkills = data.characterSkills || [];
        characterSkills.forEach((skillEntry) => {
            const skillId = SKILL_HRID_TO_ID[skillEntry.skillHrid];
            if (!skillId) return;

            if (!this.xpHistory[skillId]) {
                this.xpHistory[skillId] = [];
            }

            pushXP(this.xpHistory[skillId], { t, xp: skillEntry.experience });
        });

        // Don't await — write is fire-and-forget, no need to block initialization
        this.history.save();

        this._updateNavBars();
    }

    /**
     * Handle action_completed — record updated XP for each changed skill.
     */
    _onActionCompleted(data) {
        if (!this.characterId) return;

        const skills = data.endCharacterSkills || [];
        if (skills.length === 0) return;

        const t = skills[0].updatedAt ? +new Date(skills[0].updatedAt) : serverNow();

        skills.forEach((skillEntry) => {
            const skillId = SKILL_HRID_TO_ID[skillEntry.skillHrid];
            if (!skillId) return;

            if (!this.xpHistory[skillId]) {
                this.xpHistory[skillId] = [];
            }

            pushXP(this.xpHistory[skillId], { t, xp: skillEntry.experience });
            this._noteRecent(skillId, { t, xp: skillEntry.experience });

            if (COMBAT_SKILL_IDS.has(skillId)) {
                if (!this.combatSession[skillId]) {
                    this.combatSession[skillId] = {
                        startExp: skillEntry.experience,
                        startTime: t,
                        lastExp: skillEntry.experience,
                    };
                } else {
                    this.combatSession[skillId].lastExp = skillEntry.experience;
                }

                // Remember which queue action combat XP is currently accruing for, so a
                // later actions_updated delta can tell a queue edit behind this fight
                // apart from the fight itself ending; see actionsUpdatedHandler above.
                this.combatActionId = runningCombatAction(dataManager.getCurrentActions())?.id ?? this.combatActionId;
            }
        });

        this.history.save();

        this._updateNavBars();
    }

    /**
     * Hold one completion for the ten-minute rate and let go of those past it.
     * @param {string} skillId
     * @param {{t: number, xp: number}} sample
     */
    _noteRecent(skillId, sample) {
        const recent = (this.recentXP[skillId] ??= []);
        // The stored series refuses a sample below its last one, and so does this
        if (recent.length && sample.xp < recent[recent.length - 1].xp) return;
        recent.push(sample);
        while (sample.t - recent[0].t > WINDOW_10M) recent.shift();
    }

    /**
     * XP/hr over the last ten minutes: from the completions held in memory, or with fewer than two of those from
     * the stored samples as well.
     * @param {string} skillId
     * @param {Array} history - That skill's stored history
     * @returns {number} 0 when fewer than two samples are that recent
     */
    _tenMinuteRate(skillId, history) {
        // This session's own completions say what the skill earns while it runs. The stored series holds the first
        // and last reading of the window only, the first one often from login or before a pause
        const completions = inLastInterval(this.recentXP[skillId], WINDOW_10M);
        const training = trainingXPH(completions);
        if (training > 0) return training;

        const samples = inLastInterval([...(history || []), ...(this.recentXP[skillId] || [])], WINDOW_10M);
        if (samples.length < 2) return 0;
        samples.sort((a, b) => a.t - b.t);
        return calcXPH(samples[0], samples[samples.length - 1]);
    }

    /**
     * Reset all combat session tracking (combat ended or cancelled).
     */
    _resetCombatSession() {
        this.combatSession = {};
        this.combatActionId = null;
    }

    /**
     * Calculate XP/hr for a combat skill from its current session.
     * @param {string} skillId
     * @returns {number} XP per hour, or 0 if no active session
     */
    _calcSessionRate(skillId) {
        const session = this.combatSession[skillId];
        if (!session || session.lastExp === session.startExp) return 0;
        // The start is the server's stamp; a device clock that is wrong must not stretch or shrink the fight
        const elapsed = serverNow() - session.startTime;
        if (elapsed <= 0) return 0;
        return ((session.lastExp - session.startExp) / elapsed) * 3600000;
    }

    /**
     * The XP/hr shown for a skill on the sidebar and in its tooltip.
     *
     * Combat reads its live fight session, which only has a rate after two
     * completions since the page loaded and is cleared when combat ends. Until
     * then it falls back to the 10-minute history non-combat skills use, which
     * survives a reload — otherwise a combat skill showed nothing right after
     * every update, and for a whole dungeon run before the second one landed.
     *
     * @param {string} skillId - Skill id, e.g. 'melee'
     * @param {Array} history - That skill's history
     * @returns {number} XP per hour, or 0 when nothing is measurable
     */
    _rateFor(skillId, history) {
        const sessionRate = COMBAT_SKILL_IDS.has(skillId) ? this._calcSessionRate(skillId) : 0;
        return sessionRate > 0 ? sessionRate : this._tenMinuteRate(skillId, history);
    }

    /**
     * Take the XP/hr span off any sidebar entry whose rate has ended. Only removes: a figure still above 0 is
     * left exactly as the last completion drew it, since a combat session's rate is measured to the present
     * and would sag between completions if it were redrawn on a timer.
     */
    _expireNavRates() {
        document.querySelectorAll('[class*="NavigationBar_nav"]').forEach((navEl) => {
            const span = navEl.querySelector('.mwi-xp-rate');
            if (!span) return;
            const skillId = skillIdForNavEntry(navEl);
            const history = skillId ? this.xpHistory[skillId] : null;
            if (!history || this._rateFor(skillId, history) <= 0) span.remove();
        });
    }

    /**
     * Inject or refresh XP/hr spans on all visible nav bar skill entries.
     */
    _updateNavBars() {
        if (!config.getSetting('xpTracker', true)) return;

        const navEls = document.querySelectorAll('[class*="NavigationBar_nav"]');
        navEls.forEach((navEl) => {
            // Only process nav entries that have an XP bar
            if (!navEl.querySelector('[class*="NavigationBar_currentExperience"]')) return;

            const skillId = skillIdForNavEntry(navEl);
            if (!skillId) return;

            const history = this.xpHistory[skillId];
            if (!history) return;

            const rate = this._rateFor(skillId, history);

            // Remove existing rate span (may be inline or standalone)
            navEl.querySelector('.mwi-xp-rate')?.remove();

            if (rate <= 0) return;

            const rateText = `${formatKMB(rate)} xp/h`;
            // The shared black-border setting applies here too: with Remaining XP off there is no
            // .mwi-remaining-xp element of the feature's own for the rate to take the shadow from.
            const textShadow = config.getSetting('skillRemainingXP_blackBorder', true)
                ? 'text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 0 3px #000;'
                : '';
            const rateSpan = document.createElement('span');
            rateSpan.className = 'mwi-xp-rate';
            rateSpan.textContent = rateText;
            rateSpan.style.cssText = `
                font-size: 11px;
                color: ${config.COLOR_XP_RATE};
                font-weight: 600;
                pointer-events: none;
                white-space: nowrap;
                ${textShadow}
            `;

            // Always place inline in a flex row — create the container if XP Left feature is off
            let remainingXPEl = navEl.querySelector('.mwi-remaining-xp');
            if (!remainingXPEl) {
                const progressContainer = navEl.querySelector('[class*="NavigationBar_currentExperience"]')?.parentNode;
                if (!progressContainer) return;
                remainingXPEl = document.createElement('span');
                remainingXPEl.className = 'mwi-remaining-xp';
                remainingXPEl.dataset.xpTrackerOwned = '1';
                remainingXPEl.style.cssText = `
                    font-size: 11px;
                    display: block;
                    margin-top: -8px;
                    text-align: center;
                    width: 100%;
                    pointer-events: none;
                `;
                progressContainer.insertBefore(
                    remainingXPEl,
                    progressContainer.querySelector('[class*="NavigationBar_currentExperience"]')?.nextSibling ?? null
                );
            }
            remainingXPEl.style.display = 'flex';
            remainingXPEl.style.justifyContent = 'center';
            remainingXPEl.style.gap = '6px';
            remainingXPEl.appendChild(rateSpan);
        });
    }

    /**
     * Watch for skill tooltip popup and inject time-to-level.
     */
    _watchSkillTooltip() {
        const unregister = domObserver.onClass(
            'XPTracker-SkillTooltip',
            'NavigationBar_navigationSkillTooltip',
            (tooltipEl) => {
                this._addTimeTillLevelUp(tooltipEl);
                this._addMonthGain(tooltipEl);
                // Retry after a frame in case children weren't rendered yet
                if (tooltipEl.childElementCount < 4) {
                    requestAnimationFrame(() => {
                        this._addTimeTillLevelUp(tooltipEl);
                        this._addMonthGain(tooltipEl);
                    });
                }
            }
        );
        this.unregisterObservers.push(unregister);
    }

    /**
     * The tracked skill id a tooltip belongs to. The tooltip carries no icon of its own, but its nav
     * entry's icon names the skill in any game language. A tooltip is usually portaled to the body,
     * so the entry is found through its trigger — the element whose `aria-describedby` names the
     * tooltip, else the nav entry under the pointer — and only failing all of those through the
     * English name in its first line.
     * @param {HTMLElement} tooltipEl - The tooltip
     * @param {HTMLElement} nameEl - Its first line, the skill's displayed name
     * @returns {string|null}
     */
    _tooltipSkillId(tooltipEl, nameEl) {
        const navEl = tooltipNavEntry(tooltipEl);
        if (navEl) {
            const hrid = getSkillHridFromIconHref(getIconHref(navEl, 'skills_sprite'));
            if (hrid && SKILL_HRID_TO_ID[hrid]) return SKILL_HRID_TO_ID[hrid];
        }
        return SKILL_NAME_TO_ID[nameEl.textContent.trim().toLowerCase()] || null;
    }

    /**
     * The skill a tooltip is describing, and its live experience.
     *
     * The tooltip carries the skill's *name*, so the hrid comes from the name
     * map and the experience from `dataManager` rather than from parsing the
     * formatted number out of the tooltip — a parse that would have to guess at
     * the user's thousands separator to be wrong by a factor of a thousand.
     *
     * @param {HTMLElement} tooltipEl - The tooltip
     * @returns {{skillId: string, hrid: string, experience: number}|null}
     */
    _tooltipSkill(tooltipEl) {
        const divs = tooltipEl.querySelectorAll(':scope > div');
        if (divs.length < 1) return null;

        const skillId = this._tooltipSkillId(tooltipEl, divs[0]);
        if (!skillId) return null;

        const hrid = SKILL_ID_TO_HRID[skillId];
        const skill = (dataManager.getSkills?.() || []).find((entry) => entry?.skillHrid === hrid);
        if (!skill || !Number.isFinite(skill.experience)) return null;

        return { skillId, hrid, experience: skill.experience };
    }

    /**
     * Inject "this month" experience into a skill tooltip.
     *
     * The first surface on the daily checkpoints, and a deliberately modest
     * one: the tooltip is where someone is already asking about that one skill,
     * so it costs no new panel and no new setting.
     *
     * The line always carries the day the measurement starts from, and says so
     * in words when that is not the first of the month. A "this month" figure
     * that silently covers eleven days is the exact misreading the checkpoints
     * exist to prevent — it is why nothing is ever backfilled, and it would be
     * pointless to refuse to fabricate history and then hide that it is short.
     *
     * @param {HTMLElement} tooltipEl - The tooltip
     */
    _addMonthGain(tooltipEl) {
        tooltipEl.querySelector('.mwi-xp-month-gain')?.remove();

        const skill = this._tooltipSkill(tooltipEl);
        if (!skill) return;

        const month = monthToDateFor(skill.hrid, skill.experience);
        if (!month) return;

        const div = document.createElement('div');
        div.className = 'mwi-xp-month-gain';
        div.style.cssText = `font-size: 12px; color: ${config.COLOR_XP_RATE}; margin-top: 4px;`;
        div.innerHTML = `This month: <span style="font-weight:700">${formatKMB(month.gained)}</span> xp`;

        const firstOfMonth = month.since.endsWith('-01');
        div.title = firstOfMonth
            ? `Measured from ${month.since}. Checkpoint history starts ${month.start}.`
            : `Measured from ${month.since} — the first day recorded this month. Checkpoint history starts ${month.start}.`;

        tooltipEl.appendChild(div);
    }

    /**
     * Inject time-to-level into a skill tooltip element.
     * @param {HTMLElement} tooltipEl
     */
    _addTimeTillLevelUp(tooltipEl) {
        if (!config.getSetting('xpTracker_timeTillLevel', true)) {
            return;
        }

        // Tooltip structure: div[0]=name, div[1]=level, div[2]=xp progress, div[3]="XP to next level: N"
        const divs = tooltipEl.querySelectorAll(':scope > div');
        if (divs.length < 4) {
            return;
        }

        const skillId = this._tooltipSkillId(tooltipEl, divs[0]);
        if (!skillId) {
            return;
        }

        const history = this.xpHistory[skillId];
        if (!history) {
            return;
        }

        const rate = this._rateFor(skillId, history);
        if (rate <= 0) {
            return;
        }

        // Parse "XP to next level: 12,345" — strip all non-digit characters to handle
        // locale-specific separators (commas, periods, spaces)
        const xpText = divs[3].textContent;
        const match = xpText.match(/[\d.,\s]+$/);
        if (!match) {
            return;
        }

        const xpTillLevel = parseInt(match[0].replace(/[^\d]/g, ''), 10);
        if (isNaN(xpTillLevel) || xpTillLevel <= 0) {
            return;
        }

        // Remove any previously injected element
        tooltipEl.querySelector('.mwi-xp-time-left')?.remove();

        const msLeft = (xpTillLevel / rate) * 3600000;
        const timeStr = formatTimeLeft(msLeft);

        const div = document.createElement('div');
        div.className = 'mwi-xp-time-left';
        div.style.cssText = `font-size: 12px; color: ${config.COLOR_HOURS_TO_LEVEL}; margin-top: 4px;`;
        div.innerHTML = `<span style="font-weight:700">${timeStr}</span> till next level`;

        divs[3].insertAdjacentElement('afterend', div);
    }

    disable() {
        noteTeardown(this);
        // Also the first step of a character switch: land the samples still waiting now
        this.history.flushed();
        this.timerRegistry.clearAll();

        this.unregisterObservers.forEach((fn) => fn());
        this.unregisterObservers = [];

        document.querySelectorAll('.mwi-xp-rate').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-xp-time-left').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-xp-month-gain').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-remaining-xp[data-xp-tracker-owned]').forEach((el) => el.remove());

        this.initialized = false;
    }
}

const xpTracker = new XPTracker();

export { xpTracker };

export default {
    name: 'XP/hr Tracker',
    initialize: () => xpTracker.initialize(),
    cleanup: () => {
        try {
            return xpTracker.disable();
        } catch (error) {
            console.error('[XP/hr Tracker] Disable failed part-way:', error);
        } finally {
            xpTracker.initialized = false;
        }
    },
};
