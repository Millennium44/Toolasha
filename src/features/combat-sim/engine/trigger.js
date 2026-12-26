// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import { getGameData } from './game-data.js';
import { recordUnknown } from './sim-warnings.js';
import { compareBuffStrength, skillLevelMultiplier } from './buff.js';

/**
 * What a condition the engine has never heard of reads as.
 *
 * Distinct from every real reading, including `undefined`: a comparator asked
 * about `undefined` answers *true* for `is_inactive`, which would fire an
 * ability whose trigger the engine could not evaluate. The sentinel is checked
 * before any comparator sees it.
 */
const UNKNOWN = Symbol('unknown trigger reading');

const IS_INACTIVE = '/combat_trigger_comparators/is_inactive';

/** Buff conditions that read one buff: `/buff_uniques/<condition name>` */
const EXACT_BUFF_CONDITIONS = new Set([
    '/combat_trigger_conditions/berserk',
    '/combat_trigger_conditions/frenzy',
    '/combat_trigger_conditions/precision',
    '/combat_trigger_conditions/vampirism',
    '/combat_trigger_conditions/attack_coffee',
    '/combat_trigger_conditions/defense_coffee',
    '/combat_trigger_conditions/lucky_coffee',
    '/combat_trigger_conditions/magic_coffee',
    '/combat_trigger_conditions/melee_coffee',
    '/combat_trigger_conditions/ranged_coffee',
    '/combat_trigger_conditions/swiftness_coffee',
    '/combat_trigger_conditions/wisdom_coffee',
    '/combat_trigger_conditions/ice_spear',
    '/combat_trigger_conditions/puncture',
    '/combat_trigger_conditions/frost_surge',
    '/combat_trigger_conditions/elusiveness',
    '/combat_trigger_conditions/channeling_coffee',
    '/combat_trigger_conditions/dragon_scale_coffee', // 2026-12-04: /buff_uniques/dragon_scale_coffee
    '/combat_trigger_conditions/fierce_aura',
    '/combat_trigger_conditions/invincible_armor',
    '/combat_trigger_conditions/invincible_fire_resistance',
    '/combat_trigger_conditions/invincible_nature_resistance',
    '/combat_trigger_conditions/invincible_water_resistance',
    '/combat_trigger_conditions/provoke',
    '/combat_trigger_conditions/taunt',
    '/combat_trigger_conditions/crippling_slash',
    '/combat_trigger_conditions/mana_spring',
    '/combat_trigger_conditions/retribution',
    '/combat_trigger_conditions/fracturing_impact',
    '/combat_trigger_conditions/maim',
    '/combat_trigger_conditions/curse',
    '/combat_trigger_conditions/weaken',
]);

/** Buff conditions that read a family of buffs: the first `/buff_uniques/<condition name>*` the unit holds */
const PREFIX_BUFF_CONDITIONS = new Set([
    '/combat_trigger_conditions/critical_aura',
    '/combat_trigger_conditions/critical_coffee',
    '/combat_trigger_conditions/intelligence_coffee',
    '/combat_trigger_conditions/stamina_coffee',
    '/combat_trigger_conditions/elemental_affinity',
    '/combat_trigger_conditions/fury',
    '/combat_trigger_conditions/guardian_aura',
    '/combat_trigger_conditions/insanity',
    '/combat_trigger_conditions/spike_shell',
    '/combat_trigger_conditions/toxic_pollen',
    '/combat_trigger_conditions/invincible',
    '/combat_trigger_conditions/mystic_aura',
    '/combat_trigger_conditions/pestilent_shot',
    '/combat_trigger_conditions/smoke_burst',
    '/combat_trigger_conditions/speed_aura',
    '/combat_trigger_conditions/toughness',
    '/combat_trigger_conditions/enrage',
]);

const buffKeyCache = new Map();

/**
 * What buff a condition reads: the unique hrid (exact) or the unique-hrid prefix (a family such as Toughness's
 * four), or null for a condition that is not about a buff. Cached per condition (a fixed, small set).
 * @param {string} conditionHrid - The trigger condition
 * @returns {{key: string, prefix: boolean}|null}
 */
