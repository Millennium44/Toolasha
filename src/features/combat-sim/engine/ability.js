// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import Buff from './buff.js';
import { getGameData } from './game-data.js';
import { missingPartError } from './missing-part.js';
import Trigger from './trigger.js';

const abilityFromCombatStat = {
    blaze: {
        hrid: '/abilities/blaze',
        name: 'Blaze',
        description: '',
        isSpecialAbility: false,
        manaCost: 0,
        cooldownDuration: 0,
        castDuration: 0,
        abilityEffects: [
            {
                targetType: 'allEnemies',
                effectType: '/ability_effect_types/damage',
                combatStyleHrid: '/combat_styles/magic',
                damageType: '/damage_types/fire',
                baseDamageFlat: 0,
                baseDamageFlatLevelBonus: 0.0,
                baseDamageRatio: 0.3,
                baseDamageRatioLevelBonus: 0,
                bonusAccuracyRatio: 0,
                bonusAccuracyRatioLevelBonus: 0,
                damageOverTimeRatio: 0,
                damageOverTimeDuration: 0,
                armorDamageRatio: 0,
                armorDamageRatioLevelBonus: 0,
                hpDrainRatio: 0,
                pierceChance: 0,
                blindChance: 0,
                blindDuration: 0,
                silenceChance: 0,
                silenceDuration: 0,
                stunChance: 0,
                stunDuration: 0,
                spendHpRatio: 0,
                buffs: null,
            },
        ],
        defaultCombatTriggers: [
            {
                dependencyHrid: '/combat_trigger_dependencies/all_enemies',
                conditionHrid: '/combat_trigger_conditions/number_of_active_units',
                comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                value: 1,
            },
            {
                dependencyHrid: '/combat_trigger_dependencies/all_enemies',
                conditionHrid: '/combat_trigger_conditions/current_hp',
                comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                value: 1,
            },
        ],
    },
    bloom: {
        hrid: '/abilities/bloom',
        name: 'Bloom',
        description: '',
        isSpecialAbility: false,
        manaCost: 0,
        cooldownDuration: 0,
        castDuration: 0,
        abilityEffects: [
            {
                targetType: 'lowestHpAlly',
                effectType: '/ability_effect_types/heal',
                combatStyleHrid: '/combat_styles/magic',
                damageType: '',
                baseDamageFlat: 10,
                baseDamageFlatLevelBonus: 0,
                baseDamageRatio: 0.15,
                baseDamageRatioLevelBonus: 0,
                bonusAccuracyRatio: 0,
                bonusAccuracyRatioLevelBonus: 0,
                damageOverTimeRatio: 0,
                damageOverTimeDuration: 0,
                armorDamageRatio: 0,
                armorDamageRatioLevelBonus: 0,
                hpDrainRatio: 0,
                pierceChance: 0,
                blindChance: 0,
                blindDuration: 0,
                silenceChance: 0,
                silenceDuration: 0,
                stunChance: 0,
                stunDuration: 0,
                spendHpRatio: 0,
                buffs: null,
            },
        ],
        defaultCombatTriggers: [
            {
                dependencyHrid: '/combat_trigger_dependencies/all_allies',
                conditionHrid: '/combat_trigger_conditions/lowest_hp_percentage',
                comparatorHrid: '/combat_trigger_comparators/less_than_equal',
                value: 100,
            },
        ],
    },
};

