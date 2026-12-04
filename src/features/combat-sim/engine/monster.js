// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import Ability from './ability.js';
import CombatUnit from './combat-unit.js';
import { getGameData } from './game-data.js';
import { dragonPlanetRules } from './patch-rules.js';

const LABYRINTH_BASE_ROOM_LEVEL = 100;

/** The Dragon Planet monsters the 2026-12-04 patch notes call bosses */
const DRAGON_PLANET_BOSSES = new Set([
    '/monsters/frostfire_dragon',
    '/monsters/thorn_dragon',
    '/monsters/sky_dragon',
    '/monsters/elder_dragon',
]);

class Monster extends CombatUnit {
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
        // 2026-12-04 patch: the game's dev states all four Dragon Planet dragons count as bosses, the three that
        // spawn at random included. Whether their detail carries the flag is not verified, so under the new rules
        // they are bosses either way.
        this.isBoss = gameMonster.isBoss === true || (DRAGON_PLANET_BOSSES.has(this.hrid) && dragonPlanetRules());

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

    updateCombatDetails() {
        const combatMonsterDetailMap = getGameData().combatMonsterDetailMap;
        const gameMonster = combatMonsterDetailMap[this.hrid];

        // 2026-12-04 patch: stamina (and so HP) scales 0.5 per tier where the other
        // non-defense levels scale 0.25, and experience gains a quadratic term.
        const newRules = dragonPlanetRules();
        const levelMultiplier = 1.0 + 0.25 * this.difficultyTier;
        const staminaMultiplier = newRules ? 1.0 + 0.5 * this.difficultyTier : levelMultiplier;
        const defLevelMultiplier = 1.0 + 0.15 * this.difficultyTier;
        const levelBonus = 20.0 * this.difficultyTier;

        // Labyrinth scaling: all levels multiply by roomLevel / 100
        const labyrinthScaleFactor = this.roomLevel > 0 ? this.roomLevel / LABYRINTH_BASE_ROOM_LEVEL : 1;

        this.staminaLevel =
            staminaMultiplier * (gameMonster.combatDetails.staminaLevel + levelBonus) * labyrinthScaleFactor;
        this.intelligenceLevel =
            levelMultiplier * (gameMonster.combatDetails.intelligenceLevel + levelBonus) * labyrinthScaleFactor;
        this.attackLevel =
            levelMultiplier * (gameMonster.combatDetails.attackLevel + levelBonus) * labyrinthScaleFactor;
        this.meleeLevel = levelMultiplier * (gameMonster.combatDetails.meleeLevel + levelBonus) * labyrinthScaleFactor;
        this.defenseLevel =
            defLevelMultiplier * (gameMonster.combatDetails.defenseLevel + levelBonus) * labyrinthScaleFactor;
        this.rangedLevel =
            levelMultiplier * (gameMonster.combatDetails.rangedLevel + levelBonus) * labyrinthScaleFactor;
        this.magicLevel = levelMultiplier * (gameMonster.combatDetails.magicLevel + levelBonus) * labyrinthScaleFactor;

        // New: (1 + 0.5t + 0.125t(t-1)) * (xp + 5t), the client's getScaledExperience
        const tier = this.difficultyTier;
        const expMultiplier = newRules ? 1.0 + 0.5 * tier + 0.125 * tier * (tier - 1) : 1.0 + 0.5 * tier;
        const expBonus = 5.0 * this.difficultyTier;

        this.experience = expMultiplier * (gameMonster.experience + expBonus);

        this.combatDetails.combatStats.combatStyleHrid = gameMonster.combatDetails.combatStats.combatStyleHrids[0];

        for (const [key, value] of Object.entries(gameMonster.combatDetails.combatStats)) {
            this.combatDetails.combatStats[key] = value;
        }

        [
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
        ].forEach((stat) => {
            if (gameMonster.combatDetails.combatStats[stat] == null) {
                this.combatDetails.combatStats[stat] = 0;
            }
        });

        if (this.combatDetails.combatStats.attackInterval === 0) {
            this.combatDetails.combatStats.attackInterval = gameMonster.combatDetails.attackInterval;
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
            const buffs = this._buffIndex();
            const scaledTotal = (statKey, buffType) => {
                const base = (0.2 * unscaledDefense + combatStats[statKey]) * scaleFactor;
                const boost = buffs.get(buffType) || { flatBoost: 0, ratioBoost: 0 };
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