export function buffConditionKey(conditionHrid) {
    let entry = buffKeyCache.get(conditionHrid);
    if (entry === undefined) {
        const prefix = PREFIX_BUFF_CONDITIONS.has(conditionHrid);
        entry =
            prefix || EXACT_BUFF_CONDITIONS.has(conditionHrid)
                ? { key: '/buff_uniques' + conditionHrid.slice(conditionHrid.lastIndexOf('/')), prefix }
                : null;
        buffKeyCache.set(conditionHrid, entry);
    }
    return entry;
}

/**
 * Whether a buff a unit holds is weaker than what a cast would give it (the game developer's rule, issue #1272:
 * an "is inactive" trigger on your own buff counts as met when the buff on the target is weaker than your cast).
 *
 * For each buff the cast applies that the condition names, the unit's effective entry for that same unique is
 * compared with the cast's value through `compareBuffStrength`, the ordering `strongestBuff` uses (equal is not
 * weaker). The cast's value is what it would store: the level-scaled definition, times the caster's skill-level
 * multiplier for a buff effect of a special ability (`skillLevelMultiplier`, as CombatSimulator.scaledBuff does).
 * A unique the unit does not hold is left to the presence reading. A unit on which the caster still has its own
 * instance (not yet pruned, even at its expiry instant) is never weaker: its level can have moved since it cast, and
 * that must not recast it every cooldown or one event early.
 *
 * @param {Object} unit - The unit the trigger's dependency reads
 * @param {Object} caster - The unit whose ability this is
 * @param {Object} ability - The ability (for isSpecialAbility)
 * @param {Array<Object>} entries - Ability.castBuffsFor entries for this condition
 * @returns {boolean}
 */
function weakerThanCast(unit, caster, ability, entries) {
    if (!unit?.combatBuffs || typeof unit.hasLiveBuffFrom !== 'function') return false;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const held = unit.combatBuffs[entry.uniqueHrid];
        if (!held) continue;
        const multiplier = entry.scaled ? skillLevelMultiplier(caster, ability.isSpecialAbility, entry.buff) : null;
        const ratio = multiplier === null ? entry.buff.ratioBoost : entry.buff.ratioBoost * multiplier;
        const flat = multiplier === null ? entry.buff.flatBoost : entry.buff.flatBoost * multiplier;
        if (
            compareBuffStrength(held.ratioBoost, held.flatBoost, ratio, flat) < 0 &&
            !unit.hasLiveBuffFrom(entry.uniqueHrid, caster)
        ) {
            return true;
        }
    }
    return false;
}

class Trigger {
    constructor(dependencyHrid, conditionHrid, comparatorHrid, value = 0) {
        this.dependencyHrid = dependencyHrid;
        this.conditionHrid = conditionHrid;
        this.comparatorHrid = comparatorHrid;
        this.value = value;
        // buffConditionKey's answer for `conditionHrid`, kept here: it is wanted on every check
        this.buffKey = undefined;
        this.buffKeyCondition = null;
    }

    static createFromDTO(dto) {
        const trigger = new Trigger(dto.dependencyHrid, dto.conditionHrid, dto.comparatorHrid, dto.value);

        return trigger;
    }

    /**
     * Whether this trigger's condition is met right now.
     *
     * A trigger the engine cannot evaluate — a dependency, condition or
     * comparator the game grew after this port was written — reads as *not*
     * met, and the run records a warning naming it (see sim-warnings.js for
     * why: one new mechanic used to throw away every number in the run). The
     * ability behind it simply never fires, so the result understates rather
     * than disappearing.
     *
     * With `ability` given (Ability.shouldTrigger passes itself), an "is inactive" row whose condition names a buff
     * this ability applies also counts as met when the unit it reads holds that buff weaker than the cast would give
     * (see weakerThanCast). Without it (consumables, every other caller) the reading is presence only, as before.
     *
     * @param {Object} source - The unit whose trigger this is
     * @param {Object|null} target - Its current target, if any
     * @param {Array|null} friendlies - Its side
     * @param {Array|null} enemies - The other side
     * @param {number} currentTime - Simulation time in nanoseconds
     * @param {Object} [ability] - The ability this trigger gates, if any
     * @returns {boolean}
     */
    isActive(source, target, friendlies, enemies, currentTime, ability) {
        const combatTriggerDependencyDetailMap = getGameData().combatTriggerDependencyDetailMap;
        const dependencyDetail = combatTriggerDependencyDetailMap[this.dependencyHrid];
        if (!dependencyDetail) {
            recordUnknown('combat trigger dependency', this.dependencyHrid);
            return false;
        }
        // The cast's buffs this row compares against: cached on the ability, so nothing is built per check
        const entries = this.castEntries(ability);
        if (dependencyDetail.isSingleTarget) {
            return this.isActiveSingleTarget(source, target, currentTime, ability, entries);
        } else {
            return this.isActiveMultiTarget(friendlies, enemies, currentTime, source, ability, entries);
        }
    }