class Ability {
    constructor(hrid, level = 1, triggers = null) {
        this.hrid = hrid;
        this.level = level;

        const abilityDetailMap = getGameData().abilityDetailMap;
        let gameAbility = abilityDetailMap[hrid];
        if (!gameAbility) {
            gameAbility = abilityFromCombatStat[hrid];
        }
        if (!gameAbility) {
            throw new Error('No ability found for hrid: ' + this.hrid);
        }

        this.manaCost = gameAbility.manaCost;
        this.cooldownDuration = gameAbility.cooldownDuration;
        this.castDuration = gameAbility.castDuration;
        this.isSpecialAbility = gameAbility.isSpecialAbility;
        // 2026-12-04 patch (Dragonbreath): a charged ability pays its mana when the charge starts, lands when it
        // ends, and a stun or silence on the caster in between interrupts it. Pre-patch data has no such field.
        this.isCharged = gameAbility.isCharged === true;

        this.abilityEffects = [];

        for (const effect of gameAbility.abilityEffects) {
            const abilityEffect = {
                targetType: effect.targetType,
                effectType: effect.effectType,
                combatStyleHrid: effect.combatStyleHrid,
                damageType: effect.damageType,
                damageFlat: effect.baseDamageFlat + (this.level - 1) * effect.baseDamageFlatLevelBonus,
                damageRatio: effect.baseDamageRatio + (this.level - 1) * effect.baseDamageRatioLevelBonus,
                bonusAccuracyRatio: effect.bonusAccuracyRatio + (this.level - 1) * effect.bonusAccuracyRatioLevelBonus,
                damageOverTimeRatio: effect.damageOverTimeRatio,
                damageOverTimeDuration: effect.damageOverTimeDuration,
                armorDamageRatio: effect.armorDamageRatio + (this.level - 1) * effect.armorDamageRatioLevelBonus,
                hpDrainRatio: effect.hpDrainRatio,
                pierceChance: effect.pierceChance,
                blindChance: effect.blindChance,
                blindDuration: effect.blindDuration,
                silenceChance: effect.silenceChance,
                silenceDuration: effect.silenceDuration,
                stunChance: effect.stunChance,
                stunDuration: effect.stunDuration,
                spendHpRatio: effect.spendHpRatio,
                buffs: null,
            };
            // 2026-12-04 patch (Shield Bash): bonus damage on the caster's Overall Resistance. Absent from
            // pre-patch data, where it reads as 0 rather than NaN; applied only under dragonPlanetRules().
            if (effect.overallResistanceDamageRatio !== undefined) {
                abilityEffect.overallResistanceDamageRatio =
                    (effect.overallResistanceDamageRatio || 0) +
                    (this.level - 1) * (effect.overallResistanceDamageRatioLevelBonus || 0);
            }
            if (effect.buffs) {
                abilityEffect.buffs = [];
                for (const buff of effect.buffs) {
                    abilityEffect.buffs.push(new Buff(buff, this.level));
                }
            }
            this.abilityEffects.push(abilityEffect);
        }

        if (triggers) {
            this.triggers = triggers;
        } else {
            this.triggers = [];
            for (const defaultTrigger of gameAbility.defaultCombatTriggers) {
                const trigger = new Trigger(
                    defaultTrigger.dependencyHrid,
                    defaultTrigger.conditionHrid,
                    defaultTrigger.comparatorHrid,
                    defaultTrigger.value
                );
                this.triggers.push(trigger);
            }
        }

        this.castBuffs = buildCastBuffs(this.abilityEffects);
        // conditionHrid -> the castBuffs entries that condition names (null for none); filled on first read
        this.castBuffsByCondition = null;

        this.lastUsed = Number.MIN_SAFE_INTEGER;
        // How many times this slot's trigger rows were read (it was ready and not stunned); see SimResult.setTriggerChecks
        this.triggerChecks = 0;
    }

    static createFromDTO(dto) {
        // A build's ability (a monster's is built without this): said to the player, who can take it off the build
        if (!getGameData().abilityDetailMap[dto.hrid] && !abilityFromCombatStat[dto.hrid]) {
            throw missingPartError(dto.hrid);
        }
        const triggers = dto.triggers ? dto.triggers.map((trigger) => Trigger.createFromDTO(trigger)) : null;
        const ability = new Ability(dto.hrid, dto.level, triggers);

        return ability;
    }

