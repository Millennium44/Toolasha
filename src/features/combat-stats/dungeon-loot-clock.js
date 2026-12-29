/**
 * Dungeon loot clock
 *
 * A dungeon pays out only when its last wave is cleared, so the run in progress has taken time and
 * dropped nothing yet. A daily figure that divides the chests by all elapsed time understates income
 * and key cost by up to one run. The collector keeps one clock per combat and stamps it on every player
 * of a dungeon snapshot as `dungeonClock`, so `calculatePlayerStats` reads it for any caller:
 *
 * - `partyChests`: regular dungeon chests across the party
 * - `chests`: this player's own, which says whether the clock still describes their loot
 * - `battleId`, `wave`: of the last battle, to see the next run begin (`battleId` advances once per run
 *   and `wave` restarts, under one `combatStartTime`)
 * - `runStartSeconds`: seconds into combat when the run in progress began, null when that was not seen
 * - `runSeconds`, `timedRuns`: the summed length and number of cleared runs seen from start to end;
 *   failed runs are in neither
 * - `carriedSeconds`: what was left out when the last run failed, run down over the next one
 * - `silenceMs`: the observation clock's silence total when stamped, to tell a run start that was
 *   watched from one that passed while nobody was looking
 */

import { DUNGEON_CHEST_ENTRY_KEYS } from '../../utils/dungeon-keys.js';

/**
 * Regular dungeon chests in a loot map (one per entry key spent).
 * @param {Object|undefined} loot - A totalLootMap
 * @returns {number}
 */
export function countDungeonChests(loot) {
    let count = 0;
    for (const entry of Object.values(loot || {})) {
        if (DUNGEON_CHEST_ENTRY_KEYS[entry?.itemHrid]) count += entry.count || 0;
    }
    return count;
}

/** A dungeon's waves count from 1 */
const FIRST_WAVE = 1;

/**
 * Seconds of `durationSeconds` left out as the run in progress: its age, up to an average cleared run.
 * After a failed run, what was being left out then is kept and run down by the new run's age, so the
 * failed run enters the figure over the next minutes rather than in one step.
 * @param {Object} clock - With a known `runStartSeconds`
 * @param {number} durationSeconds - Seconds since combat started
 * @returns {number}
 */
function excludedSeconds(clock, durationSeconds) {
    const age = durationSeconds - clock.runStartSeconds;
    // No cleared run timed yet: nothing to say how long this one should take
    const averageRunSeconds = clock.timedRuns > 0 ? clock.runSeconds / clock.timedRuns : Infinity;
    return Math.max(Math.min(age, averageRunSeconds), (clock.carriedSeconds || 0) - age);
}

/**
 * The clock after one more battle of a combat.
 * @param {Object|null} previous - The clock stamped on the previous battle of the same combat, or null
 * @param {Object} battle
 * @param {number} battle.partyChests - Regular dungeon chests across the party now
 * @param {number} battle.durationSeconds - Seconds since combat started
 * @param {number} battle.battleId
 * @param {number|null} battle.wave
 * @param {number} battle.silenceMs - The observation clock's silence total now
 * @param {boolean} [battle.unwatched] - The previous battle is from before a gap nobody watched
 * @returns {{partyChests: number, battleId: number, wave: number|null, runStartSeconds: number|null,
 *   runSeconds: number, timedRuns: number, carriedSeconds: number, silenceMs: number}}
 */
export function advanceDungeonClock(
    previous,
    { partyChests, durationSeconds, battleId, wave, silenceMs, unwatched = false }
) {
    const seen = { partyChests, battleId, wave, silenceMs };
    if (!previous) {
        const runStartSeconds = wave === FIRST_WAVE ? durationSeconds : null;
        return { ...seen, runStartSeconds, runSeconds: 0, timedRuns: 0, carriedSeconds: 0 };
    }

    const gap = unwatched || silenceMs !== previous.silenceMs;
    const cleared = partyChests > previous.partyChests;
    // A new run: cleared, or failed and begun again
    const wavesStartedOver = Number.isFinite(wave) && Number.isFinite(previous.wave) && wave < previous.wave;
    const restarted = cleared || battleId !== previous.battleId || wavesStartedOver;
    const held = previous.runStartSeconds ?? null;
    let runStartSeconds = held;
    let carriedSeconds = previous.carriedSeconds || 0;
    if (restarted) {
        // Across a gap the new run began at some unknown time
        runStartSeconds = gap ? null : durationSeconds;
        // A failed run, with chests to keep a rate over
        const failed = !cleared && !gap && held !== null && partyChests > 0;
        carriedSeconds = failed ? excludedSeconds(previous, durationSeconds) : 0;
    }

    const timed = cleared && !gap && held !== null;
    return {
        ...seen,
        runStartSeconds,
        carriedSeconds,
        runSeconds: (previous.runSeconds || 0) + (timed ? durationSeconds - held : 0),
        timedRuns: (previous.timedRuns || 0) + (timed ? 1 : 0),
    };
}

/**
 * Seconds to rate one player's dungeon chests and keys over: all but the run in progress, which has
 * paid nothing yet (see `excludedSeconds`). Failed runs count. Once a run has gone on longer than an
 * average cleared run, the time past that counts too, so a run that drags pulls the rate down gradually.
 * @param {Object} playerData - A snapshot player, with `loot` and maybe `dungeonClock`
 * @param {number} durationSeconds - Seconds since combat started
 * @returns {number} The seconds to rate over; `durationSeconds` itself when the start of the run in
 *   progress was not seen, lies past `durationSeconds` (a clock offset learned since), or the clock was
 *   taken over different loot (two observers' copies of a combat merged)
 */
export function dungeonLootDuration(playerData, durationSeconds) {
    const clock = playerData?.dungeonClock;
    const start = clock?.runStartSeconds;
    if (!(start > 0) || !(durationSeconds >= start)) return durationSeconds;
    if (clock.chests !== countDungeonChests(playerData.loot)) return durationSeconds;

    return durationSeconds - excludedSeconds(clock, durationSeconds);
}
