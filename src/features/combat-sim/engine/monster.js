// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import Ability from './ability.js';
import CombatUnit, { resetBuffedStats } from './combat-unit.js';
import { getGameData } from './game-data.js';
import { dragonPlanetRules } from './patch-rules.js';

const LABYRINTH_BASE_ROOM_LEVEL = 100;

/** Stats a monster's data leaves out when they are nothing */
const ZEROED_STATS = [
    'stabAccuracy',
    'slashAccuracy',
    'smashAccuracy',
    'rangedAccuracy',
    'magicAccuracy',
    'stabDamage',
    'slashDamage',
    'smashDamage',
    'rangedDamage',
    'magicDamage',
    'defensiveDamage',
    'taskDamage',
    'physicalAmplify',
    'waterAmplify',
    'natureAmplify',
    'fireAmplify',
    'healingAmplify',
    'stabEvasion',
    'slashEvasion',
    'smashEvasion',
    'rangedEvasion',
    'magicEvasion',
    'armor',
    'waterResistance',
    'natureResistance',
    'fireResistance',
    'maxHitpoints',
    'maxManapoints',
    'lifeSteal',
    'hpRegenPer10',
    'mpRegenPer10',
    'physicalThorns',
    'elementalThorns',
    'combatDropRate',
    'combatRareFind',
    'combatDropQuantity',
    'combatExperience',
    'criticalRate',
    'criticalDamage',
    'armorPenetration',
    'waterPenetration',
    'naturePenetration',
    'firePenetration',
    'abilityHaste',
    'tenacity',
    'manaLeech',
    'castSpeed',
    'threat',
    'parry',
    'mayhem',
    'pierce',
    'curse',
    'fury',
    'weaken',
    'ripple',
    'bloom',
    'blaze',
    'attackSpeed',
    'foodHaste',
    'drinkConcentration',
    'autoAttackDamage',
    'abilityDamage',
    'retaliation',
];

/** Unbuffed stat sheets for the game data in use */
let sheets = { gameData: null, byKey: new Map() };

class Monster extends CombatUnit {
    /** The sheet this monster's stats hold (see `_baseSheet`) */
    _appliedSheet = null;

    difficultyTier = 0;
    roomLevel = 0;

    constructor(hrid, difficultyTier = 0, roomLevel = 0, includeAllAbilities = false) {
        super();

        this.isPlayer = false;
        this.hrid = hrid;
        this.difficultyTier = difficultyTier;
        this.roomLevel = roomLevel;
        // Labyrinth runs a monster at difficultyTier 0 (it scales by room level,
        // not tier), which would otherwise drop every tier-gated ability — the
        // Cyclops's whole kit (stun, defence shred, self-buffs) among them —
        // leaving the sim to fight a bare auto-attacker. This lets the labyrinth
        // path keep tier 0 for stats while still instantiating the full kit.
        this.includeAllAbilities = includeAllAbilities === true;

        const combatMonsterDetailMap = getGameData().combatMonsterDetailMap;
        const gameMonster = combatMonsterDetailMap[this.hrid];
        if (!gameMonster) {
            throw new Error('No monster found for hrid: ' + this.hrid);
        }

        this.enrageTime = gameMonster.enrageTime;
        // What a "Boss Status" trigger reads: the game marks its bosses in the monster's own detail
        this.isBoss = gameMonster.isBoss === true;

        // Labyrinth scaling: ability levels scale by roomLevel / 100
        const labyrinthScaleFactor = this.roomLevel > 0 ? this.roomLevel / LABYRINTH_BASE_ROOM_LEVEL : 1;

        for (let i = 0; i < gameMonster.abilities.length; i++) {
            if (!this.includeAllAbilities && gameMonster.abilities[i].minDifficultyTier > this.difficultyTier) {
                continue;
            }
            const baseLevel = gameMonster.abilities[i].level;
            // Floor, not round: a very low room level can floor a scaled level to
            // 0. Ability effects scale off (level - 1), so level 0 would compute a
            // NEGATIVE level bonus — below the level-1 baseline instead of at it.
            // Clamp to the level-1 floor, same as an unscaled ability's minimum.
            const scaledLevel =
                this.roomLevel > 0 ? Math.max(1, Math.floor(baseLevel * labyrinthScaleFactor)) : baseLevel;
            this.abilities[i] = new Ability(gameMonster.abilities[i].abilityHrid, scaledLevel);
        }
    }

    /**
     * @param {Object} sheet - From `_baseSheet`
     * @private
     */
    _applyLevels({ levels, experience }) {
        this.staminaLevel = levels.staminaLevel;
        this.intelligenceLevel = levels.intelligenceLevel;
        this.attackLevel = levels.attackLevel;
        this.meleeLevel = levels.meleeLevel;
        this.defenseLevel = levels.defenseLevel;
        this.rangedLevel = levels.rangedLevel;
        this.magicLevel = levels.magicLevel;
        this.experience = experience;
    }

