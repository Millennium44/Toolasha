/**
 * Reflect state
 *
 * Which players have a reflect (Spike Shell, Retribution) up, for the
 * `reflecting` option of `damage-attribution.js`. That option is inert without
 * it: thorns move a monster's hit counter exactly like a swing, so only the
 * wearer's buff state tells the two apart.
 *
 * ## Two sources, the newer one answers, and which one it was is recorded
 *
 * - **The buff map.** `new_battle` states every player's `combatBuffMap`, the
 *   complete list of what is on them. An entry joins back to its ability through
 *   `effectForBuff`, and a reflect entry that has not expired is the answer.
 * - **A cast that landed.** A tick never restates the map: 0 of 4,591 on eight solo
 *   recordings, so a recast in mid-battle is only visible as a cast. It lands when
 *   the caster's attack counter rises with the reflect prepared going into the tick,
 *   and the buff starts there: of 19 landings recorded, 14 were stated by the next map
 *   as starting 0.03 to 0.05 s before the tick, 3 earlier (their messages came late) and
 *   2 by none. It then lasts what the ability data says.
 *
 * A map says what was on the unit when it was stated, so it overrules every cast
 * seen before it, and a cast that landed after it is the newer word. Both end when the
 * wearer dies.
 *
 * Where a slot's attack counter is not streamed, being seen preparing a reflect
 * stands in for the landing. {@link REFLECT_WINDOW_MS} is how long one is taken to
 * last without a stated duration: on a 57-slot trial trace the recasts land at a p90
 * of 32.7 s and thorns-shaped ticks up to 32.8 s after a cast.
 */

import { abilityEffects, effectForBuff } from './ability-effects.js';
import { localTimeOf } from '../core/server-clock.js';

/** The abilities whose buff reflects damage onto an attacker */
export const REFLECT_ABILITIES = new Set(['/abilities/spike_shell', '/abilities/retribution']);

/** How long a remembered reflect cast is taken to still be up */
export const REFLECT_WINDOW_MS = 33_000;

/** Nanoseconds in a second, the unit every stated duration uses */
const NANOSECONDS_PER_SECOND = 1e9;

/**
 * A fresh reflect state.
 * @returns {{buffMaps: Object, casts: Object, preparing: Object, attacks: Object, sources: Object,
 *   damage: {buffMap: number, castWindow: number}}}
 */
export function newReflectState() {
    return {
        /** Player index → the last `combatBuffMap` stated for the slot */
        buffMaps: {},
        /** Player index → `{hrid, at, landed}`, the last reflect cast since the slot's map was stated */
        casts: {},
        /** Player index → the ability being prepared, null for anything else */
        preparing: {},
        /** Player index → the last attack counter seen */
        attacks: {},
        /** Player index → `'buffMap'` or `'castWindow'`, whichever last answered for the slot */
        sources: {},
        /** Reflect damage credited, by the source that said the reflect was up */
        damage: { buffMap: 0, castWindow: 0 },
    };
}

/**
 * Keep the buff maps a message states.
 *
 * A unit the message does not mention, or mentions without a map, keeps what it
 * had: a tick is a patch, not a census. A map this module can read replaces the
 * casts seen before it, which is why a caller notes casts first.
 *
 * @param {Object} state - From {@link newReflectState}, mutated
 * @param {Object} units - `new_battle`'s `players` or a tick's `pMap`
 * @param {Object} [abilityDetailMap] - Game data; without it no map can be read
 */
export function noteReflectBuffs(state, units, abilityDetailMap) {
    const readable = buffMapReadable(abilityDetailMap);
    for (const [index, unit] of Object.entries(units || {})) {
        const map = unit?.combatBuffMap;
        if (!map || typeof map !== 'object') continue;
        state.buffMaps[index] = map;
        if (readable) delete state.casts[index];
    }
}

/**
 * Remember whose reflect landed.
 *
 * Called after attribution, like `noteActions`: the tick a cast lands on is not
 * yet under the reflect it applies. Call it with a `new_battle` too, before
 * {@link noteReflectBuffs}: a battle can open with the cast half done.
 *
 * @param {Object} state - From {@link newReflectState}, mutated
 * @param {Object} units - A tick's `pMap` or `new_battle`'s `players`
 * @param {number} now - ms since epoch
 */
export function noteReflectCasts(state, units, now) {
    for (const [index, unit] of Object.entries(units || {})) {
        const attacks = Number(unit?.atkCounter ?? unit?.attackAttemptCounter);
        const prepared = state.preparing[index];
        if (Number.isFinite(attacks)) {
            if (REFLECT_ABILITIES.has(prepared) && attacks > state.attacks[index]) {
                state.casts[index] = { hrid: prepared, at: now, landed: true };
            }
            state.attacks[index] = attacks;
        }

        const hrid = unit?.abilityHrid || unit?.preparingAbilityHrid;
        if (REFLECT_ABILITIES.has(hrid) && !Number.isFinite(attacks)) state.casts[index] = { hrid, at: now };
        // An entry naming neither an ability nor an auto-attack says nothing about what is prepared
        if (hrid) state.preparing[index] = hrid;
        else if (unit?.isAutoAtk || unit?.isPreparingAutoAttack) state.preparing[index] = null;

        // Death takes every buff with it, and whatever was being cast
        const health = unit?.cHP ?? unit?.currentHitpoints;
        if (health !== undefined && health !== null && Number(health) <= 0) {
            delete state.casts[index];
            delete state.buffMaps[index];
            state.preparing[index] = null;
        }
    }
}

