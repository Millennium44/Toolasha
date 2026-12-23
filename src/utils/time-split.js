/**
 * Where a combat session's time went: fighting, waiting between battles, dead.
 *
 * Read off the same messages as `fight-clock.js`, one interval at a time: the stretch before a message is
 * judged by what was true when it began. Fighting is exactly what the fight clock counted, so it is not
 * kept here. A stretch the clock did not count is a respawn wait when every monster was dead or the whole
 * party was down, and is otherwise left unmeasured: the session time less fighting and waiting is what
 * nothing can speak for.
 *
 * A player is dead from the message that states no health for them to the one that states some. Their dead
 * time comes out of whichever part the interval was, so that each player's parts still add up.
 */

import { MAX_FIGHT_GAP_MS, STALL_MIN_MS } from './fight-clock.js';

/**
 * A split that has seen nothing yet.
 * @returns {{lastAt: number, span: number, wait: number, down: Object, players: Object}}
 */
export function newTimeSplit() {
    return {
        /** When the last message arrived, ms */
        lastAt: 0,
        /** From the first message to the last, ms; summed so a clock stepping back adds nothing */
        span: 0,
        /** Respawn waits, ms */
        wait: 0,
        /** The last long silence counted as a wait, ms, taken back if it proves to be a frozen page */
        longWait: 0,
        /** Player slot → true while dead */
        down: {},
        /** Player slot → `{inFight, inWait}`: ms dead, by the part of the session it came out of */
        players: {},
    };
}

/**
 * Take back a long silence counted as a respawn wait, once it proves to have held fights.
 * @param {Object} split - From {@link newTimeSplit}, mutated
 * @param {number} gap - The silence before the backlog, ms
 */
export function retractStall(split, gap) {
    if (split.longWait !== gap) return;
    split.wait -= gap;
    split.longWait = 0;
}

/**
 * Close the interval that ends with this message, then take in who it says is alive.
 *
 * @param {Object} split - From {@link newTimeSplit}, mutated
 * @param {Object} interval
 * @param {number} interval.now - When the message arrived, ms
 * @param {number} interval.fought - Fighting time the fight clock counted for it, ms
 * @param {boolean} interval.over - Whether every monster was already dead when the interval began
 * @param {Object} [interval.players] - The message's `pMap` or `players`
 * @param {boolean} [interval.roster] - Whether `players` names the whole party, as `new_battle` does
 */
export function noteInterval(split, { now, fought, over, players, roster = false }) {
    const known = Object.keys(split.down);
    const allDown = known.length > 0 && known.every((slot) => split.down[slot]);
    const gap = split.lastAt > 0 ? now - split.lastAt : 0;
    split.lastAt = now;
    if (gap > 0) split.span += gap;

    let part = null;
    if (fought > 0) part = 'inFight';
    else if (gap > 0 && gap < MAX_FIGHT_GAP_MS && (over || allDown)) part = 'inWait';

    if (part) {
        if (part === 'inWait') {
            split.wait += gap;
            if (gap >= STALL_MIN_MS) split.longWait = gap;
        }
        for (const slot of known) {
            if (!split.down[slot]) continue;
            const row = (split.players[slot] ||= { inFight: 0, inWait: 0 });
            row[part] += part === 'inFight' ? fought : gap;
        }
    }

    if (roster) split.down = {};
    for (const [slot, unit] of Object.entries(players || {})) {
        const health = Number(unit?.cHP ?? unit?.currentHitpoints);
        if (unit?.leftCombat === true) delete split.down[slot];
        else if (Number.isFinite(health)) split.down[slot] = health <= 0;
    }
}
