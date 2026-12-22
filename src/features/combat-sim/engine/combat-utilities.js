// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import { dragonPlanetRules } from './patch-rules.js';
import { random } from './rng.js';
import { recordUnknown } from './sim-warnings.js';
import {
    TASK_DAMAGE_EVERY_FIGHT,
    TASK_DAMAGE_OFF,
    TASK_DAMAGE_PER_MONSTER,
    normalizeTaskDamageMode,
} from './task-damage-mode.js';

/** Dragonbreath's combat style and damage type (2026-12-04 patch) */
export const DRAGONBREATH_STYLE = '/combat_styles/dragonbreath';
export const DRAGONBREATH_RESISTANCE_BUFF_TYPE = '/buff_types/dragonbreath_resistance';

/**
 * The max HP at which Smite reaches its full value (2026-12-04 patch). In the game's tooltip text, not in the
 * data; the curve below it is "proportional" in the dev's words, taken as linear (not measured).
 */
export const SMITE_FULL_MAX_HITPOINTS = 10000;

/**
 * What an auto attack on the last (or only) enemy gains, 2026-12-22 test patch. Fixed amounts the game writes into
 * the Mayhem and Pierce stat descriptions; they are not in the game data and do not grow with the stat.
 */
export const MAYHEM_LAST_ENEMY_DAMAGE = 0.05;
export const PIERCE_LAST_ENEMY_PENETRATION = 0.1;

/** The owner's Amplify that a reflected hit of each damage type takes */
const AMPLIFY_BY_DAMAGE_TYPE = {
    '/damage_types/physical': 'physicalAmplify',
    '/damage_types/water': 'waterAmplify',
    '/damage_types/nature': 'natureAmplify',
    '/damage_types/fire': 'fireAmplify',
};

class CombatUtilities {
    /**
     * Overall Resistance (2026-12-04 patch): the mean of armor and the mean of the three elemental resistances,
     * from the unit's current totals (buffs included). The client's `calculateOverallResistance`.
     * @param {Object} unit - A combat unit
     * @returns {number}
     */
    static overallResistance(unit) {
        const details = unit.combatDetails;
        const elemental =
            (details.totalWaterResistance + details.totalNatureResistance + details.totalFireResistance) / 3;
        return (details.totalArmor + elemental) / 2;
    }

    /**
     * Dragonbreath Resistance: the flat total of the unit's `dragonbreath_resistance` buffs (Dragon Scale Coffee,
     * 300 x (1 + drink concentration), already scaled when the drink was taken). It counts only against a breath.
     * @param {Object} unit - A combat unit
     * @returns {number}
     */
    static dragonbreathResistance(unit) {
        let total = 0;
        for (const key in unit.combatBuffs) {
            const buff = unit.combatBuffs[key];
            if (buff.typeHrid === DRAGONBREATH_RESISTANCE_BUFF_TYPE) total += buff.flatBoost || 0;
        }
        return total;
    }

    /**
     * Smite's share for one blow: what the attacker's Smite adds to the damage this target takes.
     *
     * Old rules: the talisman value, against a boss only. New rules (2026-12-04): against any enemy, scaled by
     * min(1, enemy max HP / 10,000), and also on thorns and retaliation (the caller passes the owner as
     * `attacker`). The grade values themselves come from the data (`talismanModifierDetailMap`).
     *
     * @param {Object} attacker - The unit whose Smite it is
     * @param {Object} victim - The unit taking the hit
     * @param {boolean} newRules - dragonPlanetRules()
     * @returns {number} The fraction to add (0 for none)
     */
    static smiteValue(attacker, victim, newRules) {
        if (!newRules) return victim.isBoss === true ? attacker.talismanMechanics?.smite : 0;
        const smite = attacker.talismanMechanics?.smite;
        if (!(smite > 0) || attacker.isPlayer === victim.isPlayer) return 0;
        const maxHitpoints = victim.combatDetails?.maxHitpoints;
        if (!(maxHitpoints > 0)) return 0;
        return smite * Math.min(1, maxHitpoints / SMITE_FULL_MAX_HITPOINTS);
    }

    /**
     * Roll a reflected hit's (thorns', retaliation's) crit, and gather the owner's boosts for it. New rules only
     * (2026-12-04): STATED by the game's dev, not measured — the capture saw thorn crits on about the owner's crit
     * chance with a multiplier near 1.44 (n small), unsettled. Draws one random number.
     * @param {Object} owner - The unit whose thorns or retaliation strike back
     * @param {string} damageType - The damage type of the reflected hit
     * @returns {{crit: boolean, amplify: number, critDamage: number, shatter: number}}
     */
    static reflectBoost(owner, damageType) {
        const stats = owner.combatDetails.combatStats;
        const crit = random() < (stats.criticalRate || 0);
        const amplifyKey = AMPLIFY_BY_DAMAGE_TYPE[damageType];
        return {
            crit,
            amplify: amplifyKey ? stats[amplifyKey] || 0 : 0,
            critDamage: stats.criticalDamage || 0,
            shatter: crit ? owner.talismanMechanics?.shatter || 0 : 0,
        };
    }

