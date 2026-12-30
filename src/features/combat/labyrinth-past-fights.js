/**
 * Simming the recorded fights that had no odds when they were fought
 *
 * Only ever on a press in the Accuracy tab. Each distinct build, monster and level is simmed once, from the build saved
 * with the fight, by the sim a room's tile uses, one at a time and behind anything the player asked for. The odds go
 * onto the fights (`labyrinth-later-odds.js`), every so often, so a Stop or a reload loses at most the last few sims
 * and the next press goes on from there: what is left to do is simply the fights still without odds.
 */

import dataManager from '../../core/data-manager.js';
import { serverNow } from '../../core/server-clock.js';
import { simBuild } from '../../utils/script-version.js';
import { buildGameDataPayload } from '../combat-sim/combat-sim-adapter.js';
import { runLabyrinthSimulation } from '../combat-sim/combat-sim-runner.js';
import labFightRecorder from './labyrinth-fight-recorder.js';
import { indexFights, isChance, laterOdds, sureFights, withLaterOdds } from './labyrinth-later-odds.js';
import { totalsUnderRules } from './labyrinth-outcome-log.js';
import { replayBuildKey } from './labyrinth-replay-inputs.js';
import { countingRules } from './labyrinth-rules.js';
import { getSimHours, getSimStopRule } from './labyrinth-sim-cache.js';

/** One tab at a time for each character: they share the pool being written */
const LOCK = 'toolasha-lab-past-fights';
/** How long between writes while it runs: each one saves the whole pool */
const FLUSH_MS = 20_000;
/** How long to wait while the player's own sims run, or after one of their Stops took this sim with it */
const YIELD_MS = 2000;
/** Sims in a row lost to a Stop pressed elsewhere before this gives up too */
const MAX_LOST = 5;

/** Saved builds' keys, by the object they are: the key is written from all of it */
const buildKeys = new WeakMap();
function buildKeyOf(inputs) {
    if (!buildKeys.has(inputs)) buildKeys.set(inputs, replayBuildKey(inputs));
    return buildKeys.get(inputs);
}

/** A moment by this device's clock, on the server's clock fights are stamped by: never earlier, to the next second */
const onFightClock = (at) => (at > 0 ? at + Math.max(0, Math.ceil((serverNow() - Date.now()) / 1000) * 1000) : 0);

