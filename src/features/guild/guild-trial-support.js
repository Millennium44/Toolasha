/**
 * What a trial fight can say about a player besides damage.
 *
 * The trials feature already splits damage per player. The next four questions a
 * guild asks — who tanked it, who healed it, who kept the buffs up, and how much
 * was mitigated — are not four questions of the same kind, because the payload
 * answers three of them and cannot answer the fourth. This file is the three,
 * and the fourth is documented here rather than estimated somewhere else.
 *
 * ## What a tick actually carries
 *
 * Surveyed across five recorded runs — 6,700 `battle_updated` messages — a
 * `pMap` entry has exactly these fields and no others:
 *
 * ```
 * cHP  mHP  cMP  mMP  isActive  leftCombat
 * atkCounter  isAutoAtk  abilityHrid  int  dmgCounter  critCounter  isStunned
 * ```
 *
 * So:
 *
 * - **Damage taken** is health falling, and **healing received** is health
 *   rising. Both are measured here, per player, by diffing the same way
 *   `damage-attribution.js` diffs monsters. In a trial specifically these are
 *   cleaner than in the open world: the guide replaces food and drinks with a
 *   flat regeneration, so nobody is quietly topping themselves up from a
 *   consumable nobody else can see.
 * - **Casts** are `atkCounter` rising, and what was cast is the ability the
 *   player was preparing — the join `damage-attribution.js` already makes.
 *   Counting them per ability gives "who kept Provoke up" without inventing a
 *   number for it.
 * - **Damage mitigated cannot be derived.** Nothing in the payload states a hit
 *   before armour, resistance or parry took their share; only the health that
 *   was actually lost is on the wire. A "mitigated" figure would be this
 *   script's own combat model run against the loadout — a simulation with a
 *   measurement's name on it — so it is not offered. What *is* offered is the
 *   mitigation *ratings* each player brought, which `guild-loadouts.js` already
 *   captures from `battle_unit_fetched`, and damage actually taken, here.
 * - **Threat has no live figure either.** `combatStats.threat` is a rating on
 *   the loadout and is captured; which unit the boss is currently attacking is
 *   never stated. Damage taken is the observable proxy and is what the tank row
 *   shows.
 *
 * ## Crediting a heal to the healer
 *
 * The health rise lands on the *recipient*, and the payload does not say who
 * caused it. This uses the discipline the damage attribution uses rather than a
 * second, looser one: on a tick where exactly one player cast a healing ability,
 * the rises on that tick are credited to them; where none or several did, the
 * amount is kept as `unattributed` and shown as such. A guild would rather see
 * "1.2M healed, 300K of it unattributed" than a number quietly assigned to
 * whoever was most likely.
 *
 * Which abilities heal is read from the game's own data — an
 * `abilityDetailMap` entry whose `abilityEffects` carry an `effectType`
 * containing "heal" — with a small name fallback for a client that has not
 * loaded. Buff abilities are found the same way, from effects that carry
 * `buffs`.
 *
 * ## A corpse standing up is not a heal
 *
 * Health going from exactly zero to positive is a revive, and it returns the
 * whole bar in one tick. Folded in as healing it dwarfs every real cast on the
 * table — a healer credited with a party member's entire maximum, on a tick
 * they may not have acted at all — so it is counted as a revive, per player,
 * and its health is kept out of the attribution altogether. The idea is
 * KikiMeter's (see `third-party/kikimeter/`).
 *
 * ## Regeneration is not a failure to attribute, and it stopped being reported as one
 *
 * A watched trial with the party near full health showed "0 party hps" over
 * "22.7K unattributed" for the whole fight — a bucket that reads like the
 * attribution failing, when most of it was the trial's own flat regeneration
 * (the guide replaces food and drinks with it) plus on-cast heal procs like
 * Blooming Trident's Bloom, which no healing-ability stream will ever label.
 * Two refinements, each with the same no-guessing discipline:
 *
 * - **Regeneration identifies itself by its shape.** A regen tick heals every
 *   below-full unit by the same *fraction of its own maximum* — no cast heal
 *   scales per-recipient-max — so a multi-unit rise at one uniform small
 *   fraction, across units with different maxima, is regeneration and teaches
 *   the fraction ({@link splitRegenRises}). Once learned, a lone rise of that
 *   exact size (or a smaller one that tops its unit to full) is regeneration
 *   too. Units sharing one maximum cannot distinguish a flat party heal from
 *   regen, so nothing is learned from them.
 * - **A lone caster owns the rises their tick carries.** The server groups
 *   each tick by actor — the fact the damage side's presence rung is built on
 *   — so when exactly one player cast an *ability* on a tick and the
 *   non-regeneration rises land beside it, they are that cast's effect: a
 *   heal, a leech, or an on-cast proc. Auto-attacks do not qualify (procs
 *   like Bloom fire "on ability cast"), and several casters on one tick still
 *   separate nothing.
 *
 * What remains after both is genuinely unattributed and is labelled with what
 * it most likely is: overlapping heals, or a proc from a caster whose
 * counters this stream does not carry.
 */