    /**
     * A reflected hit's damage roll with the owner's Amplify and, on a crit, its crit damage (a crit rolls its
     * maximum, as an attack's crit does).
     * @param {number} min - The roll's minimum before boosts
     * @param {number} max - The roll's maximum before boosts
     * @param {{crit: boolean, amplify: number, critDamage: number}} reflect - From reflectBoost
     * @returns {number}
     */
    static reflectRoll(min, max, reflect) {
        // Amplify scales both ends of the roll, as an ordinary attack's damage multiplier does
        let boostedMax = max * (1 + reflect.amplify);
        if (reflect.crit) {
            boostedMax *= 1 + reflect.critDamage;
            return CombatUtilities.randomInt(boostedMax, boostedMax);
        }
        return CombatUtilities.randomInt(min * (1 + reflect.amplify), boostedMax);
    }

    /**
     * Dragonbreath (2026-12-04 patch, test server). Hit chance on the caster's Attack level against the target's
     * Defense level, the normal accuracy curve: (10 + Atk)^1.4 / ((10 + Atk)^1.4 + (10 + Def)^1.4), levels as
     * buffed, no style accuracy or evasion (the game's description: "Hit chance and damage use the caster's Attack
     * level against the target's Defense level"). Damage at most
     * ratio x (10 + Atk) x 100 / (100 + target Overall Resistance + Dragonbreath Resistance) x (1 + the target's
     * damage taken), ratio being 4 x (1 + 0.01(L-1)) from the data; a hit rolls uniformly on [0.5, 1] of that,
     * rounded up. Fitted on the test server (Frostfire, Atk 270, 5 cells); no crit was seen. Damage taken was
     * measured on the Elder Dragon: with its Maim L40 (+11.1%) on the player, breaths reached 537 against a 485
     * ceiling, and no breath without a debuff passed it.
     *
     * Not known, so left out: crits, thorns, retaliation, life drain and Echo on a breath.
     *
     * @param {Object} source - The caster
     * @param {Object} target - The unit breathed on
     * @param {Object} abilityEffect - The breath's damage effect
     * @param {Object} [options] - processAttack's options (an Echo's damageScale)
     * @returns {Object} An attack result, shaped like processAttack's
     */
    static processDragonbreath(source, target, abilityEffect, options = null) {
        const result = CombatUtilities.skippedAttackResult();
        // No thorns or retaliation answer a breath: the simulator logs no reflected row for it
        result.noReflect = true;
        const accuracy = Math.pow(10 + source.combatDetails.attackLevel, 1.4);
        const evasion = Math.pow(10 + target.combatDetails.defenseLevel, 1.4);
        const hitChance = accuracy / (accuracy + evasion);
        if (!(random() < hitChance)) return result;

        const resistance = CombatUtilities.overallResistance(target) + CombatUtilities.dragonbreathResistance(target);
        const takenRatio = resistance >= 0 ? 100 / (100 + resistance) : (100 - resistance) / 100;
        let maxDamage = abilityEffect.damageRatio * (10 + source.combatDetails.attackLevel) * takenRatio;
        maxDamage *= 1 + target.combatDetails.combatStats.damageTaken;
        if (options?.damageScale) maxDamage *= options.damageScale;
        const damage = Math.ceil(maxDamage * (0.5 + 0.5 * random()));

        result.didHit = true;
        result.damageDone = Math.min(damage, target.combatDetails.currentHitpoints);
        target.combatDetails.currentHitpoints -= result.damageDone;
        return result;
    }
    /**
     * The result of an attack the engine could not model, shaped like a real
     * one so callers need no special case: nothing hit, nothing was drained,
     * and no unit's state was touched.
     * @returns {Object} A zeroed attack result
     */
    static skippedAttackResult() {
        return {
            damageDone: 0,
            didHit: false,
            thornDamageDone: 0,
            thornType: undefined,
            retaliationDamageDone: 0,
            lifeStealHeal: 0,
            hpDrain: 0,
            manaLeechMana: 0,
            isCrit: false,
        };
    }

    static getTarget(enemies) {
        if (!enemies) {
            return null;
        }
        const target = enemies.find((enemy) => enemy.combatDetails.currentHitpoints > 0);

        return target ?? null;
    }