/** Prototype methods mixed into LabyrinthClearRate */
export const pastFightMethods = {
    /**
     * The recorded fights by room since the record was last reset, read again only when the pool, the game's rules or
     * that moment changed.
     * @param {Object} now - `labyrinthRules()`
     * @returns {Map} From `indexFights`
     */
    _fightIndex(now) {
        const fights = labFightRecorder.pooled();
        const sighting = countingRules(now)?.sighting ?? null;
        const clearedAt = onFightClock(this._outcomesClearedAt);
        const held = this._fightIndexHeld;
        const same = held?.fights === fights && held.count === fights.length && held.sighting === sighting;
        if (same && held.clearedAt === clearedAt) return held.rooms;
        const rooms = indexFights(fights, now, clearedAt);
        this._fightIndexHeld = { fights, count: fights.length, sighting, clearedAt, rooms };
        return rooms;
    },

    /**
     * The record under the current rules with the odds worked out later counted in; for reading only.
     * @param {Object} current - Buckets under the current rules, or their part since a mark
     * @param {Object} now - `labyrinthRules()`
     * @param {{whole?: Object, since?: number}} [options] - See `withLaterOdds`
     * @returns {Object}
     */
    withLaterOdds(current, now, { whole, since = 0 } = {}) {
        return withLaterOdds(current, this._fightIndex(now), { whole, since: onFightClock(since) });
    },

    /**
     * What the Accuracy tab offers and shows about these fights.
     * @returns {{open: number, sims: number, leftOut: number, run: Object|null}} `open` fights could be simmed in
     *   `sims` sims; `leftOut` have no odds and cannot be; `run` is the one under way. Nothing until the record is
     *   loaded: without it no fight can be told to be unjudged
     */
    pastFights() {
        if (!this._outcomesLoaded) return { open: 0, sims: 0, leftOut: 0, run: this._pastRun ?? null };
        const groups = this._pastFightGroups();
        const now = this.labyrinthRules();
        const current = totalsUnderRules(this._outcomes, countingRules(now));
        let left = 0;
        for (const [key, room] of this._fightIndex(now)) {
            left += room.lacking - sureFights(room, current[key]).later.length;
        }
        const open = groups.reduce((sum, group) => sum + group.fights.length, 0);
        return { open, sims: groups.length, leftOut: left - open, run: this._pastRun ?? null };
    },

    /** @returns {Array<{inputs: Object, monsterHrid: string, roomLevel: number, fights: Array<Object>}>} Newest first */
    _pastFightGroups() {
        const now = this.labyrinthRules();
        const current = totalsUnderRules(this._outcomes, countingRules(now));
        const groups = new Map();
        for (const [key, room] of this._fightIndex(now)) {
            if (!room.open.length) continue;
            for (const fight of sureFights(room, current[key]).open) {
                const { monsterHrid, roomLevel, replayInputs: inputs } = fight;
                const id = `${key}|${buildKeyOf(inputs)}`;
                if (!groups.has(id)) groups.set(id, { inputs, monsterHrid, roomLevel, fights: [] });
                groups.get(id).fights.push(fight);
            }
        }
        const newest = (group) => Math.max(...group.fights.map((fight) => Number(fight.battleStartedAt) || 0));
        return [...groups.values()].sort((a, b) => newest(b) - newest(a));
    },

    /** Be told while a run goes on and when it ends; one listener, the panel's */
    watchPastFights(listener) {
        this._pastListener = listener;
    },

    /** End the run after the sim under way, which still counts */
    stopPastFights() {
        if (this._pastRun) this._pastRun.stopping = true;
        this._pastListener?.(this._pastRun ?? null);
    },

    /**
     * Sim them, on one tab only.
     * @returns {Promise<'done'|'stopped'|'busy'|'elsewhere'>} 'elsewhere' when another tab is at it
     */
    async simPastFights() {
        if (this._pastRun) return 'busy';
        const run = { done: 0, total: 0, stopping: false };
        this._pastRun = run;
        try {
            const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
            if (typeof locks?.request !== 'function') return await this._runPastFights(run);
            return await locks.request(
                `${LOCK}-${dataManager.getCurrentCharacterId?.()}`,
                { ifAvailable: true },
                (lock) => (lock ? this._runPastFights(run) : 'elsewhere')
            );
        } finally {
            if (this._pastRun === run) this._pastRun = null;
            this._pastListener?.(null);
        }
    },

    /** @private */
    async _runPastFights(run) {
        const epoch = this.simEpoch();
        const character = dataManager.getCurrentCharacterId?.();
        const sighting = this.rulesSighting();
        const ours = () =>
            this.simEpoch() === epoch &&
            dataManager.getCurrentCharacterId?.() === character &&
            this.rulesSighting() === sighting;
        const goesOn = () => ours() && !run.stopping;
        const pause = () => new Promise((resolve) => setTimeout(resolve, YIELD_MS));

        await this.loadOutcomes();
        if ((await labFightRecorder.load()) === null || !goesOn()) return 'stopped';
        const groups = this._pastFightGroups();
        const gameData = buildGameDataPayload();
        if (!gameData) return 'stopped';
        run.total = groups.reduce((sum, group) => sum + group.fights.length, 0);
        this._pastListener?.(run);

        let held = [];
        let flushedAt = Date.now();
        const flush = () => {
            // Another character's pool is in memory by then
            if (held.length && ours()) labFightRecorder.fillLater(held);
            held = [];
            flushedAt = Date.now();
        };
        try {
            for (const { inputs, monsterHrid, roomLevel, fights } of groups) {
                // Gone or given odds since the list was made: a Reset, or a sync from a device that did the same
                const ids = new Set(fights.map((fight) => fight.recordId));
                const wanted = labFightRecorder
                    .pooled()
                    .some((one) => ids.has(one.recordId) && !isChance(one.predicted) && !laterOdds(one));
                if (!wanted) {
                    run.done += fights.length;
                    continue;
                }
                let result = null;
                for (let lost = 0; !result;) {
                    while (goesOn() && this._hiddenSimsWait()) await pause();
                    if (!goesOn()) return 'stopped';
                    try {
                        result = await runLabyrinthSimulation({
                            gameData,
                            playerDTOs: [inputs.playerDTO],
                            zoneHrid: '/actions/combat/fly',
                            monsterHrid,
                            roomLevel,
                            crates: inputs.crates,
                            hours: getSimHours(),
                            precision: getSimStopRule(),
                            communityBuffs: inputs.communityBuffs,
                            labyrinthCombatBuffs: inputs.labyrinthCombatBuffs,
                            fullAbilities: inputs.fullAbilities,
                        });
                    } catch (error) {
                        if (error?.message !== 'Cancelled') {
                            console.error('[LabyrinthClearRate] Simming a recorded fight failed:', error);
                            break;
                        }
                        // A Stop pressed for something else ends every sim: this one is run again a little later
                        lost += 1;
                        if (lost >= MAX_LOST) return 'stopped';
                        await pause();
                    }
                }
                if (!ours()) return 'stopped';
                const trials = result?.labyAttemptCount || 0;
                if (trials > 0) {
                    const chance = (result.encounters || 0) / trials;
                    held.push({
                        ids: [...ids],
                        odds: { chance, trials, by: simBuild(), at: Date.now() },
                    });
                }
                run.done += fights.length;
                this._pastListener?.(run);
                if (Date.now() - flushedAt > FLUSH_MS) flush();
            }
            return run.stopping ? 'stopped' : 'done';
        } finally {
            flush();
        }
    },
};
