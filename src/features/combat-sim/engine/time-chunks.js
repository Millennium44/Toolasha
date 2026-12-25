/**
 * Equal sim-time chunks of a run: what each stretch of the run tallied.
 *
 * An upgrade row's error bar is the error of a DIFFERENCE between two runs. With the shared seed the two runs draw
 * the same random numbers, so most of their luck is common and cancels out of the difference; how much cancels
 * depends on how soon the runs diverge, which no formula on the totals can know. Measured instead: each run is cut
 * into the same equal windows of simulated time, and the spread of the per-window differences between the two runs
 * is the error of their difference (batch means; see `pairedDeltaNoise` in upgrade-advisor.js).
 *
 * A chunk holds exactly what the run's metrics are built from, so the sum of the chunks is the run:
 * - `encounters`, and `deaths` by unit (players and monsters: monster kills price the drops);
 * - per player: experience (summed over skills), damage dealt, consumables used by item, time out of mana;
 * - `lootStates` and `dungeonQtyStates`, the histograms the drop value is read from;
 * - `dungeons`, dungeon completions.
 * Only what a chunk changed is kept (no zero leaves), so a chunk is a few dozen numbers.
 *
 * Taken by snapshot, not by instrumenting each tally: at each boundary the cumulative tallies are copied and the
 * chunk is their difference from the last copy, so a revived monster's undone kill lands where it is undone and the
 * chunks add up to the totals by construction.
 */

/** Chunks per run: enough for a stable spread (49 degrees of freedom), few enough to stay small */
export const TIME_CHUNKS_PER_RUN = 50;

/**
 * Shortest chunk, in sim-ns. A chunk must be long against anything that carries over from one to the next (a buff
 * or cooldown cycle, a dungeon run of several minutes, a death and its respawn), or neighboring chunks are not
 * independent and their spread understates the error. Fifteen minutes is several of the longest of those.
 */
export const MIN_TIME_CHUNK_NS = 15 * 60 * 1e9;

/**
 * How many chunks a run of this length is cut into: {@link TIME_CHUNKS_PER_RUN}, fewer when the chunks would be
 * shorter than {@link MIN_TIME_CHUNK_NS}, and at least one.
 * @param {number} limitNs - The run's time limit in sim-ns
 * @returns {number}
 */
export function timeChunkCount(limitNs) {
    const n = Math.floor((Number(limitNs) || 0) / MIN_TIME_CHUNK_NS);
    return Math.max(1, Math.min(TIME_CHUNKS_PER_RUN, n));
}

/** A deep copy of the numeric leaves of a nested tally (objects of objects of numbers) */
function copyTally(tally) {
    const out = {};
    for (const [key, value] of Object.entries(tally || {})) {
        if (typeof value === 'number') out[key] = value;
        else if (value && typeof value === 'object') out[key] = copyTally(value);
    }
    return out;
}

/**
 * `current - previous` over the numeric leaves of both, without the leaves that did not move (and without branches
 * left empty). Null when nothing moved. Walks the union of keys: a revive takes a kill back and deletes a loot bucket
 * that drops to zero, and that bucket's -1 belongs to the chunk the revive landed in.
 */
function diffTally(current, previous) {
    let out = null;
    const keys = new Set([...Object.keys(current || {}), ...Object.keys(previous || {})]);
    for (const key of keys) {
        const value = current?.[key];
        const before = previous?.[key];
        let delta = null;
        if (typeof value === 'number' || (value === undefined && typeof before === 'number')) {
            const d = (typeof value === 'number' ? value : 0) - (typeof before === 'number' ? before : 0);
            if (d !== 0) delta = d;
        } else if ((value && typeof value === 'object') || (before && typeof before === 'object')) {
            delta = diffTally(
                value && typeof value === 'object' ? value : null,
                before && typeof before === 'object' ? before : null
            );
        }
        if (delta !== null) (out ??= {})[key] = delta;
    }
    return out;
}

