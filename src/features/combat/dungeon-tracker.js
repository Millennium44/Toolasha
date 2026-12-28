/**
 * Dungeon Tracker Core
 * Tracks dungeon progress in real-time using WebSocket messages
 */

import webSocketHook from '../../core/websocket.js';
import dungeonTrackerStorage from './dungeon-tracker-storage.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { serverNow } from '../../core/server-clock.js';
import {
    DUNGEON_BATTLE_STARTED,
    DUNGEON_BATTLE_ENDED,
    DUNGEON_KEY_COUNTS,
    DUNGEON_PARTY_FAILED_RE,
} from '../../utils/game-text.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { characterKey, readScopedFrom, writeScoped } from '../../utils/character-key.js';
import { runningAction, runningCombatAction } from '../../utils/combat-actions.js';
import { assessRecoveredStart, RECOVERY_FALLBACK_MAX_MS } from './dungeon-pace.js';
import { dungeonChestItems } from '../../utils/dungeon-chest-luck.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import {
    chatStampGapMs,
    chatStampToDate,
    dashStampDayFirst,
    foldStampPeriod,
    resolveRepeatedHour,
} from '../../utils/locale-date-order.js';
import { recordingAttempts } from './dungeon-run-attempt-setting.js';
import { MIN_RECORDED_ATTEMPT_MS, RUN_RESULT_CANCEL, RUN_RESULT_FAIL } from '../../utils/dungeon-run-result.js';

/**
 * The date a DOM chat stamp means, from a match of the tracker's stamp regexes.
 *
 * All three read `[<first><sep><second> HH:MM:SS <AM/PM>]` into the same seven
 * groups, so they share one reading of it: the slash separator leaves the field
 * order to the game's locale (overruled by any field over 12), the dot separator
 * is day-first, the dash separator is in the locale's order as the game renders it but
 * follows the player's date format when Toolasha's chat timestamps rewrote it
 * (`dashStampDayFirst`), and the year is
 * whichever puts the stamp in the recent past.
 *
 * Only the DOM scans need this. The in-memory chat messages carry a real ISO
 * `t`, which has never been ambiguous.
 *
 * @param {RegExpMatchArray} match - Groups: first, separator, second, hour, minute, second, period
 * @returns {Date|null} The stamp's date, or null when no reading of it is one
 */
function stampFromMatch(match) {
    return chatStampToDate({
        first: parseInt(match[1], 10),
        second: parseInt(match[3], 10),
        ambiguousOrder: match[2] === '/',
        dayFirst: match[2] === '-' ? dashStampDayFirst() : true,
        hour: parseInt(match[4], 10),
        minute: parseInt(match[5], 10),
        sec: parseInt(match[6], 10),
        period: match[7],
    });
}

/**
 * The party the server says is in this fight, from a `new_battle` message.
 *
 * The only statement of a run's composition that does not depend on chat: the
 * "Key counts" messages can be missed (a page loaded mid-queue scrolls in after
 * them, and a chat channel can be muted), and a run with none of them used to be
 * indistinguishable from a solo run.
 *
 * @param {Object} data - `new_battle` message data
 * @returns {Array<string>|null} Character names, or null when the message did not say
 */
export function battlePartyNames(data) {
    const players = Array.isArray(data?.players) ? data.players : null;
    if (!players || players.length === 0) return null;

    const names = players.map((player) => player?.character?.name).filter((name) => typeof name === 'string' && name);
    return names.length === players.length ? names.sort() : null;
}

/**
 * The run currently under way, parked so a refresh mid-dungeon does not lose it.
 *
 * Scoped per character and resolved at each read and write — the user switches
 * characters without reloading, and restoring the market cow's half-finished
 * Chimerical Den onto the iron cow would invent a run that never happened. The
 * pre-scoping global value is discarded for the same reason.
 */
const IN_PROGRESS_KEY = 'dungeonTracker_inProgressRun';
const DISCARD_LEGACY = { migrate: 'discard' };

/**
 * How often the tracker stamps the wall clock to notice time the page did not run.
 *
 * One second is the same cadence the storage module's lost-tick heartbeat uses,
 * and it costs a subtraction per second. It is deliberately a separate, tiny
 * timer rather than a reach into `storage`'s instrumentation: that machinery is
 * private, keeps only its last twenty lost windows (a twelve-minute run outruns
 * that), and measures on the monotonic clock, whereas what matters here is how
 * much *wall* time the run's elapsed figure has quietly absorbed.
 */
const LOST_TIME_BEAT_MS = 1000;

/**
 * How much wall time the page must fail to account for before the gap is called
 * a sleep rather than an ordinary backgrounded tab.
 *
 * The old test was "was the tab ever hidden", which every alt-tab satisfied —
 * this machine logged over a thousand hidden/visible transitions in one session
 * — so every run the user looked away from was declared a hibernation. A tab
 * being hidden is not the signal; wall time the page never got to execute is.
 *
 * Two minutes because a hidden tab legitimately loses time too: Chrome's
 * intensive throttling wakes a background page's timers about once a minute, so
 * a perfectly healthy backgrounded run produces gaps of ~60s plus jitter.
 * Doubling that leaves no chance of throttling tripping the flag. A sleep
 * shorter than two minutes is not worth flagging anyway — the elapsed figure is
 * wall-clock arithmetic and stays correct across it; the flag exists for gaps
 * long enough that waves ran, or a whole run finished, unobserved.
 */
const LOST_TIME_SLEEP_MS = 120_000;

/**
 * How long a run may have been going before its start is taken to be another
 * run's, and the state dropped rather than carried on.
 *
 * The longest dungeon is 65 waves at about half a minute each, and a pause
 * behind another action is shifted out of the start (`resumeRun`), so a live
 * run's start is never hours old. One that is belongs to a run that ended
 * without the tracker seeing it end: a party action restarted over it, a
 * missed completion, a page left open overnight. Nothing else bounded that
 * age — a saved record's freshness is its last *write*, which every wave of
 * the wrongly-continued run refreshes — so a Sinister Circus run started
 * minutes earlier read "Elapsed: 1604:39". Three hours is several times any
 * real run, slow party or sleeping computer included.
 */
const MAX_PLAUSIBLE_RUN_MS = 3 * 60 * 60 * 1000;

/**
 * How long a run ended by the action feed, with no chat message to say why,
 * waits for that message. The party chat and the action feed are separate
 * messages whose order nothing guarantees.
 */
const UNSETTLED_END_WINDOW_MS = 30_000;

/** How long a finished party run waits for its reward Key counts after another action takes over. */
const COMPLETION_KEY_COUNT_GRACE_MS = 10_000;

/**
 * How many recent party messages the client-minus-server clock estimate is
 * taken over (see `chatClockOffset`). A short window, so a clock the system
 * corrects is followed rather than remembered.
 */
const CHAT_CLOCK_SAMPLES = 20;

/** Allowance for clock skew when a "Battle started" is judged against a run with no chat evidence yet. */
const SWITCH_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * How old a completion's key count may be and still open the next run.
 *
 * The anchor is carried from one run's completion "Key counts" to the next
 * run's wave 1, which in a repeating party action follows within seconds. An
 * anchor that waits longer was armed by a start that never happened: the
 * reported one was a Pirate Cove ready check canceled at 10:29 ("not ready",
 * then "Battle ended"), and it opened a Sinister Circus run with a different
 * party the next afternoon, banking a 1608-minute run. Without it the run's
 * anchor still comes from the chat scan, which bounds its own age.
 */
const NEXT_RUN_ANCHOR_MAX_MS = 5 * 60 * 1000;

/**
 * Whether an action is a combat action.
 * @param {Object|null} action - Queue entry
 * @returns {boolean} True for `/actions/combat/` hrids
 */
function isCombatAction(action) {
    return String(action?.actionHrid || '').startsWith('/actions/combat/');
}

/**
 * The combat action a `new_battle` belongs to.
 *
 * Normally the running combat action. But `dataManager` drops a finished action
 * only when an `actions_updated` says so — an `action_completed` carrying
 * `isDone: true` leaves its cached copy in place, unfinished — so the milking
 * action that displaced a dungeon can still sit at the front of the cached
 * queue when the dungeon's next battle arrives. A battle is proof that combat
 * is running, so when the front is not combat the battle is the front combat
 * action's. Only for that case is the queue narrowed before picking; see
 * `runningAction` for why narrowing first is wrong everywhere else.
 *
 * @param {Array<Object>|undefined} actions - The character action queue
 * @returns {Object|null} The combat action the battle belongs to, or null
 */
function battleCombatAction(actions) {
    if (!Array.isArray(actions)) return null;
    const running = runningCombatAction(actions);
    if (running) return running;
    const front = runningAction(actions);
    if (!front || isCombatAction(front)) return null;
    return runningCombatAction(actions.filter(isCombatAction));
}

/**
 * Whether an unfinished copy of a dungeon is still in the queue.
 * @param {Array<Object>} actions - The character action queue
 * @param {string} dungeonHrid - Dungeon action hrid
 * @returns {boolean} True when the dungeon is still queued
 */
function isQueued(actions, dungeonHrid) {
    return actions.some((action) => action && !action.isDone && action.actionHrid === dungeonHrid);
}

/**
 * What to add to a time read off this device's clock to put it on the server's.
 *
 * A party chat stamp is the server's time, and a run's own `startTime` is this device's. Judging one
 * against the other (how old an anchor is, how long a run has gone, how long it took) is only right
 * when the two clocks agree. On a device ten minutes fast every completion key count read as too old
 * to open the next run, and a run with no opening count had a start later than its end, so no party
 * run after the first was saved; four hours fast, every anchored run read as older than any run and
 * was dropped on each wave. Zero for a clock within a minute of the server (`serverNow`).
 *
 * @returns {number} Milliseconds, negative for a device running ahead
 */
function serverClockShift() {
    return serverNow() - Date.now();
}