import dataManager from '../../core/data-manager.js';

/** Abilities that heal, when client data cannot be read */
const HEAL_NAME_PATTERN = /heal|rejuvenat|mend|restor|renew/i;

/** Abilities that buff, when client data cannot be read */
const BUFF_NAME_PATTERN = /aura|frenzy|berserk|precision|toughness|spike_shell|provoke|fury|might|blessing/i;

/**
 * What an ability does, as far as the game's own data says.
 *
 * Read from `abilityEffects` rather than from a list this file maintains: a list
 * goes stale the first time an ability is added, and the effect type is the
 * game's own statement of what the thing does.
 *
 * @param {string} hrid - Ability hrid, or `auto`/`idle` from the attribution state
 * @param {Object} [detailMap] - `abilityDetailMap`; read from client data when omitted
 * @returns {{heals: boolean, buffs: boolean, known: boolean}} What it does
 */
export function classifyAbility(hrid, detailMap) {
    const id = String(hrid || '');
    if (!id || id === 'auto' || id === 'idle') return { heals: false, buffs: false, known: true };

    const map = detailMap || dataManager.getInitClientData?.()?.abilityDetailMap || {};
    const detail = map?.[id];
    const effects = Array.isArray(detail?.abilityEffects) ? detail.abilityEffects : null;

    if (effects) {
        let heals = false;
        let buffs = false;
        for (const effect of effects) {
            if (String(effect?.effectType || '').includes('heal')) heals = true;
            if (Array.isArray(effect?.buffs) && effect.buffs.length) buffs = true;
        }
        return { heals, buffs, known: true };
    }

    // No client data. The names are a fallback and are marked as such, so a
    // caller can say "read from the ability names" rather than implying the game
    // confirmed it
    return { heals: HEAL_NAME_PATTERN.test(id), buffs: BUFF_NAME_PATTERN.test(id), known: false };
}

/**
 * The largest fraction of a unit's maximum health a regen tick may be.
 *
 * The trial's stated regeneration is a few percent; a tenth is generous
 * headroom, and anything above it is a heal whatever its shape — a cap so a
 * party-wide burst heal that happens to land uniform can never teach itself in
 * as "regeneration".
 */
export const REGEN_FRACTION_CAP = 0.1;

/** How far off the exact fraction a rise may round and still be regen, in HP */
const REGEN_ROUNDING_HP = 1;

/**
 * How recently a slot must have cast a heal to share, in the by-caster view, a
 * rise on a tick nobody cast on.
 *
 * A heal's rise can land on a tick of its own. On the 2026-09-07 trace (31
 * healers), per-player error against the game's healing totals was 3.14% at
 * 5 s with 183.7K unplaced, 3.27% at 10 s with 89.5K, 4.84% at 20 s and 5.17% at
 * 60 s. Spreading what is left over everyone present instead read 9.91%, and
 * KikiMeter's rule as written (lone present player, lone mana spender, then
 * everyone present) 114%.
 */
export const HEAL_CASTER_WINDOW_MS = 10_000;

/**
 * The slots that cast a heal within {@link HEAL_CASTER_WINDOW_MS} of a tick.
 * @param {Object} state - From {@link newSupportState}
 * @param {number|null} at - The tick's time
 * @returns {string[]} Player slots
 */
function recentHealers(state, at) {
    if (!Number.isFinite(at)) return [];
    return Object.entries(state.lastHealAt || {})
        .filter(([, castAt]) => at - castAt <= HEAL_CASTER_WINDOW_MS)
        .map(([index]) => index);
}

