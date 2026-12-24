/**
 * Recording a trial while it happens, without being asked twice.
 *
 * Everything the trials feature knows is already captured as it goes — samples
 * off the panel, loadouts off the socket, damage off the battle feed. What was
 * missing is a *session*: a start, an end, and the series in between, kept
 * somewhere that survives a reload, so that after the hour is over there is
 * something to look at rather than only whatever the last render happened to
 * hold.
 *
 * ## Starting without a button
 *
 * A trial does not announce itself on the socket, so the start is inferred from
 * the two things that only happen during one, either of which is enough:
 *
 * - **A trial fight.** `guild-trial-damage.js` arms when a battle can be shown
 *   to be this week's trial encounter, and that gate is deliberately narrow.
 * - **A reading off the In Progress tab.** A tile sample with a bar on it means
 *   a trial is running and the player is looking at it.
 *
 * Polled rather than pushed for the first of those, so the damage module keeps
 * knowing nothing about this one and the dependency stays one-way.
 *
 * ## Ending without a button either
 *
 * A trial runs for an hour of active time, so a session that has seen nothing
 * for {@link IDLE_STOP_MS} or has run past {@link TRIAL_ACTIVE_MS} is over. Both
 * are recorded as the reason it ended, because "it stopped by itself" and "you
 * stopped it" are different claims about the data.
 *
 * ## What a snapshot is
 *
 * The per-player breakdown as it stood, thinned to the fields a later reading
 * wants — a full breakdown every fifteen seconds for an hour would be a
 * megabyte of repeated names. The snapshots are what make a *rate over time*
 * recoverable after the fact; the final breakdown alone cannot say whether the
 * healer was carrying the first half or the second.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import guildTrialDamage, { compareTrialStats } from './guild-trial-damage.js';
import guildTrialSkilling from './guild-trial-skilling.js';
import guildTrialStatsModal from './guild-trial-stats-modal.js';
import guildTrialTrace from './guild-trial-trace.js';
import guildTrialAbilities from './guild-trial-abilities.js';
import {
    captureTrialSimulationInputs,
    startTrialSimulationCapture,
    stopTrialSimulationCapture,
    clearTrialSimulationProfiles,
    trialSignupRoster,
} from './guild-trial-simulation-inputs.js';
import { loadLoadouts } from './guild-loadouts.js';
import { supportCoverage } from './guild-trial-support.js';
import guildMemberSkills from './guild-member-skills.js';
import { TRIAL_ACTIVE_MS, trialWeekStart } from './guild-trials-math.js';
import { isPlaceholderName, isUnnamedRowName } from './guild-trial-units.js';
import { loadTrialRecord } from './guild-trials-store.js';
import {
    recordFinishedTrial,
    sameTrialCycle,
    scheduledCycle,
    signupParticipation,
    TRIAL_CYCLE_SPAN_MS,
    trialCycleAnchor,
} from './guild-trial-ledger.js';
import { guildXPTracker } from './guild-xp-tracker.js';
import { isTestServer } from '../../utils/game-server.js';
import { scriptVersion } from '../../utils/script-version.js';

/** Object store sessions live in — shared with the rest of the guild history */
const STORE_NAME = 'guildHistory';

/** Key prefix; the guild name is appended, as the trial record's key is */
const KEY_PREFIX = 'guildTrialSession';

/** How often the recorder looks at the trial and takes a snapshot */
export const SNAPSHOT_MS = 15_000;

/** Recordings kept in memory while their keys cannot be read; past it the oldest goes */
const MAX_UNWRITTEN = 5;

/** Nothing seen for this long and the trial is over */
export const IDLE_STOP_MS = 10 * 60_000;

/** An hour of snapshots at one every fifteen seconds is 240; this is the ceiling */
export const MAX_SNAPSHOTS = 400;

/**
 * Longest a session somebody pressed Record for is left running.
 *
 * Not a rule about trials — a cycle is two of them and takes a couple of hours —
 * but a backstop against a session left open for a week by somebody who forgot.
 * The user's hand is what stops a manual session; this is only there so that
 * "forever" is not a state the recorder can be in.
 */
export const MANUAL_MAX_MS = 6 * 60 * 60 * 1000;

/** A silence longer than this, while recording, is noted as a gap in the data */
export const GAP_AFTER_MS = 3 * SNAPSHOT_MS;

/**
 * How long a closed session waits for the game's own end-of-trial totals.
 *
 * `guild_trial_stats_updated` was measured 28 s after `end_guild_battle` in a
 * recorded 57-player trial and, on 2026-11-02, not until Stats was opened — and a session is usually closed at the end. The
 * window counts from whichever is later, the close or the game's end, and is
 * checked on the recorder's 15 s tick, so it has to clear the delay by a few
 * ticks. Past it the stream's figures stand.
 */
export const RECONCILE_WAIT_MS = 2 * 60_000;

/**
 * Storage key for a character's most recent session in a guild.
 *
 * One key per guild AND character: two alts in one guild used to share a single key, and the one that wrote
 * last replaced the other's capture. Before the guild's name is known it falls back to the character alone,
 * for the reason `guildTrialsStorageKey` spells out: two characters in one tab must not read each other's
 * trials back. A guild with no character id yet gets the shared key of builds before this one
 * ({@link legacyTrialSessionStorageKey}).
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character
 * @returns {string} Storage key
 */
export function trialSessionStorageKey(guildName, characterId = null) {
    const hasCharacter = characterId !== null && characterId !== undefined;
    if (guildName) return hasCharacter ? `${KEY_PREFIX}_${guildName}__${characterId}` : `${KEY_PREFIX}_${guildName}`;
    return hasCharacter ? `${KEY_PREFIX}_char_${characterId}` : `${KEY_PREFIX}_default`;
}

/**
 * The one key per guild that every alt shared before sessions were kept per character. An older build still
 * reads and writes only this key. A newer one reads it once, as the answer for a character with no key of its
 * own yet, and never writes or deletes it.
 *
 * @param {string|null} guildName - Guild name
 * @param {string|number|null} [characterId] - The viewing character
 * @returns {string|null} The shared key, or null when it is also the character's own key (no guild or no id)
 */
export function legacyTrialSessionStorageKey(guildName, characterId = null) {
    if (!guildName || characterId === null || characterId === undefined) return null;
    return `${KEY_PREFIX}_${guildName}`;
}

/**
 * A breakdown thinned to what a session wants to keep every fifteen seconds.
 *
 * Pure, and exported because it is the only part of a session with a decision in
 * it: what is worth a quarter of a minute of storage and what is not.
 *
 * @param {Object} breakdown - From `guildTrialDamage.breakdown()`
 * @param {number} at - When it was taken
 * @returns {Object} A snapshot
 */
export function thinBreakdown(breakdown, at) {
    const support = breakdown?.support?.players || [];
    const supportOf = (index) => support.find((row) => row.index === index) || null;

    return {
        t: at,
        seconds: breakdown?.seconds ?? 0,
        fights: breakdown?.fights ?? 0,
        totalDamage: breakdown?.totalDamage ?? 0,
        partyDps: breakdown?.partyDps ?? null,
        // The tier and wave being fought when it was taken, so a chart drawn from
        // the snapshots can mark tier boundaries nobody had a panel open for
        tier: breakdown?.tier ?? null,
        wave: breakdown?.wave ?? null,
        players: (breakdown?.players || []).map((player) => {
            const row = supportOf(player.index);
            // Every figure below is cumulative for the session, as the live
            // breakdown keeps it — a snapshot is a reading of the totals, so a
            // reader diffs consecutive snapshots and never sums them.
            // `castsByAbility` is deliberately not kept: a map per player per
            // fifteen seconds is the storage this thinning exists to avoid.
            return {
                index: player.index,
                name: player.name,
                damage: player.damage,
                deaths: player.deaths,
                healingDone: row?.healingDone ?? 0,
                damageTaken: row?.damageTaken ?? 0,
                manaSpent: row?.manaSpent ?? 0,
                manaRestored: row?.manaRestored ?? 0,
                manaOuts: row?.manaOuts ?? 0,
                emptyManaMs: row?.emptyManaMs ?? 0,
                outOfMana: row?.outOfMana ?? false,
                lowManaOuts: row?.lowManaOuts ?? 0,
                lowManaMs: row?.lowManaMs ?? 0,
                starvedOuts: row?.starvedOuts ?? 0,
                starvedMs: row?.starvedMs ?? 0,
                lowestHealthFraction: row?.lowestHealthFraction ?? null,
                casts: row?.casts ?? 0,
                healCasts: row?.healCasts ?? 0,
                buffCasts: row?.buffCasts ?? 0,
            };
        }),
    };
}

