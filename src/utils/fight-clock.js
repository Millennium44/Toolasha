/**
 * How much of the time between combat messages was spent fighting.
 *
 * The damage meters divide by this, so it has to cover the fight the damage came
 * from and nothing else: from a `new_battle` to the last kill of that battle.
 *
 * - The windup counts. A battle starts when its `new_battle` arrives and the first
 *   tick follows 0.2 to 4.6 s later; leaving that out read 2 to 6% short on eight
 *   solo recordings.
 * - The respawn between battles does not, although ticks keep arriving through it
 *   (regeneration, a buff recast), each less than two seconds from the last.
 * - A quiet stretch with a monster alive counts, however long. When the page falls
 *   behind (a frozen tab, a busy main thread) the messages arrive late but all of
 *   them arrive, and the damage is a health difference across the gap: time and
 *   damage belong together. A dropped socket ends in a fresh `new_battle`, which
 *   restates the health as well as the time, so that gap counts for neither.
 * - A long wait with the whole party down does not: a solo respawn goes 9 s without
 *   a tick.
 */

/** The longest gap counted; past it nothing says the same fight was still being watched */
export const MAX_FIGHT_GAP_MS = 60_000;

/** The longest gap counted while everybody in the party is dead */
export const MAX_DOWN_GAP_MS = 5000;

/** The longest gap counted after every monster seen is dead, in a battle whose roster was never stated */
const MAX_UNSURE_GAP_MS = 2000;

/**
 * A clock that has seen nothing yet.
 * @returns {{lastAt: number, battleId: *, announced: boolean, rosterKnown: boolean, health: Object, party: Object}}
 */
export function newFightClock() {
    return {
        /** When the last tick or `new_battle` arrived */
        lastAt: 0,
        battleId: null,
        /** Whether a `new_battle` has arrived since the last tick */
        announced: false,
        /** Whether `health` names every monster of this battle, not just those a tick mentioned */
        rosterKnown: false,
        /** Monster slot → its latest health, null while nothing has stated it */
        health: {},
        /** Player slot → its latest health */
        party: {},
    };
}

/** @param {Object} health - Slot → health @returns {boolean} Whether somebody is known and nobody is alive */
function allDown(health) {
    const known = Object.values(health);
    return known.length > 0 && known.every((value) => value !== null && value <= 0);
}

/**
 * Keep the health a message states.
 * @param {Object} health - Slot → health, mutated
 * @param {Object} units - A tick's `mMap` or `pMap`
 */
function noteHealth(health, units) {
    for (const [slot, unit] of Object.entries(units || {})) {
        const value = Number(unit?.cHP ?? unit?.currentHitpoints);
        if (Number.isFinite(value)) health[slot] = value;
    }
}

/**
 * Note that a battle began.
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `new_battle` payload
 * @param {number} now - When it arrived, ms
 */
export function noteFightStart(clock, data, now) {
    clock.announced = true;
    clock.rosterKnown = true;
    clock.health = {};
    for (const [slot, monster] of Object.entries(data?.monsters || {})) {
        clock.health[slot] = monster?.currentHitpoints ?? null;
    }
    clock.party = {};
    noteHealth(clock.party, data?.players);
    clock.lastAt = now;
}

/**
 * Advance the clock by one tick.
 *
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `battle_updated` payload
 * @param {number} now - When it arrived, ms
 * @returns {{ms: number, untimed: boolean}} Fighting time since the last tick or the battle's start,
 *   and whether this tick follows an uncounted gap inside one battle, so a rate should leave its
 *   damage out too
 */
export function advanceFightClock(clock, data, now) {
    const sameBattle = clock.announced || (clock.lastAt > 0 && data?.battleId === clock.battleId);
    if (!sameBattle) {
        clock.health = {};
        clock.party = {};
        clock.rosterKnown = false;
    }
    clock.announced = false;
    clock.battleId = data?.battleId;

    // Read before this tick's health goes in: the blow that ends a gap may be the last kill
    const over = allDown(clock.health);
    const down = allDown(clock.party);
    noteHealth(clock.health, data?.mMap);
    noteHealth(clock.party, data?.pMap);

    const gap = now - clock.lastAt;
    clock.lastAt = now;
    if (!sameBattle) return { ms: 0, untimed: false };

    let limit = down ? MAX_DOWN_GAP_MS : MAX_FIGHT_GAP_MS;
    if (over) limit = clock.rosterKnown ? 0 : MAX_UNSURE_GAP_MS;
    return { ms: gap > 0 && gap < limit ? gap : 0, untimed: gap >= limit };
}