    /**
     * The buffs of `ability` an "is inactive" row compares a held buff against: the ones this condition names.
     * Null (presence only) for any other comparator, no ability, or a condition naming no buff the ability applies.
     * @param {Object} [ability] - The ability this trigger gates
     * @returns {Array<Object>|null} Ability.castBuffsFor entries
     */
    castEntries(ability) {
        if (this.comparatorHrid !== IS_INACTIVE || typeof ability?.castBuffsFor !== 'function') return null;
        return ability.castBuffsFor(this.conditionHrid, buffConditionKey(this.conditionHrid));
    }

    /**
     * One unit's reading, with a held buff weaker than the cast's read as absent (see castEntries).
     * @param {Object} unit - The unit to read
     * @param {number} currentTime - Simulation time in nanoseconds
     * @param {Object} caster - The unit whose ability this is
     * @param {Object|null} ability - The ability, when entries is given
     * @param {Array<Object>|null} entries - castEntries' result
     * @returns {number|boolean|Object|symbol|undefined}
     */
    readUnit(unit, currentTime, caster, ability, entries) {
        const value = this.getDependencyValue(unit, currentTime);
        if (entries && value && value !== UNKNOWN && weakerThanCast(unit, caster, ability, entries)) {
            return undefined;
        }
        return value;
    }

    isActiveSingleTarget(source, target, currentTime, ability = null, entries = null) {
        let dependencyValue;
        switch (this.dependencyHrid) {
            case '/combat_trigger_dependencies/self':
                dependencyValue = this.readUnit(source, currentTime, source, ability, entries);
                break;
            case '/combat_trigger_dependencies/targeted_enemy':
                if (!target) {
                    return false;
                }
                dependencyValue = this.readUnit(target, currentTime, source, ability, entries);
                break;
            default:
                recordUnknown('combat trigger dependency', this.dependencyHrid);
                return false;
        }

        if (dependencyValue === UNKNOWN) {
            return false;
        }

        return this.compareValue(dependencyValue);
    }

    isActiveMultiTarget(friendlies, enemies, currentTime, caster = null, ability = null, entries = null) {
        let dependency;
        switch (this.dependencyHrid) {
            case '/combat_trigger_dependencies/all_allies':
                if (!friendlies) {
                    return false;
                }
                dependency = friendlies;
                break;
            case '/combat_trigger_dependencies/all_enemies':
                if (!enemies) {
                    return false;
                }
                dependency = enemies;
                break;
            default:
                recordUnknown('combat trigger dependency', this.dependencyHrid);
                return false;
        }

        if (!dependency) {
            return false;
        }

        let dependencyValue;
        switch (this.conditionHrid) {
            case '/combat_trigger_conditions/number_of_active_units':
                dependencyValue = 0;
                for (const unit of dependency) if (unit.combatDetails.currentHitpoints > 0) dependencyValue++;
                break;
            case '/combat_trigger_conditions/number_of_dead_units':
                dependencyValue = 0;
                for (const unit of dependency) if (unit.combatDetails.currentHitpoints <= 0) dependencyValue++;
                break;
            case '/combat_trigger_conditions/lowest_hp_percentage': {
                let lowest = 2;
                for (const unit of dependency) {
                    if (!(unit.combatDetails.currentHitpoints > 0)) continue;
                    const share = unit.combatDetails.currentHitpoints / unit.combatDetails.maxHitpoints;
                    if (share < lowest) lowest = share;
                }
                dependencyValue = lowest * 100;
                break;
            }
            default: {
                // Per living unit, exactly what the single-target path reads,
                // then combined. Buff conditions return the buff OBJECT (see
                // getDependencyValue) — summing those produced the string
                // "0[object Object]", which is_active read as truthy for every
                // ally and >= read as false for all of them. Counting units
                // instead gives both comparators the reading the single-target
                // path would give: is_active/is_inactive become any/none, and
                // >= n becomes "at least n of them have it".
                // Numbers (current_hp, missing_mp, ...) still add up; a buff
                // object or a status boolean counts as one unit.
                dependencyValue = 0;
                let unknown = false;
                for (const unit of dependency) {
                    if (!(unit.combatDetails.currentHitpoints > 0)) continue;
                    const reading = this.readUnit(unit, currentTime, caster, ability, entries);
                    if (reading === UNKNOWN) unknown = true;
                    else dependencyValue += typeof reading === 'number' ? reading : reading ? 1 : 0;
                }
                if (unknown) return false;
                break;
            }
        }

        return this.compareValue(dependencyValue);
    }