/**
 * A fresh support state.
 * @returns {{players: Object, lastHP: Object, lastMP: Object, lastAtk: Object, emptySince: Object,
 *   unattributedHealing: number, regenHealing: number, regenFraction: number|null,
 *   abilityKindsKnown: boolean}} State
 */
export function newSupportState() {
    return {
        players: {},
        lastHP: {},
        lastMP: {},
        lastAtk: {},
        emptySince: {},
        lowSince: {},
        starvedSince: {},
        unattributedHealing: 0,
        /** Slot → when it last cast a heal, for {@link HEAL_CASTER_WINDOW_MS}; per wave */
        lastHealAt: {},
        /** Healing the by-caster view could name no caster for */
        unplacedCasterHealing: 0,
        regenHealing: 0,
        // Health that came back with a player, rather than to one. See the
        // revive branch in `foldSupportTick`
        revivedHealth: 0,
        regenFraction: null,
        abilityKindsKnown: true,
    };
}

/**
 * The per-player row this file keeps.
 * @returns {Object} An empty row
 */
function emptyRow() {
    return {
        damageTaken: 0,
        healingReceived: 0,
        healingDone: 0,
        /**
         * Non-regeneration, non-revive healing credited to whoever could have cast
         * it, split equally when that is several — see {@link foldSupportTick}. A
         * second view beside `healingDone`, not a replacement: it places much of
         * what that one leaves unattributed, at a guess's precision.
         */
        healingByCaster: 0,
        manaSpent: 0,
        manaRestored: 0,
        casts: 0,
        healCasts: 0,
        buffCasts: 0,
        /** Times this player came back from exactly zero — never counted as healing */
        revives: 0,
        castsByAbility: {},
        lowestHealthFraction: null,
        // Running out of mana is the thing a caster notices and the log never
        // mentions: the bar simply stops moving. Counted as *transitions* to
        // empty rather than ticks at empty, so sitting at zero for a minute is
        // one dry spell and not sixty
        manaOuts: 0,
        emptyManaMs: 0,
        outOfMana: false,
        // Low before empty: the bar under a fifth of its maximum, and the bar
        // under the cheapest ability this player has been seen casting — the
        // moment the rotation actually stalls, which for a 400-mana caster is
        // long before zero. Same shape as the dry spell: spells, time, live flag
        lowManaOuts: 0,
        lowManaMs: 0,
        lowMana: false,
        starvedOuts: 0,
        starvedMs: 0,
        starved: false,
        /** Cheapest mana cost among the non-aura abilities seen cast; null until one is */
        castFloor: null,
    };
}

/** Under this fraction of maximum mana is "low" */
export const LOW_MANA_FRACTION = 0.2;

/**
 * Advance one spell-shaped counter: a transition into `active` counts once,
 * time accrues while active, and leaving it closes the spell.
 * @param {Object} row - Support row
 * @param {Object} sinceMap - Per-index start stamps for this spell kind
 * @param {string} index - Player slot
 * @param {boolean} active - Whether the condition holds this tick
 * @param {number|null} at - Tick time
 * @param {{flag: string, outs: string, ms: string}} keys - Row field names
 */
function foldSpell(row, sinceMap, index, active, at, keys) {
    if (active && !row[keys.flag]) {
        row[keys.outs] += 1;
        row[keys.flag] = true;
        sinceMap[index] = at;
    } else if (!active && row[keys.flag]) {
        const since = sinceMap[index];
        if (Number.isFinite(since) && Number.isFinite(at)) row[keys.ms] += Math.max(0, at - since);
        row[keys.flag] = false;
        delete sinceMap[index];
    } else if (active && Number.isFinite(at)) {
        const since = sinceMap[index];
        if (Number.isFinite(since)) {
            row[keys.ms] += Math.max(0, at - since);
            sinceMap[index] = at;
        }
    }
}

/**
 * Fold one support row into another, field by field.
 *
 * For banking a wave's rows under player names when the wave ends — the slots
 * re-deal at every tier, so index-keyed rows are only meaningful within one
 * wave. Almost everything sums; the two exceptions are the fields that are not
 * counters: `lowestHealthFraction` is the *worst moment* and keeps the minimum,
 * and `outOfMana` is live state — the row being folded in is the fresher and
 * its value stands. Neither input is mutated.
 *
 * @param {Object|null} target - The row folded into, or null to start one
 * @param {Object} row - The row to fold in
 * @returns {Object} A new row holding both
 */