    static randomInt(min, max) {
        if (max < min) {
            const temp = min;
            min = max;
            max = temp;
        }

        const minCeil = Math.ceil(min);
        const maxFloor = Math.floor(max);

        if (Math.floor(min) === maxFloor) {
            return Math.floor((min + max) / 2 + random());
        }

        const minTail = -1 * (min - minCeil);
        const maxTail = max - maxFloor;

        const balancedWeight = 2 * minTail + (maxFloor - minCeil);
        const balancedAverage = (maxFloor + minCeil) / 2;
        const average = (max + min) / 2;
        const extraTailWeight = (balancedWeight * (average - balancedAverage)) / (maxFloor + 1 - average);
        const extraTailChance = Math.abs(extraTailWeight / (extraTailWeight + balancedWeight));

        if (random() < extraTailChance) {
            if (maxTail > minTail) {
                return Math.floor(maxFloor + 1);
            } else {
                return Math.floor(minCeil - 1);
            }
        }

        if (maxTail > minTail) {
            return Math.floor(min + random() * (maxFloor + minTail - min + 1));
        } else {
            return Math.floor(minCeil - maxTail + random() * (max - (minCeil - maxTail) + 1));
        }
    }

    /**
     * Does the attacker's `taskDamage` pay against this defender?
     *
     * `taskDamage` is a conditional stat: the live game applies it only while
     * the monster you are swinging at is one your own combat tasks name. That
     * is a fact about the encounter, not about the run — a zone, and a dungeon
     * wave, is a mix of monsters and usually only one of them is your task —
     * so the decision is made per blow, against the unit actually being hit.
     *
     * The attacker is whoever the bonus belongs to. On the thorns and
     * retaliation paths that is the defending unit striking back, so those
     * callers pass the roles reversed.
     *
     * Whether any of that is modelled at all is the run's `taskDamageMode`
     * (see engine/task-damage-mode.js): `off` pays nothing anywhere, `everyFight`
     * pays always, and only `perMonster` consults the board below.
     *
     * @param {Object} attacker - The unit whose `taskDamage` is in question
     * @param {Object} defender - The unit being struck by that attacker
     * @param {string|boolean} [taskDamageMode] - Run mode, or the legacy
     *   `isTaskFight` boolean (see `normalizeTaskDamageMode`)
     * @returns {boolean} True when the attacker's taskDamage applies
     */
    static appliesTaskDamage(attacker, defender, taskDamageMode = TASK_DAMAGE_OFF) {
        const mode = normalizeTaskDamageMode(taskDamageMode);
        if (mode === TASK_DAMAGE_OFF) return false;
        if (mode === TASK_DAMAGE_EVERY_FIGHT) return true;
        if (mode !== TASK_DAMAGE_PER_MONSTER) return false;
        if (!attacker || !defender) return false;
        // Monsters have no task board, and a player is never anyone's task
        if (defender.isPlayer) return false;
        const tasks = attacker.taskMonsterHrids;
        if (!tasks || typeof tasks.has !== 'function') return false;
        if (!tasks.has(defender.hrid)) return false;

        // A task is a number of kills, not a standing condition. Once the run
        // has killed as many as the task still wanted, the bonus stops — the
        // player would draw a new task at that point, and what monster it names
        // is not something a simulation can know, so nothing replaces it.
        const remaining = attacker.taskMonsterRemaining;
        if (remaining && typeof remaining.has === 'function' && remaining.has(defender.hrid)) {
            const killed = attacker.taskMonsterKills?.get(defender.hrid) || 0;
            return killed < remaining.get(defender.hrid);
        }
        // No count given: an unbounded task, which is how a DTO built before
        // the counts existed behaves.
        return true;
    }