    /**
     * The one reading this trigger's condition asks a unit for.
     * @param {Object} source - The unit to read
     * @param {number} currentTime - Simulation time in nanoseconds
     * @returns {number|boolean|Object|symbol} The reading, or the UNKNOWN
     *   sentinel for a condition this engine does not model
     */
    getDependencyValue(source, currentTime) {
        if (this.buffKeyCondition !== this.conditionHrid) {
            this.buffKey = buffConditionKey(this.conditionHrid);
            this.buffKeyCondition = this.conditionHrid;
        }
        const buffKey = this.buffKey;
        if (buffKey) {
            if (!buffKey.prefix) return source.combatBuffs[buffKey.key];
            for (const key in source.combatBuffs) if (key.startsWith(buffKey.key)) return source.combatBuffs[key];
            return undefined;
        }
        switch (this.conditionHrid) {
            case '/combat_trigger_conditions/current_hp':
                return source.combatDetails.currentHitpoints;
            case '/combat_trigger_conditions/current_mp':
                return source.combatDetails.currentManapoints;
            case '/combat_trigger_conditions/missing_hp':
                return source.combatDetails.maxHitpoints - source.combatDetails.currentHitpoints;
            case '/combat_trigger_conditions/missing_mp':
                return source.combatDetails.maxManapoints - source.combatDetails.currentManapoints;
            case '/combat_trigger_conditions/stun_status':
                // Replicate the game's behaviour of "stun status active" triggers activating
                // immediately after the stun has worn off
                return source.isStunned || source.stunExpireTime === currentTime;
            case '/combat_trigger_conditions/blind_status':
                return source.isBlinded || source.blindExpireTime === currentTime;
            case '/combat_trigger_conditions/silence_status':
                return source.isSilenced || source.silenceExpireTime === currentTime;
            case '/combat_trigger_conditions/charging_status':
                // 2026-12-04 patch: the unit is charging a charged ability (Dragonbreath), from the charge's start
                // until it lands or is interrupted. Only the test server's data names this condition.
                return typeof source.isCharging === 'function' && source.isCharging();
            case '/combat_trigger_conditions/boss_status':
                // A monster the game's detail marks `isBoss` (see Monster); a player never is
                return source.isBoss === true;
            default:
                recordUnknown('combat trigger condition', this.conditionHrid);
                return UNKNOWN;
        }
    }

    /**
     * Apply this trigger's comparator to a reading.
     * @param {number|boolean|Object} dependencyValue - The reading
     * @returns {boolean} False for a comparator this engine does not model
     */
    compareValue(dependencyValue) {
        switch (this.comparatorHrid) {
            case '/combat_trigger_comparators/greater_than_equal':
                return dependencyValue >= this.value;
            case '/combat_trigger_comparators/less_than_equal':
                return dependencyValue <= this.value;
            case '/combat_trigger_comparators/is_active':
                return !!dependencyValue;
            case '/combat_trigger_comparators/is_inactive':
                return !dependencyValue;
            default:
                recordUnknown('combat trigger comparator', this.comparatorHrid);
                return false;
        }
    }
}

export default Trigger;
