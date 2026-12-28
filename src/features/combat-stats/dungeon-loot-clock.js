/**
 * Dungeon loot clock
 *
 * A dungeon pays out only when its last wave is cleared, so the run in progress has taken time and
 * dropped nothing yet. A daily figure that divides the chests by all elapsed time understates income
 * and key cost by up to one run. The collector keeps one clock per run and stamps it on every player
 * of the snapshot as `dungeonClock`, so `calculatePlayerStats` reads it for any caller:
 *
 * - `partyChests`: regular dungeon chests across the party
 * - `chests`: this player's own, which says whether the clock still describes their loot
 * - `lootSeconds`: seconds from the start of combat to the last time a chest dropped, 0 when no drop
 *   has been timed
 * - `clears`: drops seen, one per cleared run
 * - `watchSeconds`: seconds into combat when the count began
 * - `silenceMs`: the observation clock's silence total when stamped, to tell a drop that was watched
 *   from one that landed while nobody was looking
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

/**
 * The clock after one more battle of a run.
 * @param {Object|null} previous - The clock stamped on the previous battle of the same run, or null
 * @param {Object} battle
 * @param {number} battle.partyChests - Regular dungeon chests across the party now
 * @param {number} battle.durationSeconds - Seconds since combat started
 * @param {number} battle.silenceMs - The observation clock's silence total now
 * @param {boolean} [battle.unwatched] - The previous battle is from before a gap nobody watched
 * @returns {{partyChests: number, lootSeconds: number, clears: number, watchSeconds: number,
 *   silenceMs: number}}
 */
export function advanceDungeonClock(previous, { partyChests, durationSeconds, silenceMs, unwatched = false }) {
    const grew = previous && partyChests > previous.partyChests;
    // Nothing to time by: watching starts here, or chests landed while nobody was looking, so when the
    // last one dropped is unknown until the next drop
    if (!previous || (grew && (unwatched || silenceMs !== previous.silenceMs))) {
        return { partyChests, lootSeconds: 0, clears: 0, watchSeconds: durationSeconds, silenceMs };
    }
    return {
        partyChests,
        lootSeconds: grew ? durationSeconds : previous.lootSeconds,
        clears: previous.clears + (grew ? 1 : 0),
        watchSeconds: previous.watchSeconds,
        silenceMs,
    };
}

/**
 * Seconds to rate one player's dungeon chests and keys over. Up to one average run since the last
 * chest is the run in progress and is left out; anything longer is time spent failing, which earns
 * nothing and counts.
 * @param {Object} playerData - A snapshot player, with `loot` and maybe `dungeonClock`
 * @param {number} durationSeconds - Seconds since combat started
 * @returns {number} The seconds to rate over; `durationSeconds` itself when no drop has been timed or
 *   the clock was taken over different loot (two observers' copies of a run merged)
 */
export function dungeonLootDuration(playerData, durationSeconds) {
    const clock = playerData?.dungeonClock;
    if (!(durationSeconds > 0) || !(clock?.lootSeconds > 0) || !(clock.clears > 0)) return durationSeconds;
    if (clock.chests !== countDungeonChests(playerData.loot)) return durationSeconds;

    const averageRunSeconds = Math.max(0, clock.lootSeconds - clock.watchSeconds) / clock.clears;
    return Math.max(clock.lootSeconds, durationSeconds - averageRunSeconds);
}