    /**
     * Resolve one attack.
     *
     * @param {Object} source - Attacking unit
     * @param {Object} target - Defending unit
     * @param {Object} [abilityEffect] - Ability effect, or null for an auto attack
     * @param {string|boolean} [taskDamageMode] - How this run models `taskDamage`:
     *   `off` (the default — no task damage anywhere), `perMonster` (only against
     *   monsters the attacker's own `taskMonsterHrids` names) or `everyFight`
     *   (every unit counts as fighting its own task monster, whatever it is
     *   actually swinging at). See `appliesTaskDamage`.
     * @param {Object} [options] - Talisman mechanics context; absent for an ordinary attack
     * @param {number} [options.damageScale] - Multiplies the rolled damage before mitigation (an Echo hit: 0.5)
     * @param {boolean} [options.isEcho] - This is an Echo hit: it leaves thorns, retaliation, life drain, life steal
     *   and mana leech to the hit it echoes, so none of them is applied twice
     * @param {boolean} [options.lastEnemy] - An auto attack against the only or last living enemy (2026-12-22 patch)
     * @returns {Object} Attack result
     */
    static processAttack(source, target, abilityEffect = null, taskDamageMode = TASK_DAMAGE_OFF, options = null) {
        // The 2026-12-04 combat patch (test server only). Read once per attack; off, every line below is the
        // pre-patch engine and draws the same random numbers.
        const newRules = dragonPlanetRules();
        if (newRules && abilityEffect?.combatStyleHrid === DRAGONBREATH_STYLE) {
            return CombatUtilities.processDragonbreath(source, target, abilityEffect, options);
        }

        const combatStyle = abilityEffect
            ? abilityEffect.combatStyleHrid
            : source.combatDetails.combatStats.combatStyleHrid;
        const damageType = abilityEffect ? abilityEffect.damageType : source.combatDetails.combatStats.damageType;

        let sourceAccuracyRating = 1;
        let sourceAutoAttackMaxDamage = 1;
        let targetEvasionRating = 1;
        // An unrecognized style or damage type used to throw and take the whole
        // run with it. Neither switch mutates anything, so the attack can be
        // dropped after both have looked, leaving every unit untouched.
        let unknownMechanic = null;

        switch (combatStyle) {
            case '/combat_styles/stab':
                sourceAccuracyRating = source.combatDetails.stabAccuracyRating;
                sourceAutoAttackMaxDamage = source.combatDetails.stabMaxDamage;
                targetEvasionRating = target.combatDetails.stabEvasionRating;
                break;
            case '/combat_styles/slash':
                sourceAccuracyRating = source.combatDetails.slashAccuracyRating;
                sourceAutoAttackMaxDamage = source.combatDetails.slashMaxDamage;
                targetEvasionRating = target.combatDetails.slashEvasionRating;
                break;
            case '/combat_styles/smash':
                sourceAccuracyRating = source.combatDetails.smashAccuracyRating;
                sourceAutoAttackMaxDamage = source.combatDetails.smashMaxDamage;
                targetEvasionRating = target.combatDetails.smashEvasionRating;
                break;
            case '/combat_styles/ranged':
                sourceAccuracyRating = source.combatDetails.rangedAccuracyRating;
                sourceAutoAttackMaxDamage = source.combatDetails.rangedMaxDamage;
                targetEvasionRating = target.combatDetails.rangedEvasionRating;
                break;
            case '/combat_styles/magic':
                sourceAccuracyRating = source.combatDetails.magicAccuracyRating;
                sourceAutoAttackMaxDamage = source.combatDetails.magicMaxDamage;
                targetEvasionRating = target.combatDetails.magicEvasionRating;
                break;
            default:
                unknownMechanic = { category: 'combat style', value: combatStyle };
                break;
        }

        let sourceDamageMultiplier = 1;
        let sourceResistance = 0;
        let sourcePenetration = 0;
        let targetResistance = 0;
        let targetThornPower = 0;
        let targetPenetration = 0;
        let thornType;

        switch (damageType) {
            case '/damage_types/physical':
                sourceDamageMultiplier = 1 + source.combatDetails.combatStats.physicalAmplify;
                sourceResistance = source.combatDetails.totalArmor;
                sourcePenetration = source.combatDetails.combatStats.armorPenetration;
                targetResistance = target.combatDetails.totalArmor;
                targetThornPower = target.combatDetails.combatStats.physicalThorns;
                targetPenetration = target.combatDetails.combatStats.armorPenetration;
                thornType = 'physicalThorns';
                break;
            case '/damage_types/water':
                sourceDamageMultiplier = 1 + source.combatDetails.combatStats.waterAmplify;
                sourceResistance = source.combatDetails.totalWaterResistance;
                sourcePenetration = source.combatDetails.combatStats.waterPenetration;
                targetResistance = target.combatDetails.totalWaterResistance;
                targetThornPower = target.combatDetails.combatStats.elementalThorns;
                targetPenetration = target.combatDetails.combatStats.waterPenetration;
                thornType = 'elementalThorns';
                break;
            case '/damage_types/nature':
                sourceDamageMultiplier = 1 + source.combatDetails.combatStats.natureAmplify;
                sourceResistance = source.combatDetails.totalNatureResistance;
                sourcePenetration = source.combatDetails.combatStats.naturePenetration;
                targetResistance = target.combatDetails.totalNatureResistance;
                targetThornPower = target.combatDetails.combatStats.elementalThorns;
                targetPenetration = target.combatDetails.combatStats.naturePenetration;
                thornType = 'elementalThorns';
                break;
            case '/damage_types/fire':
                sourceDamageMultiplier = 1 + source.combatDetails.combatStats.fireAmplify;
                sourceResistance = source.combatDetails.totalFireResistance;
                sourcePenetration = source.combatDetails.combatStats.firePenetration;
                targetResistance = target.combatDetails.totalFireResistance;
                targetThornPower = target.combatDetails.combatStats.elementalThorns;
                targetPenetration = target.combatDetails.combatStats.firePenetration;
                thornType = 'elementalThorns';
                break;
            default:
                unknownMechanic = unknownMechanic || { category: 'damage type', value: damageType };
                break;
        }

        if (unknownMechanic) {
            recordUnknown(unknownMechanic.category, unknownMechanic.value);
            return CombatUtilities.skippedAttackResult();
        }

        let hitChance = 1;
        let critChance = 0;
        let isCrit = false;
        const bonusCritChance = source.combatDetails.combatStats.criticalRate;
        const bonusCritDamage = source.combatDetails.combatStats.criticalDamage;

        if (abilityEffect) {
            sourceAccuracyRating *= 1 + abilityEffect.bonusAccuracyRatio;
        }

        hitChance =
            Math.pow(sourceAccuracyRating, 1.4) /
            (Math.pow(sourceAccuracyRating, 1.4) + Math.pow(targetEvasionRating, 1.4));

        if (combatStyle === '/combat_styles/ranged') {
            critChance = 0.3 * hitChance;
        }

        critChance = critChance + bonusCritChance;

        const baseDamageFlat = abilityEffect ? abilityEffect.damageFlat : 0;
        const baseDamageRatio = abilityEffect ? abilityEffect.damageRatio : 1;

        let armorDamageRatioFlat = abilityEffect ? abilityEffect.armorDamageRatio * source.combatDetails.totalArmor : 0;
        // Shield Bash (2026-12-04): its bonus is now (1 + 0.01(L-1)) x the caster's current Overall Resistance,
        // buffs included (the test-server data sets armorDamageRatio to 0 and adds this ratio). Fitted exactly:
        // L200, smash max 1433, OR 456.9 into armor 90 lands 1411.2 at most (1412 seen).
        const overallResistanceRatio = newRules && abilityEffect ? abilityEffect.overallResistanceDamageRatio : 0;
        if (overallResistanceRatio > 0) {
            armorDamageRatioFlat += overallResistanceRatio * CombatUtilities.overallResistance(source);
        }

        let sourceMinDamage = sourceDamageMultiplier * (1 + baseDamageFlat + armorDamageRatioFlat);
        let sourceMaxDamage =
            sourceDamageMultiplier *
            (baseDamageRatio * sourceAutoAttackMaxDamage + baseDamageFlat + armorDamageRatioFlat);

        if (random() < critChance) {
            sourceMaxDamage = sourceMaxDamage * (1 + bonusCritDamage);
            sourceMinDamage = sourceMaxDamage;
            isCrit = true;
        } else if (!abilityEffect) {
            // Consistency (talisman): a non-crit auto attack (a parry counter is one) rolls uniformly from this
            // share of its maximum up to the maximum instead of its normal range. Measured live 2026-11-20: a
            // rescaled roll, not a clamp (no spike at the floor); crits and abilities are untouched. Still one draw.
            const consistency = source.talismanMechanics?.consistency;
            if (consistency > 0) sourceMinDamage = Math.max(sourceMinDamage, consistency * sourceMaxDamage);
        }

        let damageRoll = CombatUtilities.randomInt(sourceMinDamage, sourceMaxDamage);
        // The stat is real — the game applies it, and this engine applies it to
        // the same unit's thorns and retaliation too. It is conditional, though,
        // so it is decided per encounter against the monster actually in front
        // of this attacker. Credited everywhere it inflated every mixed-zone
        // run and let task badges rank in the upgrade advisor on damage they
        // would never deal; credited nowhere it skipped the one fight in the
        // zone where the bonus is genuinely paid.
        if (CombatUtilities.appliesTaskDamage(source, target, taskDamageMode)) {
            damageRoll *= 1 + source.combatDetails.combatStats.taskDamage;
        }
        // Finisher (Taurus Slasher, 2026-12-13 test patch): "+30% damage to enemies below 50% HP". Read off the
        // target as this hit lands, before it subtracts anything, so an Echo or a parry counter checks again at its
        // own call. Autos and abilities alike. The wielder's own thorns, retaliation and DoT ticks are other paths
        // and get none; a defender's retaliation, built from this roll, answers the bigger blow as it answers every
        // other attacker bonus here. UNMEASURED: the slot (beside taskDamage, before mitigation), strict "below",
        // and that it multiplies.
        const finisher = source.combatDetails.combatStats.finisher;
        if (finisher > 0 && target.combatDetails.currentHitpoints < 0.5 * target.combatDetails.maxHitpoints) {
            damageRoll *= 1 + finisher;
        }
        damageRoll *= 1 + target.combatDetails.combatStats.damageTaken;
        if (!abilityEffect) {
            damageRoll += damageRoll * source.combatDetails.combatStats.autoAttackDamage;
        } else if (!abilityEffect.isBlaze) {
            // Blaze gets no Ability Damage bonus (2026-12-06 dev rule)
            damageRoll *= 1 + source.combatDetails.combatStats.abilityDamage;
        }
        // 2026-12-22 test patch: a Mayhem weapon's auto attack on the last enemy deals 5% more
        const lastEnemy = newRules && !abilityEffect && options?.lastEnemy === true;
        if (lastEnemy && source.combatDetails.combatStats.mayhem > 0) damageRoll *= 1 + MAYHEM_LAST_ENEMY_DAMAGE;
        if (options?.damageScale) damageRoll *= options.damageScale;

        let damageDone = 0;
        let thornDamageDone = 0;

        let didHit = false;
        if (random() < hitChance) {
            didHit = true;
            let penetratedTargetResistance = targetResistance;

            // Shatter (talisman): a critical hit pierces further, by the same amount on the armor or the element it
            // is dealing. Measured on the test server for physical crits; the elemental case is assumed.
            const shatter = isCrit ? source.talismanMechanics?.shatter : 0;
            if (shatter > 0) sourcePenetration += shatter;
            // 2026-12-22 test patch: a Pierce weapon's auto attack on the last enemy gains armor penetration
            if (lastEnemy && damageType === '/damage_types/physical' && source.combatDetails.combatStats.pierce > 0) {
                sourcePenetration += PIERCE_LAST_ENEMY_PENETRATION;
            }

            if (sourcePenetration > 0 && targetResistance > 0) {
                penetratedTargetResistance = targetResistance / (1 + sourcePenetration);
            }

            let targetDamageTakenRatio = 100 / (100 + penetratedTargetResistance);
            if (penetratedTargetResistance < 0) {
                targetDamageTakenRatio = (100 - penetratedTargetResistance) / 100;
            }

            let mitigatedDamage = Math.ceil(targetDamageTakenRatio * damageRoll);

            // Smite (talisman): a final multiplier on what a boss takes, after crit and mitigation, then floored
            // (a 1581 boss crit measured 1700 with Smite 0.07548: 1581 * 1.07548 = 1700.3). Any enemy under the
            // 2026-12-04 rules, scaled by its max HP (see smiteValue).
            const smite = CombatUtilities.smiteValue(source, target, newRules);
            if (smite > 0) mitigatedDamage = Math.floor(mitigatedDamage * (1 + smite));

            // Overkill (talisman): what a killing blow carried past the target's last hitpoint is stored, and the
            // next landed hit adds the stored amount as true damage (no armor or resistance).
            if (source.overkillStore > 0) {
                mitigatedDamage += Math.floor(source.overkillStore);
                source.overkillStore = 0;
            }
            const hitpointsBefore = target.combatDetails.currentHitpoints;
            damageDone = Math.min(mitigatedDamage, hitpointsBefore);
            target.combatDetails.currentHitpoints -= damageDone;
            const overkill = source.talismanMechanics?.overkill;
            if (overkill > 0 && hitpointsBefore > 0 && mitigatedDamage > hitpointsBefore) {
                const gained = overkill * (mitigatedDamage - hitpointsBefore);
                // While one attack is still landing on several targets (an area cast, a pierce, its echo) the
                // simulator holds a pool: the whole attack's overkill is banked together once it is done, so a
                // kill on the first target does not spill into the second (the game's dev, 2026-11-18)
                if (source.overkillPool) source.overkillPool.amount += gained;
                else source.overkillStore = (source.overkillStore || 0) + gained;
            }
        }

        if (!options?.isEcho && targetThornPower > 0.0 && targetResistance > -99.0) {
            // 2026-12-04 (stated by the game's dev, NOT measured): thorns can crit on the owner's crit chance and
            // crit damage, and take the owner's Amplify and Shatter. One extra draw, under the new rules only.
            const reflect = newRules ? CombatUtilities.reflectBoost(target, damageType) : null;
            let penetratedSourceResistance = sourceResistance;

            if (sourceResistance > 0) {
                penetratedSourceResistance = sourceResistance / (1 + targetPenetration + (reflect?.shatter || 0));
            }

            let sourceDamageTakenRatio = 100.0 / (100 + penetratedSourceResistance);
            if (penetratedSourceResistance < 0) {
                sourceDamageTakenRatio = (100 - penetratedSourceResistance) / 100;
            }

            // Same conditional stat, same rule — with the roles swapped, since
            // here it is the defender hitting back and the original attacker
            // being struck.
            const targetTaskDamageMultiplier = CombatUtilities.appliesTaskDamage(target, source, taskDamageMode)
                ? 1.0 + target.combatDetails.combatStats.taskDamage
                : 1.0;
            const sourceDamageTakenMultiplier = 1.0 + source.combatDetails.combatStats.damageTaken;
            const targetDamageMultiplier = targetTaskDamageMultiplier * sourceDamageTakenMultiplier;

            const thornsMaxDamage =
                targetDamageMultiplier *
                target.combatDetails.defensiveMaxDamage *
                (1.0 + targetResistance / 100.0) *
                targetThornPower;
            const thornsDamageRoll = reflect
                ? CombatUtilities.reflectRoll(1, thornsMaxDamage, reflect)
                : CombatUtilities.randomInt(1, thornsMaxDamage);

            let mitigatedThornsDamage = Math.ceil(sourceDamageTakenRatio * thornsDamageRoll);
            if (reflect) {
                const smite = CombatUtilities.smiteValue(target, source, true);
                if (smite > 0) mitigatedThornsDamage = Math.floor(mitigatedThornsDamage * (1 + smite));
            }

            thornDamageDone = Math.min(mitigatedThornsDamage, source.combatDetails.currentHitpoints);
            source.combatDetails.currentHitpoints -= thornDamageDone;
        }

        let retaliationDamageDone = 0;
        if (!options?.isEcho && target.combatDetails.combatStats.retaliation > 0) {
            const retaliationHitChance =
                Math.pow(target.combatDetails.smashAccuracyRating, 1.4) /
                (Math.pow(target.combatDetails.smashAccuracyRating, 1.4) +
                    Math.pow(source.combatDetails.smashEvasionRating, 1.4));

            if (retaliationHitChance > random()) {
                // Crit, Amplify and Shatter as on thorns above: stated by the game's dev, not measured
                const reflect = newRules ? CombatUtilities.reflectBoost(target, '/damage_types/physical') : null;
                let sourceEffectiveArmor = source.combatDetails.totalArmor;
                if (sourceEffectiveArmor > 0) {
                    sourceEffectiveArmor =
                        sourceEffectiveArmor /
                        (1.0 + target.combatDetails.combatStats.armorPenetration + (reflect?.shatter || 0));
                }

                let sourceDamageTakenRatio = 100.0 / (100.0 + sourceEffectiveArmor);
                if (sourceEffectiveArmor < 0) {
                    sourceDamageTakenRatio = (100.0 - sourceEffectiveArmor) / 100.0;
                }

                // Roles swapped again: the defender is the one retaliating.
                const targetTaskDamageMultiplier = CombatUtilities.appliesTaskDamage(target, source, taskDamageMode)
                    ? 1.0 + target.combatDetails.combatStats.taskDamage
                    : 1.0;
                const sourceDamageTakenMultiplier = 1.0 + source.combatDetails.combatStats.damageTaken;
                const retaliationDamageMultiplier = targetTaskDamageMultiplier * sourceDamageTakenMultiplier;

                let premitigatedDamage = damageRoll;
                premitigatedDamage = Math.min(premitigatedDamage, target.combatDetails.defensiveMaxDamage * 5);

                const retaliationMinDamage =
                    retaliationDamageMultiplier * target.combatDetails.combatStats.retaliation * premitigatedDamage;
                const retaliationMaxDamage =
                    retaliationDamageMultiplier *
                    target.combatDetails.combatStats.retaliation *
                    (target.combatDetails.defensiveMaxDamage + premitigatedDamage);

                const retaliationDamageRoll = reflect
                    ? CombatUtilities.reflectRoll(retaliationMinDamage, retaliationMaxDamage, reflect)
                    : CombatUtilities.randomInt(retaliationMinDamage, retaliationMaxDamage);
                let mitigatedRetaliationDamage = Math.ceil(sourceDamageTakenRatio * retaliationDamageRoll);
                if (reflect) {
                    const smite = CombatUtilities.smiteValue(target, source, true);
                    if (smite > 0) mitigatedRetaliationDamage = Math.floor(mitigatedRetaliationDamage * (1 + smite));
                }
                retaliationDamageDone = Math.min(mitigatedRetaliationDamage, source.combatDetails.currentHitpoints);
                source.combatDetails.currentHitpoints -= retaliationDamageDone;
            }
        }

        let lifeStealHeal = 0;
        // Deliberately floored, and deliberately NOT changed to match the Life
        // Drain rounding below: the life steal combat stat has never been
        // measured against the game (the metz-combat-simulator accuracy page,
        // https://metzlii.github.io/metz-combat-simulator/, says as much of both
        // life steal and mana leech). Only the Life Drain ability was captured.
        // Do not "fix" this for consistency without a measurement.
        // An Echo hit is a pure damage boost (the game's dev, 2026-11-18): no life steal or mana leech of its own
        if (!options?.isEcho && !abilityEffect && didHit && source.combatDetails.combatStats.lifeSteal > 0) {
            lifeStealHeal = source.addHitpoints(Math.floor(source.combatDetails.combatStats.lifeSteal * damageDone));
        }

        let hpDrain = 0;
        if (!options?.isEcho && abilityEffect && didHit && abilityEffect.hpDrainRatio > 0) {
            const healingAmplify = 1 + source.combatDetails.combatStats.healingAmplify;
            // The game rounds a Life Drain heal UP: 15 of 15 captured casts came
            // back at the ceiling of ratio x damage x amplify. Observation from
            // the metz-combat-simulator accuracy page (see above).
            hpDrain = source.addHitpoints(Math.ceil(abilityEffect.hpDrainRatio * damageDone * healingAmplify));
        }

        let manaLeechMana = 0;
        if (!options?.isEcho && !abilityEffect && didHit && source.combatDetails.combatStats.manaLeech > 0) {
            manaLeechMana = source.addManapoints(Math.floor(source.combatDetails.combatStats.manaLeech * damageDone));
        }

        return {
            damageDone,
            didHit,
            thornDamageDone,
            thornType,
            retaliationDamageDone,
            lifeStealHeal,
            hpDrain,
            manaLeechMana,
            isCrit,
        };
    }

