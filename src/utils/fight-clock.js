/**
 * How much of the time between combat ticks was spent fighting.
 *
 * The damage meters divide by this, so it has to cover the fight the damage came
 * from and nothing else. The gap's length cannot tell the two apart:
 *
 * - The respawn between battles is not fighting, yet ticks keep arriving through
 *   it (regeneration, a buff recast), each less than two seconds from the last.
 * - A quiet stretch inside a battle is fighting, and in a solo fight neither side
 *   swinging for over two seconds is ordinary: four of the five zone recordings
 *   hold one to six such gaps, and a 6,904-tick solo capture held 20, the longest
 *   3.9 s. Its only longer ones, over 5 s, were the player lying dead.
 *
 * So a gap counts when it lies inside one battle with a monster still alive. The
 * wait from a `new_battle` to its first tick counts as none, as it always has.
 */

/** The longest gap counted; past it the feed stalled (a sleeping tab, a dead socket, a solo death's wait) */
export const MAX_FIGHT_GAP_MS = 5000;

/** The longest gap counted after every monster seen is dead, in a battle whose roster was never stated */
const MAX_UNSURE_GAP_MS = 2000;

/**
 * A clock that has seen nothing yet.
 * @returns {{lastAt: number, battleId: *, announced: boolean, rosterKnown: boolean, health: Object}}
 */
export function newFightClock() {
    return {
        lastAt: 0,
        battleId: null,
        /** Whether a `new_battle` has arrived since the last tick */
        announced: false,
        /** Whether `health` names every monster of this battle, not just those a tick mentioned */
        rosterKnown: false,
        /** Monster slot → its latest health, null while nothing has stated it */
        health: {},
    };
}

/**
 * Note that a battle began.
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `new_battle` payload
 */
export function noteFightStart(clock, data) {
    clock.announced = true;
    clock.rosterKnown = true;
    clock.health = {};
    for (const [slot, monster] of Object.entries(data?.monsters || {})) {
        clock.health[slot] = monster?.currentHitpoints ?? null;
    }
}

/**
 * Advance the clock by one tick.
 *
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `battle_updated` payload
 * @param {number} now - When it arrived, ms
 * @returns {{ms: number, untimed: boolean}} Fighting time since the last tick, and whether this
 *   tick follows an uncounted gap inside one battle, so a rate should leave its damage out too
 */
export function advanceFightClock(clock, data, now) {
    const sameBattle = !clock.announced && data?.battleId === clock.battleId;
    if (!sameBattle && !clock.announced) {
        clock.health = {};
        clock.rosterKnown = false;
    }
    clock.announced = false;
    clock.battleId = data?.battleId;

    // Read before this tick's health goes in: the blow that ends a gap may be the last kill
    const known = Object.values(clock.health);
    const over = known.length > 0 && known.every((health) => health !== null && health <= 0);
    for (const [slot, monster] of Object.entries(data?.mMap || {})) {
        const health = Number(monster?.cHP ?? monster?.currentHitpoints);
        if (Number.isFinite(health)) clock.health[slot] = health;
    }

    const started = clock.lastAt > 0;
    const gap = started ? now - clock.lastAt : 0;
    clock.lastAt = now;
    if (!sameBattle) return { ms: 0, untimed: false };

    const limit = !over ? MAX_FIGHT_GAP_MS : clock.rosterKnown ? 0 : MAX_UNSURE_GAP_MS;
    return { ms: gap > 0 && gap < limit ? gap : 0, untimed: started && gap >= limit };
}