/**
 * A closed session's final snapshot, restated in the game's own totals.
 *
 * `reported` is `guildTrialDamage.breakdown().reported`: the server's
 * end-of-trial damage, healing and pre-mitigation damage taken per member name.
 * Those three figures replace the stream's estimate row by row, matched on the
 * name case-insensitively; a member the server credited and the stream never
 * split out gains a row, and a stream row the server did not name keeps its
 * own figures, because an unnameable id is dropped from `reported` rather than
 * being absent from the trial. The exception is a row that is not anybody — the
 * unnamed row or a slot placeholder — whose damage the server has already
 * credited to named members: it leaves the players for `unnamedStreamDamage`.
 * Deaths and the mana figures are stream-only and stay as they were.
 * `basis: 'game'` marks the result, which the ledger reads.
 *
 * @param {Object|null} snapshot - A `thinBreakdown` snapshot, or null
 * @param {Object|null} reported - Name → `{damage, healing, taken}`
 * @param {number} [at] - When the totals were applied
 * @returns {Object|null} A new snapshot, or the one given when there is nothing to apply
 */
export function reconcileSnapshot(snapshot, reported, at = Date.now()) {
    const entries = Object.entries(reported && typeof reported === 'object' ? reported : {}).filter(([name]) =>
        String(name || '').trim()
    );
    if (!entries.length) return snapshot;

    const base = snapshot || { t: at, seconds: 0, fights: 0, totalDamage: 0, partyDps: null, players: [] };
    const keyOf = (name) =>
        String(name || '')
            .trim()
            .toLowerCase();
    const byKey = new Map(entries.map(([name, stats]) => [keyOf(name), { name, stats }]));
    const figures = (stats) => ({
        damage: Number(stats?.damage) || 0,
        healingDone: Number(stats?.healing) || 0,
        damageTaken: Number(stats?.taken) || 0,
    });

    const claimed = new Set();
    // Slots nobody could name — the one unnamed row, or a "Player N"
    // placeholder banked before that row existed — are members the server
    // names below under their own names. Kept beside its totals they counted
    // those members twice, in the party total and in the ledger fold, so their
    // stream damage is set apart rather than kept as a player
    let unnamedStreamDamage = 0;
    const players = [];
    for (const player of base.players || []) {
        if (isUnnamedRowName(player?.name) || isPlaceholderName(player?.name)) {
            unnamedStreamDamage += Number(player?.damage) || 0;
            continue;
        }
        const key = keyOf(player?.name);
        const match = byKey.get(key);
        if (!match || claimed.has(key)) {
            players.push(player);
            continue;
        }
        claimed.add(key);
        players.push({ ...player, ...figures(match.stats) });
    }
    for (const [key, { name, stats }] of byKey) {
        if (claimed.has(key)) continue;
        const [row] = thinBreakdown({ players: [{ index: null, name, damage: 0, deaths: 0 }] }, at).players;
        players.push({ ...row, ...figures(stats) });
    }

    return {
        ...base,
        players,
        basis: 'game',
        reconciledAt: at,
        streamTotalDamage: base.totalDamage ?? 0,
        unnamedStreamDamage,
        totalDamage: players.reduce((sum, player) => sum + (Number(player.damage) || 0), 0),
    };
}

class GuildTrialRecorder {
    constructor() {
        this.initialized = false;
        this.timers = createTimerRegistry();
        this.watcherId = null;
        this.session = null;
        this.guildName = null;
        this.characterId = null;
        this.exportScopeVersion = 0;
        this.pendingGuildAdoption = null;
        /** Drops the `guildTrialSim` watch that starts and stops the passive profile capture */
        this.unwatchSimSetting = null;
        /** Last moment anything said a trial was happening */
        this.lastActivityAt = 0;
        /** Where the guild panel says the cycle is; null until one has been read */
        this.phase = null;
        /**
         * The last closed session, while the game's own totals for it may still
         * arrive: `{session, context, guildName, characterId, armedAt}`. Cleared
         * once they are applied, so a stats message the game repeats (it is
         * re-sent whenever the native Stats panel is opened) is folded once.
         *
         * In-memory only until `_persist` started writing it down alongside the
         * session (see {@link _pendingForStorage}) — before that, a refresh
         * between a trial ending and the stats arriving (28 s later in one
         * recorded trial, only on a Stats click in another) lost it outright, and the ledger kept the stream
         * estimate forever. `_restoreFromStorage` re-arms it from what was on
         * disk when this session's `initialize` ran.
         */
        this.pendingReconcile = null;
        /**
         * A session that was still open — never `stop()`-ped — when the page
         * last went away, kept only long enough for the next {@link start} to
         * decide whether it is the same trial resuming. `guild-trial-damage.js`
         * keeps its own live tally across a refresh, so the total is never
         * wrong; without this, the *session* `start()` opens next is a brand
         * new one with empty `snapshots`, and the graph that reads them
         * restarts from zero for a trial that never actually restarted.
         */
        this._priorSession = null;
        /** Keys whose stored record has been read, so they may be written (see {@link _persist}) */
        this._readKeys = new Set();
        /**
         * What could not be written because its key could not be read: `{key, session, pending, guildName,
         * characterId}`. Outlives `forget()` and `cleanup()`, which drop the session itself
         */
        this._unwritten = [];
        /** Reads in flight per key, so callers share one */
        this._reads = new Map();
        /** Sessions started by Restart: the stored one was thrown away and is not folded back */
        this._noFold = new WeakSet();
    }

    /**
     * Start watching for a trial to begin.
     * @param {string|null} guildName - The key sessions are stored under
     */
    initialize(guildName = null) {
        if (this.guildName !== guildName || this.characterId !== (dataManager.getCurrentCharacterId?.() ?? null))
            this.exportScopeVersion++;
        this.guildName = guildName;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        if (this.initialized) return;
        this.initialized = true;
        this._followSimulatorSetting();

        this.watcherId = setInterval(() => this._tick(), SNAPSHOT_MS);
        this.timers.registerInterval(this.watcherId, 'guildTrialRecorder.tick');
        // Fired once, not awaited: nothing here may land after a session has
        // already started (by the button, or by the tick this very interval
        // just armed) or after `forget`/a guild switch made the read stale
        this._restoreFromStorage();
        this._retryUnwritten();
    }

    /**
     * Stop watching. What could not be written yet is tried once more here; what still cannot be is kept, and
     * tried again when the recorder is next initialized.
     */
    cleanup() {
        this.exportScopeVersion++;
        this.pendingGuildAdoption = null;
        this.unwatchSimSetting?.();
        this.unwatchSimSetting = null;
        stopTrialSimulationCapture();
        this.timers.clearAll();
        this.watcherId = null;
        this.initialized = false;
        if (this.session && !this._readKeys.has(trialSessionStorageKey(this.guildName, this.characterId))) {
            this._persist();
        }
        this._retryUnwritten();
        this._forgetReads();
    }

    /** What is known about stored records is only good for the run that read them */
    _forgetReads() {
        this._readKeys.clear();
    }

    /**
     * Keep opened profiles in memory only while the Trial Simulator is on.
     *
     * The passive copy feeds the simulator and its capture helper and nothing
     * else, so with the simulator off every `profile_shared` would be cloned
     * into a map no reader looks at. The capture helper still starts it lazily
     * when its panel is opened.
     * @private
     */
    _followSimulatorSetting() {
        this.unwatchSimSetting?.();
        if (config.getSetting('guildTrialSim') === true) startTrialSimulationCapture();
        this.unwatchSimSetting =
            config.onSettingChange?.('guildTrialSim', (enabled) => {
                if (enabled === true) startTrialSimulationCapture();
                else stopTrialSimulationCapture();
            }) ?? null;
    }

    /** Block exports while the arriving guild's history and capture scope are being adopted. */
    beginGuildAdoption() {
        this.pendingGuildAdoption = ++this.exportScopeVersion;
        return this.pendingGuildAdoption;
    }

    /** An older storage read cannot unblock a newer adoption. */
    endGuildAdoption(token) {
        if (this.pendingGuildAdoption !== token) return;
        this.pendingGuildAdoption = null;
        this.exportScopeVersion++;
    }

    /**
     * @param {string|null} guildName - The key sessions are stored under
     *
     * A name arriving over a *different* name is a guild change, and the open
     * session was recorded inside the guild being left. `_persist` resolves
     * `trialSessionStorageKey(this.guildName, …)` afresh on every write, so
     * keeping the session would file the departed guild's snapshots under
     * `guildTrialSession_<new guild>`. Adopting a name over `null` is the
     * ordinary lazy adoption and keeps the session, which was recorded in this
     * guild before its name arrived.
     */
    setGuildName(guildName) {
        const next = guildName || null;
        if (this.guildName !== next) this.exportScopeVersion++;
        const arrived = Boolean(next) && this.guildName !== next;
        if (this.guildName && next && this.guildName !== next) this.forget();
        this.guildName = next;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        // The feature starts this recorder before it knows the guild, so the read
        // `initialize` fired was of the nameless key: a guild's own is read here
        if (arrived && this.initialized) this._restoreFromStorage();
    }