    // The combat-style guards on processHeal and processRevive stay fatal on
    // purpose: CombatSimulator screens for an unsupported style before it
    // touches anything, so reaching one of these means a new caller skipped
    // that screen and is about to heal or revive off a formula that does not
    // apply. Better a loud stop than a silently wrong heal.
    /**
     * @param {Object} source - The healer
     * @param {Object} abilityEffect - The heal effect
     * @param {Object} target - Who is healed
     * @param {number} [scale] - Multiplies the rolled heal (an Echo heal: 0.5), rounded up like an echoed hit
     * @returns {number} Hitpoints actually restored
     */
    static processHeal(source, abilityEffect, target, scale = 1) {
        if (abilityEffect.combatStyleHrid !== '/combat_styles/magic') {
            throw new Error('Heal ability effect not supported for combat style: ' + abilityEffect.combatStyleHrid);
        }

        const healingAmplify = 1 + source.combatDetails.combatStats.healingAmplify;
        const magicMaxDamage = source.combatDetails.magicMaxDamage;

        const baseHealFlat = abilityEffect.damageFlat;
        const baseHealRatio = abilityEffect.damageRatio;

        const minHeal = healingAmplify * (1 + baseHealFlat);
        const maxHeal = healingAmplify * (baseHealRatio * magicMaxDamage + baseHealFlat);

        const rolled = this.randomInt(minHeal, maxHeal);
        const heal = scale === 1 ? rolled : Math.ceil(rolled * scale);
        const amountHealed = target.addHitpoints(heal);

        return amountHealed;
    }