export function foldSupportRow(target, row) {
    const merged = { ...emptyRow(), ...(target || {}) };
    for (const [key, value] of Object.entries(row || {})) {
        if (key === 'lowestHealthFraction') {
            if (value !== null && Number.isFinite(value)) {
                merged.lowestHealthFraction =
                    merged.lowestHealthFraction === null ? value : Math.min(merged.lowestHealthFraction, value);
            }
        } else if (key === 'outOfMana' || key === 'lowMana' || key === 'starved') {
            merged[key] = Boolean(value);
        } else if (key === 'castFloor') {
            if (value !== null && Number.isFinite(value)) {
                merged.castFloor = merged.castFloor === null ? value : Math.min(merged.castFloor, value);
            }
        } else if (key === 'castsByAbility') {
            merged.castsByAbility = { ...merged.castsByAbility };
            for (const [ability, casts] of Object.entries(value || {})) {
                merged.castsByAbility[ability] = (merged.castsByAbility[ability] || 0) + casts;
            }
        } else if (typeof value === 'number') {
            merged[key] = (merged[key] || 0) + value;
        }
    }
    return merged;
}

/**
 * Fold one tick's `pMap` into the support tally.
 *
 * Mutates `state`, in the shape the rest of the trials feature already uses for
 * its tallies, and returns nothing — the reader is {@link summariseSupport}.
 *
 * `actions` is the attribution state's own map of what each player was
 * preparing, which is why this must be called *before* `noteActions` updates it
 * for the next tick: the cast that healed on this tick is the one that was
 * being prepared before it, exactly as with damage.
 *
 * @param {Object} state - From {@link newSupportState}
 * @param {Object} pMap - The tick's players
 * @param {Object} [actions] - Player index → ability hrid, `auto` or `idle`
 * @param {Object} [detailMap] - `abilityDetailMap`, for tests
 * @param {number|null} [at] - When the tick arrived, for the time spent at empty
 * @param {Object} [selfPaid] - Player index → health their own cast (Insanity) took, which no enemy dealt
 */
