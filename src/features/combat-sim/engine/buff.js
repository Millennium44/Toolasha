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

export default Buff;