/**
 * The cumulative tallies a chunk is the difference of.
 * @param {Object} simResult - The run's SimResult so far
 * @param {Array<Object>} players - The party (their hrids key the per-player tallies)
 * @param {number} dungeonsCompleted - The zone's completion count so far
 * @param {number} time - Sim time of the snapshot, which an out-of-mana spell still open is counted up to
 * @returns {Object}
 */
function snapshotTallies(simResult, players, dungeonsCompleted, time) {
    const xp = {};
    const damage = {};
    const consumables = {};
    const oom = {};
    for (const player of players || []) {
        const hrid = player?.hrid;
        if (!hrid) continue;
        xp[hrid] = Object.values(simResult.experienceGained?.[hrid] || {}).reduce((s, v) => s + (Number(v) || 0), 0);
        damage[hrid] = Number(simResult.totalDamageDealt?.[hrid]) || 0;
        consumables[hrid] = copyTally(simResult.consumablesUsed?.[hrid]);
        const spell = simResult.playerRanOutOfManaTime?.[hrid];
        if (spell) {
            const open = spell.isOutOfMana ? time - spell.startTimeForOutOfMana : 0;
            oom[hrid] = (Number(spell.totalTimeForOutOfMana) || 0) + open;
        }
    }
    return {
        encounters: Number(simResult.encounters) || 0,
        dungeons: Number(dungeonsCompleted) || 0,
        deaths: copyTally(simResult.deaths),
        xp,
        damage,
        consumables,
        oom,
        lootStates: copyTally(simResult.lootStates),
        dungeonQtyStates: copyTally(simResult.dungeonQtyStates),
    };
}

/**
 * Cuts one run into equal chunks of simulated time as it goes. `advanceTo(time)` closes every boundary at or before
 * `time` (call it before processing an event at `time`), `finish(time)` closes the last chunk at the end of the run.
 */
export class TimeChunkRecorder {
    /**
     * @param {number} limitNs - The run's time limit
     * @param {Function} read - `(time) => snapshot` of the cumulative tallies (see {@link snapshotTallies})
     */
    constructor(limitNs, read) {
        this.limit = Number(limitNs) || 0;
        this.count = timeChunkCount(this.limit);
        this.read = read;
        this.chunks = [];
        this.start = 0;
        this.previous = read(0);
    }

    /** Time the next chunk ends at; the last chunk ends with the run */
    nextBoundary() {
        return this.chunks.length + 1 >= this.count ? Infinity : (this.limit * (this.chunks.length + 1)) / this.count;
    }

    _close(end) {
        const current = this.read(end);
        const moved = diffTally(current, this.previous) || {};
        this.chunks.push({ t: end - this.start, ...moved });
        this.previous = current;
        this.start = end;
    }

    /** Close every chunk that ends at or before `time` */
    advanceTo(time) {
        let boundary = this.nextBoundary();
        while (time >= boundary) {
            this._close(boundary);
            boundary = this.nextBoundary();
        }
    }

    /**
     * Close the run: any boundaries it reached, then the last chunk at `time`.
     * @param {number} time - Where the run stopped
     * @returns {Array<Object>} The chunks
     */
    finish(time) {
        this.advanceTo(time);
        if (time > this.start || this.chunks.length === 0) this._close(time);
        return this.chunks;
    }
}

/**
 * A recorder reading a CombatSimulator's live tallies.
 * @param {Object} simulator - The CombatSimulator (its `simResult`, `players` and `zone`)
 * @param {number} limitNs - The run's time limit
 * @returns {TimeChunkRecorder}
 */
export function recorderFor(simulator, limitNs) {
    const startDungeons = Number(simulator.zone?.dungeonsCompleted) || 0;
    return new TimeChunkRecorder(limitNs, (time) =>
        snapshotTallies(
            simulator.simResult,
            simulator.players,
            (Number(simulator.zone?.dungeonsCompleted) || 0) - startDungeons,
            time
        )
    );
}