    /**
     * Forget this character's session entirely.
     *
     * Called when the tab changes character: a session belongs to the character
     * that recorded it, and carrying one across would file the next guild's
     * trial under the last one's snapshots.
     *
     * A session still recording is closed out first, exactly as {@link restart}
     * already does before starting a fresh one. Dropping it here instead —
     * `this.session = null` with no `stop()` — left the persisted copy with
     * `endedAt: null` forever, reading as a trial still running long after the
     * character that recorded it was gone, and skipped `_accrue()` outright: a
     * trial cut short by a character switch never reached the attendance
     * ledger at all.
     */
    forget() {
        this.exportScopeVersion++;
        this.pendingGuildAdoption = null;
        clearTrialSimulationProfiles();
        if (this.recording) this.stop('character switched');
        // The damage module is reset right after this; any totals arriving
        // later belong to the next character's trial
        this.pendingReconcile = null;
        // Belongs to the character being left; the arriving one has its own
        // key, and its own storage to be asked about, not this one's guess
        this._priorSession = null;
        this.session = null;
        this.lastActivityAt = 0;
        this.phase = null;
        this._forgetReads();
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
    }

    /** @returns {boolean} Whether a session is open */
    get recording() {
        return Boolean(this.session && !this.session.endedAt);
    }

    /**
     * Begin a session.
     *
     * Idempotent: the two auto-start signals routinely arrive together, and the
     * button is a third.
     *
     * @param {string} reason - What started it, for the export
     * @param {number} [at] - Clock
     * @returns {Object|null} The session
     */
    start(reason, at = Date.now()) {
        if (this.recording) return this.session;

        const weekStart = trialWeekStart(at);
        const seeded = this._takePriorSnapshots(weekStart, at);

        this.session = {
            startedAt: at,
            endedAt: null,
            startedBy: reason,
            endedBy: null,
            weekStart,
            characterId: dataManager.getCurrentCharacterId?.() ?? null,
            // Set once an encounter is known this trial week; kept from here
            // on so a refresh has something of its own to match the next
            // session against — see `_takePriorSnapshots`
            encounter: seeded?.encounter ?? null,
            // Which cycle of that encounter, for the same reason — see `trialCycleAnchor`
            cycleAt: seeded?.cycleAt ?? null,
            snapshots: seeded ? [...seeded.snapshots] : [],
        };
        this.lastActivityAt = at;
        this._snapshot(at);
        return this.session;
    }

    /**
     * Whether the trial a page reload cut off mid-flight is the one about to
     * be recorded again, and if so, what to seed the new session's series
     * with.
     *
     * `guild-trial-damage.js` keeps its own cumulative tally across a refresh,
     * so the *totals* a session ends up folding are never wrong either way.
     * What a fresh session cannot reconstruct on its own is the *series* —
     * `session.snapshots`, which the trial DPS graph reads — so a session left
     * with `endedAt: null` when the page went away (a refresh, not a proper
     * `stop()`) hands its snapshots on to the next one over the same trial.
     * Matched on the trial week and, once either side knows one, the
     * encounter — the same identity {@link _foldContext} uses for the ledger
     * fold — so a different trial in the same guild this week never lends its
     * history to this one. On the test server, where a guild runs several
     * cycles a week, the cycle must match too ({@link sameTrialCycle}): the
     * fight held now, or failing that the moment of the new start, against
     * the prior session's anchor. Consumed once: `_priorSession` is cleared
     * here whether or not it matched, so a second trial started this same page
     * load gets nothing to seed from.
     *
     * @param {number} weekStart - The trial week the new session belongs to
     * @param {number} [at] - When the new session starts
     * @returns {{snapshots: Array<Object>, encounter: string|null, cycleAt: number|null}|null}
     */
    _takePriorSnapshots(weekStart, at = Date.now()) {
        const prior = this._priorSession;
        this._priorSession = null;
        if (!prior || prior.endedAt) return null;
        if (!Number.isFinite(prior.weekStart) || prior.weekStart !== weekStart) return null;

        const context = this._foldContext(this._breakdown(), { weekStart });
        const encounter = context.encounter;
        if (prior.encounter && encounter && prior.encounter !== encounter) return null;
        if (isTestServer() && !sameTrialCycle(prior.cycleAt, context.cycleAt ?? at)) return null;

        return {
            snapshots: Array.isArray(prior.snapshots) ? prior.snapshots : [],
            encounter: prior.encounter || encounter || null,
            cycleAt: Number.isFinite(prior.cycleAt) ? prior.cycleAt : (context.cycleAt ?? null),
        };
    }

    /**
     * End the session and write it down.
     * @param {string} reason - What ended it
     * @param {number} [at] - Clock
     * @returns {Object|null} The finished session
     */
    stop(reason, at = Date.now()) {
        if (!this.session) return null;
        if (!this.session.endedAt) {
            this._snapshot(at);
            this.session.endedAt = at;
            this.session.endedBy = reason;

            // Read once, synchronously: `forget` resets the damage module
            // straight after this returns
            const breakdown = this._breakdown();
            const context = this._foldContext(breakdown, this.session);
            // A session seeded across a reload knows its trial before the damage module does again. Never for a
            // fold filed under a later week: the session's encounter is its own week's trial
            if (!Number.isFinite(context.weekStart)) context.encounter ??= this.session.encounter ?? null;
            const fold = {
                session: Number.isFinite(context.weekStart) ? this._movedSession(context) : this.session,
                context,
                guildName: this.guildName,
                characterId: this.characterId,
                armedAt: at,
            };
            this.pendingReconcile = fold;
            this._noteGameEnded(fold, breakdown);
            // Totals already in hand (a session closed after they landed) go
            // into the first fold rather than a correction of it
            this._applyReported(breakdown, at);

            this._persist();
            this._accrue(fold, breakdown);
        }
        return this.session;
    }

    /** @returns {Object} The damage module's breakdown, or an empty one when it cannot be read */
    _breakdown() {
        try {
            return guildTrialDamage.breakdown?.() || {};
        } catch (error) {
            console.error('[GuildTrialRecorder] Reading the trial breakdown failed:', error);
            return {};
        }
    }

    /**
     * Whether the fight the damage module holds is from a week before a session's.
     *
     * It keeps the last fight in memory until another arms, so a tab left open
     * still answers with last week's when this week's skilling hour opens. A
     * fight from after the session opened is never stale, even past the rollover.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {Object} session - The session asking
     * @returns {boolean} False when either side states no time
     */
    _fromEarlierWeek(breakdown, session) {
        const seen = this._fightSeenAt(breakdown);
        return seen !== undefined && Number.isFinite(session?.weekStart) && trialWeekStart(seen) < session.weekStart;
    }

    /**
     * Whether the fight the damage module holds is from an earlier test-server cycle than a session's.
     *
     * The test server runs a cycle a day, so yesterday's combat fight is still from this trial week and passes
     * {@link _fromEarlierWeek}. One-sided on purpose: only a fight last seen well before the session opened (more
     * than a cycle's span, see `TRIAL_CYCLE_SPAN_MS`) is refused, so a fight first seen late in a session opened in
     * the skilling hour, or a session pressed open just after its fight ended, keeps its fight. Live runs one
     * cycle a week, where the week check already answers.
     *
     * Where the game stated the fight's start (`fightStartMs`), the fight is refused only when it began before the
     * start of the cycle the session opened in (`scheduledCycle`); the client-time rule below is the fallback.
     *
     * A session that already knows its cycle (`cycleAt`, seeded across a reload from the session the reload cut
     * off) keeps a fight of that same cycle however late it restarted: that fight is the one it was watching.
     * A stale fight never sets `cycleAt` itself, since {@link _foldContext} is gated on this check.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {Object} session - The session asking
     * @returns {boolean} False off the test server, and when either side states no time
     */
    _fromEarlierCycle(breakdown, session) {
        if (!isTestServer()) return false;
        if (!Number.isFinite(session?.startedAt)) return false;
        // The game's own fight start decides where it has one: this client's "last seen" time says only when the
        // tab last looked, so a session opened hours after today's fight (reload, tab closed) read it as stale
        const gameStart = breakdown?.fightStartMs;
        if (Number.isFinite(gameStart) && gameStart > 0) {
            return gameStart < scheduledCycle(session.startedAt, true).from;
        }
        const seen = this._fightSeenAt(breakdown);
        if (seen === undefined) return false;
        if (seen >= session.startedAt - TRIAL_CYCLE_SPAN_MS) return false;
        const anchor = trialCycleAnchor(breakdown);
        return !(
            Number.isFinite(session.cycleAt) &&
            Number.isFinite(anchor) &&
            sameTrialCycle(session.cycleAt, anchor)
        );
    }

    /**
     * Whether the held fight is not the session's own: from an earlier week, or on the test server an earlier cycle.
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {Object} session - The session asking
     * @returns {boolean}
     */
    _staleFight(breakdown, session) {
        return this._fromEarlierWeek(breakdown, session) || this._fromEarlierCycle(breakdown, session);
    }

    /**
     * When the held fight was last seen.
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @returns {number|undefined} Epoch ms
     */
    _fightSeenAt(breakdown) {
        return [breakdown?.spectator?.lastAt, breakdown?.endedAt].find((stamp) => Number.isFinite(stamp) && stamp > 0);
    }