    static processRevive(source, abilityEffect, target) {
        if (abilityEffect.combatStyleHrid !== '/combat_styles/magic') {
            throw new Error('Heal ability effect not supported for combat style: ' + abilityEffect.combatStyleHrid);
        }

        const healingAmplify = 1 + source.combatDetails.combatStats.healingAmplify;
        const magicMaxDamage = source.combatDetails.magicMaxDamage;

        const baseHealFlat = abilityEffect.damageFlat;
        const baseHealRatio = abilityEffect.damageRatio;

        const minHeal = healingAmplify * (1 + baseHealFlat);
        const maxHeal = healingAmplify * (baseHealRatio * magicMaxDamage + baseHealFlat);

        // Dev rule (2026-12-06): a revive heals its maximum amount, with no roll (and so no random draw)
        const heal = Math.floor(Math.max(minHeal, maxHeal));
        const amountHealed = target.addHitpoints(heal);
        target.combatDetails.currentManapoints = target.combatDetails.maxManapoints;
        // A revive lifts crowd control, but the target keeps timed buffs.
        // clearCCs() also zeros damageTaken, desynchronizing a surviving curse
        // from the combat stat that determines the next incoming hit.
        target.clearCCStatuses();

        // target.clearBuffs();

        return amountHealed;
    }