    /**
     * This monster's unbuffed stats at its tier or room level. Worked out once per kind and level: a run spawns the
     * same few monsters thousands of times.
     * @returns {{levels: Object, experience: number, stats: Object}}
     * @private
     */
    _baseSheet() {
        const gameData = getGameData();
        const newRules = dragonPlanetRules();
        if (sheets.gameData !== gameData) sheets = { gameData, byKey: new Map() };
        const key = `${this.hrid}|${this.difficultyTier}|${this.roomLevel}|${newRules}`;
        let sheet = sheets.byKey.get(key);
        if (!sheet) {
            sheet = this._buildBaseSheet(gameData.combatMonsterDetailMap[this.hrid], newRules);
            sheets.byKey.set(key, sheet);
        }
        return sheet;
    }

    /** @private */
    _buildBaseSheet(gameMonster, newRules) {
        const details = gameMonster.combatDetails;
        // 2026-12-04 patch: stamina (and so HP) scales 0.5 per tier where the other
        // non-defense levels scale 0.25, and experience gains a quadratic term.
        const levelMultiplier = 1.0 + 0.25 * this.difficultyTier;
        const staminaMultiplier = newRules ? 1.0 + 0.5 * this.difficultyTier : levelMultiplier;
        const defLevelMultiplier = 1.0 + 0.15 * this.difficultyTier;
        const levelBonus = 20.0 * this.difficultyTier;

        // Labyrinth scaling: all levels multiply by roomLevel / 100
        const labyrinthScaleFactor = this.roomLevel > 0 ? this.roomLevel / LABYRINTH_BASE_ROOM_LEVEL : 1;

        const level = (name, multiplier) => multiplier * (details[name] + levelBonus) * labyrinthScaleFactor;
        const levels = {
            staminaLevel: level('staminaLevel', staminaMultiplier),
            intelligenceLevel: level('intelligenceLevel', levelMultiplier),
            attackLevel: level('attackLevel', levelMultiplier),
            meleeLevel: level('meleeLevel', levelMultiplier),
            defenseLevel: level('defenseLevel', defLevelMultiplier),
            rangedLevel: level('rangedLevel', levelMultiplier),
            magicLevel: level('magicLevel', levelMultiplier),
        };

        // New: (1 + 0.6t + 0.15t(t-1)) * (xp + 5t), the client's getScaledExperience since the 2026-12-06 test
        // patch (x1.6 / 2.5 / 3.7 / 5.2 / 7 at T1-T5; the 12-04 patch had 0.5 and 0.125)
        const tier = this.difficultyTier;
        const expMultiplier = newRules ? 1.0 + 0.6 * tier + 0.15 * tier * (tier - 1) : 1.0 + 0.5 * tier;
        const expBonus = 5.0 * this.difficultyTier;

        const experience = expMultiplier * (gameMonster.experience + expBonus);

        const stats = { combatStyleHrid: details.combatStats.combatStyleHrids[0] };
        for (const [key, value] of Object.entries(details.combatStats)) stats[key] = value;
        for (const stat of ZEROED_STATS) {
            if (details.combatStats[stat] == null) stats[stat] = 0;
        }
        if (stats.attackInterval === 0) stats.attackInterval = details.attackInterval;
        return { levels, experience, stats };
    }

    updateCombatDetails() {
        const sheet = this._baseSheet();
        if (this._appliedSheet === null) {
            // A copy of a finished sheet, rather than a blank one filled in stat by stat: every spawn does this once
            sheet.fresh ??= { ...this.combatDetails.combatStats, ...sheet.stats };
            this.combatDetails.combatStats = { ...sheet.fresh };
        } else if (this._appliedSheet !== sheet) {
            Object.assign(this.combatDetails.combatStats, sheet.stats);
        } else {
            const stats = this.combatDetails.combatStats;
            resetBuffedStats(stats, sheet.stats);
            stats.attackInterval = sheet.stats.attackInterval;
        }
        if (this._appliedSheet !== sheet) {
            this._applyLevels(sheet);
            this._appliedSheet = sheet;
        }

        super.updateCombatDetails();

        // Labyrinth: armor/resistances scale linearly from base values. defenseLevel already includes
        // the room scale, so recompute from unscaled defense instead of multiplying the totals again
        // (which would compound the room-level factor on the defense-derived component).
        //
        // The parent already folded any armor/resistance buffs into the totals; reassigning them from
        // base stats alone wiped a monster's self-buffs — Cyclops's Toughness and Guardian Aura raise
        // resistance, so the sim under-mitigated and over-credited the player's damage per hit. Scale
        // the base, then re-add the same buff boosts on top of it.
        if (this.roomLevel > 0) {
            const scaleFactor = this.roomLevel / LABYRINTH_BASE_ROOM_LEVEL;
            const unscaledDefense = this.defenseLevel / scaleFactor;
            const combatStats = this.combatDetails.combatStats;
            const scaledTotal = (statKey, buffType) => {
                const base = (0.2 * unscaledDefense + combatStats[statKey]) * scaleFactor;
                const boost = this._foldedBoost(buffType);
                return base + boost.flatBoost + base * boost.ratioBoost;
            };
            this.combatDetails.totalArmor = scaledTotal('armor', '/buff_types/armor');
            this.combatDetails.totalWaterResistance = scaledTotal('waterResistance', '/buff_types/water_resistance');
            this.combatDetails.totalNatureResistance = scaledTotal('natureResistance', '/buff_types/nature_resistance');
            this.combatDetails.totalFireResistance = scaledTotal('fireResistance', '/buff_types/fire_resistance');
        }
    }
}

export default Monster;