    /**
     * The session a fold filed under a later week folds and saves: a copy stamped with that week, holding only the
     * snapshots taken since the fight started (from the reset when its start is unknown).
     *
     * The session may still hold last week's fight from before the reset, and `sessionContribution` reads the last
     * snapshot, so a fight stopped before its first readings would file last week's damage under this week. The
     * stamped week is also what an older build reads after a rollback: it ignores `context.weekStart` and files a
     * pending correction under `session.weekStart`.
     * @param {{weekStart: number, cycleAt?: number|null}} context - The fold's context, from {@link _foldContext}
     * @returns {Object} The session copy
     */
    _movedSession(context) {
        const from = Number.isFinite(context.cycleAt) ? context.cycleAt : context.weekStart;
        const snapshots = (this.session.snapshots || []).filter((snapshot) => Number(snapshot?.t) >= from);
        return { ...this.session, weekStart: context.weekStart, snapshots };
    }

    /**
     * The trial week the held fight belongs to: by its start (`trialCycleAnchor`) where known, else when it was
     * last seen.
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @returns {number|undefined} Week start in ms, or undefined when no fight states a time
     */
    _fightWeek(breakdown) {
        const stamp = trialCycleAnchor(breakdown) ?? this._fightSeenAt(breakdown);
        return Number.isFinite(stamp) && stamp > 0 ? trialWeekStart(stamp) : undefined;
    }

    /**
     * The trial week a fold is filed under: a later week its fight moved it to, else its session's.
     * @param {Object} pending - A fold, as armed by `stop`
     * @returns {number} Week start in ms
     */
    _foldWeek(pending) {
        if (Number.isFinite(pending?.context?.weekStart)) return pending.context.weekStart;
        return Number.isFinite(pending?.session?.weekStart)
            ? pending.session.weekStart
            : trialWeekStart(pending.armedAt);
    }

    /**
     * What the damage module knew about the trial a session recorded.
     *
     * The encounter is the trial's identity in the ledger (see `accrueTrial`),
     * so it is only attached when the breakdown's own trial ran in the session's
     * trial week. A breakdown kept in memory from an earlier week's fight must
     * not give a later session that fight's identity, where it would collide
     * with this week's fold of the same encounter.
     *
     * The roster and the participant count are gated on the same check as the
     * encounter, and for the same reason: both are read straight off the
     * breakdown with no week of their own, so a stale breakdown handed them to
     * a session just as readily as it handed it a stale encounter. A skilling
     * hour that opened right after last week's combat trial ended was folding
     * that fight's whole roster into this week's skilling attendance.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {Object} session - The session being folded
     * The cycle anchor (`cycleAt`, see `trialCycleAnchor`) is gated the same
     * way: it is what tells a test-server week's second cycle of an encounter
     * from its first, in the ledger and in {@link _takePriorSnapshots}.
     *
     * A fight from a week after the session's (a session opened before the
     * weekly reset, a fight that started after it, see {@link _fightWeek}) is
     * attached too, but then `weekStart` names that later week and the fold is
     * filed under it. Filed under the session's week instead, it would meet
     * last week's trial of the same encounter in one ledger cycle, where the
     * ledger reads one encounter as one trial and keeps one of the two.
     *
     * @returns {{encounter: string|null, tier: number|null, roster: Array<string>, participants: number|null,
     *   cycleAt: number|null, weekStart?: number}} `weekStart` only for a fight from a later week
     */
    _foldContext(breakdown, session) {
        const seen = this._fightSeenAt(breakdown);
        const fightWeek = this._fightWeek(breakdown);
        const laterWeek =
            Number.isFinite(session?.weekStart) && fightWeek !== undefined && fightWeek > session.weekStart;
        const thisWeek =
            (laterWeek ||
                seen === undefined ||
                !Number.isFinite(session?.weekStart) ||
                trialWeekStart(seen) === session.weekStart) &&
            !this._fromEarlierCycle(breakdown, session);
        return {
            ...(laterWeek && thisWeek ? { weekStart: fightWeek } : {}),
            encounter: thisWeek ? (breakdown?.encounter ?? null) : null,
            tier: breakdown?.tier ?? null,
            roster: thisWeek
                ? Object.values(breakdown?.roster || {})
                      .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
                      .filter((name) => typeof name === 'string' && name)
                : [],
            participants: thisWeek ? (breakdown?.participants ?? null) : null,
            cycleAt: thisWeek ? trialCycleAnchor(breakdown) : null,
        };
    }

    /**
     * Put the game's own totals into the pending session, once.
     *
     * Only for the trial the session recorded — the breakdown's encounter must
     * match the one folded — and only for the character that recorded it. The
     * final snapshot is replaced, so the finished-trial rows drawn from it and
     * the ledger fold read the same figures.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {number} at - Clock
     * @returns {boolean} Whether totals were applied
     */
    _applyReported(breakdown, at) {
        const pending = this.pendingReconcile;
        if (!pending) return false;

        const reported = breakdown?.reported;
        if (!reported || typeof reported !== 'object' || !Object.keys(reported).length) return false;

        if (pending.characterId !== (dataManager.getCurrentCharacterId?.() ?? null)) {
            this.pendingReconcile = null;
            return false;
        }
        const encounter = breakdown?.encounter ?? null;
        if (pending.context.encounter && encounter !== pending.context.encounter) return false;
        // A skilling session knows no encounter, and last week's (or on the test server yesterday's) totals are not its own
        if (this._staleFight(breakdown, pending.session)) return false;
        // Nor a later week's fight, unless the fold was filed under that week: its encounter would land in this one
        const fightWeek = this._fightWeek(breakdown);
        const foldWeek = this._foldWeek(pending);
        const movedOn = Number.isFinite(pending.context?.weekStart);
        if (fightWeek !== undefined && (fightWeek > foldWeek || (movedOn && fightWeek < foldWeek))) return false;

        const snapshots = pending.session.snapshots || (pending.session.snapshots = []);
        const last = snapshots[snapshots.length - 1] || null;
        if (last?.basis === 'game') {
            this.pendingReconcile = null;
            return false;
        }

        const patched = reconcileSnapshot(last, reported, at);
        if (last) snapshots[snapshots.length - 1] = patched;
        else snapshots.push(patched);
        pending.session.reconciledAt = at;
        if (!pending.context.encounter) pending.context.encounter = encounter;

        this.pendingReconcile = null;
        return true;
    }

    /**
     * Mark a pending fold as waiting on a trial the game itself declared over.
     *
     * Only for the trial the fold recorded, where it knows which that was.
     *
     * @param {Object} pending - `pendingReconcile`
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @returns {boolean} Whether the mark is new
     */
    _noteGameEnded(pending, breakdown) {
        if (!pending || pending.gameEnded) return false;
        if (breakdown?.endedByGame !== true || !Number.isFinite(breakdown?.endedAt)) return false;
        const encounter = pending.context?.encounter;
        if (encounter && breakdown.encounter && breakdown.encounter !== encounter) return false;
        pending.gameEnded = true;
        return true;
    }

    /**
     * Whether a closed session may still take the game's totals.
     *
     * {@link RECONCILE_WAIT_MS} from whichever is later, the close or the
     * game's own end, as always. Past it, a fold that knows which trial it
     * recorded, and whose trial the game declared over, keeps waiting for the
     * rest of that trial week: the game sends its totals only when somebody
     * opens its Combat Trial Stats panel, which can be minutes after the end or
     * never. The wait ends early once the breakdown holds another fight — a
     * fight running again, or a different encounter — and the damage module
     * only pairs stats with the fight it holds, so a copy for a different fight
     * never reaches `reported` either.
     *
     * @param {Object} pending - `pendingReconcile`
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {number} now - Clock
     * @returns {boolean}
     */
    _pendingStillOpen(pending, breakdown, now) {
        const endedAt = Number.isFinite(breakdown?.endedAt) ? breakdown.endedAt : 0;
        if (now - Math.max(pending.armedAt, endedAt) <= RECONCILE_WAIT_MS) return true;

        const encounter = pending.context?.encounter;
        if (!pending.gameEnded || !encounter) return false;
        if (trialWeekStart(now) !== this._foldWeek(pending)) return false;
        if (breakdown?.active && !Number.isFinite(breakdown?.endedAt)) return false;
        return !breakdown?.encounter || breakdown.encounter === encounter;
    }

    /**
     * Apply the game's totals to the last closed session if they have landed,
     * and correct the ledger fold with them.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {number} now - Clock
     */
    _reconcilePending(breakdown, now) {
        const pending = this.pendingReconcile;
        if (!pending) return;

        // Written down the moment it is learned, so a reload can keep waiting too
        if (this._noteGameEnded(pending, breakdown) && this.session) this._persist();
        if (!this._pendingStillOpen(pending, breakdown, now)) {
            this.pendingReconcile = null;
            // Nothing left waiting on this guild's key; written down so a
            // reload does not keep resuming a wait that already expired
            if (this.session) this._persist();
            return;
        }
        if (!this._applyReported(breakdown, now)) return;

        // `this.session` is always what gets persisted, whether or not it is
        // the one the fold just patched — and `pendingReconcile` is null
        // either way now, so this is always worth writing down
        this._persist();
        this._accrue(pending, breakdown);
    }