/**
 * Who the in-progress record belongs to.
 * @returns {string|null} Character id, or null before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId?.() ?? null;
}

class DungeonTracker {
    constructor() {
        this.isTracking = false;
        this.isInitialized = false; // Guard flag
        this.currentRun = null;
        this.waveStartTime = null;
        this.lastWaveEndTime = null;
        this.waveTimes = [];
        this.updateCallbacks = [];
        this.pendingDungeonInfo = null; // Store dungeon info before tracking starts
        this.currentBattleId = null; // Current battle ID for persistence verification

        // Party message tracking for server-validated duration
        this.firstKeyCountTimestamp = null; // Timestamp from first "Key counts" message
        this.lastKeyCountTimestamp = null; // Timestamp from last "Key counts" message
        this.keyCountMessages = []; // Store all key count messages for this run
        this.pendingNextRunFirstKeyCount = null; // Carry last timestamp forward as next run's start
        this.battleStartedTimestamp = null; // Timestamp from "Battle started" message

        // A failed-or-canceled attempt not yet written: one the action feed
        // ended with no chat message saying how, or a cancel a "Party failed"
        // may still overrule (see `holdEnd`)
        this.unsettledEnd = null;

        // Arrival minus server stamp of recent party messages; see `chatClockOffset`
        this.chatClockSamples = [];

        // Character ID for data isolation
        this.characterId = null;

        // WebSocket message history (last 100 party messages for reliable timestamp capture)
        this.recentChatMessages = [];

        // Guard against restoring stale state after a completion
        // Set synchronously in completeDungeon() before async clearInProgressRun()
        this._lastCompletionTime = 0;

        // The last battle whose restore found nothing saved, as `{ owner, battleId }`.
        // A restore that comes back empty stays empty until something writes a
        // record, so repeating the read on every wave of the same battle only
        // costs transactions. Keyed on the character as well as the battle
        // because the two characters' records are different keys, and cleared by
        // `saveInProgressRun` — the only thing that can make an empty read
        // non-empty.
        this._emptyRestore = null;

        // True only when the run was picked back up from storage rather than started here.
        // A restored run never saw its own "Key counts" start message, so the next one it
        // sees is the completion; a run started here has that message still to come.
        this.restoredMidRun = false;

        // True when tracking picked the run up part-way through its waves — a
        // refresh at wave 48 of 65, say. Such a run has no true start time: its
        // `startTime` is when we noticed it, not when it began. Nothing derived
        // from that clock may be presented as the run's duration, and the run is
        // never banked to history. Distinct from `restoredMidRun`, which is a run
        // read back from its own saved record and *does* carry a real start.
        this.joinedMidRun = false;

        // Hibernation detection (for UI time label switching)
        this.hibernationDetected = false;
        // When the lost-time heartbeat last stamped the wall clock
        this._lastBeatAt = 0;
        this._lostTimeBeat = null;
        this.timerRegistry = createTimerRegistry();
        this._completionKeyCountGrace = null;
        this._expiredCompletionKeyCountCutoff = null;
        this.visibilityHandler = null;

        // Store handler references for cleanup
        this.handlers = {
            newBattle: null,
            actionCompleted: null,
            actionsUpdated: null,
            chatMessage: null,
        };
    }

    /**
     * Get character ID from URL
     * @returns {string|null} Character ID or null
     */
    getCharacterIdFromURL() {
        const urlParams = new URLSearchParams(window.location.search);
        return urlParams.get('characterId');
    }

    /**
     * Get namespaced storage key for this character
     * @param {string} key - Base key
     * @returns {string} Namespaced key
     */
    getCharacterKey(key) {
        if (!this.characterId) {
            return key;
        }
        return `${key}_${this.characterId}`;
    }

    /**
     * Check if an action is a dungeon action
     * @param {string} actionHrid - Action HRID to check
     * @returns {boolean} True if action is a dungeon
     */
    isDungeonAction(actionHrid) {
        if (!actionHrid || !actionHrid.startsWith('/actions/combat/')) {
            return false;
        }

        const actionDetails = dataManager.getActionDetails(actionHrid);
        return actionDetails?.combatZoneInfo?.isDungeon === true;
    }

    /**
     * Whether the running combat action rules this battle out as a dungeon's.
     *
     * The one check `startDungeon` makes before it bails ("this battle belongs
     * to a normal zone"), hoisted so `onNewBattle` can make it *before* paying
     * for a storage read. A normal zone's `new_battle` carries a wave number
     * like a dungeon's, so every wave of ordinary combat used to reach
     * `restoreInProgressRun` and read two keys to restore nothing — forever,
     * because `startDungeon` then bails without setting `isTracking`.
     *
     * No running action is *not* a rule-out: the queue can be unread when a
     * battle arrives, and `startDungeon` falls back to `pendingDungeonInfo`
     * there. Saying "not a dungeon" on a null would skip legitimate restores.
     *
     * @param {Object|null} running - The running combat action, or null
     * @returns {boolean} True only when the running action is known not to be a dungeon
     */
    isNonDungeonBattle(running) {
        return Boolean(running) && !this.isDungeonAction(running.actionHrid);
    }

    /**
     * Whether this run is one the character is running alone.
     *
     * Decided from the fight itself — `new_battle`'s `players` array, kept on
     * the run as `partyNames` — and never from chat, because chat is exactly
     * what this answer gates. A solo run posts no "Key counts" party messages,
     * so any such message in the log belongs to something else: another run,
     * another dungeon, another day. Believing one gave a Chimerical Den run
     * whose real length was about twelve minutes a displayed "Chat: 92:39",
     * measured from the moment the player had joined the party an hour and a
     * half earlier.
     *
     * Null `partyNames` is not solo. A run restored from a record that predates
     * the field, or started before any roster arrived, cannot say — and the
     * party behaviour is what it has always been, so that is what it keeps.
     *
     * @returns {boolean} True only when the fight said one player was in it
     */
    isSoloRun() {
        const names = this.currentRun?.partyNames;
        return Array.isArray(names) && names.length === 1;
    }

    /**
     * Whether the run in progress started longer ago than any real run takes.
     *
     * Judged on the oldest start the panel could measure from — the run's own
     * start, its recovered chat start, or its chat anchor — so no clock the
     * elapsed figure reads can be a day old. A paused run is judged by the
     * caller after it resumes, when the pause has been shifted out.
     *
     * Judged on the server's clock: the run's own start is this device's time
     * and the chat starts are the server's (see `serverClockShift`).
     *
     * @param {number} [now] - The time to judge at, on this device's clock
     * @returns {boolean} True when the run cannot be the one being fought
     */
    isRunImplausiblyOld(now = Date.now()) {
        const run = this.currentRun;
        if (!run) return false;
        const shift = serverClockShift();
        const ownStart = Number.isFinite(run.startTime) ? run.startTime + shift : null;
        const starts = [ownStart, run.recoveredStartTime, this.firstKeyCountTimestamp].filter(Number.isFinite);
        if (starts.length === 0) return false;
        return now + shift - Math.min(...starts) > MAX_PLAUSIBLE_RUN_MS;
    }

    /**
     * Whether a chat timestamp is recent enough to be this run's.
     *
     * The party chat log outlives the party: the reported case still held a
     * different dungeon's "Key counts" messages from two days before, and
     * nothing stopped the newest of them being adopted as this run's start.
     * `RECOVERY_FALLBACK_MAX_MS` is the bound the recovery path already uses for
     * the same judgement — no run of any dungeon in the game takes 45 minutes —
     * so a message older than that cannot belong to the run in front of us.
     *
     * @param {number|null} timestamp - Epoch milliseconds from a chat message
     * @returns {boolean} True when the stamp could be this run's
     */
    isFreshChatAnchor(timestamp) {
        if (!Number.isFinite(timestamp)) return false;
        // The stamp is the server's, so its age is read on the server's clock
        const age = serverNow() - timestamp;
        return age >= 0 && age <= RECOVERY_FALLBACK_MAX_MS;
    }

    /**
     * Save in-progress run to IndexedDB
     * @returns {Promise<boolean>} Success status
     */
    async saveInProgressRun() {
        if (!this.isTracking || !this.currentRun || !this.currentBattleId) {
            return false;
        }

        const stateToSave = {
            battleId: this.currentBattleId,
            dungeonHrid: this.currentRun.dungeonHrid,
            tier: this.currentRun.tier,
            startTime: this.currentRun.startTime,
            currentWave: this.currentRun.currentWave,
            maxWaves: this.currentRun.maxWaves,
            wavesCompleted: this.currentRun.wavesCompleted,
            waveTimes: [...this.waveTimes],
            timedWaves: this.currentRun.timedWaves,
            waveStartTime: this.waveStartTime?.getTime() || null,
            lastWaveEndTime: this.lastWaveEndTime,
            keyCountsMap: this.currentRun.keyCountsMap || {},
            lastUpdateTime: Date.now(),
            // Save timestamp tracking fields for completion detection
            firstKeyCountTimestamp: this.firstKeyCountTimestamp,
            lastKeyCountTimestamp: this.lastKeyCountTimestamp,
            battleStartedTimestamp: this.battleStartedTimestamp,
            keyCountMessages: this.keyCountMessages,
            hibernationDetected: this.hibernationDetected,
            // Carried so a refresh does not launder a partial run into a whole one
            joinedMidRun: this.currentRun.joinedMidRun === true,
            joinedAtWave: this.currentRun.joinedAtWave ?? null,
            // A partial run whose real start was recovered from party chat, and
            // the anchor it was recovered to. Saved so a second refresh restores
            // the recovery rather than re-deriving it against a chat log that has
            // since scrolled — the same message may no longer be there.
            startRecovered: this.currentRun.startRecovered === true,
            recoveredStartTime: this.currentRun.recoveredStartTime ?? null,
            // Who the server said was fighting; see `battlePartyNames`
            partyNames: this.currentRun.partyNames ?? null,
            // Set while another action has displaced the dungeon; see `pauseRun`
            pausedAt: this.currentRun.pausedAt ?? null,
            pausedMs: this.currentRun.pausedMs ?? 0,
            // Finished its last wave; the next run's wave 1 has begun; see onNewBattle
            awaitingKeyCount: this.currentRun.awaitingKeyCount === true,
            // The queued action the run started under; see onNewBattle's solo boundary
            actionId: this.currentRun.actionId ?? null,
        };

        // There is a record now, so "nothing saved" is no longer the answer for
        // anyone. Dropping the whole memo rather than matching it against this
        // battle keeps the invalidation on the safe side: a missed restore is a
        // far worse bug than a read this change was meant to save.
        this._emptyRestore = null;

        return writeScoped(IN_PROGRESS_KEY, stateToSave, 'settings', true);
    }

    /**
     * Guards shared by both restore paths: the mid-dungeon new_battle restore and the
     * page-load pickup. A saved record survives only when no completion just happened,
     * it names a battle (and the one being joined, when there is one to match), and it
     * is recent enough to still describe the run in front of us.
     * @param {Object|null} saved - Saved in-progress record
     *
     * Older versions saved a paused record when Start Now displaced a dungeon.
     * Its queued wave is stale: the dungeon restarts at wave 1 when it runs again,
     * so such a record cannot prove continuity and must never be restored.
     *
     * @param {Object|null} saved - Saved in-progress record
     * @param {number|null} [expectedBattleId] - Battle ID to match, or null to accept the record's own
     * @param {Object} [options]
     * @param {number|null} [options.resumeWave] - Wave of the battle a paused record would resume on
     * @returns {boolean} True when the record may be restored
     */
    canRestoreRecord(saved, expectedBattleId = null, { resumeWave = null } = {}) {
        if (!saved) {
            return false;
        }

        // Reject restore if a completion just happened (IndexedDB clear may still be in-flight)
        if (Date.now() - this._lastCompletionTime < 5000) {
            return false;
        }

        // A record with no battle to tie it to cannot be verified against anything
        if (saved.battleId === undefined || saved.battleId === null) {
            return false;
        }

        // A run older than any real one is not this run, however well the rest
        // matches. A paused record's start is judged at its pause: the time it
        // spent paused is shifted out of the start when it resumes.
        // Every start the panel could measure from is judged, as
        // `isRunImplausiblyOld` judges a live run: the reported record's own
        // start was minutes old while its chat anchor was the day before, and
        // the anchor is what the party elapsed figure reads.
        // The record's own start and its pause are this device's time and the
        // chat starts are the server's, so all are put on the server's clock.
        const shift = serverClockShift();
        const activeUntil = (Number.isFinite(saved.pausedAt) ? saved.pausedAt : Date.now()) + shift;
        const ownStart = Number.isFinite(saved.startTime) ? saved.startTime + shift : null;
        const starts = [ownStart, saved.recoveredStartTime, saved.firstKeyCountTimestamp].filter(Number.isFinite);
        if (starts.length > 0 && activeUntil - Math.min(...starts) > MAX_PLAUSIBLE_RUN_MS) {
            return false;
        }

        if (Number.isFinite(saved.pausedAt)) return false;

        // Waves only go up within a run. A battle below the saved wave is the
        // dungeon started over — a party action restarted, Start Now — and its
        // battle id proves nothing: a party action numbers its first run's
        // battle 1 every time it starts, so the old run's id matches the new one.
        if (Number.isFinite(resumeWave) && Number.isFinite(saved.currentWave) && resumeWave < saved.currentWave) {
            return false;
        }

        // A run that had cleared its last wave and was only waiting for its
        // completion key count is over: every battle after it is the next run's.
        if (saved.awaitingKeyCount === true) {
            return false;
        }

        // Verify battleId matches (same run)
        if (expectedBattleId !== null && saved.battleId !== expectedBattleId) {
            return false;
        }

        // Check staleness (older than 10 minutes = likely invalid)
        if (Date.now() - saved.lastUpdateTime > 10 * 60 * 1000) {
            return false;
        }

        return true;
    }

    /**
     * Restore in-progress run from IndexedDB
     * @param {number} currentBattleId - Current battle ID from new_battle message
     * @param {number|null} [wave] - Wave of that battle; a record saved on a later wave is refused
     * @returns {Promise<boolean>} True if restored successfully
     */
    async restoreInProgressRun(currentBattleId, wave = null) {
        // Whose record this is, fixed before the read. `readScoped` builds the
        // key now but the restore happens a storage round trip later, and the
        // feature's own `character_switching` → `cleanup()` cannot cancel a read
        // already running: it zeroes `isTracking` and `currentRun`, and this
        // continuation would set them straight back. The arriving character then
        // finds `checkForActiveDungeon()` returning early on `isTracking`, so
        // they never get their own restore, and the run that eventually
        // completes is written into *their* history with the departing
        // character's start time, wave times and key counts — a clear time they
        // never ran, permanently in the chart and the ROI board.
        const owner = currentOwner();

        // Already asked, for this character and this battle, and the answer was
        // "nothing saved". Only a write can change that, and `saveInProgressRun`
        // drops this memo when it makes one.
        if (
            this._emptyRestore &&
            this._emptyRestore.owner === owner &&
            this._emptyRestore.battleId === currentBattleId
        ) {
            return false;
        }

        // Both halves of the scoped read in one transaction. `readScoped` issues
        // the scoped `get` and then, when it comes back empty, a second `get` for
        // the legacy bare key — two readonly transactions per battle, and the
        // empty case is the common one, so the second one nearly always ran.
        const scopedKey = characterKey(IN_PROGRESS_KEY);
        const values = await storage.getMany([scopedKey, IN_PROGRESS_KEY], 'settings');
        // Verified before `readScopedFrom`, which recomputes `characterKey` from
        // whoever is logged in now: on a switch mid-read it would resolve the
        // arriving character's key against the departing character's batch.
        if (currentOwner() !== owner) return false;
        const saved = await readScopedFrom(IN_PROGRESS_KEY, values, 'settings', null, DISCARD_LEGACY);
        if (currentOwner() !== owner) return false;

        if (!saved) {
            this._emptyRestore = { owner, battleId: currentBattleId };
            return false; // No saved state
        }

        if (!this.canRestoreRecord(saved, currentBattleId, { resumeWave: wave })) {
            await this.clearInProgressRun();
            return false;
        }

        // Verify the saved dungeon is the action actually *running*. The queue is
        // insertion order, so "the first unfinished dungeon in the array" can be
        // one merely queued behind the fight in progress — restoring on that
        // resurrects a finished run, or attributes this fight to a dungeon the
        // character has not entered.
        const actions = dataManager.getCurrentActions();
        const running = runningCombatAction(actions);

        if (!running || !this.isDungeonAction(running.actionHrid) || running.actionHrid !== saved.dungeonHrid) {
            await this.clearInProgressRun();
            return false;
        }

        // The same dungeon under another queued action is another run (restarted, or
        // queued at another tier): a party numbers its battles from 1 again, so
        // the battle id above cannot tell the two apart. Only a record past wave 1
        // is judged: its id was confirmed by a later `new_battle`, while the one
        // stamped at the start can be the displaced action's (a restart's battle
        // arriving before `actions_updated`, or one kept as a resend)
        if (saved.currentWave > 1 && saved.actionId != null && running.id != null && saved.actionId !== running.id) {
            await this.clearInProgressRun();
            return false;
        }

        // Restore state
        this.isTracking = true;
        this.restoredMidRun = true;
        // The page-load arm has served its purpose, and `startDungeon` disarms the
        // same way. Left set, a wave-1 resend that carries no battleId reads as a
        // fresh start (see the `sameBattle || !this.pendingDungeonInfo` guard in
        // onNewBattle) and restarts the run this call just picked back up.
        this.pendingDungeonInfo = null;
        this.currentBattleId = saved.battleId;
        this.waveTimes = saved.waveTimes || [];
        this.waveStartTime = saved.waveStartTime ? new Date(saved.waveStartTime) : null;
        this.lastWaveEndTime = saved.lastWaveEndTime ?? null;

        // Restore timestamp tracking fields
        this.firstKeyCountTimestamp = saved.firstKeyCountTimestamp || null;
        this.lastKeyCountTimestamp = saved.lastKeyCountTimestamp || null;
        this.battleStartedTimestamp = saved.battleStartedTimestamp || null;
        this.keyCountMessages = saved.keyCountMessages || [];

        // Restore hibernation detection flag
        this.hibernationDetected = saved.hibernationDetected || false;

        // See the page-load restore: a restored record keeps whatever it was, and
        // a record of a run that started at wave 1 is not partial.
        this.joinedMidRun = saved.joinedMidRun === true;

        this.currentRun = {
            dungeonHrid: saved.dungeonHrid,
            tier: saved.tier,
            startTime: saved.startTime,
            currentWave: saved.currentWave,
            maxWaves: saved.maxWaves,
            wavesCompleted: saved.wavesCompleted,
            timedWaves: saved.timedWaves,
            keyCountsMap: saved.keyCountsMap || {},
            hibernationDetected: saved.hibernationDetected || false,
            joinedMidRun: saved.joinedMidRun === true,
            joinedAtWave: saved.joinedAtWave ?? null,
            startRecovered: saved.startRecovered === true,
            recoveredStartTime: saved.recoveredStartTime ?? null,
            partyNames: Array.isArray(saved.partyNames) ? [...saved.partyNames] : null,
            pausedAt: null,
            pausedMs: Number.isFinite(saved.pausedMs) ? saved.pausedMs : 0,
            awaitingKeyCount: saved.awaitingKeyCount === true,
            actionId: saved.actionId ?? null,
        };

        this.notifyUpdate();
        return true;
    }

    /**
     * Clear saved in-progress run from IndexedDB
     * @returns {Promise<boolean>} Success status
     */
    async clearInProgressRun() {
        return storage.delete(characterKey(IN_PROGRESS_KEY), 'settings');
    }

    /**
     * Initialize dungeon tracker
     */
    async initialize() {
        // Guard FIRST
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Get character ID from URL for data isolation
        this.characterId = this.getCharacterIdFromURL();

        // Create and store handler references for cleanup
        this.handlers.newBattle = (data) => this.onNewBattle(data);
        this.handlers.actionCompleted = (data) => this.onActionCompleted(data);
        this.handlers.actionsUpdated = (data) => this.onActionsUpdated(data);
        this.handlers.chatMessage = (data) => this.onChatMessage(data);

        // Listen for new_battle messages (wave start)
        webSocketHook.on('new_battle', this.handlers.newBattle);

        // Listen for action_completed messages (wave complete)
        webSocketHook.on('action_completed', this.handlers.actionCompleted);

        // Listen for actions_updated to detect flee/cancel
        webSocketHook.on('actions_updated', this.handlers.actionsUpdated);

        // Listen for party chat messages (for server-validated duration and battle started)
        webSocketHook.on('chat_message_received', this.handlers.chatMessage);

        // Setup hibernation detection using Visibility API
        this.setupHibernationDetection();

        // Check for active dungeon on page load and try to restore state
        this.timerRegistry.scheduleTimeout(() => this.checkForActiveDungeon(), 1000);

        if (this.characterSwitchingHandler) {
            dataManager.off('character_switching', this.characterSwitchingHandler);
        }
        this.characterSwitchingHandler = () => this.cleanup();
        dataManager.on('character_switching', this.characterSwitchingHandler);
    }

    /**
     * Watch for wall time the page failed to execute — a sleep, not a tab switch.
     *
     * A one-second heartbeat stamps the clock. A beat that comes back more than
     * {@link LOST_TIME_SLEEP_MS} late is time the page was not running at all,
     * which is what a suspended machine looks like from inside a script. The
     * `visibilitychange` listener only asks the same question a beat early, so
     * the panel says so the moment the user comes back rather than up to a
     * second later; being hidden is no longer evidence of anything by itself.
     *
     * Idempotent: a second call replaces the listener and leaves one heartbeat.
     * @returns {void}
     */
    setupHibernationDetection() {
        this._lastBeatAt = Date.now();

        const checkLostTime = () => {
            const now = Date.now();
            const lostMs = now - this._lastBeatAt - LOST_TIME_BEAT_MS;
            this._lastBeatAt = now;

            // A sleep while paused falls inside the gap `resumeRun` drops anyway
            if (lostMs < LOST_TIME_SLEEP_MS || !this.isTracking || this.isPaused()) {
                return;
            }

            this.hibernationDetected = true;
            if (this.currentRun) {
                this.currentRun.hibernationDetected = true;
            }
            this.notifyUpdate();
            this.saveInProgressRun(); // Persist flag to IndexedDB
        };

        if (this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
        }
        this.visibilityHandler = () => {
            if (!document.hidden) checkLostTime();
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);

        if (!this._lostTimeBeat) {
            this._lostTimeBeat = setInterval(checkLostTime, LOST_TIME_BEAT_MS);
            this.timerRegistry.registerInterval(this._lostTimeBeat, 'dungeon-tracker-lost-time');
        }
    }

    /**
     * Note the dungeon the character is running on page load, without restoring anything.
     *
     * Page load has no battle identity to check a saved record against: `battleId`
     * only ever arrives on a live `new_battle`. Matching on `dungeonHrid` alone was
     * not enough, because a repeating dungeon action keeps its hrid across run
     * boundaries — a reconnect or a hibernation blip shorter than the record's
     * ten-minute staleness bound, but longer than a ~35s wave, lands on a *new*
     * battle under the same hrid with the old run's record still reading fresh. The
     * old run's waves, wave times and key-count anchor were then grafted onto it,
     * and the pair of a pre-gap anchor with a post-gap completion banked as a
     * "validated" run of arbitrary length.
     *
     * So restoration is deferred, always, to the one path that can verify identity:
     * the next `new_battle` routes `!isTracking` through
     * `restoreInProgressRun(battleId)`, which checks the battle, the running action
     * and freshness before promoting the record, and clears it when it does not
     * match. The record is left untouched here for that check to read; nothing is
     * banked, timed or written in the meantime, and every handler that could touch
     * a run (`onKeyCountsMessage`, `onActionCompleted`, `onBattleEnded`,
     * `completeDungeon`, `scanExistingChatMessages` and through it
     * `recoverPartyStart`) already stands down while `isTracking` is false.
     *
     * The cost is the deferral window — at most one wave — during which the panel
     * shows `getPendingDungeon()`'s provisional card rather than the run.
     */
    checkForActiveDungeon() {
        // Check if already tracking (shouldn't be, but just in case)
        if (this.isTracking) {
            return;
        }

        // The dungeon the character is *running*, not the first one sitting in the
        // queue: a dungeon queued behind a normal zone (or behind another dungeon)
        // is not in progress, and arming on it starts a run that never began and
        // times it against somebody else's battles.
        const dungeonAction = runningCombatAction(dataManager.getCurrentActions());

        if (!dungeonAction || !this.isDungeonAction(dungeonAction.actionHrid)) {
            return;
        }

        this.pendingDungeonInfo = {
            dungeonHrid: dungeonAction.actionHrid,
            tier: dungeonAction.difficultyTier,
        };
        // A display-only announcement: no run, no start time, nothing written.
        // Waves run ~35s, so without this the panel is blank until the next one.
        this.notifyUpdate();
    }

    /**
     * The dungeon a "Battle started" party message names.
     * @param {Object} message - A `partyBattleStarted` chat message
     * @returns {string|null} Its `actionHrid`, or null when the metadata names none or is unreadable
     */
    battleStartedHrid(message) {
        try {
            const hrid = JSON.parse(message?.systemMetadata || '{}')?.actionHrid;
            return typeof hrid === 'string' && hrid ? hrid : null;
        } catch {
            return null;
        }
    }

    /**
     * The action named by the newest "Battle started" before a message.
     * A Key counts line belongs to that one: Battle started posts once per
     * queued party action and Key counts at every run start after it.
     * @param {Array<Object>} messages - Party chat messages in arrival order
     * @param {number} index - Index of the message to pair
     * @returns {string|null|undefined} The action HRID; null when that Battle started names none readable; undefined when none precedes
     */
    battleHridBefore(messages, index) {
        for (let i = index - 1; i >= 0; i--) {
            if (messages[i]?.m === 'systemChatMessage.partyBattleStarted') {
                return this.battleStartedHrid(messages[i]);
            }
        }
        return undefined;
    }

    /**
     * Scan existing chat messages for "Battle started" and "Key counts" (in case we joined mid-dungeon)
     */
    scanExistingChatMessages() {
        if (!this.isTracking) {
            return;
        }

        // A solo run posts no party messages, so nothing in the log is its own —
        // see `isSoloRun`. Scanning would hand it another run's key counts and,
        // worse, another run's start timestamp.
        if (this.isSoloRun()) {
            return;
        }

        try {
            let latestKeyCountsMap = null;
            let latestTimestamp = null;

            // FIRST: Try to find messages in memory (most reliable)
            //
            // A "Key counts" line is adopted only when the newest "Battle started"
            // before it names the dungeon being tracked: the game posts Battle
            // started once per queued action and Key counts at every run start
            // after it, so a Key counts line belongs to the Battle started before
            // it. Another dungeon's line within the freshness window would
            // otherwise become this run's roster. No Battle started before it,
            // or one that names no readable dungeon, is not a pairing: leave the
            // counts empty and the next live Key counts message fills them.
            const trackedHrid = this.currentRun?.dungeonHrid || null;
            if (this.recentChatMessages.length > 0) {
                for (let index = 0; index < this.recentChatMessages.length; index++) {
                    const message = this.recentChatMessages[index];
                    // Look for "Battle started" messages
                    if (message.m === 'systemChatMessage.partyBattleStarted') {
                        // Only this dungeon's start is this run's: the queue's start of
                        // another dungeon says nothing about when this one began
                        if (trackedHrid && this.battleStartedHrid(message) === trackedHrid) {
                            this.battleStartedTimestamp = new Date(message.t).getTime();
                        }
                    }

                    // Look for "Key counts" messages
                    if (message.m === 'systemChatMessage.partyKeyCount') {
                        if (!trackedHrid || this.battleHridBefore(this.recentChatMessages, index) !== trackedHrid) {
                            continue;
                        }
                        const timestamp = new Date(message.t).getTime();

                        // Parse key counts from systemMetadata
                        try {
                            const metadata = JSON.parse(message.systemMetadata || '{}');
                            const keyCountString = metadata.keyCountString || '';
                            const keyCountsMap = this.parseKeyCountsFromMessage(keyCountString);

                            if (Object.keys(keyCountsMap).length > 0) {
                                latestKeyCountsMap = keyCountsMap;
                                latestTimestamp = timestamp;
                            }
                        } catch (error) {
                            console.warn('[Dungeon Tracker] Failed to parse Key counts from message history:', error);
                        }
                    }
                }
            }

            // FALLBACK: If no messages in memory, scan DOM (for messages that arrived before script loaded)
            if (!latestKeyCountsMap) {
                const messages = document.querySelectorAll('[class*="ChatMessage_chatMessage"]');

                // The Battle started line carries the dungeon's display name, which a
                // non-English client localizes. A name that does not equal the tracked
                // dungeon's name pairs nothing; never guess across languages.
                const trackedName = trackedHrid ? dataManager.getActionDetails(trackedHrid)?.name || null : null;
                let domBattleName; // undefined until a Battle started line is seen

                // Scan all messages to find Battle started and most recent key counts
                for (const msg of messages) {
                    const text = msg.textContent || '';

                    // FILTER: Skip player messages
                    // Player messages carry the sender's name element; system messages
                    // carry only a timestamp. The game renamed ChatMessage_username to
                    // ChatMessage_name (with a CharacterName_* element inside) — match
                    // all spellings so the filter survives either direction.
                    const hasUsername =
                        msg.querySelector(
                            '[class*="ChatMessage_username"], [class*="ChatMessage_name"], [class*="CharacterName_"]'
                        ) !== null;
                    if (hasUsername) {
                        continue; // Skip player messages
                    }

                    // FALLBACK: Check if text starts with non-timestamp text followed by colon
                    if (/^[^[]+:/.test(text)) {
                        continue; // Skip player messages
                    }

                    // Look for "Battle started:" messages
                    if (text.includes(DUNGEON_BATTLE_STARTED)) {
                        // Try to extract timestamp
                        // Try to extract timestamp from message display format: [MM/DD HH:MM:SS AM/PM] or [DD-M HH:MM:SS]
                        const timestampMatch = foldStampPeriod(text).match(
                            /\[(\d{1,2})([-/])(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/
                        );

                        domBattleName = text.split(DUNGEON_BATTLE_STARTED)[1]?.split(']')[0]?.trim() || '';
                        const timestamp = timestampMatch && stampFromMatch(timestampMatch);
                        if (timestamp && trackedName && domBattleName === trackedName) {
                            this.battleStartedTimestamp = timestamp.getTime();
                        }
                    }

                    // Look for "Key counts:" messages
                    if (text.includes(DUNGEON_KEY_COUNTS)) {
                        if (!trackedName || domBattleName !== trackedName) {
                            continue;
                        }
                        // Parse the message
                        const keyCountsMap = this.parseKeyCountsFromMessage(text);

                        if (Object.keys(keyCountsMap).length > 0) {
                            // Try to extract timestamp from message display format:
                            // [MM/DD HH:MM:SS AM/PM], [DD-M HH:MM:SS], or [D.M. HH:MM:SS]
                            const timestampMatch = foldStampPeriod(text).match(
                                /\[(\d{1,2})([-/.])(\d{1,2})\.?\s+(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/
                            );

                            const timestamp = timestampMatch && stampFromMatch(timestampMatch);
                            if (timestamp) {
                                // Keep this as the latest (will be overwritten if we find a newer one)
                                latestKeyCountsMap = keyCountsMap;
                                latestTimestamp = timestamp.getTime();
                            } else {
                                console.warn(
                                    '[Dungeon Tracker] Found Key counts but could not parse timestamp from:',
                                    text.substring(0, 50)
                                );
                                latestKeyCountsMap = keyCountsMap;
                            }
                        }
                    }
                }
            }

            // A stamp older than a plausible run belongs to an earlier one — or,
            // in the reported case, to a different dungeon two days ago. Drop the
            // counts with it: they were that run's roster, not this one's.
            if (Number.isFinite(latestTimestamp) && !this.isFreshChatAnchor(latestTimestamp)) {
                latestKeyCountsMap = null;
                latestTimestamp = null;
            }

            // Update current run with the most recent key counts found
            if (latestKeyCountsMap && this.currentRun) {
                this.currentRun.keyCountsMap = latestKeyCountsMap;

                // The counts and the stamp fail independently: a DOM line whose
                // `[MM/DD ...]` prefix does not match leaves the map set and the stamp
                // null, and an in-memory message with an unreadable `t` leaves it NaN.
                // Neither may be written to the anchor. `null` is the sentinel a later
                // scan and `missedItsOwnStart` both test with `=== null`, and NaN
                // survives that test while failing every comparison after it, so a
                // NaN anchor silently stops the run banking at all.
                //
                // With no usable stamp the run carries no anchor: the next key count
                // is read as the completion against `currentRun.startTime` by
                // `onKeyCountsMessage`'s `missedItsOwnStart` fallback. No stamp is
                // synthesised here — `battleStartedTimestamp` marks the queue's first
                // battle, which in a queue of twenty runs is nineteen runs early, and
                // `Date.now()` is not when a message already on screen was drawn.
                const anchor = Number.isFinite(latestTimestamp) ? latestTimestamp : null;

                if (this.firstKeyCountTimestamp === null && anchor !== null) {
                    this.firstKeyCountTimestamp = anchor;
                    this.lastKeyCountTimestamp = anchor;

                    // Store this message for history
                    this.keyCountMessages.push({
                        timestamp: anchor,
                        keyCountsMap: latestKeyCountsMap,
                        text:
                            `${DUNGEON_KEY_COUNTS} ` +
                            Object.entries(latestKeyCountsMap)
                                .map(([name, count]) => `[${name} - ${count}]`)
                                .join(', '),
                    });
                }

                // A run picked up part-way through has no start of its own, but
                // in a party the anchor just found is the server's own timestamp
                // for one — see recoverPartyStart for when it may be believed.
                if (this.joinedMidRun && this.firstKeyCountTimestamp && !this.currentRun.startRecovered) {
                    this.recoverPartyStart();
                }

                this.notifyUpdate();
                this.saveInProgressRun(); // Persist to IndexedDB
            } else if (!this.currentRun) {
                console.warn('[Dungeon Tracker] Current run is null, cannot update');
            }
        } catch (error) {
            console.error('[Dungeon Tracker] Error scanning existing messages:', error);
        }
    }

    /**
     * Recover a partial party run's true start from the chat anchor.
     *
     * The anchor is a "Key counts" timestamp, not "Battle started": key counts
     * are what every banked party duration is already measured between, and in
     * a repeating dungeon the same key-count message ends one run and begins the
     * next (see `pendingNextRunFirstKeyCount`), so it marks a *run* boundary.
     * "Battle started" marks the party's combat action beginning, which in a
     * queue of twenty runs fires once, twenty runs ago.
     *
     * The newest key count in chat is normally this run's start — but not always,
     * so two history-derived checks stand in front of it (`assessRecoveredStart`).
     * When either refuses, nothing here changes: the run stays partial, shows
     * "Watched:", and is not banked, exactly as before this method existed.
     *
     * @returns {Promise<boolean>} True when the start was recovered
     */
    async recoverPartyStart() {
        const run = this.currentRun;
        if (!run || !this.joinedMidRun || run.startRecovered) {
            return false;
        }

        // Recovery is a party-chat mechanism; a solo run has no party timestamps
        // to recover from, only somebody else's.
        if (this.isSoloRun()) {
            return false;
        }

        const anchor = this.firstKeyCountTimestamp;
        if (!anchor || !this.isFreshChatAnchor(anchor)) {
            return false;
        }

        // Identity captured before the storage read and verified after it: a
        // character switch mid-await would otherwise stamp this character's run
        // with a verdict reached against somebody else's history, and write the
        // recovery onto whatever run has replaced it.
        const owner = currentOwner();
        const dungeonHrid = run.dungeonHrid;
        const dungeonName = dungeonTrackerStorage.getDungeonInfo(dungeonHrid)?.name ?? null;

        let runs = [];
        try {
            runs = (await dungeonTrackerStorage.getRunsForCharacter?.('mine')) || [];
        } catch (error) {
            console.warn('[Dungeon Tracker] Could not read history to check a recovered start:', error);
            return false;
        }

        if (currentOwner() !== owner) return false;
        if (this.currentRun !== run || !this.isTracking) return false;
        if (this.firstKeyCountTimestamp !== anchor) return false;

        const verdict = assessRecoveredStart({
            // The anchor is the server's stamp
            impliedElapsedMs: serverNow() - anchor,
            currentWave: run.currentWave,
            maxWaves: run.maxWaves,
            runs,
            dungeonName,
            tier: run.tier,
        });

        if (!verdict.credible) {
            console.info('[Dungeon Tracker] Chat anchor rejected as this run’s start:', verdict.reason);
            return false;
        }

        run.startRecovered = true;
        run.recoveredStartTime = anchor;
        this.notifyUpdate();
        this.saveInProgressRun();
        return true;
    }

    /**
     * Handle actions_updated message (detect flee/cancel and dungeon start)
     * @param {Object} data - actions_updated message data
     */
    onActionsUpdated(data) {
        // The action the game is actually running, by execution order. dataManager
        // folds `endCharacterActions` into its queue before emitting, so this is
        // already the post-update queue. Merely *queueing* a dungeon must not arm
        // the tracker: a dungeon added at position 2 while the character fights a
        // normal zone used to start a run there and then, timing it against the
        // zone's battles and showing the queued copy's tier.
        const runningNow = runningCombatAction(dataManager.getCurrentActions?.());

        // Disarm a pending dungeon the character is no longer running. Nothing
        // else does: `startDungeon` and `resetTracking` both clear it, but both
        // need a run, and the page-load provisional card is armed with no run
        // behind it. Cancel that dungeon and the panel went on naming it —
        // "waiting for next wave" — for the rest of the session.
        if (this.pendingDungeonInfo && runningNow?.actionHrid !== this.pendingDungeonInfo.dungeonHrid) {
            this.pendingDungeonInfo = null;
            this.notifyUpdate();
        }

        // Check if any dungeon action was added or removed
        if (data.endCharacterActions) {
            for (const action of data.endCharacterActions) {
                // Check if this is a dungeon action using explicit verification
                if (this.isDungeonAction(action.actionHrid)) {
                    if (action.isDone === false) {
                        // Only the running dungeon arms tracking, and it arms with its
                        // own tier — a second queued copy of the same dungeon at another
                        // tier must not overwrite it.
                        if (!runningNow || runningNow.actionHrid !== action.actionHrid) {
                            continue;
                        }

                        // Dungeon action is running - store info for when new_battle fires
                        // A queue update landing in the gap between two runs of
                        // the same action keeps the card saying so
                        const betweenRuns =
                            this.pendingDungeonInfo?.betweenRuns === true &&
                            this.pendingDungeonInfo.dungeonHrid === runningNow.actionHrid;
                        this.pendingDungeonInfo = {
                            dungeonHrid: runningNow.actionHrid,
                            tier: runningNow.difficultyTier,
                            ...(betweenRuns ? { betweenRuns: true } : {}),
                        };

                        // If already tracking (somehow), update immediately
                        if (this.isTracking && this.currentRun && !this.currentRun.dungeonHrid) {
                            this.currentRun.dungeonHrid = runningNow.actionHrid;
                            this.currentRun.tier = runningNow.difficultyTier;

                            const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(action.actionHrid);
                            if (dungeonInfo) {
                                this.currentRun.maxWaves = dungeonInfo.maxWaves;
                                this.notifyUpdate();
                            }
                        }
                    } else if (action.isDone === true && this.isTracking && this.currentRun) {
                        // Dungeon action marked as done (completion or flee).
                        // A *different* dungeon finishing or being dropped from the
                        // queue says nothing about the run in progress; ending on it
                        // would throw away a live run's waves and timings.
                        if (this.currentRun.dungeonHrid && this.currentRun.dungeonHrid !== action.actionHrid) {
                            continue;
                        }

                        // If we don't have dungeon info yet, grab it from this action
                        if (!this.currentRun.dungeonHrid) {
                            this.currentRun.dungeonHrid = action.actionHrid;
                            this.currentRun.tier = action.difficultyTier;

                            const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(action.actionHrid);
                            if (dungeonInfo) {
                                this.currentRun.maxWaves = dungeonInfo.maxWaves;
                                // Update UI with the name before resetting
                                this.notifyUpdate();
                            }
                        }

                        // Check if this was a successful completion or early exit
                        const allWavesCompleted =
                            this.currentRun.maxWaves && this.currentRun.wavesCompleted >= this.currentRun.maxWaves;

                        if (!allWavesCompleted) {
                            // Early exit (fled, died, or failed)
                            this.resetTracking(this.earlyExitAttempt());
                        }
                        // A party clear may still be waiting for its reward Key
                        // counts. Do not hold it forever if that message was lost.
                        if (allWavesCompleted) this.armCompletionKeyCountGrace();
                        return;
                    }
                }
            }
        }

        this.reconcileQueue(data);
    }

    /**
     * Whether the run is paused because another action displaced its dungeon.
     * @returns {boolean} True while a tracked run waits behind another action
     */
    isPaused() {
        return Boolean(this.isTracking && this.currentRun && Number.isFinite(this.currentRun.pausedAt));
    }

    /** Keep a finished party run available briefly for a delayed reward message. */
    armCompletionKeyCountGrace() {
        const run = this.currentRun;
        if (!this.isTracking || !run || !this.isFinalWaveCleared()) return;
        if (this._completionKeyCountGrace?.run === run) return;
        this.cancelCompletionKeyCountGrace();

        const timerId = this.timerRegistry.scheduleTimeout(
            () => {
                if (this._completionKeyCountGrace?.run !== run) return;
                this._completionKeyCountGrace = null;
                if (!this.isTracking || this.currentRun !== run) return;
                // The old run can post its completion count after this timeout
                // and after a successor has begun. Keep the timeout's server
                // time so that count cannot become the successor's start/end.
                const offset = this.chatClockOffset();
                if (offset !== null) {
                    this._expiredCompletionKeyCountCutoff = Date.now() - offset;
                } else if (
                    !run.joinedMidRun &&
                    Number.isFinite(run.startTime) &&
                    Number.isFinite(this.firstKeyCountTimestamp)
                ) {
                    // A restored run may have no in-memory chat samples. Its
                    // recorded local start and server-stamped opening count still
                    // give an approximate offset without sacrificing a genuine
                    // successor's first count when the old count never arrives.
                    this._expiredCompletionKeyCountCutoff = Date.now() - (run.startTime - this.firstKeyCountTimestamp);
                }
                // Without the party's completion message this cannot be validated
                // or banked as a clear, but it must stop blocking later combat.
                this.completeDungeon().catch((error) => {
                    console.error('[Dungeon Tracker] Could not settle a finished run without Key counts:', error);
                });
            },
            COMPLETION_KEY_COUNT_GRACE_MS,
            'dungeon-tracker-key-count-grace'
        );
        this._completionKeyCountGrace = { run, timerId };
    }

    /** Stop a pending grace timer when its run ends by another route. */
    cancelCompletionKeyCountGrace() {
        if (!this._completionKeyCountGrace) return;
        this.timerRegistry.cancelTimeout(this._completionKeyCountGrace.timerId);
        this._completionKeyCountGrace = null;
    }

    /**
     * Resume a paused run, leaving the pause out of every figure it produces.
     *
     * Every duration the tracker reports or banks is a difference against one of
     * these anchors (elapsed against the run's start or the party chat anchor, a
     * wave against the previous wave's end, the live wave against its start), so
     * moving each of them forward by the gap drops it from elapsed, wave times,
     * averages, pace and the banked run alike. The chat anchors move with the
     * rest, or a party duration would still span the pause.
     *
     * Does not notify or save; callers do both once the run is settled.
     *
     * @param {number} [now] - When the dungeon took the front again
     */
    resumeRun(now = Date.now()) {
        const run = this.currentRun;
        if (!run || !Number.isFinite(run.pausedAt)) return;

        const gap = Math.max(0, now - run.pausedAt);
        const previousStart = this.getInProgressRunStart();
        const shift = (value) => (Number.isFinite(value) ? value + gap : value);

        run.startTime = shift(run.startTime);
        run.recoveredStartTime = shift(run.recoveredStartTime);
        this.waveStartTime = this.waveStartTime ? new Date(this.waveStartTime.getTime() + gap) : null;
        this.lastWaveEndTime = shift(this.lastWaveEndTime);
        this.firstKeyCountTimestamp = shift(this.firstKeyCountTimestamp);
        this.lastKeyCountTimestamp = shift(this.lastKeyCountTimestamp);

        run.pausedAt = null;
        run.pausedMs = (run.pausedMs || 0) + gap;

        // The run is stamped with the shifted start; a "delete all" pressed mid-run recorded the old one
        const start = this.getInProgressRunStart();
        if (gap > 0 && start !== null) dungeonTrackerStorage.moveClearKeepStart?.(start, previousStart);
    }

    /**
     * Pause, resume or end the run to match the queue after an `actions_updated`.
     *
     * The displacing action must be one this message delivered. `dataManager`
     * leaves an action finished by `action_completed` cached as unfinished until
     * an `actions_updated` removes it, so a stale entry can sit at the front of a
     * queue the game is really running the dungeon from; only an action the
     * server has just sent is known to have taken the front.
     *
     * @param {Object} data - actions_updated message data
     */
    reconcileQueue(data) {
        if (!this.isTracking || !this.currentRun?.dungeonHrid) return;
        const actions = dataManager.getCurrentActions?.();
        if (!Array.isArray(actions)) return;

        const dungeonHrid = this.currentRun.dungeonHrid;
        const front = runningAction(actions);

        if (front?.actionHrid === dungeonHrid) {
            if (!this.isPaused()) return;
            // A legacy paused run cannot be revived from this queue row: its
            // wave can still be the one from before Start Now.
            this.resetTracking();
            return;
        }

        if (this.isPaused()) {
            // Dropped from the queue while it waited: an interruption, like a flee
            if (!isQueued(actions, dungeonHrid)) this.resetTracking();
            return;
        }

        const queued = isQueued(actions, dungeonHrid);
        const delivered =
            front &&
            (data?.endCharacterActions || []).some(
                (action) => action && !action.isDone && action.id === front.id && action.actionHrid === front.actionHrid
            );
        // The last wave can be complete before the party's reward Key counts
        // arrives. Wait briefly for it, then release this run if it was lost.
        if (this.isFinalWaveCleared() || this.currentRun.awaitingKeyCount === true) {
            if (delivered || !queued) this.armCompletionKeyCountGrace();
            return;
        }
        if (!front || !queued) return;
        if (delivered) {
            // Start Now leaves the old dungeon queued with its old wave, but the
            // next time it runs the server starts at wave 1. End this attempt at
            // displacement instead of reviving it from that stale queue field.
            this.resetTracking({ result: RUN_RESULT_CANCEL, endTimestamp: Date.now(), endFromServer: false });
        }
    }

    /**
     * Settle a paused or displaced run against an arriving `new_battle`.
     *
     * @returns {'continue'|'ignore'|'reset'} `continue` to handle the battle as
     *   usual, `ignore` for another action's battle, `reset` when the run is over
     */
    reconcileBattle() {
        if (!this.isTracking || !this.currentRun?.dungeonHrid) return 'continue';
        const actions = dataManager.getCurrentActions?.();
        const battleAction = battleCombatAction(actions);
        const dungeonHrid = this.currentRun.dungeonHrid;
        const paused = this.isPaused();

        // A different action's battle may precede the party reward message.
        // Keep the finished run available for that message, without treating
        // any of the new action's waves as this dungeon's progress.
        if (
            (this.isFinalWaveCleared() || this.currentRun.awaitingKeyCount === true) &&
            battleAction?.actionHrid !== dungeonHrid
        ) {
            this.armCompletionKeyCountGrace();
            return 'ignore';
        }

        if (battleAction?.actionHrid === dungeonHrid) {
            if (!paused) return 'continue';
            return 'reset';
        }

        if (!battleAction) return paused ? 'ignore' : 'continue';

        // Another dungeon: the switch branch in onNewBattle moves a live run onto
        // it. A paused run has nothing to hand over and simply ends.
        if (this.isDungeonAction(battleAction.actionHrid)) return paused ? 'reset' : 'continue';

        // A normal zone's battle can arrive before actions_updated. Its Start
        // Now displacement ends the dungeon even if the old action remains queued.
        if (!isQueued(actions, dungeonHrid)) return 'reset';
        this.resetTracking({ result: RUN_RESULT_CANCEL, endTimestamp: Date.now(), endFromServer: false });
        return 'ignore';
    }

    /**
     * Handle chat_message_received (parse Key counts messages, Battle started, and Party failed)
     * @param {Object} data - chat_message_received message data
     */
    onChatMessage(data) {
        // Extract message object
        const message = data.message;
        if (!message) {
            return;
        }

        // Only process party chat messages
        if (message.chan !== '/chat_channel_types/party') {
            return;
        }

        // Store ALL party messages in memory (for reliable timestamp capture)
        this.recentChatMessages.push(message);
        if (this.recentChatMessages.length > 100) {
            this.recentChatMessages.shift(); // Keep last 100 only
        }

        // Extract timestamp from message (convert to milliseconds)
        const timestamp = new Date(message.t).getTime();

        // Only process system messages
        if (message.isSystemMessage) {
            this.onPartySystemMessage(message, timestamp);
        }

        // Noted after it is handled: a message that arrives late must not move
        // the clock estimate it is judged against (see `predatesCurrentRun`)
        this.noteChatClock(timestamp);
    }

    /**
     * Route a party system message to its handler.
     * @param {Object} message - The chat message
     * @param {number} timestamp - Its server timestamp in milliseconds
     */
    onPartySystemMessage(message, timestamp) {
        // Handle "Battle started" messages
        if (message.m === 'systemChatMessage.partyBattleStarted') {
            this.onBattleStarted(timestamp, message);
            return;
        }

        // Handle "Party failed" messages ("Party failed on wave N."). The game's
        // locale key is reported to be partyWaveFailed; partyFailed is kept too
        // because no capture in hand pins the key down either way.
        if (message.m === 'systemChatMessage.partyWaveFailed' || message.m === 'systemChatMessage.partyFailed') {
            this.onPartyFailed(timestamp, message);
            return;
        }

        // Handle "Key counts" messages
        if (message.m === 'systemChatMessage.partyKeyCount') {
            this.onKeyCountsMessage(timestamp, message);
            return;
        }

        // Handle "Battle ended" messages — the game's word for a start that was
        // canceled or a fight that was fled, never for a completed run. Matched
        // by suffix rather than the exact key, which no capture has pinned down
        if (typeof message.m === 'string' && /battleended/i.test(message.m)) {
            this.onBattleEnded(timestamp);
        }
    }

    /**
     * Handle a "Battle ended" message.
     *
     * The phantom this closes: a ready-check that fails posts "Key counts" and
     * then "Battle ended" a second later. Nothing consumed the ended message,
     * so the canceled start stayed armed as a run's beginning, and the *next*
     * key count — however much party-forming idle later — read as its
     * completion. One recorded 15:47 "run" was two canceled starts with a
     * member swap in between; its party had not assembled at its supposed start.
     *
     * Only a run with no wave completed is reset here: that is what a canceled
     * start looks like. A fight fled mid-run is the action feed's business, and
     * a successful completion has already been recorded by the time this could
     * fire — `isTracking` is false and this returns without touching it.
     *
     * With failed runs recorded, the ended message is also what makes an early
     * exit a cancel rather than a failure: a run with waves banked is marked
     * here, and the action feed's early exit reads the mark.
     *
     * One stamped before the run in progress began is about the run before it
     * (see `predatesCurrentRun`) and only settles that one.
     *
     * @param {number} timestamp - Message timestamp in milliseconds
     */
    onBattleEnded(timestamp) {
        // The key count that armed the next run's start belonged to a start
        // that has just been called off. Left armed, it waited — across a day,
        // a party change and a dungeon change — for whatever run came next.
        // One stamped before that key count ended something older.
        const pending = this.pendingNextRunFirstKeyCount;
        if (!(Number.isFinite(pending) && timestamp < pending)) {
            this.pendingNextRunFirstKeyCount = null;
        }

        // A solo run is not the party's, and a paused run is not being fought: neither is what this ended.
        // One stamped before the paused run began still settles the run before it, below
        if (this.isTracking && (this.isSoloRun() || (this.isPaused() && !this.predatesCurrentRun(timestamp)))) {
            return;
        }
        if (!this.isTracking || !this.currentRun || this.predatesCurrentRun(timestamp)) {
            // The action feed may already have ended the run, unable to say why
            this.settleUnsettledEnd(RUN_RESULT_CANCEL, timestamp);
            return;
        }
        if (this.currentRun.wavesCompleted > 0) {
            if (Number.isFinite(timestamp)) this.currentRun.battleEndedAt = timestamp;
            return;
        }
        // Too short to record when it is the ready-check that fell through
        // (see MIN_RECORDED_ATTEMPT_MS); a wave-1 flee is long enough to be one
        this.resetTracking({ result: RUN_RESULT_CANCEL, endTimestamp: timestamp, endFromServer: true });
    }

    /**
     * Handle "Battle started" message
     * @param {number} timestamp - Message timestamp in milliseconds
     * @param {Object} message - Message object
     */
    onBattleStarted(timestamp, message) {
        // Store battle started timestamp
        this.battleStartedTimestamp = timestamp;

        // A party combat action is beginning, so a next-run anchor stamped before
        // it belongs to the action before this one. If the game ever posts this
        // between runs of one action, the chat scan re-derives the anchor from
        // the same key count; nothing is lost but a stale start.
        if (Number.isFinite(timestamp) && this.pendingNextRunFirstKeyCount !== null) {
            if (this.pendingNextRunFirstKeyCount < timestamp) {
                this.pendingNextRunFirstKeyCount = null;
            }
        }

        // A party that switches to another dungeon abandons the run in progress. The message names the
        // action by `actionHrid` alone (see the capture in `__fixtures__/wire/party-chat.js`).
        //
        // Anything short of a clear switch leaves the run alone: ending a real run is the failure that
        // loses data, while a switch missed here is still caught by the next `new_battle`.
        if (this.isTracking && this.currentRun && this.currentRun.dungeonHrid) {
            // A solo run is not the party's: this is a party member's own action, posted to the same channel.
            // A paused run is not being fought, and a message stamped before the run began is about an earlier one
            if (this.isSoloRun() || this.isPaused() || this.predatesCurrentRun(timestamp)) return;
            // `predatesCurrentRun` can say nothing (no key count seen, no chat clock yet: a run just restored
            // after a reload). A replayed old message must not end a real run then, so fall back to the run's
            // own start with a generous allowance for clock skew; a stamp we cannot read proves nothing either
            if (!Number.isFinite(timestamp)) return;
            if (!Number.isFinite(this.firstKeyCountTimestamp) && this.chatClockOffset() === null) {
                const start = this.currentRun.startTime;
                if (Number.isFinite(start) && timestamp < start + serverClockShift() - SWITCH_CLOCK_SKEW_MS) return;
            }

            let battleHrid = null;
            try {
                battleHrid = JSON.parse(message?.systemMetadata || '{}')?.actionHrid;
            } catch (error) {
                console.error('[Dungeon Tracker] Error parsing battle started metadata:', error);
                return;
            }
            // Only another dungeon the game itself knows is a switch; a zone or an unknown action proves nothing
            if (typeof battleHrid !== 'string' || battleHrid === this.currentRun.dungeonHrid) return;
            if (!this.isDungeonAction(battleHrid)) return;

            this.resetTracking(this.switchCancelAttempt(timestamp));
        }
    }

    /**
     * The cancel a switch to another dungeon ends the live run with.
     *
     * Ended by the server at the new battle's start when the run's start is
     * server-stamped too; otherwise both ends are on the wall clock, since
     * `recordAttempt` pairs a server end with the local start when no
     * server start exists.
     *
     * A start stamped before the run began is about an earlier action and
     * says nothing of how this run ended.
     *
     * @param {number} timestamp - The "Battle started" message's server timestamp
     * @returns {Object|null} The `attempt` argument for {@link DungeonTracker#resetTracking}
     */
    switchCancelAttempt(timestamp) {
        if (this.predatesCurrentRun(timestamp)) return null;
        if (Number.isFinite(timestamp) && Number.isFinite(this.firstKeyCountTimestamp)) {
            return { result: RUN_RESULT_CANCEL, endTimestamp: timestamp, endFromServer: true };
        }
        return { result: RUN_RESULT_CANCEL, endTimestamp: Date.now(), endFromServer: false };
    }

    /**
     * Handle "Party failed" message. One stamped before the run in progress
     * began is about the run before it and only settles that one.
     * @param {number} timestamp - Message timestamp in milliseconds
     * @param {Object} _message - Message object
     */
    onPartyFailed(timestamp, _message) {
        // A solo run is not the party's: this is a party member's own dungeon, posted to the same channel.
        // Nor can a paused run fail: it is not being fought, and it may yet resume. A message stamped before
        // the paused run began is about the run before it, and still settles that one below
        if (this.isTracking && (this.isSoloRun() || (this.isPaused() && !this.predatesCurrentRun(timestamp)))) {
            return;
        }
        if (!this.isTracking || !this.currentRun || this.predatesCurrentRun(timestamp)) {
            // The action feed may already have ended the run, unable to say why
            this.settleUnsettledEnd(RUN_RESULT_FAIL, timestamp);
            return;
        }

        // Mark run as failed and reset tracking
        this.resetTracking({ result: RUN_RESULT_FAIL, endTimestamp: timestamp, endFromServer: true });
    }

    /**
     * Handle "Key counts" message
     * @param {number} timestamp - Message timestamp in milliseconds
     * @param {Object} message - Message object
     */
    onKeyCountsMessage(timestamp, message) {
        // Parse systemMetadata JSON to get keyCountString
        let keyCountString = '';
        try {
            const metadata = JSON.parse(message.systemMetadata);
            keyCountString = metadata.keyCountString || '';
        } catch (error) {
            console.error('[Dungeon Tracker] Failed to parse systemMetadata:', error);
            return;
        }

        // Parse key counts from the string
        const keyCountsMap = this.parseKeyCountsFromMessage(keyCountString);

        // If not tracking, ignore (probably from someone else's dungeon)
        if (!this.isTracking) {
            return;
        }

        // The party's newest Battle started names another dungeon: this is that
        // dungeon's roster and start, not this run's. The post-start chat scan
        // re-reads the pair once the tracker has caught up to the new dungeon.
        // Only a positive mismatch refuses it: a Battle started that scrolled
        // out of the buffer, or names nothing readable, leaves live behavior alone.
        const pairedHrid = this.battleHridBefore(this.recentChatMessages, this.recentChatMessages.lastIndexOf(message));
        if (
            typeof pairedHrid === 'string' &&
            this.currentRun?.dungeonHrid &&
            pairedHrid !== this.currentRun.dungeonHrid
        ) {
            return;
        }

        // The fight says one player is in it, so this message is not about it —
        // a party member's own dungeon, posted to the same channel. Timing this
        // run between somebody else's key counts, or completing it on one, is
        // how a solo run came to report a duration measured from the moment the
        // player joined the party.
        if (this.isSoloRun()) {
            return;
        }

        if (
            this.predatesCurrentRun(timestamp) ||
            (Number.isFinite(this._expiredCompletionKeyCountCutoff) &&
                Number.isFinite(timestamp) &&
                timestamp <= this._expiredCompletionKeyCountCutoff)
        ) {
            return;
        }

        // If we already have a lastKeyCountTimestamp, this is the COMPLETION message
        // (The first message sets both first and last to the same value)
        if (this.lastKeyCountTimestamp !== null && timestamp > this.lastKeyCountTimestamp) {
            // Update last timestamp for duration calculation
            this.lastKeyCountTimestamp = timestamp;

            // Update key counts
            if (this.currentRun) {
                this.currentRun.keyCountsMap = keyCountsMap;
            }

            // Store completion message
            this.keyCountMessages.push({
                timestamp,
                keyCountsMap,
                text: keyCountString,
            });

            // Complete the dungeon
            this.completeDungeon({ fromKeyCountMessage: true });
            return;
        }

        // First "Key counts" message = dungeon start
        if (this.firstKeyCountTimestamp === null) {
            // FALLBACK: a run that never saw its own start message reads this one as the
            // COMPLETION, using currentRun.startTime as the best estimate of the start.
            //
            // That is only true of a run picked back up from storage, or one already part
            // way through its waves. A run started here has startTime set and no anchor
            // yet too, and its start message often arrives before the 100 ms chat scan —
            // reading that as the completion would end the run it was meant to begin.
            const missedItsOwnStart = this.restoredMidRun || this.currentRun?.wavesCompleted > 0;

            if (this.currentRun && this.currentRun.startTime && missedItsOwnStart) {
                // Use the currentRun.startTime as the first timestamp (best estimate),
                // moved onto the server's clock: the completion it is measured to is
                // the server's stamp, and the pair is banked as a server-timed run
                this.firstKeyCountTimestamp = this.currentRun.startTime + serverClockShift();
                this.lastKeyCountTimestamp = timestamp; // Current message is completion

                // Update key counts
                if (this.currentRun) {
                    this.currentRun.keyCountsMap = keyCountsMap;
                }

                // Store completion message
                this.keyCountMessages.push({
                    timestamp,
                    keyCountsMap,
                    text: keyCountString,
                });

                // Complete the dungeon
                this.completeDungeon({ fromKeyCountMessage: true });
                return;
            }

            // Normal case: This is actually the first message
            this.firstKeyCountTimestamp = timestamp;
            this.lastKeyCountTimestamp = timestamp; // Set both to same value initially
        }

        // Update current run with latest key counts
        if (this.currentRun) {
            this.currentRun.keyCountsMap = keyCountsMap;
            this.notifyUpdate(); // Trigger UI update with new key counts
            this.saveInProgressRun(); // Persist to IndexedDB
        }

        // Store message data for history
        this.keyCountMessages.push({
            timestamp,
            keyCountsMap,
            text: keyCountString,
        });
    }

    /**
     * Parse key counts from message text
     * @param {string} messageText - Message text containing key counts
     * @returns {Object} Map of player names to key counts
     */
    parseKeyCountsFromMessage(messageText) {
        const keyCountsMap = {};

        // Regex to match [PlayerName - KeyCount] pattern (with optional grouping
        // separators, whatever the game's current locale uses).
        // The name may itself contain a dash ("[Moo-Deng - 12]"): the count is anchored to
        // the closing bracket and the name is lazy, so the LAST " - <digits>]" separates
        // them. Brackets still bound the name, which keeps a display timestamp
        // ("[08/04 10:00:00 AM]") from being read as a player.
        //
        // Digits only, no decimal — a key count is always a whole number — and
        // built fresh from gameDigitsSource rather than a hardcoded `[\d,]+`,
        // which only recognises comma grouping: in a period-grouping locale it
        // stops at the first group boundary, so the whole bracket fails to
        // match at all (no closing "]" right after the truncated digit run) and
        // the player's name is lost along with the count.
        const regex = new RegExp(`\\[([^[\\]]+?)\\s*-\\s*(${gameDigitsSource({ decimal: false })})\\]`, 'g');
        let match;

        while ((match = regex.exec(messageText)) !== null) {
            const playerName = match[1].trim();
            const keyCount = Math.trunc(parseGameNumber(match[2]));
            keyCountsMap[playerName] = keyCount;
        }

        return keyCountsMap;
    }

    /**
     * Calculate server-validated duration from party messages
     * @returns {number|null} Duration in milliseconds, or null if no messages
     */
    getPartyMessageDuration() {
        if (!this.firstKeyCountTimestamp || !this.lastKeyCountTimestamp) {
            return null;
        }

        // Duration = last message - first message
        return this.lastKeyCountTimestamp - this.firstKeyCountTimestamp;
    }

    /**
     * Handle new_battle message (wave start)
     * @param {Object} data - new_battle message data
     */
    async onNewBattle(data) {
        // Only track if we have wave data
        if (data.wave === undefined) {
            return;
        }

        // Capture battleId for persistence
        const battleId = data.battleId;

        // This message describes the fight of whoever is logged in right now.
        // Both branches below cross an await before calling `startDungeon`, and
        // `startDungeon` sets `isTracking`, `currentRun` and `waveStartTime`
        // from this data — so a switch inside either await used to start the
        // departing character's dungeon on the arriving one. That run is then
        // saved under the arriving character's key, blocks their own
        // `checkForActiveDungeon()` (it returns early on `isTracking`), and on
        // completion lands in their history as a run they never made.
        const owner = currentOwner();

        // The dungeon the game is actually running. Nothing between startDungeon
        // and completeDungeon used to ask whether it was still the one under the
        // run, so a switch left the run's identity on the dungeon that had been
        // left behind while its wave number came from the one now running: the
        // panel read "Chimerical Den (T0), Wave 61/50" during Pirate Cove wave 61
        // of 65. The old escape hatch was accidental — a dungeon leaving the
        // queue reset tracking, and the next battle restarted it correctly — and
        // it went away with the (correct) guard that stops a *different* dungeon
        // going done from destroying a live run.
        const running = runningCombatAction(dataManager.getCurrentActions?.());

        // A displaced dungeon may remain queued with its old wave, although its
        // next battle begins a fresh run. Reconcile that before reading this wave.
        const verdict = this.reconcileBattle();
        if (verdict === 'ignore') {
            return;
        }
        if (verdict === 'reset') {
            await this.resetTracking();
            if (currentOwner() !== owner) return;
        }

        if (
            this.isTracking &&
            this.currentRun?.dungeonHrid &&
            running &&
            this.isDungeonAction(running.actionHrid) &&
            running.actionHrid !== this.currentRun.dungeonHrid
        ) {
            // The abandoned run was interrupted, not completed. resetTracking is
            // the same discard the flee/death early-exit path uses: it drops the
            // run without writing it as a clear (a half-length run would poison
            // the averages and the ROI board) and clears the saved record. With
            // attempts recorded it is a cancel, ending as the other dungeon began.
            await this.resetTracking({ result: RUN_RESULT_CANCEL, endTimestamp: Date.now(), endFromServer: false });
            if (currentOwner() !== owner) return;
            this.startDungeon(data);
            return;
        }

        // A run that is over but was never seen to end. Each is dropped here and
        // the battle falls through to the not-tracking path below, which starts
        // it as the new run it is — so it can never inherit the old run's start.
        //  - Older than any real run: whatever this is, it is not that run.
        //  - A later wave below the run's own: the dungeon started over.
        //  - A later wave after the run had cleared its last wave and was held
        //    open for its completion key count: that count never came, and
        //    this wave is the next run's.
        // Wave 1 below the run's wave is settled in the wave-1 branch, which
        // knows the solo and party boundaries.
        if (this.isTracking && this.currentRun && !this.isPaused()) {
            const run = this.currentRun;
            const laterWave = Number.isFinite(data.wave) && data.wave > 1;
            if (this.isRunImplausiblyOld()) {
                await this.resetTracking();
                if (currentOwner() !== owner) return;
            } else if (laterWave && run.awaitingKeyCount === true) {
                await this.completeDungeon();
                if (currentOwner() !== owner) return;
            } else if (laterWave && Number.isFinite(run.currentWave) && data.wave < run.currentWave) {
                await this.resetTracking();
                if (currentOwner() !== owner) return;
            }
        }

        // Wave 1 = first wave = dungeon start. The game's waves are 1-based —
        // verified against every recorded wave across all four dungeons, whose
        // minimum is 1 and whose maximum is each dungeon's own maxWaves — so the
        // `wave === 0` this used to test never arrived and the whole branch was
        // dead code. (`action_completed` is the one place a 0 does show up: the
        // final wave's completion carries wave: 0, handled in onActionCompleted.)
        if (data.wave === 1) {
            // `new_battle` has no dedupe or replay guard (see websocket.js's
            // SKIP_DEDUP_TYPES), so a reconnect that catches the run still on
            // its own first wave resends this same wave 1 rather than a real
            // dungeon start. Already tracking, with no new dungeon queued by
            // actions_updated, means this is that resend — treat it like any
            // other wave update instead of wiping wavesCompleted, waveTimes
            // and the party-message timestamps and starting the run over.
            //
            // The battle id settles it outright where the message carries one:
            // the same battle resent is the same battle, and a genuinely new
            // run is a new one. `pendingDungeonInfo` alone is not enough,
            // because `endCharacterActions` carries existing actions alongside
            // new ones — any queue edit during wave 1 re-arms it for the
            // dungeon already being tracked, and the resend then reads as a
            // start.
            const sameBattle = data.battleId !== undefined && data.battleId === this.currentBattleId;

            // A resend is of the wave the run is on. A run already past its
            // first wave cannot be sent its wave 1 again, whatever the battle id
            // says: a party action numbers its first run's battle 1 each time it
            // starts, so a restarted party run's wave 1 matches the id of the run
            // it replaced — which is how a run minutes old inherited a start from
            // the day before.
            const pastItsFirstWave = this.isTracking && this.currentRun?.currentWave > 1;

            // A solo run still tracking, followed by wave 1 of a new battle, is
            // the boundary between one run of a repeating dungeon action and the
            // next — the game numbers each run's battle afresh (1, 2, 3 in a
            // recorded solo session) and restarts the wave count. It is not a
            // resend. Party runs are left to their "Key counts" message, which
            // may arrive after this battle and must still find the run to
            // validate it.
            const nextRunOfSoloDungeon =
                this.isTracking &&
                this.isSoloRun() &&
                (pastItsFirstWave || (!sameBattle && data.battleId !== undefined && this.currentBattleId !== null));
            if (nextRunOfSoloDungeon) {
                // Only a run that actually cleared its last wave is saved here —
                // this is the backstop for a final completion that never reached
                // us (its own action_completed handles the common case). A wave-1
                // battle arriving with the last wave NOT cleared means the run
                // ended early and is not saved as a clear.
                if (this.isFinalWaveCleared()) {
                    await this.completeDungeon();
                } else {
                    const result = this.soloEarlyEndResult(running);
                    await this.resetTracking(
                        result === null ? null : { result, endTimestamp: Date.now(), endFromServer: false }
                    );
                }
                if (currentOwner() !== owner) return;
                this.startDungeon(data);
                return;
            }

            // A party run that had not cleared its last wave is over: the
            // dungeon started over under it (a restart, a wipe the queue kept).
            // Discarded, unsaved, like any other early exit.
            if (pastItsFirstWave && !this.isFinalWaveCleared()) {
                await this.resetTracking(this.earlyExitAttempt());
                if (currentOwner() !== owner) return;
            } else if (this.isTracking && (sameBattle || !this.pendingDungeonInfo)) {
                // A party run that has cleared its last wave is held open through
                // the next run's wave 1: its completion "Key counts" message can
                // arrive just after this battle and must still find it. Marked, so
                // that if the message never comes the next wave ends it rather
                // than carrying it on into the next run.
                //
                // The held run is finished and keeps its own last wave: the new
                // battle is not written onto it, or a reload inside this window
                // would read the finished run back as wave 1 of the next one.
                if (pastItsFirstWave || this.currentRun?.awaitingKeyCount === true) {
                    this.currentRun.awaitingKeyCount = true;
                    this.armCompletionKeyCountGrace();
                    this.notifyUpdate();
                    this.saveInProgressRun();
                    return;
                }
                this.currentBattleId = data.battleId;
                this.startWave(data);
                return;
            }

            if (!this.isTracking) {
                // A reload or reconnect can land on wave 1 with the run's own
                // record still saved; restoring keeps its key-count anchor and
                // wave times. restoreInProgressRun matches on battleId and on the
                // running action, and clears the record itself when it does not
                // match — so a genuinely new run falls through to a fresh start.
                //
                // Skipped outright when the running action is a normal zone:
                // this battle is that zone's, there is nothing of ours to pick
                // up, and `startDungeon` is about to bail on the same check.
                if (!this.isNonDungeonBattle(running)) {
                    const restored = await this.restoreInProgressRun(battleId, data.wave);
                    if (currentOwner() !== owner) return;
                    if (restored) {
                        this.learnPartyNames(data);
                        return;
                    }
                }
            } else {
                // Clear any stale saved state first (in case previous run didn't clear properly)
                await this.clearInProgressRun();
                if (currentOwner() !== owner) return;
            }

            // Start fresh dungeon
            this.startDungeon(data);
        } else if (!this.isTracking) {
            // A normal zone's battles carry a wave number too, and its running
            // action settles that none of this is ours: nothing to restore, and
            // `startDungeon` would bail on the same check. Without this, every
            // wave of ordinary combat paid for a restore that found nothing and
            // left `isTracking` false, so the next one paid again.
            if (this.isNonDungeonBattle(running)) {
                return;
            }

            // Mid-dungeon start - try to restore first
            const restored = await this.restoreInProgressRun(battleId, data.wave);
            // `restoreInProgressRun` stands itself down on a switch and reports
            // `false`, which reads here as "nothing to restore" — so without
            // this check the guard in the callee would *cause* the departing
            // character's battle to be started on the arriving one
            if (currentOwner() !== owner) return;
            if (!restored) {
                // No restore - initialize tracking anyway
                this.startDungeon(data);
            } else {
                this.learnPartyNames(data);
            }
        } else {
            // Subsequent wave (already tracking)
            // Self-heal a tier a stale pendingDungeonInfo set wrong at the start:
            // the tier cannot change mid-run, so if the running action is this
            // same dungeon at a different tier, the run's tier is the bug. Fixes
            // the live panel and the tier this run is eventually saved under.
            if (
                running &&
                this.currentRun &&
                running.actionHrid === this.currentRun.dungeonHrid &&
                running.difficultyTier !== this.currentRun.tier
            ) {
                this.currentRun.tier = running.difficultyTier;
            }

            // The same for the queued action the run belongs to: the stamp taken at
            // the start may be the one this run displaced
            if (running?.id != null && this.currentRun && running.actionHrid === this.currentRun.dungeonHrid) {
                this.currentRun.actionId = running.id;
            }

            // Update battleId in case user logged out and back in (new battle instance)
            this.currentBattleId = data.battleId;
            this.startWave(data);
        }
    }

    /**
     * Start tracking a new dungeon run
     * @param {Object} data - new_battle message data
     */
    startDungeon(data) {
        // Get dungeon info - prioritize pending info from actions_updated
        let dungeonHrid = null;
        let tier = null;
        let maxWaves = null;

        // The action actually running is the authoritative source of the tier.
        // pendingDungeonInfo (from an actions_updated loop) and a first-in-array
        // find() both captured the wrong tier when the queue held more than one
        // copy of the same dungeon — a T2 run with a T0 copy queued behind it
        // showed the panel as T0 while the game fought T2. runningCombatAction
        // picks the lowest-ordinal unfinished combat action, which is the one
        // being run.
        //
        // It is equally authoritative about *whether* a dungeon is running at all.
        // When the running action is a normal zone, this battle is that zone's, and
        // any dungeon in the queue is merely waiting its turn — falling through to
        // pendingDungeonInfo here started a Sinister Circus run off a Golem Cave
        // battle and ran its timer against Golem Cave's fights.
        const running = runningCombatAction(dataManager.getCurrentActions());
        if (running) {
            if (this.isNonDungeonBattle(running)) {
                this.pendingDungeonInfo = null;
                return; // Not in a dungeon - this battle belongs to a normal zone
            }
            dungeonHrid = running.actionHrid;
            tier = running.difficultyTier;
            this.pendingDungeonInfo = null;
        } else if (this.pendingDungeonInfo) {
            // Verify this is actually a dungeon action before starting tracking
            if (!this.isDungeonAction(this.pendingDungeonInfo.dungeonHrid)) {
                console.warn(
                    '[Dungeon Tracker] Attempted to track non-dungeon action:',
                    this.pendingDungeonInfo.dungeonHrid
                );
                this.pendingDungeonInfo = null;
                return; // Don't start tracking
            }

            // Use info from actions_updated message
            dungeonHrid = this.pendingDungeonInfo.dungeonHrid;
            tier = this.pendingDungeonInfo.tier;

            // Clear pending info
            this.pendingDungeonInfo = null;
        }

        if (dungeonHrid) {
            const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(dungeonHrid);
            if (dungeonInfo) {
                maxWaves = dungeonInfo.maxWaves;
            }
        }

        // Don't start tracking if we don't have dungeon info (not a dungeon)
        if (!dungeonHrid) {
            return;
        }

        this.isTracking = true;
        this.currentBattleId = data.battleId; // Store battleId for persistence
        // The run starts now. data.combatStartTime is NOT this run's start: it
        // is the combat *action's* start, which in continuous queued combat is
        // when the session's fighting began — hours stale by the time a later
        // run starts. Anchoring the run (and its first wave) to it made wave 1
        // read as hours, swamped the wave average (a −6000% pace), and left a
        // solo run's total (no key-count anchor) as garbage.
        this.waveStartTime = new Date();
        this.lastWaveEndTime = null;
        this.waveTimes = [];

        // Reset party message tracking
        // If a completion just happened, carry its timestamp forward as this run's start.
        // scanExistingChatMessages will see firstKeyCountTimestamp already set and skip the scan.
        const carried = this.pendingNextRunFirstKeyCount;
        this.pendingNextRunFirstKeyCount = null;
        // The carried anchor is the server's stamp, so its age is read on the server's clock
        if (carried !== null && serverNow() - carried <= NEXT_RUN_ANCHOR_MAX_MS) {
            this.firstKeyCountTimestamp = carried;
            this.lastKeyCountTimestamp = carried;
        } else {
            this.firstKeyCountTimestamp = null;
            this.lastKeyCountTimestamp = null;
        }
        this.keyCountMessages = [];

        // Reset hibernation detection for new run
        this.hibernationDetected = false;

        // Waves are 1-based, so anything above 1 means the run was already under
        // way when tracking began — a refresh mid-dungeon is the usual cause.
        // `startTime` above is when we noticed, and at wave 48 of 65 that reads as
        // a 90-second Pirate Cove. The flag keeps that number out of anywhere it
        // would be taken for the run's duration, and keeps the run out of history.
        const joinedMidRun = typeof data.wave === 'number' && data.wave > 1;
        this.joinedMidRun = joinedMidRun;

        this.currentRun = {
            dungeonHrid: dungeonHrid,
            tier: tier,
            startTime: this.waveStartTime.getTime(),
            currentWave: data.wave, // Use actual wave number (1-indexed)
            maxWaves: maxWaves,
            wavesCompleted: 0, // No waves completed yet (will update as waves complete)
            hibernationDetected: false, // Track if computer sleep detected during this run
            joinedMidRun, // No true start time; see above
            joinedAtWave: joinedMidRun ? data.wave : null,
            // The run's composition, straight from the fight. Null until a
            // `new_battle` says; every wave carries one, so a run tracked from
            // wave 1 has it from the start.
            partyNames: battlePartyNames(data),
            // The queued action this run belongs to; see `soloEarlyEndResult`
            actionId: running?.id ?? null,
        };

        this.notifyUpdate();

        // Save initial state to IndexedDB
        this.saveInProgressRun();

        // Scan existing chat messages NOW that we're tracking (key counts message already in chat)
        this.timerRegistry.scheduleTimeout(() => this.scanExistingChatMessages(), 100);
    }

    /**
     * Take the run's composition from a `new_battle` that carries one.
     *
     * A run restored from storage, or one started before a roster arrived, learns
     * it from the next fight. A restore is the case that needs this most: the
     * record may predate `partyNames` entirely, and the message that triggered the
     * restore is holding the roster the record lacks — a run restored onto its
     * last wave would otherwise never see another one, and a solo run that cannot
     * say who was in it is not banked at all.
     *
     * @param {Object} data - `new_battle` message data
     */
    learnPartyNames(data) {
        if (!this.currentRun) return;
        const partyNames = battlePartyNames(data);
        if (partyNames) this.currentRun.partyNames = partyNames;
    }

    /**
     * Start tracking a new wave
     * @param {Object} data - new_battle message data
     */
    startWave(data) {
        if (!this.isTracking) {
            return;
        }

        // Per-wave timing is measured from the client clock, not
        // data.combatStartTime: that field is the combat action's start — the
        // run's start — and is the SAME value on every wave's new_battle, not
        // each wave's own start. Using it made every waveTimes entry the
        // cumulative elapsed since the run began (808s, 819s, 828s, …) instead
        // of a ~10s wave, inflating avgWaveTime ~60× and turning the pace chip
        // and the ETA into nonsense. new_battle arrives at the wave's start, so
        // Date.now() here is that wave's start. (The run anchor still uses
        // combatStartTime in startDungeon, which is correct for run totals.)
        this.waveStartTime = new Date();
        this.currentRun.currentWave = data.wave;
        this.learnPartyNames(data);

        this.notifyUpdate();

        // Save state after each wave start
        this.saveInProgressRun();
    }

    /**
     * Handle action_completed message (wave complete)
     * @param {Object} data - action_completed message data
     */
    onActionCompleted(data) {
        const action = data.endCharacterAction;

        if (!this.isTracking) {
            return;
        }

        // Verify this is a dungeon action
        if (!this.isDungeonAction(action.actionHrid)) {
            return;
        }

        // Ignore non-dungeon combat (zones don't have maxCount or wave field)
        if (action.wave === undefined) {
            return;
        }

        // A run held open through the next run's wave 1 for its completion key
        // count has no more waves of its own; this one is the next run's.
        // Counting it would overwrite the finished run's wave count with 1.
        if (this.currentRun.awaitingKeyCount === true) {
            if (action.isDone) {
                this.completeDungeon();
            }
            return;
        }

        // Set dungeon info if not already set (fallback for mid-dungeon starts)
        if (!this.currentRun.dungeonHrid) {
            this.currentRun.dungeonHrid = action.actionHrid;
            this.currentRun.tier = action.difficultyTier;

            const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(action.actionHrid);
            if (dungeonInfo) {
                this.currentRun.maxWaves = dungeonInfo.maxWaves;
            }

            // Notify update now that we have dungeon name
            this.notifyUpdate();
        }

        // A wave's time is completion-to-completion (the previous wave's end,
        // or the run's start for wave 1), so it is the full cycle — fight plus
        // the respawn gap before it. That is the same measure as a stored
        // run's duration over its wave count, which is what the pace chip and
        // backfilled history compare against; timing only the fight
        // (new_battle→completion) read ~60% "faster" than that for no reason.
        // It also makes the ETA (average × remaining waves) a real finish time.
        // The run's start anchors only a fresh run's first wave. A run restored
        // mid-way with no previous-wave end has missed that wave's start, so its
        // first completion records nothing (as before) rather than a wave that
        // spans the whole gap back to the run's start.
        const waveEndTime = Date.now();
        const noWaveDoneYet = !(this.currentRun.wavesCompleted > 0);
        const waveStart = this.lastWaveEndTime ?? (noWaveDoneYet ? this.currentRun.startTime : null);
        // Update waves completed
        // BUGFIX: Wave 50 completion sends wave: 0, so use currentWave instead
        const actualWaveNumber = action.wave === 0 ? this.currentRun.currentWave : action.wave;
        // The entry pushed below: the waves done before it, and how many it was counted as covering
        let timedEntry = null;
        if (Number.isFinite(waveStart)) {
            // A missed completion runs several waves into one entry, so the waves the entries cover
            // are counted beside them: the average divides by those, not by the number of entries.
            // A run joined part-way first times only the waves from the one it was joined at.
            const done = this.currentRun.wavesCompleted || 0;
            const joinedAt = this.currentRun.joinedMidRun ? (this.currentRun.joinedAtWave ?? actualWaveNumber) : 1;
            const base = done > 0 ? done : joinedAt - 1;
            const covered = actualWaveNumber - base;
            timedEntry = { base, counted: covered > 1 ? covered : 1 };
            this.currentRun.timedWaves = (this.currentRun.timedWaves ?? this.waveTimes.length) + timedEntry.counted;
            this.waveTimes.push(waveEndTime - waveStart);
        }
        this.lastWaveEndTime = waveEndTime;
        this.currentRun.wavesCompleted = actualWaveNumber;

        // Save state after wave completion
        this.saveInProgressRun();

        let allWavesCompleted = this.isFinalWaveCleared();

        // A solo run's last wave that paid no chest was lost, not cleared: the
        // fatal wave sends this update too. Left counted, the run was banked as
        // a clear here, or by the next run's wave 1.
        // The same holds when the update also ends the action: it then takes the early-exit path below.
        if (allWavesCompleted && this.isSoloRun() && this.runRewardWithheld(data)) {
            this.currentRun.wavesCompleted = this.currentRun.maxWaves - 1;
            allWavesCompleted = false;
            this.saveInProgressRun();
        }

        // Check if dungeon is complete
        if (action.isDone) {
            if (allWavesCompleted) {
                // Successful completion
                this.completeDungeon();
            } else {
                // Early exit (fled, died, or failed)
                this.resetTracking(this.earlyExitAttempt());
            }
        } else if (this.isSoloRun() && (allWavesCompleted || this.runRewardArrived(data))) {
            // A repeating dungeon action ("Runs: 253") is not done when one run
            // ends: its last wave's completion arrives with `isDone: false` and
            // the next run's wave 1 follows. A party run is ended by the
            // completion "Key counts" message, which carries the server's own
            // timestamp and must stay the thing that ends it. A solo run has no
            // such message, so without this it never ended at all and its
            // Elapsed ran on across every run after it.
            //
            // The same update carries the run's chest and the next run's entry
            // key, which settle it even when a missed `new_battle` left the wave
            // count short of the last wave.
            if (this.currentRun.maxWaves) {
                // A final update whose wave count lags (wave 0 reads `currentWave`) timed the waves up to the
                // last one, so its entry covers them too, not only the ones it was counted as
                if (timedEntry && this.currentRun.wavesCompleted < this.currentRun.maxWaves) {
                    const through = Math.max(1, this.currentRun.maxWaves - timedEntry.base);
                    this.currentRun.timedWaves += through - timedEntry.counted;
                }
                this.currentRun.wavesCompleted = Math.max(this.currentRun.wavesCompleted, this.currentRun.maxWaves);
            }
            // The action goes on, so the next run's wave 1 is ~3 s away. Arm the
            // provisional card for it, marked as the gap between runs, so the
            // panel stays up with the finished run's figures instead of blinking
            // off. Everything that ends the action clears it: the action going
            // done or leaving the front of the queue (onActionsUpdated),
            // resetTracking, a character switch (cleanup), and the next run's
            // own start (startDungeon).
            this.pendingDungeonInfo = {
                dungeonHrid: this.currentRun.dungeonHrid,
                tier: this.currentRun.tier,
                betweenRuns: true,
            };
            this.completeDungeon();
        } else {
            this.notifyUpdate();
        }
    }

    /**
     * Whether an `action_completed` carries the end of a dungeon run in its items.
     *
     * Only the completion chest is proof of a finished run — it is the reward
     * table's guaranteed entry (`dungeonChestItems`), which a refinement chest is
     * excluded from. The entry key alone is NOT proof: a solo death that does not
     * end the repeating action can carry the next attempt's −1 entry key in the
     * same failed wave's `action_completed`, with no chest, and the key can also
     * move on the very first wave when the game spends it early. On a genuine
     * success the chest and the key change together (measured live), so requiring
     * the chest costs nothing there.
     *
     * @param {Object} data - `action_completed` message data
     * @returns {boolean} True when the tracked dungeon's completion chest changed
     */
    runRewardArrived(data) {
        const items = data?.endCharacterItems;
        const run = this.currentRun;
        if (!Array.isArray(items) || items.length === 0 || !run?.dungeonHrid) return false;
        const actionDetail = dataManager.getActionDetails?.(run.dungeonHrid);
        const runItems = new Set(dungeonChestItems(actionDetail, run.tier ?? 0));
        return items.some((item) => runItems.has(item?.itemHrid));
    }

    /**
     * Whether an `action_completed` shows that the run's completion chest was not paid.
     *
     * Only an update that lists what changed, for a dungeon whose chest is known, can say so: a clear
     * always lists its chest (see `runRewardArrived`). An update with no item list, or a reward table
     * that is not loaded, proves nothing and is read as before.
     *
     * @param {Object} data - `action_completed` message data
     * @returns {boolean} True when items changed and the tracked dungeon's completion chest was not among them
     */
    runRewardWithheld(data) {
        const items = data?.endCharacterItems;
        const run = this.currentRun;
        if (!Array.isArray(items) || items.length === 0 || !run?.dungeonHrid) return false;
        const actionDetail = dataManager.getActionDetails?.(run.dungeonHrid);
        // The dungeon's own table must name the chest: `dungeonChestItems` answers with every known
        // dungeon's chests when it is not loaded, a list a new dungeon's chest is not on
        const table = actionDetail?.combatZoneInfo?.dungeonInfo?.rewardDropTable;
        if (!Array.isArray(table) || table.length === 0) return false;
        const runItems = new Set(dungeonChestItems(actionDetail, run.tier ?? 0));
        if (!table.some((drop) => runItems.has(drop?.itemHrid))) return false;
        return !items.some((item) => runItems.has(item?.itemHrid));
    }

    /**
     * Whether the run in progress has cleared its last wave.
     * @returns {boolean} True when the run's wave count has reached the dungeon's maxWaves
     */
    isFinalWaveCleared() {
        const run = this.currentRun;
        return Boolean(run?.maxWaves) && run.wavesCompleted >= run.maxWaves;
    }

    /**
     * Complete the current dungeon run
     * @param {Object} [options] - Completion options
     * @param {boolean} [options.fromKeyCountMessage] - True when a completion "Key counts" message
     *   ended the run, which is the only case where lastKeyCountTimestamp marks the run's END
     */
    async completeDungeon({ fromKeyCountMessage = false } = {}) {
        if (!this.currentRun || !this.isTracking) {
            return;
        }

        this.cancelCompletionKeyCountGrace();

        // Reset tracking immediately to prevent race condition with next dungeon
        this.isTracking = false;

        // Copy all state to local variables IMMEDIATELY so next dungeon can start clean
        const completedRunData = this.currentRun;
        const completedWaveTimes = [...this.waveTimes];
        const completedKeyCountMessages = [...this.keyCountMessages];
        const firstTimestamp = this.firstKeyCountTimestamp;
        const lastTimestamp = this.lastKeyCountTimestamp;
        // Both read before the awaits below: a character switch in the middle would
        // otherwise stamp this run with the arriving character's name, and read a
        // hibernation flag that has already been reset for somebody else's run.
        const hibernated = this.hibernationDetected === true || completedRunData.hibernationDetected === true;
        const soloName = dataManager.getCurrentCharacterName?.() ?? null;
        // Who ran this. `saveTeamRun` stamps `recordedBy` from whoever is current
        // when it runs, and it runs after `clearInProgressRun`'s storage round
        // trip below — so a switch landing in that gap files this run under the
        // arriving character. `runMatchesCharacter` trusts the stamp absolutely,
        // so the run then never appears for whoever actually ran it, and skews
        // every per-character average, the pace profile and the ROI board of one
        // who was never in it.
        const owner = currentOwner();

        // Carry the completion timestamp forward as the next run's start anchor.
        // This avoids the scanExistingChatMessages race condition where the scan
        // fires before the live message arrives and grabs an older timestamp instead.
        //
        // Only a completion "Key counts" message leaves lastKeyCountTimestamp on the run's
        // END. When the websocket ended the run instead, lastKeyCountTimestamp is still
        // this run's START anchor, and handing that to the next run would measure the two
        // of them as one long run.
        const endedOnItsOwnKeyCount = fromKeyCountMessage && lastTimestamp !== null && lastTimestamp > firstTimestamp;
        this.pendingNextRunFirstKeyCount = endedOnItsOwnKeyCount ? lastTimestamp : null;

        // Clear ALL state immediately - next dungeon can now start without contamination
        this.currentRun = null;
        this.waveStartTime = null;
        this.lastWaveEndTime = null;
        this.waveTimes = [];
        this.firstKeyCountTimestamp = null;
        this.lastKeyCountTimestamp = null;
        this.keyCountMessages = [];
        this.currentBattleId = null;
        this.restoredMidRun = false;
        this.joinedMidRun = false;

        // Guard: mark completion time synchronously so restoreInProgressRun() rejects stale reads
        this._lastCompletionTime = Date.now();

        // Clear saved in-progress state (async - may not complete before next restore attempt)
        await this.clearInProgressRun();
        // The state above is already this run's own copy, but everything below
        // writes: to history under the current character, and to a panel that
        // now belongs to somebody else. Neither is this run's to touch any more.
        if (currentOwner() !== owner) {
            return;
        }

        const endTime = Date.now();

        // A run joined part-way through has no start to measure from. Its
        // `startTime` is when tracking noticed it, and in a party the key-count
        // fallback in onChatMessage anchors `firstKeyCountTimestamp` on that same
        // fiction — so *both* candidate durations are the length of the tail we
        // happened to watch, not the run. Reporting either would put a 90-second
        // Pirate Cove in front of the user and, in a party, into history.
        //
        // Unless the party's chat gave the start back (`recoverPartyStart`): the
        // server-timestamped key count that opened the run is a better start than
        // a whole run watched on the wall clock, so such a run is timed, banked
        // and validated like any other party run. Its *tracked* duration stays
        // null — we still only wall-clocked the tail.
        const joinedMidRun = completedRunData.joinedMidRun === true;
        const startRecovered = completedRunData.startRecovered === true;
        const unrecoveredPartial = joinedMidRun && !startRecovered;
        const trackedTotalTime = joinedMidRun ? null : endTime - completedRunData.startTime;

        // Get server-validated duration from party messages
        // Require a strictly later completion timestamp: first === last means only the
        // run-start key count was seen (no completion message), not a real 0ms run
        // And no longer than any run can take: a pair that far apart is two
        // different runs' key counts, not one run's start and end.
        const partyMessageDuration =
            !unrecoveredPartial &&
            firstTimestamp &&
            lastTimestamp &&
            lastTimestamp > firstTimestamp &&
            lastTimestamp - firstTimestamp <= MAX_PLAUSIBLE_RUN_MS
                ? lastTimestamp - firstTimestamp
                : null;
        const validated = partyMessageDuration !== null;

        // Use party message duration if available (authoritative), otherwise use tracked duration
        const totalTime = validated ? partyMessageDuration : trackedTotalTime;

        // Calculate statistics (wave times can be empty when completion came from a chat message)
        const hasWaveTimes = completedWaveTimes.length > 0;
        const timedWaves = completedRunData.timedWaves ?? completedWaveTimes.length;
        const avgWaveTime = hasWaveTimes ? completedWaveTimes.reduce((sum, time) => sum + time, 0) / timedWaves : 0;
        const fastestWave = hasWaveTimes ? Math.min(...completedWaveTimes) : 0;
        const slowestWave = hasWaveTimes ? Math.max(...completedWaveTimes) : 0;

        // Build complete run object
        const completedRun = {
            dungeonHrid: completedRunData.dungeonHrid,
            tier: completedRunData.tier,
            startTime: completedRunData.startTime,
            endTime,
            totalTime, // Authoritative duration (party message or tracked)
            trackedDuration: trackedTotalTime, // Wall-clock tracked duration
            partyMessageDuration, // Server-validated duration (null if solo)
            validated, // true if party messages available
            avgWaveTime,
            fastestWave,
            slowestWave,
            wavesCompleted: completedRunData.wavesCompleted,
            waveTimes: completedWaveTimes,
            keyCountMessages: completedKeyCountMessages, // Store key data for history
            keyCountsMap: completedRunData.keyCountsMap, // Include for backward compatibility
            joinedMidRun, // Run was already under way when tracking began; durations are null
            startRecovered, // ...unless its start came back from the party chat log
        };

        // Auto-save completed run to history if we have complete data
        // Only saves runs completed during live tracking (Option A)
        // What may be banked, and on what evidence.
        //
        // A party run is timed by the server's own "Key counts" timestamps and is
        // saved as validated, exactly as it always has been.
        //
        // A solo run has no such messages, and used to be discarded outright — a
        // solo player built no history at all. It is saved on the wall clock
        // instead, marked `validated: false`, but only when this client watched
        // the whole of it: from wave 1 (never the `joinedMidRun` case, whose
        // start we never saw) through to completion, on a clock we can stand
        // behind (never a hibernated run, whose elapsed time may be wildly wrong
        // and which has no server timestamps to check it against).
        //
        // The exclusion of a partial run is the point rather than a side effect of
        // `validated` already being false for one: a run whose start was never
        // seen must not reach history, the run averages, the pace profile or the
        // ROI board by either route.
        const canBankParty = validated && Boolean(completedRunData.keyCountsMap);
        // Solo means no party "Key counts" message was seen for this run at all.
        // A party run that saw only its start message stays unsaved as before: it
        // has server evidence, just not enough of it, and the wall clock is not a
        // substitute for the half of it that is missing.
        // `!joinedMidRun` as well as the anchor test: recovery is a party-chat
        // mechanism and a solo run has no server timestamps to recover from, so a
        // partial solo run stays refused however the rest of this lines up.
        //
        // "No key count was seen" is not the same as "there was nobody to send
        // one". A party run whose key counts never reached this client — the page
        // loaded after them, the party channel was muted, the scan raced the
        // messages — used to bank as solo: a party pace filed under a one-name
        // team key that will never match the real party, dragging the solo
        // averages down with clears no solo player can match. The fight's own
        // roster settles the composition without chat, so it is required: a run
        // that cannot say who was in it is not banked at all.
        const observedParty = completedRunData.partyNames;
        const soloComposition = Array.isArray(observedParty) && observedParty.length === 1;
        const canBankSolo =
            !joinedMidRun &&
            !validated &&
            firstTimestamp === null &&
            !hibernated &&
            Boolean(soloName) &&
            soloComposition;

        if (!unrecoveredPartial && completedRunData.dungeonHrid && (canBankParty || canBankSolo)) {
            try {
                // A party's roster comes from the key counts. A solo run has none,
                // so the team is the one character who ran it — a one-name team key,
                // which is what a party of one would have produced anyway, so it
                // groups, filters and prices (team size 1) alongside the rest.
                const team = canBankParty ? Object.keys(completedRunData.keyCountsMap).sort() : [soloName];
                const teamKey = dungeonTrackerStorage.getTeamKey(team);

                // Get dungeon name from HRID
                const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(completedRunData.dungeonHrid);
                const dungeonName = dungeonInfo ? dungeonInfo.name : 'Unknown';

                // Build run object in unified format
                const runToSave = {
                    // Party: the server's own start timestamp. Solo: when tracking
                    // saw wave 1 begin, which for a whole-run sighting is the start.
                    // A solo start is this device's clock; it is moved onto the server-corrected clock the Clear
                    // History epoch uses, or a slow device files new runs before a clear and the fold drops them
                    timestamp: new Date(
                        canBankParty ? firstTimestamp : completedRunData.startTime + (serverNow() - Date.now())
                    ).toISOString(),
                    duration: canBankParty ? partyMessageDuration : trackedTotalTime,
                    dungeonName: dungeonName,
                    dungeonHrid: completedRunData.dungeonHrid,
                    tier: completedRunData.tier,
                    keyCountsMap: completedRunData.keyCountsMap, // Include key counts
                    // Per-wave times feed the split-time pace profile; without
                    // them history is only a whole-run average, which reads the
                    // easy early waves as a huge lead
                    // A recovered run watched only its tail, so its wave times are
                    // the hard late waves and nothing else. Banking them would bias
                    // the wave average high and describe a wave-48 split as wave 1.
                    // The duration is the whole run and is kept; the waves are not.
                    waveTimes: startRecovered ? [] : completedWaveTimes,
                    avgWaveTime: startRecovered ? 0 : avgWaveTime,
                    validated: canBankParty,
                    // A recovered run's duration was measured from an anchor the
                    // recovery bound let through, so history has to know not to
                    // let it widen that bound next time (see `plausibleMaxRunMs`)
                    startRecovered,
                    // Unchanged for a party run; a solo run says which clock timed it
                    source: canBankParty ? 'chat' : 'tracker',
                };

                // Save to database (with duplicate detection)
                await dungeonTrackerStorage.saveTeamRun(teamKey, runToSave);
            } catch (error) {
                console.error('[Dungeon Tracker] Failed to auto-save run:', error);
            }
        }

        // Notify completion
        this.notifyCompletion(completedRun);

        this.notifyUpdate();
    }

    /**
     * Format time in milliseconds to MM:SS
     * @param {number} ms - Time in milliseconds
     * @returns {string} Formatted time
     */
    formatTime(ms) {
        const totalSeconds = Math.floor(ms / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    /**
     * How an early exit the action feed noticed ended, as far as is known yet.
     *
     * A "Battle ended" already seen for this run makes it a cancel, timed by
     * that message, which a "Party failed" arriving shortly after still turns
     * into a fail. Otherwise nothing has said why: the run is held as an
     * unsettled end, which a "Party failed" or "Battle ended" arriving shortly
     * after labels, and which is otherwise dropped unrecorded (see `holdEnd`).
     *
     * @returns {Object} The `attempt` argument for {@link DungeonTracker#resetTracking}
     */
    earlyExitAttempt() {
        const endedAt = this.currentRun?.battleEndedAt;
        if (Number.isFinite(endedAt)) {
            return { result: RUN_RESULT_CANCEL, endTimestamp: endedAt, endFromServer: true };
        }
        return { unsettled: true };
    }

    /**
     * How a solo run that ended before its last wave ended, judged by the action
     * the next run's wave 1 belongs to.
     *
     * A solo run has no chat to say. Stopping the dungeon marks its action done,
     * which the action feed ends the run on before any new battle, so a run
     * still tracked here was ended by the game: the same queued action went on
     * to its next run, and the only thing that ends a run under a repeating
     * action is the player dying. A different action means the player started
     * a new dungeon over this one, which is a cancel. A run that cannot say
     * which action it began under (one saved before the action was recorded)
     * proves neither and is not recorded. Ended now, on the wall clock, which
     * is completion-to-completion like the solo clears it sits beside.
     *
     * @param {Object|null|undefined} running - The combat action now running
     * @returns {'fail'|'cancel'|null} The attempt's result, or null to record nothing
     */
    soloEarlyEndResult(running) {
        const startedUnder = this.currentRun?.actionId;
        if (startedUnder === null || startedUnder === undefined) return null;
        if (running?.id === null || running?.id === undefined) return null;
        return running.id === startedUnder ? RUN_RESULT_FAIL : RUN_RESULT_CANCEL;
    }

    /**
     * The run in progress, frozen for recording as a failed or canceled attempt.
     * @param {Object} attempt - From the caller of `resetTracking`
     * @returns {Object|null} The snapshot, or null when there is nothing to record
     */
    attemptSnapshot(attempt) {
        if (!attempt || !recordingAttempts()) return null;
        if (!this.isTracking || !this.currentRun) return null;
        if (this.isPaused() && attempt.fromPause !== true) return null;
        // Finished and only waiting for its completion key count: a clear, not an attempt
        if (this.currentRun.awaitingKeyCount === true) return null;
        return {
            ...attempt,
            run: { ...this.currentRun },
            firstTimestamp: this.firstKeyCountTimestamp,
            hibernated: this.hibernationDetected === true || this.currentRun.hibernationDetected === true,
            soloName: dataManager.getCurrentCharacterName?.() ?? null,
            owner: currentOwner(),
            at: Date.now(),
        };
    }

    /**
     * Note a party message's server stamp against the local clock it arrived on.
     * @param {number} timestamp - The message's server timestamp
     */
    noteChatClock(timestamp) {
        if (!Number.isFinite(timestamp)) return;
        this.chatClockSamples.push(Date.now() - timestamp);
        if (this.chatClockSamples.length > CHAT_CLOCK_SAMPLES) this.chatClockSamples.shift();
    }

    /**
     * The local clock minus the server's, as near as recent party messages say.
     *
     * Each message's arrival minus its stamp is that offset plus its delivery
     * time, so the smallest is the closest estimate and never under the true
     * offset. A local time minus it is therefore never later than the server
     * time it stands for.
     *
     * @returns {number|null} Milliseconds, or null before any party message
     */
    chatClockOffset() {
        return this.chatClockSamples.length > 0 ? Math.min(...this.chatClockSamples) : null;
    }

    /**
     * Whether a party message was posted before the run in progress began.
     *
     * Such a message is about an earlier run: the party chat and the action
     * feed are separate streams, so a "Party failed" or "Battle ended" for the
     * run just ended can land after the next run's wave 1 has started it.
     * The run's start is taken as early as any evidence allows (its opening key
     * count, or its local start on the server's clock, less any time it spent
     * paused, since resuming moves both forward) so no message of its own is
     * mistaken for an older one.
     *
     * @param {number} timestamp - The message's server timestamp
     * @returns {boolean} True when the message predates the run
     */
    predatesCurrentRun(timestamp) {
        const run = this.currentRun;
        if (!run || !Number.isFinite(timestamp)) return false;
        const paused = Number.isFinite(run.pausedMs) ? run.pausedMs : 0;
        const starts = [];
        if (Number.isFinite(this.firstKeyCountTimestamp)) starts.push(this.firstKeyCountTimestamp - paused);
        const offset = this.chatClockOffset();
        if (Number.isFinite(run.startTime) && offset !== null) starts.push(run.startTime - paused - offset);
        return starts.length > 0 && timestamp < Math.min(...starts);
    }

    /**
     * When the run being tracked began, on the server's clock: the moment its record will be stamped with
     * (`saveTeamRun` files a run under its start, not its end). Null when no run is being tracked.
     *
     * "Delete all history" uses it to leave a run in progress out of the clear, which the epoch it writes would
     * otherwise cover (the run started before the clear and is only recorded when it ends). A paused run counts:
     * it is waiting behind another action, not abandoned.
     *
     * @returns {number|null} Epoch milliseconds, the earliest start any evidence gives
     */
    getInProgressRunStart() {
        const run = this.currentRun;
        if (!this.isTracking || !run) return null;
        const starts = [];
        if (Number.isFinite(this.firstKeyCountTimestamp)) starts.push(this.firstKeyCountTimestamp);
        if (Number.isFinite(run.recoveredStartTime)) starts.push(run.recoveredStartTime);
        // A solo run is stamped with its device-clock start moved onto the server's clock
        if (Number.isFinite(run.startTime)) starts.push(run.startTime + (serverNow() - Date.now()));
        return starts.length > 0 ? Math.min(...starts) : null;
    }

    /**
     * Hold a failed-or-canceled attempt that may yet be told it was a failure.
     *
     * An unexplained end waits for a message to say how it ended; a cancel
     * waits in case a "Party failed" follows its "Battle ended", since a wipe
     * is a fail whichever of the two the game posts first. Either is written
     * when the window closes (an unexplained one is dropped), or at once when
     * a fail arrives. A run that ends while an older one is held settles the
     * older one first: from then on a message is about the newer run.
     *
     * @param {Object|null} snapshot - The attempt to hold, or null to hold nothing
     */
    holdEnd(snapshot) {
        const previous = this.unsettledEnd;
        this.unsettledEnd = snapshot;
        if (previous && previous !== snapshot) this.flushHeldEnd(previous);
        if (!snapshot) return;
        this.timerRegistry.scheduleTimeout(() => this.flushHeldEnd(snapshot), UNSETTLED_END_WINDOW_MS);
    }

    /**
     * Write a held attempt as whatever it is known to be by now, once.
     * @param {Object} pending - A snapshot passed to {@link DungeonTracker#holdEnd}
     */
    flushHeldEnd(pending) {
        if (!pending || pending.flushed) return;
        pending.flushed = true;
        if (this.unsettledEnd === pending) this.unsettledEnd = null;
        // Nothing ever said how it ended
        if (pending.result !== RUN_RESULT_FAIL && pending.result !== RUN_RESULT_CANCEL) return;
        if (currentOwner() !== pending.owner) return;
        this.recordAttempt(pending).catch((error) => {
            console.error('[Dungeon Tracker] Failed to record a failed or canceled run:', error);
        });
    }

    /**
     * Settle a held attempt now that a chat message has said how it ended.
     *
     * A fail is final and written at once. A cancel only labels an unexplained
     * end, which then waits out the window in case a fail follows.
     *
     * @param {'fail'|'cancel'} result - What the message said
     * @param {number} timestamp - The message's server timestamp
     */
    settleUnsettledEnd(result, timestamp) {
        const pending = this.unsettledEnd;
        if (!pending || pending.flushed) return;
        // A held solo run is not what a party message is about
        if (Array.isArray(pending.run?.partyNames) && pending.run.partyNames.length === 1) return;
        if (Date.now() - pending.at > UNSETTLED_END_WINDOW_MS) {
            this.flushHeldEnd(pending);
            return;
        }
        // Stamped before the held run began: not about it
        if (Number.isFinite(pending.firstTimestamp) && timestamp < pending.firstTimestamp) return;
        if (result === RUN_RESULT_FAIL) {
            Object.assign(pending, { result, endTimestamp: timestamp, endFromServer: true, unsettled: false });
            this.flushHeldEnd(pending);
            return;
        }
        if (pending.result === undefined) {
            Object.assign(pending, { result, endTimestamp: timestamp, endFromServer: true, unsettled: false });
        }
    }

    /**
     * Bank a failed or canceled attempt in run history, on the same evidence
     * rules a clear is banked on.
     *
     * Its duration is measured the way a clear's is, completion to completion:
     * from the party's opening "Key counts" (which is the previous run's
     * completion) or, solo, from when the run began, to the moment it ended.
     * A run whose start was never seen, a wall-clocked run across a sleep,
     * or one that cannot say who was in it is not recorded.
     *
     * @param {Object} snapshot - From {@link DungeonTracker#attemptSnapshot}, with
     *   `result`, `endTimestamp` and `endFromServer` settled
     * @returns {Promise<boolean>} Whether a run was saved
     */
    async recordAttempt(snapshot) {
        const { run, result, endTimestamp, endFromServer, firstTimestamp, hibernated, soloName } = snapshot;
        if (!run?.dungeonHrid) return false;
        if (run.joinedMidRun === true && run.startRecovered !== true) return false;
        if (!Number.isFinite(endTimestamp)) return false;

        const keyCountsMap = run.keyCountsMap && Object.keys(run.keyCountsMap).length > 0 ? run.keyCountsMap : null;
        let team;
        if (keyCountsMap) {
            team = Object.keys(keyCountsMap).sort();
        } else if (Array.isArray(run.partyNames) && run.partyNames.length === 1 && soloName) {
            team = [soloName];
        } else {
            return false;
        }

        // Both ends on one clock: a server-stamped end pairs with the server-stamped start, and a wall-clock
        // end (a solo death, a paused run given up) with the local start, whatever the client clock is off by
        const serverStart = endFromServer === true && Number.isFinite(firstTimestamp) ? firstTimestamp : null;
        // A server-stamped end with no server start is still timed on one clock: the local start is moved
        // onto the server's (see `serverClockShift`)
        const start = serverStart ?? (endFromServer === true ? run.startTime + serverClockShift() : run.startTime);
        if (!Number.isFinite(start)) return false;
        const validated = serverStart !== null && endFromServer === true;
        // A wall clock across a sleep is no measure of anything
        if (!validated && hibernated) return false;

        const duration = endTimestamp - start;
        if (!(duration >= MIN_RECORDED_ATTEMPT_MS) || duration > MAX_PLAUSIBLE_RUN_MS) return false;

        // A death in wave N has cleared N-1 waves at most. The fatal wave can still send an `action_completed`
        // that advances wavesCompleted to N before the next run starts, so a fail is capped by the wave it
        // died in. Clears and cancels are left as counted.
        let wavesCompleted = Number.isInteger(run.wavesCompleted) ? run.wavesCompleted : undefined;
        if (
            result === RUN_RESULT_FAIL &&
            wavesCompleted !== undefined &&
            Number.isInteger(run.currentWave) &&
            run.currentWave > 0
        ) {
            wavesCompleted = Math.min(wavesCompleted, run.currentWave - 1);
        }

        const dungeonInfo = dungeonTrackerStorage.getDungeonInfo(run.dungeonHrid);
        return dungeonTrackerStorage.saveTeamRun(dungeonTrackerStorage.getTeamKey(team), {
            // A locally timed start is moved onto the server-corrected clock the Clear History epoch uses (the
            // duration above stays on the one clock it was measured on); a server-stamped start is already there
            timestamp: new Date(
                serverStart ?? (endFromServer === true ? start : start + serverClockShift())
            ).toISOString(),
            duration,
            dungeonName: dungeonInfo ? dungeonInfo.name : 'Unknown',
            dungeonHrid: run.dungeonHrid,
            tier: run.tier,
            keyCountsMap,
            validated,
            source: validated ? 'chat' : 'tracker',
            result,
            wavesCompleted,
        });
    }

    /**
     * Reset tracking state (on completion, flee, or death)
     * @param {Object} [attempt] - How the run ended, when it ended early and
     *   failed runs are recorded: `{ result, endTimestamp, endFromServer }`, or
     *   `{ unsettled: true }` when no message has said yet. Recorded after the
     *   state is cleared and without being awaited, so nothing the caller does
     *   next waits on the write.
     */
    async resetTracking(attempt = null) {
        this.cancelCompletionKeyCountGrace();
        // A paused run that is discarded was given up: the player put another action in front of it and
        // then dropped or replaced it. Nothing can die while paused, so it is a cancel, ending when the
        // run stopped (not now, which would count the time spent on the other action)
        const snapshot = this.isPaused()
            ? this.attemptSnapshot({
                  result: RUN_RESULT_CANCEL,
                  endTimestamp: this.currentRun.pausedAt,
                  endFromServer: false,
                  fromPause: true,
              })
            : this.attemptSnapshot(attempt);
        // Only a fail is final; see `holdEnd`. Held before the await below,
        // which a chat message can land inside.
        const held = snapshot !== null && snapshot.result !== RUN_RESULT_FAIL;
        this.holdEnd(held ? snapshot : null);

        this.isTracking = false;
        this.currentRun = null;
        this.waveStartTime = null;
        this.lastWaveEndTime = null;
        this.waveTimes = [];
        this.pendingDungeonInfo = null;
        this.currentBattleId = null;

        // Clear party message tracking
        this.firstKeyCountTimestamp = null;
        this.lastKeyCountTimestamp = null;
        this.keyCountMessages = [];
        this.battleStartedTimestamp = null;
        this.pendingNextRunFirstKeyCount = null;
        this.restoredMidRun = false;
        this.joinedMidRun = false;

        // Clear saved state (await to ensure it completes)
        await this.clearInProgressRun();

        if (snapshot && !held && currentOwner() === snapshot.owner) {
            this.recordAttempt(snapshot).catch((error) => {
                console.error('[Dungeon Tracker] Failed to record a failed or canceled run:', error);
            });
        }

        this.notifyUpdate();
    }

    /**
     * The team key the run in progress will be saved under, by the rule
     * `completeDungeon` uses: a solo run is the character's own name, a party is
     * its roster, which names the same players its key counts will. Key counts are
     * used only while no roster is known.
     * @returns {string|null} The key, or null while it is not known
     */
    currentTeamKey() {
        const partyNames = this.currentRun?.partyNames;
        if (this.isSoloRun()) {
            const soloName = dataManager.getCurrentCharacterName?.();
            return soloName ? dungeonTrackerStorage.getTeamKey([soloName]) : null;
        }
        // The roster is who is fighting now; counts can be missing, or a previous run's
        if (Array.isArray(partyNames)) return dungeonTrackerStorage.getTeamKey([...partyNames]);
        const names = Object.keys(this.currentRun?.keyCountsMap || {});
        return names.length > 0 ? dungeonTrackerStorage.getTeamKey(names) : null;
    }

    /**
     * Get current run state
     * @returns {Object|null} Current run state or null
     */
    getCurrentRun() {
        // A paused run is kept, not shown: its dungeon is waiting behind another action
        if (!this.isTracking || !this.currentRun || this.isPaused()) {
            return null;
        }

        // Calculate current elapsed time
        // Use firstKeyCountTimestamp (server-validated start) if available, otherwise use tracked start time
        const now = Date.now();
        // A run joined part-way has no start to measure from. Its own startTime is
        // when tracking noticed it, and the chat anchor — when a scan of the party
        // log finds one at all — may belong to an earlier run. Neither is this run's
        // start, so the panel is handed the one figure that is true (time since we
        // picked the run up) and told plainly that that is what it is.
        //
        // Unless the party's chat handed us the run's real start and it survived
        // both checks in `assessRecoveredStart` — then the anchor is better
        // evidence than our own clock ever was, and the run is a whole one.
        //
        // And never for a run the fight says was solo. A solo run produces no
        // party messages, so a chat anchor it somehow acquired is another run's
        // — the reported "Chat: 92:39" on an eleven-minute Chimerical Den was
        // the moment the player had joined the party. Such a run is timed on its
        // own clock, or labelled "Watched:" when even that is only the tail.
        const solo = this.isSoloRun();
        const joinedMidRun = this.currentRun.joinedMidRun === true;
        const startRecovered = this.currentRun.startRecovered === true && !solo;
        const chatStart = solo ? null : (this.currentRun.recoveredStartTime ?? this.firstKeyCountTimestamp ?? null);
        const runStartTime =
            joinedMidRun && !startRecovered ? this.currentRun.startTime : (chatStart ?? this.currentRun.startTime);
        // A chat start is the server's stamp, so the time since it is read on the server's clock
        const totalElapsed = (runStartTime === this.currentRun.startTime ? now : serverNow()) - runStartTime;
        const currentWaveElapsed = this.waveStartTime ? now - this.waveStartTime.getTime() : 0;

        // Calculate average wave time so far
        const timedWaves = this.currentRun.timedWaves ?? this.waveTimes.length;
        const avgWaveTime = this.waveTimes.length > 0 ? this.waveTimes.reduce((sum, t) => sum + t, 0) / timedWaves : 0;

        // Calculate ETA
        const remainingWaves = this.currentRun.maxWaves - this.currentRun.wavesCompleted;
        const estimatedTimeRemaining = avgWaveTime > 0 ? avgWaveTime * remainingWaves : 0;

        // Calculate fastest/slowest wave times
        const fastestWave = this.waveTimes.length > 0 ? Math.min(...this.waveTimes) : 0;
        const slowestWave = this.waveTimes.length > 0 ? Math.max(...this.waveTimes) : 0;

        return {
            dungeonHrid: this.currentRun.dungeonHrid,
            dungeonName: this.currentRun.dungeonHrid
                ? dungeonTrackerStorage.getDungeonInfo(this.currentRun.dungeonHrid)?.name
                : 'Unknown',
            tier: this.currentRun.tier,
            currentWave: this.currentRun.currentWave, // Already 1-indexed from new_battle message
            maxWaves: this.currentRun.maxWaves,
            wavesCompleted: this.currentRun.wavesCompleted,
            totalElapsed,
            currentWaveElapsed,
            avgWaveTime,
            fastestWave,
            slowestWave,
            waveTimes: [...this.waveTimes],
            estimatedTimeRemaining,
            keyCountsMap: this.currentRun.keyCountsMap || {}, // Party member key counts
            teamKey: this.currentTeamKey(),
            hibernationDetected: this.hibernationDetected || this.currentRun.hibernationDetected || false,
            // Whether the figure above really is measured from a party chat
            // timestamp. The "Chat:" label may only be shown when it is — a
            // sleep during a run that is being timed on its own clock says
            // nothing about where the clock came from.
            elapsedFromPartyChat: runStartTime !== this.currentRun.startTime,
            // The run was already under way when tracking began
            joinedMidRun,
            joinedAtWave: this.currentRun.joinedAtWave ?? null,
            // Its start came back from the party's own chat timestamps
            startRecovered,
            // `totalElapsed` is time since tracking noticed the run, NOT its duration.
            // Never label it as the run's elapsed time. A recovered run is measured
            // from a real start, so this is false and the panel says "Elapsed:".
            elapsedIsSinceNoticed: joinedMidRun && !startRecovered,
        };
    }

    /**
     * The dungeon the character is running while there is no run to show for it.
     *
     * Page load with a dungeon in progress and no restorable record leaves the
     * tracker armed but not tracking, and waves run around thirty-five seconds —
     * so the panel used to sit blank for the best part of a minute. This is what
     * it says instead: the dungeon's name and tier, and nothing that pretends to
     * be a run. No run is started, no time is invented, nothing is written; the
     * real run replaces it as soon as the next `new_battle` arrives.
     *
     * @returns {{dungeonHrid: string, dungeonName: string, tier: number|null,
     *   maxWaves: number|null, pending: true, betweenRuns?: true}|null} The provisional card, or null
     */
    getPendingDungeon() {
        if (this.isTracking || !this.pendingDungeonInfo?.dungeonHrid) {
            return null;
        }

        const info = dungeonTrackerStorage.getDungeonInfo(this.pendingDungeonInfo.dungeonHrid);
        return {
            dungeonHrid: this.pendingDungeonInfo.dungeonHrid,
            dungeonName: info?.name ?? 'Unknown',
            tier: this.pendingDungeonInfo.tier ?? null,
            maxWaves: info?.maxWaves ?? null,
            pending: true,
            // Set only in the gap after a solo run of a repeating action: the
            // run just finished, and the next one has not sent its wave 1 yet
            ...(this.pendingDungeonInfo.betweenRuns ? { betweenRuns: true } : {}),
        };
    }

    /**
     * Register a callback for run updates
     * @param {Function} callback - Callback function
     */
    onUpdate(callback) {
        this.updateCallbacks.push(callback);
    }

    /**
     * Unregister a callback for run updates
     * @param {Function} callback - Callback function to remove
     */
    offUpdate(callback) {
        const index = this.updateCallbacks.indexOf(callback);
        if (index > -1) {
            this.updateCallbacks.splice(index, 1);
        }
    }

    /**
     * Notify all registered callbacks of an update
     */
    notifyUpdate() {
        for (const callback of this.updateCallbacks) {
            try {
                callback(this.getCurrentRun());
            } catch (error) {
                console.error('[Dungeon Tracker] Update callback error:', error);
            }
        }
    }

    /**
     * Notify all registered callbacks of completion
     * @param {Object} completedRun - Completed run data
     */
    notifyCompletion(completedRun) {
        for (const callback of this.updateCallbacks) {
            try {
                callback(null, completedRun);
            } catch (error) {
                console.error('[Dungeon Tracker] Completion callback error:', error);
            }
        }
    }

    /**
     * Check if currently tracking a dungeon
     * @returns {boolean} True if tracking
     */
    isTrackingDungeon() {
        return this.isTracking;
    }

    /**
     * Cleanup for character switching
     */
    async cleanup() {
        try {
            if (this.handlers.newBattle) {
                webSocketHook.off('new_battle', this.handlers.newBattle);
                this.handlers.newBattle = null;
            }
            if (this.handlers.actionCompleted) {
                webSocketHook.off('action_completed', this.handlers.actionCompleted);
                this.handlers.actionCompleted = null;
            }
            if (this.handlers.actionsUpdated) {
                webSocketHook.off('actions_updated', this.handlers.actionsUpdated);
                this.handlers.actionsUpdated = null;
            }
            if (this.handlers.chatMessage) {
                webSocketHook.off('chat_message_received', this.handlers.chatMessage);
                this.handlers.chatMessage = null;
            }

            // Reset all tracking state
            this.isTracking = false;
            this.currentRun = null;
            this.waveStartTime = null;
            this.lastWaveEndTime = null;
            this.waveTimes = [];
            this.pendingDungeonInfo = null;
            this.currentBattleId = null;
            this._emptyRestore = null;

            // Clear party message tracking
            this.firstKeyCountTimestamp = null;
            this.lastKeyCountTimestamp = null;
            this.keyCountMessages = [];
            this.battleStartedTimestamp = null;
            this.pendingNextRunFirstKeyCount = null;
            this.restoredMidRun = false;
            this.joinedMidRun = false;
            this.recentChatMessages = [];
            // A held cancel already knows how it ended and how long it ran: write it rather than drop it
            // with its timer. An end nothing has explained is still dropped, and `flushHeldEnd` refuses a
            // write once the character has changed. A page closing never reaches here, so a cancel held
            // across a reload is still lost (the run store is a read-merge-write that cannot finish there).
            if (this.unsettledEnd) this.flushHeldEnd(this.unsettledEnd);
            this.unsettledEnd = null;
            this.chatClockSamples = [];
            this._expiredCompletionKeyCountCutoff = null;

            // Reset hibernation detection
            this.hibernationDetected = false;
            this._lostTimeBeat = null;

            // The five-second veto `canRestoreRecord` applies after a run
            // completes, guarding against a record whose IndexedDB clear is
            // still in flight. That clear is this character's, and so is the
            // veto: carried across a switch it refuses the ARRIVING character's
            // genuine in-progress record, which is not stale at all.
            this._lastCompletionTime = 0;

            if (this.visibilityHandler) {
                document.removeEventListener('visibilitychange', this.visibilityHandler);
                this.visibilityHandler = null;
            }

            // Clear character ID
            this.characterId = null;

            // Clear all callbacks
            this.updateCallbacks = [];

            this.timerRegistry.clearAll();
            this._completionKeyCountGrace = null;

            // Clear saved in-progress run
            await this.clearInProgressRun();

            // Reset initialization flag
            this.isInitialized = false;
        } catch (error) {
            console.error('[Dungeon Tracker] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Backfill team runs from party chat history
     * Scans all "Key counts:" messages and calculates run durations
     * @returns {Promise<{runsAdded: number, teams: Array<string>}>} Backfill results
     */
    async backfillFromChatHistory() {
        try {
            const messages = document.querySelectorAll('[class*="ChatMessage_chatMessage"]');
            const events = [];
            // A line can be in the log twice: chat history keeps a restored line beside the live one when its stamp
            // was saved in another date format. Paired with itself, a key count made a run of no length, and the
            // real run it opened was then refused as that run's duplicate
            const seen = new Set();
            const addEvent = (event) => {
                const line = JSON.stringify([event.type, event.timestamp.getTime(), event.dungeonName, event.team]);
                if (seen.has(line)) return;
                seen.add(line);
                events.push(event);
            };

            // Extract all relevant events: key counts, party failed, battle ended, battle started
            for (const msg of messages) {
                const text = msg.textContent || '';

                // FILTER: Skip player messages
                // Player messages carry the sender's name element; system messages
                // carry only a timestamp. The game renamed ChatMessage_username to
                // ChatMessage_name (with a CharacterName_* element inside) — match
                // all spellings so the filter survives either direction.
                const hasUsername =
                    msg.querySelector(
                        '[class*="ChatMessage_username"], [class*="ChatMessage_name"], [class*="CharacterName_"]'
                    ) !== null;
                if (hasUsername) {
                    continue; // Skip player messages
                }

                // FALLBACK: Check if text starts with non-timestamp text followed by colon
                if (/^[^[]+:/.test(text)) {
                    continue; // Skip player messages
                }

                // Parse timestamp from message display format: [MM/DD HH:MM:SS AM/PM] or [DD-M HH:MM:SS]
                const timestampMatch = foldStampPeriod(text).match(
                    /\[(\d{1,2})([-/])(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/
                );
                if (!timestampMatch) continue;

                const timestamp = stampFromMatch(timestampMatch);
                if (!timestamp) continue;

                // Extract "Battle started:" messages
                if (text.includes(DUNGEON_BATTLE_STARTED)) {
                    const dungeonName = text.split(DUNGEON_BATTLE_STARTED)[1]?.split(']')[0]?.trim();
                    if (dungeonName) {
                        addEvent({
                            type: 'battle_start',
                            timestamp,
                            dungeonName,
                        });
                    }
                }
                // Extract "Key counts:" messages
                else if (text.includes(DUNGEON_KEY_COUNTS)) {
                    // Parse team composition from key counts
                    const keyCountsMap = this.parseKeyCountsFromMessage(text);
                    const playerNames = Object.keys(keyCountsMap).sort();

                    if (playerNames.length > 0) {
                        addEvent({
                            type: 'key',
                            timestamp,
                            team: playerNames,
                            keyCountsMap,
                        });
                    }
                }
                // Extract "Party failed" messages
                else if (text.match(DUNGEON_PARTY_FAILED_RE)) {
                    addEvent({
                        type: 'fail',
                        timestamp,
                    });
                }
                // Extract "Battle ended:" messages (fled/canceled)
                else if (text.includes(DUNGEON_BATTLE_ENDED)) {
                    const dungeonName = text.split(DUNGEON_BATTLE_ENDED)[1]?.split(']')[0]?.trim();
                    addEvent({
                        type: 'cancel',
                        timestamp,
                        dungeonName,
                    });
                }
            }

            // Sort events by timestamp, the hour a clock change repeats told apart while they are in chat order
            resolveRepeatedHour(events);
            events.sort((a, b) => a.timestamp - b.timestamp);

            // Chat carries no tier, so a backfilled run stays untiered: the dungeon
            // running now says nothing about which tier an older run was. Its hrid
            // does follow from the name, and a live copy of the run keeps its tier
            // (see `saveTeamRun`).
            const runningAction = runningCombatAction(dataManager.getCurrentActions?.());
            const runningZoneInfo = runningAction
                ? dataManager.getActionDetails?.(runningAction.actionHrid)?.combatZoneInfo
                : null;
            const currentDungeon =
                runningZoneInfo?.isDungeon === true
                    ? {
                          hrid: runningAction.actionHrid,
                          name: dungeonTrackerStorage.getDungeonInfo(runningAction.actionHrid)?.name || null,
                      }
                    : null;

            // Build runs from events: key→key pairs are clears. Key→fail and
            // key→cancel are failed and canceled attempts, kept only when the
            // player has opted in to recording them.
            const withAttempts = recordingAttempts();
            let runsAdded = 0;
            const teamsSet = new Set();

            for (let i = 0; i < events.length; i++) {
                const event = events[i];
                if (event.type !== 'key') continue; // Only process key count events

                let next = events[i + 1];
                if (!next) break; // No next event
                // A wipe can post "Battle ended" just before "Party failed": the fail wins, as it does live
                if (next.type === 'cancel' && events[i + 2]?.type === 'fail') next = events[i + 2];

                const attemptResult =
                    withAttempts && next.type === 'fail'
                        ? RUN_RESULT_FAIL
                        : withAttempts && next.type === 'cancel'
                          ? RUN_RESULT_CANCEL
                          : null;

                // A clear when the next event is also a key count; an attempt when it is a recorded end
                if (next.type === 'key' || attemptResult) {
                    const duration = chatStampGapMs(event.timestamp, next.timestamp);

                    // Two key counts further apart than any run takes are two
                    // runs' boundaries, not one run's start and end
                    if (duration > MAX_PLAUSIBLE_RUN_MS) continue;
                    // A ready-check that fell through is no attempt
                    if (attemptResult && duration < MIN_RECORDED_ATTEMPT_MS) continue;

                    // The run is the dungeon the party last started. A "Battle
                    // ended" names a dungeon too, but only the one it ended: it
                    // used to be preferred, which filed a Sinister Circus run
                    // under the Pirate Cove canceled the day before, though
                    // "Battle started: Sinister Circus" sat between them. Chat
                    // loses its oldest lines first, so a later start is never
                    // missing while an earlier end is still there; the end is
                    // only a fallback for a log that has lost every start.
                    const before = events.slice(0, i).reverse();
                    const battleStart = before.find((e) => e.type === 'battle_start');
                    const battleEnded = before.find((e) => e.type === 'cancel' && e.dungeonName);
                    const dungeonName = battleStart?.dungeonName || battleEnded?.dungeonName || 'Unknown';

                    // Get team key
                    const teamKey = dungeonTrackerStorage.getTeamKey(event.team);
                    teamsSet.add(teamKey);

                    // Save team run with dungeon name
                    const run = {
                        timestamp: event.timestamp.toISOString(),
                        duration: duration,
                        dungeonName: dungeonName,
                    };
                    if (attemptResult) run.result = attemptResult;

                    if (currentDungeon && currentDungeon.name && dungeonName === currentDungeon.name) {
                        if (currentDungeon.hrid) run.dungeonHrid = currentDungeon.hrid;
                    }

                    const saved = await dungeonTrackerStorage.saveTeamRun(teamKey, run);
                    if (saved) {
                        runsAdded++;
                    }
                }
                // Otherwise the key count ended in a fail or cancel that is not being recorded
            }

            return {
                runsAdded,
                teams: Array.from(teamsSet),
            };
        } catch (error) {
            console.error('[Dungeon Tracker] Backfill error:', error);
            return {
                runsAdded: 0,
                teams: [],
            };
        }
    }
}

const dungeonTracker = new DungeonTracker();

export default dungeonTracker;