export function foldSupportTick(state, pMap, actions = {}, detailMap, at = null, selfPaid = {}) {
    const entries = Object.entries(pMap || {});
    if (!entries.length) return;

    const healers = [];
    const casters = [];
    const risesThisTick = [];

    for (const [index, player] of entries) {
        const row = (state.players[index] ||= emptyRow());

        const health = Number(player?.cHP);
        if (Number.isFinite(health)) {
            const max = Number(player?.mHP);
            const before = state.lastHP[index];
            if (before !== undefined) {
                const change = health - before + (selfPaid[index] || 0);
                if (change > 0 && before === 0) {
                    // A corpse coming back is not a heal. Zero to positive is a
                    // revive — the whole bar returns at once, and crediting it
                    // as healing hands the healer a burst several times the size
                    // of anything they can actually cast, on a tick where they
                    // may not even have acted. Counted as what it is and kept
                    // out of the attribution entirely.
                    row.revives += 1;
                    state.revivedHealth += change;
                } else if (change > 0) {
                    row.healingReceived += change;
                    // Health and maximum ride along so the regen classifier can
                    // ask "is this the same fraction of *this* unit's maximum,
                    // or a top-up to full"
                    risesThisTick.push({ index, amount: change, health, max: Number.isFinite(max) ? max : null });
                } else if (change < 0) {
                    row.damageTaken += -change;
                }
            }
            state.lastHP[index] = health;

            if (Number.isFinite(max) && max > 0) {
                const fraction = Math.max(0, health) / max;
                row.lowestHealthFraction =
                    row.lowestHealthFraction === null ? fraction : Math.min(row.lowestHealthFraction, fraction);
            }
        }

        const mana = Number(player?.cMP);
        if (Number.isFinite(mana)) {
            const before = state.lastMP[index];
            if (before !== undefined) {
                const change = mana - before;
                if (change > 0) row.manaRestored += change;
                else if (change < 0) row.manaSpent += -change;
            }
            state.lastMP[index] = mana;

            // A dry spell begins when the bar reaches zero and ends when it
            // leaves; the time between is charged to whoever was empty
            const empty = mana <= 0;
            foldSpell(row, state.emptySince, index, empty, at, {
                flag: 'outOfMana',
                outs: 'manaOuts',
                ms: 'emptyManaMs',
            });

            // Low: under a fifth of the bar. Starved: under the cheapest
            // ability this player casts, which is when the rotation stalls —
            // only once a cast has been seen, so an auto-attacker is never
            // "starved" of a spell they do not use
            const maxMana = Number(player?.mMP);
            const low = Number.isFinite(maxMana) && maxMana > 0 && mana / maxMana < LOW_MANA_FRACTION;
            foldSpell(row, state.lowSince, index, low, at, { flag: 'lowMana', outs: 'lowManaOuts', ms: 'lowManaMs' });
            const starved = row.castFloor !== null && row.castFloor > 0 && mana < row.castFloor;
            foldSpell(row, state.starvedSince, index, starved, at, {
                flag: 'starved',
                outs: 'starvedOuts',
                ms: 'starvedMs',
            });
        }

        const attacks = Number(player?.atkCounter);
        if (Number.isFinite(attacks)) {
            const before = state.lastAtk[index];
            if (before !== undefined && attacks > before) {
                const action = actions?.[index] || 'idle';
                const kind = classifyAbility(action, detailMap);
                if (!kind.known) state.abilityKindsKnown = false;

                row.casts += 1;
                if (action && action !== 'idle' && action !== 'auto') {
                    row.castsByAbility[action] = (row.castsByAbility[action] || 0) + 1;
                    // The cheapest thing they actually cast sets the starvation
                    // line. Auras are cast once and cost a lot; they are not
                    // the rotation and would put the line far too high
                    const map = detailMap || dataManager.getInitClientData?.()?.abilityDetailMap || {};
                    const cost = Number(map?.[action]?.manaCost);
                    if (Number.isFinite(cost) && cost > 0 && !/_aura$/.test(action)) {
                        row.castFloor = row.castFloor === null ? cost : Math.min(row.castFloor, cost);
                    }
                    // A real ability, whatever it does — the on-cast proc rung
                    // below wants the actor, and procs fire "on ability cast"
                    casters.push(index);
                }
                if (kind.heals) {
                    row.healCasts += 1;
                    healers.push(index);
                }
                if (kind.buffs) row.buffCasts += 1;
            }
            state.lastAtk[index] = attacks;
        }
    }

    // When each slot last cast a heal, for the by-caster view's window
    if (Number.isFinite(at)) {
        state.lastHealAt ||= {};
        for (const index of healers) state.lastHealAt[index] = at;
    }
    const restored = risesThisTick.reduce((sum, rise) => sum + rise.amount, 0);
    if (restored <= 0) return;

    // Regeneration comes out first, whoever cast on the tick. It identifies
    // itself by its shape and is the game's, so a heal landing on a regen tick
    // must not collect every regen rise beside it.
    const { regen, rest } = splitRegenRises(state, risesThisTick);
    state.regenHealing += regen.reduce((sum, rise) => sum + rise.amount, 0);

    const remainder = rest.reduce((sum, rise) => sum + rise.amount, 0);
    if (remainder <= 0) return;

    // The by-caster view places what a caster can be named for: the heal
    // casters on the tick share it; failing any, its ability casters; failing
    // those, whoever cast a heal within HEAL_CASTER_WINDOW_MS. Equal shares, as
    // KikiMeter's trial healing does (ZhuLiMoon, MIT). With nobody in sight it
    // is kept apart rather than spread over everyone present — see the window.
    const candidates = healers.length ? healers : casters.length ? casters : recentHealers(state, at);
    if (candidates.length) {
        const share = remainder / candidates.length;
        for (const index of candidates) {
            const row = (state.players[index] ||= emptyRow());
            row.healingByCaster = (row.healingByCaster || 0) + share;
        }
    } else {
        state.unplacedCasterHealing = (state.unplacedCasterHealing || 0) + remainder;
    }

    // One healer casting on this tick owns what is left. Failing that, a lone
    // ability caster does: the server groups a tick by actor, so a lone cast
    // beside these rises is what caused them — a heal, a leech, or an on-cast
    // proc like Blooming Trident's Bloom, which never labels itself as a
    // healing ability. Several of either separate nothing, and a guess would
    // put one player's work on another's row.
    //
    // No crowd-size gate, unlike the damage rungs. Those gate because a lone
    // counter or mana movement among many present players is coincidence;
    // here the rung already requires exactly one heal (or ability) cast on
    // the tick, and a heal is routinely multi-target, so a gate on present
    // players or risers would strip genuine group heals rather than guesses.
    const owner = healers.length === 1 ? healers[0] : casters.length === 1 ? casters[0] : null;
    if (owner !== null) {
        const row = (state.players[owner] ||= emptyRow());
        row.healingDone += remainder;
    } else {
        state.unattributedHealing += remainder;
    }
}