    /**
     * Fold a finished session into the long-lived attendance ledger.
     *
     * The archive in `guild-trials-store.js` keeps four cycles; the ledger keeps
     * half a year of one small row per member. Written when a session closes,
     * and once more if the game's own totals land afterwards — the ledger
     * replaces the stream fold with them rather than adding a second trial.
     *
     * Not awaited by `stop`, and `async` so that its own `catch` covers a
     * rejection as well as a throw: every failure here is the ledger's own, and
     * a table with a hole in it must never be the reason a recording fails to be
     * saved — nor an unhandled rejection on the page.
     *
     * @param {Object} fold - `{session, context, guildName, characterId}`, as armed by `stop`
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`, read by the caller
     * @returns {Promise<void>}
     * @private
     */
    async _accrue(fold, breakdown) {
        try {
            // The ledger is its own setting, and a player who switched it off
            // was switching off the record, not merely the panel that reads it.
            // Writing half a year of per-member rows for somebody who asked for
            // none is the one thing the setting exists to prevent
            if (!config.getSetting('guildTrialLedger')) return;
            if (!fold?.session) return;

            await recordFinishedTrial({
                session: fold.session,
                guildName: fold.guildName,
                characterId: fold.characterId,
                ...fold.context,
                // The session learned its cycle while the fight was held; the
                // breakdown at the close may already describe nothing. Not for a
                // fold filed under a later week: the session's cycle is its own week's
                cycleAt: Number.isFinite(fold.context?.weekStart)
                    ? (fold.context.cycleAt ?? null)
                    : (fold.context?.cycleAt ?? fold.session.cycleAt ?? null),
                participation: this._participation(breakdown, fold.session, fold.context?.weekStart),
                retry: true,
                stillWanted: () => Boolean(config.getSetting('guildTrialLedger')),
            });
        } catch (error) {
            console.error('[GuildTrialRecorder] Folding the session into the ledger failed:', error);
        }
    }

    /**
     * Who took part in the cycle's trials, including the ones nobody watched.
     *
     * A cycle runs several trials at once and this client can spectate one of
     * them, so the fight that just ended says nothing whatsoever about the
     * members of the others. Two sources do, and neither needs a tab open:
     *
     * - **The sign-up sheet**, off every guild character's
     *   `signedUpSkillingTrialHrid` / `signedUpCombatTrialHrid`, which the XP
     *   tracker keeps current for the whole guild. Signing up *is* taking part:
     *   the game auto-places a signed-up character into their trial's fight.
     * - **The server's own end-of-trial stats**, per encounter, as
     *   `guild-trial-damage.js` stored them — every combat trial the message
     *   carried, the fights nobody here watched included, so the other boss
     *   fight's roster lands here off the wire alone.
     *
     * Missing sources are simply absent rather than empty: an empty roster
     * would claim the trial had nobody in it, which is the accusation this
     * whole path exists to stop making.
     *
     * @param {Object} breakdown - `guildTrialDamage.breakdown()`
     * @param {Object} [session] - The session being folded, for its trial week
     * @param {number} [filedWeek] - The later week the fold is filed under, where its fight moved it
     * @returns {Object|null} Trial key → roster, or null when nothing states one
     * @private
     */
    _participation(breakdown, session = this.session, filedWeek = undefined) {
        try {
            const at = Date.now();
            const participation = signupParticipation(guildXPTracker.getMemberList?.() || [], {
                currentWeek: guildXPTracker.getCurrentWeekStartAt?.() || null,
                at,
            });

            // The stored stats deliberately outlive the weekly reset in memory
            // (the cycle archive is their last reader) — but a stale week's
            // roster folded into this cycle would settle attendance off last
            // week's fight, so only entries stamped inside this session's own
            // trial week count here.
            const week = Number.isFinite(filedWeek)
                ? filedWeek
                : Number.isFinite(session?.weekStart)
                  ? session.weekStart
                  : trialWeekStart(at);
            for (const [encounter, entry] of Object.entries(breakdown?.storedStats || {})) {
                const names = Object.keys(entry?.reported || {});
                if (!encounter || !names.length) continue;
                if (!Number.isFinite(entry?.at) || trialWeekStart(entry.at) !== week) continue;
                // The server's figures beat a sign-up sheet for the trial they
                // cover: they are what the trial actually credited. They are
                // joined by display name, though, and an id nothing could name
                // any more — a member renamed or gone from the guild by the
                // time the stats landed — is silently missing from them. A
                // signed-up member took part either way (the game auto-places
                // them), so the sheet's names are kept alongside rather than
                // replaced: dropping them would settle a credited member as
                // absent.
                const signed = participation[encounter]?.names || [];
                const combined = [...names];
                for (const name of signed) {
                    if (!combined.some((held) => held.toLowerCase() === name.toLowerCase())) combined.push(name);
                }
                participation[encounter] = { names: combined, source: 'stats', at };
            }

            return Object.keys(participation).length ? participation : null;
        } catch (error) {
            console.error('[GuildTrialRecorder] Reading the cycle’s participation failed:', error);
            return null;
        }
    }

    /**
     * Throw the session away and begin a fresh one.
     *
     * The panel's "end and start a new record" is this, and it is one gesture
     * rather than two so that the pair cannot be left half-done.
     *
     * @param {number} [at] - Clock
     * @returns {Object|null} The new session
     */
    restart(at = Date.now()) {
        this.stop('restarted', at);
        this.session = null;
        guildTrialDamage.reset();
        const session = this.start('button', at);
        if (session) this._noFold.add(session);
        return session;
    }

    /**
     * Something happened that only happens during a trial.
     * @param {string} kind - What was seen, for the export
     * @param {number} [at] - Clock
     */
    noteActivity(kind, at = Date.now()) {
        this.lastActivityAt = at;

        // Something is happening, so whatever the panel last said about the
        // cycle is out of date. Cleared rather than set to `live`: this module
        // does not read the page and will not claim to. Leaving a stale
        // `completed` here is what would make a session start and be stopped by
        // the watcher on the same tick, forever — which is exactly the gap
        // between a skilling hour ending and the combat hour beginning.
        this.phase = null;

        if (this.recording) return;
        if (!config.getSetting('guildTrialAutoRecord', true)) return;
        if (this._trialDeclaredOver(at)) return;
        this.start(kind, at);
    }

    /**
     * Whether the combat trial the damage module holds has already ended.
     *
     * A session opened over a finished trial snapshots that trial's whole
     * cumulative breakdown and folds it into the ledger again when it closes.
     * Ticks trailing in after `end_guild_battle`, a `guild_updated` saying
     * another party's fight is still running, and a tab reading all arrive
     * after the end, so while `endedAt` (or `endedByGame`) stands nothing may
     * arm a session by itself. The button still can.
     *
     * Bounded to the trial week the trial ended in: combat is the cycle's last
     * trial, a new fight clears `endedAt` in the damage module, and an
     * `endedAt` left in memory must not refuse next week's trials.
     *
     * @param {number} at - Clock
     * @returns {boolean} Whether auto-start is refused
     */
    _trialDeclaredOver(at) {
        const breakdown = this._breakdown();
        const endedAt = Number.isFinite(breakdown?.endedAt) ? breakdown.endedAt : null;
        if (endedAt === null && breakdown?.endedByGame !== true) return false;
        return trialWeekStart(endedAt ?? at) === trialWeekStart(at);
    }

    /**
     * Where the guild panel says the cycle is.
     *
     * The recorder cannot read the page itself and will not guess. A phase it
     * has never been told is `null`, and `null` is *not* permission to record —
     * which is the bug this exists for: a session was found running on a guild
     * whose weekly trials were not on at all, because "no status seen" was
     * being treated the same as "a trial is live".
     *
     * A cycle is two trials — a skilling hour and then a combat one — and the
     * lull between them reads as `completed` and then `scheduled`. That closes
     * the skilling session, which is right, and it must not stop the *next* one
     * from arming: `noteActivity` clears the phase the moment the combat hour
     * produces a reading or a fight, so the recorder rolls over into it without
     * anybody pressing anything. A session somebody started by hand is not
     * closed at all and simply spans both.
     *
     * @param {string|null} phase - `scheduled`, `live`, `completed` or null
     * @param {number} [at] - Clock
     */
    noteLifecycle(phase, at = Date.now()) {
        this.phase = phase || null;
        if (!this.recording) return;

        // A session somebody pressed Record for is theirs to stop
        if (this.session?.startedBy === 'button') return;
        if (this.phase && this.phase !== 'live') this.stop(`the trial is ${this.phase}`, at);
    }