    shouldTrigger(currentTime, source, target, friendlies, enemies) {
        if (source.isStunned) {
            return false;
        }

        if (source.isSilenced) {
            return false;
        }

        const haste = source.combatDetails.combatStats.abilityHaste;
        let cooldownDuration = this.cooldownDuration;
        if (haste > 0) {
            cooldownDuration = (cooldownDuration * 100) / (100 + haste);
        }

        if (this.lastUsed + cooldownDuration > currentTime) {
            return false;
        }

        if (this.triggers.length === 0) {
            return true;
        }

        this.triggerChecks++;
        let shouldTrigger = true;
        for (const trigger of this.triggers) {
            // The ability itself rides along so an "is inactive" row on a buff this cast applies can ask whether the
            // buff already there is weaker than what the cast would give (see Trigger.isActive)
            if (!trigger.isActive(source, target, friendlies, enemies, currentTime, this)) {
                shouldTrigger = false;
            }
        }

        return shouldTrigger;
    }

    /**
     * The buffs this cast applies whose unique hrid a trigger condition names: the exact unique for a condition that
     * reads one buff (berserk -> /buff_uniques/berserk), every unique sharing the prefix for one that reads a family
     * (toughness -> /buff_uniques/toughness_*). Built once per condition and kept, so a trigger check allocates
     * nothing.
     *
     * @param {string} conditionHrid - The trigger's condition
     * @param {{key: string, prefix: boolean}|null} buffKey - What the condition reads (Trigger's buffConditionKey)
     * @returns {Array<{uniqueHrid: string, buff: Object, scaled: boolean}>|null} The entries, or null for none
     */
    castBuffsFor(conditionHrid, buffKey) {
        if (!this.castBuffs || !buffKey) return null;
        if (!this.castBuffsByCondition) this.castBuffsByCondition = new Map();
        if (this.castBuffsByCondition.has(conditionHrid)) return this.castBuffsByCondition.get(conditionHrid);
        const entries = [];
        for (const [uniqueHrid, entry] of this.castBuffs) {
            if (!entry) continue;
            if (buffKey.prefix ? uniqueHrid.startsWith(buffKey.key) : uniqueHrid === buffKey.key) entries.push(entry);
        }
        const result = entries.length > 0 ? entries : null;
        this.castBuffsByCondition.set(conditionHrid, result);
        return result;
    }
}

/**
 * The buffs an ability's cast stores, by unique hrid, in the form the "is inactive" trigger compares against.
 *
 * Only buffs whose stored value the trigger can reproduce exactly are kept:
 * - a buff effect on `self` or `allAllies` stores the level-scaled definition, times the caster's skill-level
 *   multiplier for a special ability (`scaled: true`, CombatSimulator.scaledBuff);
 * - a damage effect's buff stores the level-scaled definition as is, on each target it hits (`scaled: false`).
 *
 * A unique is excluded (kept as null, so the trigger falls back to presence) when its value depends on the cast
 * itself (`isPerDamageDealt`: per point of the cast's damage), when the effect would not store it (any other effect
 * type or buff target), or when the cast applies it more than once. Curse, weaken, fury and the Provoke expose on an
 * attacker are built by the simulator from stats, never from these lists, so no ability names them.
 *
 * @param {Array<Object>} abilityEffects - The ability's built effects (buffs already level-scaled)
 * @returns {Map<string, Object|null>|null} uniqueHrid -> entry (null = excluded), or null for an ability with none
 */
function buildCastBuffs(abilityEffects) {
    let map = null;
    for (const effect of abilityEffects) {
        if (!effect.buffs) continue;
        const isBuffEffect =
            effect.effectType === '/ability_effect_types/buff' &&
            (effect.targetType === 'self' || effect.targetType === 'allAllies');
        const isDamageEffect = effect.effectType === '/ability_effect_types/damage';
        for (const buff of effect.buffs) {
            if (!map) map = new Map();
            const usable = (isBuffEffect || isDamageEffect) && !buff.isPerDamageDealt;
            map.set(
                buff.uniqueHrid,
                usable && !map.has(buff.uniqueHrid) ? { uniqueHrid: buff.uniqueHrid, buff, scaled: isBuffEffect } : null
            );
        }
    }
    return map;
}

export default Ability;