    static processSpendHp(source, abilityEffect) {
        const currentHp = source.combatDetails.currentHitpoints;
        const spendHpRatio = abilityEffect.spendHpRatio;

        const spentHp = Math.floor(currentHp * spendHpRatio);

        source.combatDetails.currentHitpoints -= spentHp;

        return spentHp;
    }

    /**
     * Cumulative-floor discretization of totalValue over totalTicks: the per-tick
     * deltas sum to exactly totalValue and land the last unit on the final tick.
     *
     * When totalTicks is a whole number every currentTick is <= totalTicks, so the
     * guard below never fires and the result is byte-identical to the plain floors
     * (which already sum to Math.floor(totalValue)). But a DoT/HoT whose duration
     * is not a whole multiple of its tick interval has a fractional totalTicks and
     * runs ceil(totalTicks) ticks; on that final tick currentTick > totalTicks, and
     * the plain floor would push the cumulative sum past totalValue so the effect
     * over-delivers. Once a tick's index passes totalTicks the cumulative delivery
     * is pinned to Math.floor(totalValue) — the exact total the whole-count case
     * already lands on — so the summed delivery can never exceed it and the final
     * tick lands precisely on it (computing it directly also avoids the floating
     * point error a totalTicks*totalValue/totalTicks division would introduce).
     * @param {number} totalValue - Total to distribute across all ticks.
     * @param {number} totalTicks - Tick count; may be fractional.
     * @param {number} currentTick - 1-based index of the tick being delivered.
     * @returns {number} This tick's share of totalValue.
     */
    static calculateTickValue(totalValue, totalTicks, currentTick) {
        const cumulative = (tick) =>
            tick > totalTicks ? Math.floor(totalValue) : Math.floor((tick * totalValue) / totalTicks);

        return cumulative(currentTick) - cumulative(currentTick - 1);
    }
}

export default CombatUtilities;