/**
 * Which of a tick's health rises are the trial's own regeneration.
 *
 * Regeneration is the one heal with a *shape*: every below-full unit rises by
 * the same fraction of its own maximum, on one tick. No cast heal does that —
 * heals are flat amounts from the caster's power — so a uniform-fraction wave
 * across units with **different** maxima both classifies itself and teaches
 * the fraction, which then classifies lone rises (a unit alone below full is a
 * one-riser regen tick) and clamped ones (a rise that tops the unit to full
 * with less than a full regen tick missing).
 *
 * The discipline is the file's usual one, twice over: units sharing one
 * maximum could equally be a flat party heal, so nothing is learned from
 * them; and a fraction above {@link REGEN_FRACTION_CAP} is a heal whatever its
 * uniformity, so a big burst can never teach itself in.
 *
 * Mutates `state.regenFraction` when a wave teaches it; classification uses
 * the learned fraction thereafter.
 *
 * @param {Object} state - From {@link newSupportState}
 * @param {Array<{index: string, amount: number, health: number, max: number|null}>} rises - This tick's rises
 * @returns {{regen: Array<Object>, rest: Array<Object>}} The split
 */
export function splitRegenRises(state, rises) {
    const usable = (rises || []).filter((rise) => Number.isFinite(rise?.max) && rise.max > 0 && rise.amount > 0);
    const rest = (rises || []).filter((rise) => !usable.includes(rise));

    if (!usable.length) return { regen: [], rest: [...(rises || [])] };

    const fits = (rise, fraction) => {
        const full = fraction * rise.max;
        // The exact per-max size, give or take the game's rounding…
        if (Math.abs(rise.amount - full) <= REGEN_ROUNDING_HP) return true;
        // …or a smaller rise that tops the unit to full, when less than one
        // regen tick was missing
        return rise.health === rise.max && rise.amount <= full + REGEN_ROUNDING_HP;
    };

    // A wave teaches the fraction: two or more unclamped risers, different
    // maxima, one fraction between them
    const unclamped = usable.filter((rise) => rise.health < rise.max);
    if (unclamped.length >= 2 && new Set(unclamped.map((rise) => rise.max)).size >= 2) {
        const fraction = unclamped[0].amount / unclamped[0].max;
        const uniform =
            fraction > 0 && fraction <= REGEN_FRACTION_CAP && unclamped.every((rise) => fits(rise, fraction));
        if (uniform) state.regenFraction = fraction;
    }

    const fraction = state.regenFraction;
    if (!Number.isFinite(fraction) || fraction <= 0) return { regen: [], rest: [...(rises || [])] };

    const regen = [];
    for (const rise of usable) {
        if (fits(rise, fraction)) regen.push(rise);
        else rest.push(rise);
    }
    return { regen, rest };
}

/**
 * The support tally as rows a table wants.
 *
 * @param {Object} state - From {@link newSupportState}
 * @param {Object} [names] - Player index → display name
 * @returns {{players: Array<Object>, totals: Object, unattributedHealing: number,
 *   revivedHealth: number, abilityKindsKnown: boolean}} Rows, most damage taken first
 */