/**
 * Whether the game data can join a buff map entry to a reflect ability at all.
 * @param {Object} [abilityDetailMap] - Game data
 * @returns {boolean}
 */
function buffMapReadable(abilityDetailMap) {
    for (const hrid of REFLECT_ABILITIES) {
        if (abilityEffects(hrid, abilityDetailMap)?.selfBuffs?.length) return true;
    }
    return false;
}

/**
 * The reflect ability a buff map says is up.
 *
 * Expiry as `combat-unit-buff-bars.js` reads it: the live duration in
 * nanoseconds from `startTime`, else the duration the ability data states, and an
 * entry with neither is taken to be on the unit.
 *
 * @param {Object} buffMap - One unit's `combatBuffMap`
 * @param {number} now - ms since epoch
 * @param {Object} [abilityDetailMap] - Game data
 * @returns {string|null} The ability hrid, or null when no reflect is up
 */
export function reflectFromBuffMap(buffMap, now, abilityDetailMap) {
    for (const [uniqueHrid, buff] of Object.entries(buffMap || {})) {
        const record = effectForBuff(buff?.uniqueHrid || uniqueHrid, abilityDetailMap);
        if (!record || !REFLECT_ABILITIES.has(record.abilityHrid)) continue;

        const live = Number(buff?.duration) / NANOSECONDS_PER_SECOND;
        const seconds = Number.isFinite(live) && live > 0 ? live : record.durationSeconds;
        const started = Date.parse(String(buff?.startTime ?? ''));
        if (seconds && Number.isFinite(started) && localTimeOf(started) + seconds * 1000 <= now) continue;
        return record.abilityHrid;
    }
    return null;
}

/**
 * Whether a remembered cast's buff is still up.
 * @param {{hrid: string, at: number, landed: boolean}} [cast] - From `state.casts`
 * @param {number} now - ms since epoch
 * @param {Object} [abilityDetailMap] - Game data
 * @returns {boolean}
 */
function castStillUp(cast, now, abilityDetailMap) {
    if (!cast) return false;
    const buffs = cast.landed ? abilityEffects(cast.hrid, abilityDetailMap)?.selfBuffs || [] : [];
    const stated = Math.max(0, ...buffs.map((buff) => Number(buff.durationSeconds) || 0));
    const window = stated ? stated * 1000 : REFLECT_WINDOW_MS;
    return now >= cast.at && now - cast.at <= window;
}

/**
 * The `reflecting` callback for one tick.
 *
 * @param {Object} state - From {@link newReflectState}; `sources` is mutated
 * @param {number} now - ms since epoch
 * @param {Object} [abilityDetailMap] - Game data
 * @returns {Function} `(index) => hrid|null`
 */
export function reflectingFor(state, now, abilityDetailMap) {
    const readable = buffMapReadable(abilityDetailMap);
    return (index) => {
        const map = state.buffMaps[index];
        const mapped = Boolean(map && readable);
        const cast = state.casts[index];
        // Only casts newer than the map are left, so one that landed is the newer word
        if (castStillUp(cast, now, abilityDetailMap)) {
            state.sources[index] = 'castWindow';
            return cast.hrid;
        }
        state.sources[index] = mapped ? 'buffMap' : 'castWindow';
        return mapped ? reflectFromBuffMap(map, now, abilityDetailMap) : null;
    };
}

/**
 * Charge a tick's reflect events to the source that answered for their player.
 * @param {Object} state - From {@link newReflectState}, mutated
 * @param {Array<Object>} events - From `attributeTick`
 */
export function noteReflectEvents(state, events) {
    for (const event of events || []) {
        if (!event?.isReflect) continue;
        const source = state.sources[event.playerIndex] === 'buffMap' ? 'buffMap' : 'castWindow';
        state.damage[source] += Number(event.amount) || 0;
    }
}

/**
 * What the reflect state knows, for a console check.
 * @param {Object} state - From {@link newReflectState}
 * @param {number} [now] - ms since epoch
 * @returns {{sources: Object, buffMapSlots: string[], casts: Object, damage: Object}}
 */
export function reflectSummary(state, now = Date.now()) {
    const casts = {};
    for (const [index, cast] of Object.entries(state?.casts || {})) {
        casts[index] = { hrid: cast.hrid, secondsAgo: Math.round((now - cast.at) / 100) / 10 };
    }
    return {
        sources: { ...(state?.sources || {}) },
        buffMapSlots: Object.keys(state?.buffMaps || {}),
        casts,
        damage: { ...(state?.damage || { buffMap: 0, castWindow: 0 }) },
    };
}