    /** The watcher: arm on a trial fight, snapshot while recording, stop when it is over */
    _tick() {
        try {
            const now = Date.now();
            const breakdown = guildTrialDamage.breakdown?.();
            this._retryUnwritten();
            // Before anything can open a new session: the last one's fold is
            // corrected with the game's totals if they have landed
            this._reconcilePending(breakdown, now);
            // A fight the damage gate has armed is a trial by the gate's own
            // narrow test, which is evidence enough on its own
            if (breakdown?.active) this.noteActivity('trial-fight', now);

            if (!this.recording) {
                // A key that could not be read is tried again: for a session closed since then, which has not been
                // written yet, and otherwise for a stored one still waiting on the game's totals
                const key = trialSessionStorageKey(this.guildName, this.characterId);
                if (!this._readKeys.has(key)) {
                    if (this.session) this._persist();
                    else this._restoreFromStorage();
                }
                return;
            }

            this._snapshot(now);

            const automatic = this.session.startedBy !== 'button';

            // Silence is not evidence of anything. Readings only arrive while the
            // guild panel is open, so a player who closes it to go and forage
            // starves the recorder — and the ten-minute rule then stopped the
            // session they had started by hand, mid-trial, which is what was
            // reported. A gap in the data is a gap in the data; it is written
            // down rather than acted on.
            const quietFor = now - this.lastActivityAt;
            if (quietFor > GAP_AFTER_MS) this._noteGap(now, quietFor);

            // A session somebody pressed Record for stops when they say so. The
            // rules below are for the ones that armed themselves.
            // The hour is the trial's, not the session's: one armed partway through
            // the skilling hour is still open when the fight starts, and cutting it
            // there threw away every reading of the fight so far
            const fighting =
                Boolean(breakdown?.active) && !Number.isFinite(breakdown.endedAt) && breakdown.endedByGame !== true;
            const ranLong = now - this.session.startedAt > (automatic && !fighting ? TRIAL_ACTIVE_MS : MANUAL_MAX_MS);
            // …and even then, not while the panel says a trial is running: an
            // open trial with a shut panel is still an open trial
            const wentQuiet = automatic && this.phase !== 'live' && quietFor > IDLE_STOP_MS;
            const notRunning = automatic && !breakdown?.active && this.phase && this.phase !== 'live';

            if (ranLong || wentQuiet || notRunning) {
                this.stop(
                    ranLong
                        ? automatic
                            ? 'the hour a trial runs for elapsed'
                            : 'left recording for six hours'
                        : notRunning
                          ? `the trial is ${this.phase}`
                          : 'nothing seen',
                    now
                );
            } else this._persist();
        } catch (error) {
            console.error('[GuildTrialRecorder] Watching the trial failed:', error);
        }
    }

    /**
     * Write down that the data stopped arriving for a while.
     *
     * Expected rather than exceptional: nothing reaches this recorder while the
     * guild panel is shut, so a session that spans somebody going off to do
     * something else *will* have holes in it. A reader of the export should be
     * able to see where they are rather than reading a flat stretch as a trial
     * where nothing happened.
     *
     * @param {number} at - Clock
     * @param {number} quietFor - How long the silence has lasted
     */
    _noteGap(at, quietFor) {
        if (!this.session) return;
        const gaps = (this.session.gaps ||= []);
        const last = gaps[gaps.length - 1];

        // One gap, extended, rather than one per tick of the same silence
        if (last && at - last.to <= SNAPSHOT_MS * 2) {
            last.to = at;
            last.ms = last.to - last.from;
            return;
        }
        gaps.push({ from: at - quietFor, to: at, ms: quietFor });
        if (gaps.length > 50) gaps.shift();
    }

    /**
     * Take one snapshot, if there is anything in it worth keeping.
     * @param {number} at - Clock
     */
    _snapshot(at) {
        if (!this.session) return;

        const breakdown = guildTrialDamage.breakdown?.();

        // Remembered once known, and kept even past the trial ending — it is
        // this session's own identity now, for the next one to match itself
        // against if a reload cuts this one off before it is `stop()`-ped;
        // see `_takePriorSnapshots`
        if (!this.session.encounter || !Number.isFinite(this.session.cycleAt)) {
            const context = this._foldContext(breakdown, this.session);
            // A later week's fight is not this session's identity: the session stays filed under its own week
            const ownWeek = !Number.isFinite(context.weekStart);
            if (ownWeek && !this.session.encounter && context.encounter) this.session.encounter = context.encounter;
            if (ownWeek && !Number.isFinite(this.session.cycleAt) && Number.isFinite(context.cycleAt)) {
                this.session.cycleAt = context.cycleAt;
            }
        }

        if (!breakdown?.players?.length) return;
        // Last week's figures are not this week's trial, nor on the test server yesterday's this cycle's
        if (this._staleFight(breakdown, this.session)) return;

        const snapshot = thinBreakdown(breakdown, at);
        const previous = this.session.snapshots[this.session.snapshots.length - 1];
        // A trial nobody is fighting produces the same snapshot forever, and a
        // series of identical readings is not a series
        if (previous && previous.totalDamage === snapshot.totalDamage && previous.seconds === snapshot.seconds) return;

        this.session.snapshots.push(snapshot);
        if (this.session.snapshots.length > MAX_SNAPSHOTS) this.session.snapshots.shift();
    }

    /**
     * The pending reconcile as it goes to disk: a plain description of what
     * `stop()` armed, with its own copy of the session it is waiting to patch
     * rather than a live reference — `restart()` can move `this.session` on to
     * a new trial before the wait is over, and a reload has to have something
     * self-contained to resume either way.
     *
     * @returns {Object|null}
     */
    _pendingForStorage() {
        const pending = this.pendingReconcile;
        if (!pending) return null;
        return {
            session: pending.session,
            context: pending.context,
            guildName: pending.guildName,
            characterId: pending.characterId,
            armedAt: pending.armedAt,
            gameEnded: Boolean(pending.gameEnded),
        };
    }

    /**
     * A value read back from storage, whichever shape it was written in.
     *
     * Before persisting a pending reconcile, this key held a session object
     * directly. A value with its own `startedAt` is that older shape, read
     * back as a session with nothing pending — an install mid-upgrade loses
     * nothing, it just cannot resume a reconcile that was in flight the moment
     * it updated.
     *
     * @param {*} stored - Whatever `storage.get` answered with
     * @returns {{session: Object|null, pendingReconcile: Object|null}}
     */
    _unwrap(stored) {
        if (!stored || typeof stored !== 'object') return { session: null, pendingReconcile: null };
        if (Object.prototype.hasOwnProperty.call(stored, 'startedAt'))
            return { session: stored, pendingReconcile: null };
        return { session: stored.session || null, pendingReconcile: stored.pendingReconcile || null };
    }

    /**
     * Whether a persisted pending reconcile is still worth resuming.
     *
     * Same rule `_reconcilePending` applies on every tick: the game's totals
     * get {@link RECONCILE_WAIT_MS} from whichever is later, the close or the
     * game's own end, and past it the stream's figures stand. Read from disk
     * there is no live breakdown to ask for `endedAt`, so the session's own is
     * used instead — it is the same value the fold was armed with.
     *
     * @param {Object} pendingReconcile - As read back by `_unwrap`
     * @param {Object} session - The session it is waiting to patch
     * @returns {boolean}
     */
    _pendingIsFresh(pendingReconcile, session) {
        if (!pendingReconcile || !Number.isFinite(pendingReconcile.armedAt)) return false;
        const endedAt = Number.isFinite(session?.endedAt) ? session.endedAt : 0;
        if (Date.now() - Math.max(pendingReconcile.armedAt, endedAt) <= RECONCILE_WAIT_MS) return true;
        // A trial the game ended keeps waiting for its week — see `_pendingStillOpen`,
        // which the first tick after the reload applies against the live breakdown
        if (!pendingReconcile.gameEnded || !pendingReconcile.context?.encounter) return false;
        return trialWeekStart(Date.now()) === this._foldWeek({ ...pendingReconcile, session });
    }

    /**
     * Pick up whatever this guild's key held when the page last closed: a
     * reconcile still waiting on the game's totals, or a session that was
     * still open when it went away.
     *
     * Fired once from `initialize`, not awaited by it — see the call site for
     * why nothing here may race ahead of a session already started, or land
     * after this recorder has moved on to a different character or guild.
     *
     * @returns {Promise<void>}
     */
    async _restoreFromStorage() {
        const scopedCharacterId = this.characterId;
        const scopedGuildName = this.guildName;
        const key = trialSessionStorageKey(scopedGuildName, scopedCharacterId);
        try {
            const read = await this._readOnce(key, scopedGuildName, scopedCharacterId);
            // Stale by the time the read lands: a guild or character switch makes this read's answer moot
            if (this.characterId !== scopedCharacterId || this.guildName !== scopedGuildName) return;
            if (!read) return;
            // Already folded into the open session by whichever read got here first
            if (this.session && this._readKeys.has(key)) return;
            this._readKeys.add(key);

            const { session, pendingReconcile } = this._unwrap(read.value);
            if (!session) return;
            // The key is the guild's: an alt in the same guild may have written it last
            const owner = session.characterId ?? null;
            if (owner !== null && String(owner) !== String(this.characterId)) return;

            // A session already open (this one started, or its guild's name arrived, before the read did) takes
            // the stored one's series and waiting totals rather than replacing it
            if (this.session) {
                this._foldStored(this.session, session);
                this.pendingReconcile ??= this._resumablePending(pendingReconcile, session);
                return;
            }

            if (session.endedAt) {
                // Closed, and still waiting on the game's own totals when the
                // page went away: pick up exactly where the tab that stopped
                // it left off, so the stats can still patch the snapshot and
                // the ledger fold once when they arrive
                const pending = this._resumablePending(pendingReconcile, session);
                if (pending) {
                    this.session = pending.session;
                    this.pendingReconcile = pending;
                }
            } else {
                // Still open when the page went away: not resumed outright — a
                // fresh session is still what `start` makes — but its
                // snapshots seed the next one over the same trial
                this._priorSession = session;
            }
        } catch (error) {
            console.error('[GuildTrialRecorder] Restoring the saved session failed:', error);
        }
    }