export function summariseSupport(state, names = {}, deaths = {}) {
    const players = Object.entries(state?.players || {}).map(([index, row]) => ({
        index,
        name: names[index] || `Player ${Number(index) + 1}`,
        ...row,
        // Deaths ride along here because on a stream with no attack counters
        // the damage table is empty and this table is the only one a death
        // could be seen in
        deaths: deaths[index] || 0,
        castsByAbility: { ...row.castsByAbility },
    }));

    const sum = (field) => players.reduce((total, row) => total + (row[field] || 0), 0);

    return {
        players: players.sort((a, b) => b.damageTaken - a.damageTaken),
        totals: {
            damageTaken: sum('damageTaken'),
            healingReceived: sum('healingReceived'),
            healingDone: sum('healingDone'),
            healingByCaster: sum('healingByCaster'),
            manaSpent: sum('manaSpent'),
            casts: sum('casts'),
            manaOuts: sum('manaOuts'),
            lowManaOuts: sum('lowManaOuts'),
            starvedOuts: sum('starvedOuts'),
            revives: sum('revives'),
        },
        unattributedHealing: state?.unattributedHealing || 0,
        // The by-caster view's own remainder: healing with no caster on the tick
        // and no heal cast within the window
        unplacedCasterHealing: state?.unplacedCasterHealing || 0,
        // Kept out of every healing figure above: a revive returns the whole bar
        // at once and no cast in the game does that
        revivedHealth: state?.revivedHealth || 0,
        // The trial's own flat regeneration, identified by its shape — kept
        // apart from `unattributedHealing` because "the game healed everyone"
        // and "somebody's heal could not be credited" are different claims
        regenHealing: state?.regenHealing || 0,
        regenFraction: Number.isFinite(state?.regenFraction) ? state.regenFraction : null,
        abilityKindsKnown: state?.abilityKindsKnown !== false,
    };
}

/**
 * What this module can and cannot measure, in a form the export can carry.
 *
 * Shipped *with the data* rather than left in this comment, because the export
 * is read by somebody asking "where is the mitigation column" months later. A
 * field that is absent for a reason should say the reason.
 *
 * @returns {Object<string, string>} Metric → what is known about it
 */
export function supportCoverage() {
    return {
        damageTaken:
            'measured — health falling, per player, per tick. Post-mitigation and a floor: it is the health ' +
            'actually lost then healed back, not the game’s pre-mitigation Damage Taken, and damage healed on ' +
            'the same tick is invisible',
        healingReceived:
            'measured — health rising, per player, per tick, except a rise from exactly zero, ' +
            'which is a revive and is counted as one rather than as a heal',
        revives:
            'measured — health going from exactly zero to positive. The health it returns is never ' +
            'attributed to a healer: no cast returns a whole bar, and crediting one would swamp every ' +
            'real heal on the table',
        healingDone:
            'attributed when exactly one player cast a heal on the tick, or when a lone ability cast ' +
            'sits beside rises that are not regeneration-shaped (the tick is grouped by actor, so those ' +
            'are that cast’s effect — a heal, a leech, or an on-cast proc); anything else is unattributed',
        healingByCaster:
            'non-regeneration, non-revive rises credited to a possible caster: the heal casters on the ' +
            'tick share them equally, failing any its ability casters, failing those whoever cast a heal ' +
            'in the last ten seconds; anything else is unplacedCasterHealing. Places much of what ' +
            'healingDone leaves unattributed, at a guess’s precision, so the two are shown side by side',
        regenHealing:
            'classified by shape — every below-full unit rising by one uniform fraction of its own ' +
            'maximum on one tick is the trial’s flat regeneration, and the learned fraction then ' +
            'classifies lone and clamped-to-full rises too. Never attributed to a player',
        manaSpent: 'measured — mana falling, per player, per tick',
        casts: 'measured — the attack counter rising, labelled with the ability being prepared',
        manaOuts:
            'measured — the mana bar reaching zero, counted per dry spell rather than per tick, ' +
            'with the time spent empty between the tick it emptied on and the tick it recovered on',
        lowManaOuts:
            'measured — the mana bar under a fifth of its maximum, counted per spell with the time spent there',
        starvedOuts:
            'measured — the mana bar under the cheapest non-aura ability this player has been seen casting ' +
            '(its manaCost in the game data), counted per spell with the time spent there; nothing until a ' +
            'cast has been seen',
        damageMitigated:
            'not carried: no payload states a hit before armour, resistance or parry. ' +
            'The mitigation ratings are on each loadout instead, and damage actually taken is above',
        threat:
            'rating only: `combatStats.threat` is on the loadout. Which unit the boss is attacking ' +
            'is never stated, so live threat cannot be measured — damage taken is the observable proxy',
        amountBuffed:
            'buff *casts* are counted; the size of a buff is not on the wire. `combatBuffMap` arrives ' +
            'once per fight in `new_battle` and is captured with the loadout',
    };
}
