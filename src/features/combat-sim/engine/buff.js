// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
class Buff {
    startTime;

    constructor(buff, level = 1) {
        this.uniqueHrid = buff.uniqueHrid;
        this.typeHrid = buff.typeHrid;
        this.ratioBoost = buff.ratioBoost + (level - 1) * buff.ratioBoostLevelBonus;
        this.flatBoost = buff.flatBoost + (level - 1) * buff.flatBoostLevelBonus;
        this.duration = buff.duration;
        this.multiplierForSkillHrid = buff.multiplierForSkillHrid ?? '';
        this.multiplierPerSkillLevel = buff.multiplierPerSkillLevel ?? 0;
        // 2026-12-04 patch fields, copied only when the data has them so a pre-patch buff stays the same object.
        // isPerDamageDealt (Shield Bash): the boosts are per point of the cast's damage. ratioBoostCap (Provoke's
        // expose): the most the effect can take off. Read by the simulator under dragonPlanetRules().
        if (buff.isPerDamageDealt === true) this.isPerDamageDealt = true;
        if (buff.ratioBoostCap > 0) this.ratioBoostCap = buff.ratioBoostCap;
    }
}

/**
 * The one strength ordering of two buffs sharing a unique hrid: the larger |ratioBoost|, then the larger |flatBoost|
 * (debuffs such as curse carry negative boosts, so magnitudes are compared). `CombatUnit.strongestBuff` picks the
 * effective instance with it, and an "is inactive" trigger asks it whether the buff a unit holds is weaker than the
 * one a cast would give, so the two never disagree about which is stronger.
 *
 * Takes numbers rather than buff objects so a trigger can compare against a cast's candidate without building one.
 *
 * @param {number} ratioA - Buff A's ratioBoost
 * @param {number} flatA - Buff A's flatBoost
 * @param {number} ratioB - Buff B's ratioBoost
 * @param {number} flatB - Buff B's flatBoost
 * @returns {number} Positive when A is stronger, negative when weaker, 0 when equal (NaN is neither)
 */
export function compareBuffStrength(ratioA, flatA, ratioB, flatB) {
    const ratioDiff = Math.abs(ratioA) - Math.abs(ratioB);
    if (ratioDiff !== 0) return ratioDiff;
    return Math.abs(flatA) - Math.abs(flatB);
}

const levelKeys = new Map();

/** `/skills/magic` as the combatDetails field its level is in (`magicLevel`). Asked on every cast and trigger check. */
function levelKey(skillHrid) {
    let key = levelKeys.get(skillHrid);
    if (key === undefined) {
        key = skillHrid.split('/')[2] + 'Level';
        levelKeys.set(skillHrid, key);
    }
    return key;
}

/**
 * The factor a special ability's buff is scaled by for its caster's skill level (`multiplierForSkillHrid` and
 * `multiplierPerSkillLevel`), or null when the buff is not scaled: not a special ability, no scaling in the data, or
 * a skill whose level the caster's combatDetails does not track (an unresolved level would make the boosts NaN, so
 * no scaling applies). The simulator scales a cast's buff by it, and an "is inactive" trigger computes what that cast
 * would give with it, so both use the same arithmetic.
 *
 * @param {Object} caster - The casting unit; its combatDetails supply the skill level
 * @param {boolean} isSpecialAbility - Whether the casting ability is a special ability
 * @param {Object} buff - The buff definition
 * @returns {number|null} The multiplier, or null for an unscaled buff
 */
export function skillLevelMultiplier(caster, isSpecialAbility, buff) {
    if (!(isSpecialAbility && buff.multiplierForSkillHrid && buff.multiplierPerSkillLevel > 0)) return null;
    const skillLevel = caster.combatDetails[levelKey(buff.multiplierForSkillHrid)];
    if (!Number.isFinite(skillLevel)) return null;
    return 1.0 + skillLevel * buff.multiplierPerSkillLevel;
}

export default Buff;