    /**
     * A stored pending reconcile as `pendingReconcile` holds it, when it is still worth waiting on.
     * @param {Object|null} pendingReconcile - As read back by `_unwrap`
     * @param {Object} session - The session stored beside it
     * @returns {Object|null}
     * @private
     */
    _resumablePending(pendingReconcile, session) {
        if (!pendingReconcile || !this._pendingIsFresh(pendingReconcile, session)) return null;
        return {
            session: pendingReconcile.session || session,
            context: pendingReconcile.context,
            guildName: pendingReconcile.guildName,
            characterId: pendingReconcile.characterId,
            armedAt: pendingReconcile.armedAt,
            gameEnded: Boolean(pendingReconcile.gameEnded),
        };
    }

    /**
     * Put the series of a stored session that was still open into the one in hand, where both are one trial: the
     * same identity {@link _takePriorSnapshots} asks for. The session in hand keeps its own start.
     * @param {Object} session - The session in hand, changed in place
     * @param {Object} prior - The stored session
     * @private
     */
    _foldStored(session, prior) {
        if (!prior || prior.endedAt) return;
        // Its own stored copy holds nothing it does not
        if (prior.startedAt === session.startedAt) return;
        if (this._sameTrial(session, prior)) this._mergeSeries(session, prior);
    }

    /**
     * Whether two recordings are of one trial, so the later one may take the earlier one's series.
     * @param {Object} session - The later one
     * @param {Object} prior - The earlier one
     * @returns {boolean} False too for a session Restart began
     * @private
     */
    _sameTrial(session, prior) {
        if (this._noFold.has(session)) return false;
        if (!Number.isFinite(prior.weekStart) || prior.weekStart !== session.weekStart) return false;
        if (prior.encounter && session.encounter && prior.encounter !== session.encounter) return false;
        return !isTestServer() || sameTrialCycle(prior.cycleAt, session.cycleAt ?? session.startedAt);
    }

    /**
     * @param {Object} session - Changed in place
     * @param {Object} prior - Whose snapshots, gaps and identity it takes
     * @private
     */
    _mergeSeries(session, prior) {
        const held = session.snapshots || [];
        const times = new Set(held.map((snapshot) => snapshot.t));
        const stored = (prior.snapshots || []).filter((snapshot) => !times.has(snapshot?.t));
        session.snapshots = [...stored, ...held].sort((a, b) => a.t - b.t).slice(-MAX_SNAPSHOTS);
        if (prior.gaps?.length) {
            const gaps = new Map([...prior.gaps, ...(session.gaps || [])].map((gap) => [gap.from, gap]));
            session.gaps = [...gaps.values()].sort((a, b) => a.from - b.from).slice(-50);
        }
        session.encounter ??= prior.encounter ?? null;
        session.cycleAt ??= prior.cycleAt ?? null;
    }

    /**
     * One read of a key, shared by whoever asks while it is out. A record storage reports as damaged never reads
     * again, so it is answered as absent and may be written; a read that merely failed is tried again, for good.
     * Recordings held for the key are settled into what is answered.
     *
     * @param {string} key - The character's key
     * @param {string|null} guildName - Guild whose key to read
     * @param {string|number|null} characterId - Character whose key to read
     * @returns {Promise<{value: *}|null>} The read, or null when it could not be made
     * @private
     */
    _readOnce(key, guildName, characterId) {
        let reading = this._reads.get(key);
        if (!reading) {
            reading = (async () => {
                try {
                    let read = await this._readStoredSession(guildName, characterId);
                    if (!read && this._isDamaged(guildName, characterId)) read = { value: null };
                    return read && (await this._settleUnwritten(key, characterId, read.value));
                } catch (error) {
                    console.error('[GuildTrialRecorder] Reading the stored session failed:', error);
                    return null;
                } finally {
                    this._reads.delete(key);
                }
            })();
            this._reads.set(key, reading);
        }
        return reading;
    }

    /**
     * @param {string|null} guildName - Guild whose key failed to read
     * @param {string|number|null} characterId - Character whose key failed to read
     * @returns {boolean} Whether storage lists it, or the shared key read with it, as damaged on disk
     * @private
     */
    _isDamaged(guildName, characterId) {
        const keys = [
            trialSessionStorageKey(guildName, characterId),
            legacyTrialSessionStorageKey(guildName, characterId),
        ];
        return (storage.damagedRecords?.() || []).some(
            (entry) => entry.store === STORE_NAME && keys.includes(entry.key)
        );
    }

    /**
     * Keep a recording whose key could not be read, in place of an earlier copy of it.
     * @param {{key: string, session: Object}} entry - As held in `_unwritten`
     * @private
     */
    _hold(entry) {
        this._release(entry.key, entry.session);
        this._unwritten.push(entry);
        if (this._unwritten.length > MAX_UNWRITTEN) this._unwritten.shift();
    }

    /** Forget the held copy of a session */
    _release(key, session) {
        this._unwritten = this._unwritten.filter(
            (entry) => entry.key !== key || entry.session.startedAt !== session.startedAt
        );
    }

    /** Try the held recordings' keys again; a read that works settles them */
    _retryUnwritten() {
        for (const { key, guildName, characterId } of this._unwritten) this._readOnce(key, guildName, characterId);
    }

    /**
     * Put the recordings held for a key together with what it holds. A newer recording is never written over: an
     * older held one of the same trial gives it its series, and one of another trial is dropped. Decided inside the
     * write, since another tab can save a newer one after the read; and held until the write is on disk.
     *
     * @param {string} key - The key just read
     * @param {string|number|null} characterId - Whose key it is
     * @param {*} value - What the read answered, or null
     * @returns {Promise<{value: *}|null>} What the key holds now, or null when the write did not land
     * @private
     */
    async _settleUnwritten(key, characterId, value) {
        // The session in hand of a running recorder is written by `_persist`
        const due = this._unwritten.filter(
            (entry) => entry.key === key && !(this.initialized && entry.session === this.session)
        );
        if (!due.length) return { value };

        const live = trialSessionStorageKey(this.guildName, this.characterId) === key ? this.session : null;
        const older = due.filter(({ session }) => live && live !== session && live.startedAt >= session.startedAt);
        for (const { session } of older) if (this._sameTrial(live, session)) this._mergeSeries(live, session);
        const release = (entries) => {
            this._unwritten = this._unwritten.filter((entry) => !entries.includes(entry));
        };
        release(older);

        const rest = due.filter((entry) => !older.includes(entry));
        if (!rest.length) return { value };
        // Nothing stored under the character's own key: `value` can still be the guild's old shared record
        const settle = (current) => this._settledRecord(rest, characterId, current ?? value);
        // A damaged record cannot be read inside the write either, and is written over
        const damaged = (storage.damagedRecords?.() || []).some((e) => e.store === STORE_NAME && e.key === key);
        let settled;
        if (damaged) {
            const record = settle(null);
            settled = (await storage.set(key, record, STORE_NAME, true)) ? { value: record } : null;
        } else {
            const result = await storage.update(key, settle, STORE_NAME);
            settled = result && { value: result.value ?? value };
        }
        if (settled) release(rest);
        return settled;
    }

    /**
     * What a key should hold once held recordings are put with its record.
     * @param {Array<{session: Object, pending: Object|null}>} entries - The held recordings
     * @param {string|number|null} characterId - Whose key it is
     * @param {*} value - What it holds
     * @returns {Object|undefined} Undefined when what it holds stays as it is
     * @private
     */
    _settledRecord(entries, characterId, value) {
        let record = this._unwrap(value);
        let changed = false;
        for (const { session, pending } of entries) {
            const owner = record.session?.characterId ?? null;
            const stored = owner === null || String(owner) === String(characterId) ? record.session : null;
            if (stored && stored.startedAt > session.startedAt) {
                if (!this._sameTrial(stored, session)) continue;
                this._mergeSeries(stored, session);
            } else {
                if (stored) this._foldStored(session, stored);
                const kept = stored ? this._resumablePending(record.pendingReconcile, stored) : null;
                record = { session, pendingReconcile: pending ?? kept };
            }
            changed = true;
        }
        return changed ? record : undefined;
    }

    /**
     * What a character's key holds. A character with no key of its own yet (nothing written since sessions went
     * per character) is answered from the guild's old shared key instead, when that key's session is nobody
     * else's. That key is only read: left where it is for an older build, and never written back, so a capture
     * made since is never replaced by it.
     *
     * @param {string|null} guildName - Guild whose key to read, fixed by the caller before any await
     * @param {string|number|null} characterId - Character whose key to read, fixed likewise
     * @returns {Promise<{value: *}|null>} `value` is null when nothing is stored; the answer itself is null when
     *   the read failed
     */
    async _readStoredSession(guildName, characterId) {
        const own = await storage.tryGet(trialSessionStorageKey(guildName, characterId), STORE_NAME);
        if (!own) return null;
        if (own.found) return { value: own.value };
        const legacyKey = legacyTrialSessionStorageKey(guildName, characterId);
        if (!legacyKey) return { value: null };
        const shared = await storage.tryGet(legacyKey, STORE_NAME);
        if (!shared) return null;
        const value = shared.found ? shared.value : null;
        const owner = this._unwrap(value).session?.characterId ?? null;
        return { value: owner !== null && String(owner) !== String(characterId) ? null : value };
    }

    /**
     * Write the session down, and whatever is still waiting on the game's totals; not awaited by callers on the
     * render path.
     *
     * Nothing is written over a key that has not been read: a failed read looks like an empty one, and the write
     * would replace the series recorded before a reload. The read is tried again here, and what it finds is
     * folded into what is written.
     */
    async _persist() {
        try {
            const session = this.session;
            if (!session) return;
            const guildName = this.guildName;
            const characterId = this.characterId;
            const key = trialSessionStorageKey(guildName, characterId);
            let pending = this._pendingForStorage();

            if (!this._readKeys.has(key)) {
                const read = await this._readOnce(key, guildName, characterId);
                const current = this.guildName === guildName && this.characterId === characterId;
                // Another read sharing this one may have folded it in already
                if (read && !this._readKeys.has(key)) {
                    const stored = this._unwrap(read.value);
                    const owner = stored.session?.characterId ?? null;
                    if (stored.session && (owner === null || String(owner) === String(characterId))) {
                        this._foldStored(session, stored.session);
                        const resumed = this._resumablePending(stored.pendingReconcile, stored.session);
                        if (current) this.pendingReconcile ??= resumed;
                        else pending ??= resumed;
                    }
                    this._readKeys.add(key);
                } else if (!this._readKeys.has(key)) {
                    this._hold({ key, session, pending, guildName, characterId });
                    return;
                }
                // A later session has this key now, and writes it itself
                if (current && this.session && this.session !== session) return;
                if (current && this.session) pending = this._pendingForStorage();
            }

            const saved = await storage.set(key, { session, pendingReconcile: pending }, STORE_NAME);
            // Refused: kept, since the session may be gone from here by the next tick
            if (saved === false) this._hold({ key, session, pending, guildName, characterId });
            else this._release(key, session);
        } catch (error) {
            console.error('[GuildTrialRecorder] Saving the session failed:', error);
        }
    }

    /**
     * The session in hand, or the last one written down.
     * @returns {Promise<Object|null>} A session
     */
    async loadSession() {
        if (this.session) return this.session;
        try {
            const read = await this._readStoredSession(this.guildName, this.characterId);
            return this._unwrap(read?.value).session;
        } catch (error) {
            console.error('[GuildTrialRecorder] Reading the session failed:', error);
            return null;
        }
    }
}

const guildTrialRecorder = new GuildTrialRecorder();

/**
 * Everything the trials feature knows right now, as one object.
 *
 * The single builder behind both the console helper and the panel's download
 * button — the two used to be one function in the chat commands file, which is
 * where a button could not reach it.
 *
 * Additive only: every field the previous export had is still here under the
 * same name, so a bundle saved by an older build and one saved by this one can
 * be read by the same reader.
 *
 * @param {Object} [options] - Injectables, for tests
 * @param {string|null} [options.guildName] - The key the record is stored under
 * @returns {Promise<Object>} The bundle
 */
export async function buildTrialExport({ guildName = null } = {}) {
    const characterId = dataManager.getCurrentCharacterId?.() ?? null;
    const scopeVersion = guildTrialRecorder.exportScopeVersion;
    // The simulator's inputs ride along only while it is on, and only for this
    // week's signups: the rest of the guild's cached profiles are no part of the trial
    const signups =
        config.getSetting('guildTrialSim') === true
            ? trialSignupRoster(guildXPTracker).map((row) => ({ characterID: row.characterId, name: row.name }))
            : null;
    if (
        guildTrialRecorder.pendingGuildAdoption !== null ||
        (guildName && guildTrialRecorder.guildName && guildName !== guildTrialRecorder.guildName)
    )
        throw new Error('Guild or character changed during export. Export again on the current guild.');
    const record = await loadTrialRecord(guildName, Date.now(), characterId);
    const loadouts = characterId ? await loadLoadouts(characterId) : null;
    const trialDamage = guildTrialDamage.breakdown?.() ?? null;
    const session = await guildTrialRecorder.loadSession();
    const host = typeof location !== 'undefined' ? location.hostname || null : null;
    const simulationInputs = signups ? await captureTrialSimulationInputs(characterId, signups) : null;
    if (
        (dataManager.getCurrentCharacterId?.() ?? null) !== characterId ||
        guildTrialRecorder.exportScopeVersion !== scopeVersion ||
        guildTrialRecorder.pendingGuildAdoption !== null
    ) {
        throw new Error('Guild or character changed during export. Export again on the current guild.');
    }

    return {
        // Which reader this bundle is for, which script produced it, and
        // against which server — live and test do not share balance
        format: 'toolasha-guild-trial',
        version: 1,
        toolashaVersion: scriptVersion(),
        host,
        isTestServer: host ? isTestServer(host) : null,
        exportedAt: new Date().toISOString(),
        guildName,
        characterId,
        record,
        loadouts,
        trialDamage,
        // New, and additive: the session the recorder kept, a statement of what
        // the battle feed can and cannot say about a player, and the members'
        // skill levels the profile cycler has collected — which is the only
        // source a skilling trial's forecast has
        session,
        coverage: supportCoverage(),
        memberSkills: guildMemberSkills.all?.() ?? {},
        // What the socket said about the skilling half — the pool, the tier, the
        // participants and the per-tier personal figures, none of which needed a
        // tab to be open
        trialSkilling: guildTrialSkilling.snapshot?.() ?? null,
        // The game's own post-trial Stats modal, per combat trial, where it has
        // been opened — the authoritative per-member damage/healing/damage-taken
        trialStatsModal: guildTrialStatsModal.snapshot?.() ?? {},
        // The game's own end-of-trial stats off the wire (`guild_trial_stats_updated`)
        // paired with the live measurement, per player: what we measured vs what
        // the server credited, and how far apart. Survives a refresh for the week.
        statsComparison: compareTrialStats({
            reported: trialDamage?.reported,
            measured: trialDamage?.reportedMeasured,
        }),
        // Pairs this bundle with the opt-in raw diagnostic trace recorded
        // alongside it — the trace file carries the same id. Null when none.
        traceId: guildTrialTrace.activeTraceId?.() ?? null,
        // Coverage-aware: a partial session lists unknownAuras, never missingAuras
        trialAbilities: guildTrialAbilities.exportSnapshot?.() ?? null,
        // Only with the Trial Simulator on: dated raw View Loadout gear/triggers and
        // matching profile levels/houses/shrines for this week's signups, plus the
        // building context, kept before memory-only captures disappear.
        ...(simulationInputs ? { simulationInputs } : {}),
    };
}

/**
 * Whether a bundle has nothing in it worth keeping.
 *
 * An empty week returns a well-formed bundle with a fresh empty record and a null
 * session; a guild/character switch during the read requires a retry. A reader can
 * tell "we recorded nothing" from a bundle and cannot tell it from a missing
 * one — but it means a caller wanting to *say* whether there was anything has
 * to look. Four sources, because a week can have any one of them without the
 * others: a recorder session, the ladder's per-tile samples, and the finished
 * trials in its history, and newly collected trial loadouts before a run starts.
 *
 * @param {Object} bundle - From {@link buildTrialExport}
 * @returns {boolean} Whether nothing at all was recorded this week
 */
export function trialExportIsEmpty(bundle) {
    if (bundle?.session) return false;
    if (bundle?.simulationInputs?.viewLoadouts?.length) return false;
    const record = bundle?.record;
    if (!record) return true;
    if (Object.keys(record.tiles || {}).length) return false;
    return !(record.history || []).length;
}

/**
 * Download a bundle as a file.
 *
 * Returns the name it was saved under rather than a bare `true`, because a
 * caller that wants to tell the player where the file went cannot recompute it:
 * the timestamp is taken here, and a second `new Date()` outside would differ.
 *
 * @param {Object} bundle - From {@link buildTrialExport}
 * @returns {string|null} The filename the download was started under, or null when it failed
 */
export function downloadTrialExport(bundle) {
    try {
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        const filename = `toolasha-trial-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
        return filename;
    } catch (error) {
        console.error('[GuildTrialRecorder] Trial export download failed (data still returned):', error);
        return null;
    }
}

export default guildTrialRecorder;
export { guildTrialRecorder };
