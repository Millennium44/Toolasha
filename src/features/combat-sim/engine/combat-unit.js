// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import { randomSetup } from './rng.js';
import { dragonPlanetRules } from './patch-rules.js';
import { compareBuffStrength } from './buff.js';

/** The shortest attack interval, in nanoseconds (half a second) */
const MIN_ATTACK_INTERVAL = 0.5e9;

/** Stand-in for a buff type nothing is currently applying */
const EMPTY_BOOST = { ratioBoost: 0, flatBoost: 0, boosts: [] };

// Buff-capture instrumentation. Off by default and behind a flag so the normal
// simulation path pays nothing; the monster-stat-check "blind sim" turns it on
// around a single fight to learn which buffs the engine applies to the monster
// on its own. The sink is module-level (not per-instance) so it survives the
// monster being cleared at the end of the fight, and scoped to non-player units
// so it collects the monster's self-buffs and the player's on-monster debuffs
// — exactly the set the game reports in a monster's combatBuffMap.
let CAPTURE_BUFFS = false;
let capturedMonsterBuffs = null;
/** @param {boolean} on - Start (fresh sink) or stop capturing monster buffs. */
export function setBuffCapture(on) {
    CAPTURE_BUFFS = Boolean(on);
    capturedMonsterBuffs = CAPTURE_BUFFS ? new Map() : null;
}
/** @returns {Array<{uniqueHrid,typeHrid,ratioBoost,flatBoost}>} Peak per buff. */
export function getCapturedMonsterBuffs() {
    return capturedMonsterBuffs ? [...capturedMonsterBuffs.values()] : [];
}

/** Monster abilities that open early (10-40% of cooldown) besides every `_aura` (2026-12-04 patch) */
const FAST_OPENER_HRIDS = new Set([
    '/abilities/insanity',
    '/abilities/invincible',
    '/abilities/promote',
    '/abilities/revive',
]);

function isFastOpener(hrid) {
    return FAST_OPENER_HRIDS.has(hrid) || String(hrid).endsWith('_aura');
}

/**
 * The debuff an attacker of a Provoke caster carries (2026-12-04 patch). Engine-internal: the game shows it as
 * lowered armor and resistances, not under a buff type of its own, so the name cannot collide with game data.
 */
export const EXPOSED_BUFF_TYPE = '/buff_types/toolasha_exposed';

/** The unit that applied a buff instance (see `CombatUnit.addBuff`); null when the caller named none */
const BUFF_APPLIER = Symbol('buffApplier');

/** The buff types Fortify scales: armor and the three elemental resistances */
const FORTIFY_BUFF_TYPES = ['armor', 'water_resistance', 'nature_resistance', 'fire_resistance'];

class CombatUnit {
    isPlayer;
    /**
     * The monster hrids this unit's own combat tasks name, or null when it has
     * none (every monster, and any player whose tasks the caller could not
     * resolve). `taskDamage` pays only against a monster in this set, so it is
     * per unit rather than per run: in a party each player carries their own
     * tasks, and one member's task must not pay for another's swings.
     * @type {Set<string>|null}
     */
    taskMonsterHrids = null;
    /**
     * How many more kills of each of those monsters this unit's tasks still
     * want, or null when the caller did not say. Counted down by the simulator
     * as the unit's party kills them; at zero that monster's task is finished
     * and its `taskDamage` stops. Per unit for the same reason the set above
     * is: two players in a party hold two different boards, and one finishing
     * their task must not retire the other's.
     * @type {Map<string, number>|null}
     */
    taskMonsterRemaining = null;
    /**
     * Kills of each of those monsters this run has already credited to this
     * unit's tasks, so `taskMonsterRemaining` above stays the run's starting
     * figure. Counting up rather than counting that down is what lets a revive
     * take a kill back without guessing whether it was the finishing one.
     * @type {Map<string, number>|null}
     */
    taskMonsterKills = null;
    /** The Damage Taken a unit's talismans give (negative is less damage taken); set by Player */
    talismanDamageTaken = 0;
    /**
     * Overkill (talisman): the true damage the next landed hit adds, built from what killing blows carried past
     * their target's last hitpoint. Cleared by `reset` (a run start, a labyrinth fight, a wipe restart) and when the
     * unit dies (`clearTalismanFightState`); it persists across encounters otherwise.
     */
    overkillStore = 0;
    /**
     * Overkill gathered by the attack now being resolved, banked into `overkillStore` when it ends; null between
     * attacks. Set by the simulator (`_openOverkillPool`).
     * @type {{amount: number}|null}
     */
    overkillPool = null;
    /** Fortify (talisman): current stack count (0-4) and the time its 5 s window ends */
    fortifyStacks = 0;
    fortifyExpireTime = 0;
    isStunned = false;
    stunExpireTime = null;
    isBlinded = false;
    blindExpireTime = null;
    isSilenced = false;
    silenceExpireTime = null;

    isOutOfMana = false;
    /**
     * The cast-end event of the charged ability (Dragonbreath) this unit is charging, or null. Read only through
     * `isCharging()`, which also asks the queue whether the event is still there: a stun, a silence, a death or a
     * wave change removes it without any of those paths knowing about charges.
     * @type {Object|null}
     */
    chargingCast = null;

    // Base levels which don't change after initialization
    staminaLevel = 1;
    intelligenceLevel = 1;
    attackLevel = 1;
    meleeLevel = 1;
    defenseLevel = 1;
    rangedLevel = 1;
    magicLevel = 1;

    experience = 0;
    experienceRate = 0;
    enrageTime = 0;

    abilities = [null, null, null, null];
    food = [null, null, null];
    drinks = [null, null, null];
    houseRooms = [];
    abilityManaCosts = new Map();

    // Calculated combat stats including temporary buffs
    combatDetails = {
        staminaLevel: 1,
        intelligenceLevel: 1,
        attackLevel: 1,
        meleeLevel: 1,
        defenseLevel: 1,
        rangedLevel: 1,
        magicLevel: 1,
        maxHitpoints: 110,
        currentHitpoints: 110,
        maxManapoints: 110,
        currentManapoints: 110,
        stabAccuracyRating: 11,
        slashAccuracyRating: 11,
        smashAccuracyRating: 11,
        rangedAccuracyRating: 11,
        magicAccuracyRating: 11,
        stabMaxDamage: 11,
        slashMaxDamage: 11,
        smashMaxDamage: 11,
        rangedMaxDamage: 11,
        magicMaxDamage: 11,
        stabEvasionRating: 11,
        slashEvasionRating: 11,
        smashEvasionRating: 11,
        rangedEvasionRating: 11,
        magicEvasionRating: 11,
        defensiveMaxDamage: 0,
        totalArmor: 0.2,
        totalWaterResistance: 0.4,
        totalNatureResistance: 0.4,
        totalFireResistance: 0.4,
        abilityHaste: 0,
        tenacity: 0,
        totalThreat: 100,
        combatStats: {
            combatStyleHrid: '/combat_styles/smash',
            damageType: '/damage_types/physical',
            attackInterval: 3000000000,
            autoAttackDamage: 0,
            abilityDamage: 0,
            criticalRate: 0,
            criticalDamage: 0,
            stabAccuracy: 0,
            slashAccuracy: 0,
            smashAccuracy: 0,
            rangedAccuracy: 0,
            magicAccuracy: 0,
            stabDamage: 0,
            slashDamage: 0,
            smashDamage: 0,
            rangedDamage: 0,
            magicDamage: 0,
            defensiveDamage: 0,
            taskDamage: 0,
            physicalAmplify: 0,
            waterAmplify: 0,
            natureAmplify: 0,
            fireAmplify: 0,
            healingAmplify: 0,
            physicalThorns: 0,
            elementalThorns: 0,
            maxHitpoints: 0,
            maxManapoints: 0,
            stabEvasion: 0,
            slashEvasion: 0,
            smashEvasion: 0,
            rangedEvasion: 0,
            magicEvasion: 0,
            armor: 0,
            waterResistance: 0,
            natureResistance: 0,
            fireResistance: 0,
            lifeSteal: 0,
            hpRegenPer10: 0.01,
            mpRegenPer10: 0.01,
            combatDropRate: 0,
            combatDropQuantity: 0,
            combatRareFind: 0,
            combatExperience: 0,
            maxHitpointsRatio: 0,
            maxManapointsRatio: 0,
            foodSlots: 1,
            drinkSlots: 1,
            armorPenetration: 0,
            waterPenetration: 0,
            naturePenetration: 0,
            firePenetration: 0,
            manaLeech: 0,
            castSpeed: 0,
            threat: 100,
            parry: 0,
            mayhem: 0,
            pierce: 0,
            curse: 0,
            ripple: 0,
            bloom: 0,
            blaze: 0,
            weaken: 0,
            fury: 0,
            foodHaste: 0,
            drinkConcentration: 0,
            damageTaken: 0,
            attackSpeed: 0,
            armorDamageRatio: 0,
            hpDrainRatio: 0,
            primaryTraining: '',
            focusTraining: '',
            staminaExperience: 0,
            intelligenceExperience: 0,
            attackExperience: 0,
            defenseExperience: 0,
            meleeExperience: 0,
            rangedExperience: 0,
            magicExperience: 0,
            retaliation: 0,
            finisher: 0,
        },
    };
    combatBuffs = {};
    // All active instances per buff uniqueHrid, at most one per applying unit
    // (see addBuff); combatBuffs holds the strongest. The game applies the
    // strongest applier's instance and falls back to the next strongest when
    // it expires.
    buffSources = new Map();
    permanentBuffs = {};
    zoneBuffs = {};
    extraBuffs = {};
    furyAmount = 0;
    furyExpireTime = 0;
    /** The expiry currently in the queue, so a refreshed timer need not rewrite it */
    furyExpirationEvent = null;

    constructor() {}

    /**
     * Every active buff, totalled by type, in one pass.
     *
     * A stat rebuild asks for about thirty-five different buff types, and each
     * ask used to be an `Object.values` plus a filter over every active buff —
     * thirty-five scans and seventy throwaway arrays to read numbers that were
     * all sitting in the same object. One pass builds the lot.
     *
     * @returns {Map<string, {ratioBoost: number, flatBoost: number, boosts: Array}>}
     * @private
     */
    _buffIndex() {
        const index = new Map();
        for (const key in this.combatBuffs) {
            const buff = this.combatBuffs[key];
            let entry = index.get(buff.typeHrid);
            if (!entry) {
                entry = { ratioBoost: 0, flatBoost: 0, boosts: [] };
                index.set(buff.typeHrid, entry);
            }
            entry.ratioBoost += buff.ratioBoost;
            entry.flatBoost += buff.flatBoost;
            entry.boosts.push(buff);
        }
        return index;
    }

    updateCombatDetails() {
        const buffIndex = this._buffIndex();
        const boostOf = (type) => buffIndex.get(type) || EMPTY_BOOST;
        const boostsOf = (type) => (buffIndex.get(type) || EMPTY_BOOST).boosts;

        if (this.isPlayer) {
            if (this.combatDetails.combatStats.hpRegenPer10 === 0) {
                this.combatDetails.combatStats.hpRegenPer10 = 0.01;
            } else {
                this.combatDetails.combatStats.hpRegenPer10 = 0.01 + this.combatDetails.combatStats.hpRegenPer10;
            }
            if (this.combatDetails.combatStats.mpRegenPer10 === 0) {
                this.combatDetails.combatStats.mpRegenPer10 = 0.01;
            } else {
                this.combatDetails.combatStats.mpRegenPer10 = 0.01 + this.combatDetails.combatStats.mpRegenPer10;
            }
        }

        ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'].forEach((stat) => {
            this.combatDetails[stat + 'Level'] = this[stat + 'Level'];
            const boosts = boostsOf('/buff_types/' + stat + '_level');
            boosts.forEach((buff) => {
                this.combatDetails[stat + 'Level'] += this[stat + 'Level'] * buff.ratioBoost;
                this.combatDetails[stat + 'Level'] += buff.flatBoost;
            });
        });

        // Max HP/MP buffs (e.g. the guild shrine's +2%) arrive as
        // /buff_types/max_hitpoints and max_manapoints. Unlike the ~35 stats
        // above, nothing folded them in, so the formula ran on the equipment
        // ratio alone — the guild shrine's max-HP/MP bonus was silently dropped.
        // Applied in the formula (not written back to combatStats) so a repeated
        // updateCombatDetails call can't re-accumulate them.
        const maxHpBoost = boostOf('/buff_types/max_hitpoints');
        const maxMpBoost = boostOf('/buff_types/max_manapoints');
        this.combatDetails.maxHitpoints = Math.floor(
            (10 * (10 + this.combatDetails.staminaLevel) +
                this.combatDetails.combatStats.maxHitpoints +
                maxHpBoost.flatBoost) *
                (1 + this.combatDetails.combatStats.maxHitpointsRatio + maxHpBoost.ratioBoost)
        );
        this.combatDetails.maxManapoints = Math.floor(
            (10 * (10 + this.combatDetails.intelligenceLevel) +
                this.combatDetails.combatStats.maxManapoints +
                maxMpBoost.flatBoost) *
                (1 + this.combatDetails.combatStats.maxManapointsRatio + maxMpBoost.ratioBoost)
        );

        // Fury is in these two pools, not on top of them. It types itself
        // `/buff_types/accuracy` and `/buff_types/damage` exactly as the game
        // does (see `updateFuryBuffs`), so `_buffIndex` sums it in with Berserk
        // and the guild damage buff and the rating is `base × (1 + d + f)`.
        const accuracyRatioBoost = boostOf('/buff_types/accuracy').ratioBoost;
        const damageRatioBoost = boostOf('/buff_types/damage').ratioBoost;

        ['stab', 'slash', 'smash'].forEach((style) => {
            this.combatDetails[style + 'AccuracyRating'] =
                (10 + this.combatDetails.attackLevel) *
                (1 + this.combatDetails.combatStats[style + 'Accuracy']) *
                (1 + accuracyRatioBoost);
            this.combatDetails[style + 'MaxDamage'] =
                (10 + this.combatDetails.meleeLevel) *
                (1 + this.combatDetails.combatStats[style + 'Damage']) *
                (1 + damageRatioBoost);
            const baseEvasion =
                (10 + this.combatDetails.defenseLevel) * (1 + this.combatDetails.combatStats[style + 'Evasion']);
            this.combatDetails[style + 'EvasionRating'] = baseEvasion;
            const evasionBoosts = boostsOf('/buff_types/evasion');
            for (const boost of evasionBoosts) {
                this.combatDetails[style + 'EvasionRating'] += boost.flatBoost;
                this.combatDetails[style + 'EvasionRating'] += baseEvasion * boost.ratioBoost;
            }
        });

        this.combatDetails.defensiveMaxDamage =
            (10 + this.combatDetails.defenseLevel) *
            (1 + this.combatDetails.combatStats.defensiveDamage) *
            (1 + damageRatioBoost);

        // when equiped bulwark
        if (this.equipment?.['/equipment_types/two_hand']?.hrid.includes('bulwark')) {
            this.combatDetails.smashMaxDamage += this.combatDetails.defensiveMaxDamage;
        }

        this.combatDetails.rangedAccuracyRating =
            (10 + this.combatDetails.attackLevel) *
            (1 + this.combatDetails.combatStats.rangedAccuracy) *
            (1 + accuracyRatioBoost);
        this.combatDetails.rangedMaxDamage =
            (10 + this.combatDetails.rangedLevel) *
            (1 + this.combatDetails.combatStats.rangedDamage) *
            (1 + damageRatioBoost);

        const baseRangedEvasion =
            (10 + this.combatDetails.defenseLevel) * (1 + this.combatDetails.combatStats.rangedEvasion);
        this.combatDetails.rangedEvasionRating = baseRangedEvasion;
        const evasionBoosts = boostsOf('/buff_types/evasion');
        for (const boost of evasionBoosts) {
            this.combatDetails.rangedEvasionRating += boost.flatBoost;
            this.combatDetails.rangedEvasionRating += baseRangedEvasion * boost.ratioBoost;
        }

        this.combatDetails.combatStats.damageTaken =
            this.talismanDamageTaken + boostOf('/buff_types/damage_taken').flatBoost;

        this.combatDetails.magicAccuracyRating =
            (10 + this.combatDetails.attackLevel) *
            (1 + this.combatDetails.combatStats.magicAccuracy) *
            (1 + accuracyRatioBoost);
        this.combatDetails.magicMaxDamage =
            (10 + this.combatDetails.magicLevel) *
            (1 + this.combatDetails.combatStats.magicDamage) *
            (1 + damageRatioBoost);

        const baseMagicEvasion =
            (10 + this.combatDetails.defenseLevel) * (1 + this.combatDetails.combatStats.magicEvasion);
        this.combatDetails.magicEvasionRating = baseMagicEvasion;
        for (const boost of evasionBoosts) {
            this.combatDetails.magicEvasionRating += boost.flatBoost;
            this.combatDetails.magicEvasionRating += baseMagicEvasion * boost.ratioBoost;
        }

        this.combatDetails.combatStats.physicalAmplify += boostOf('/buff_types/physical_amplify').flatBoost;
        this.combatDetails.combatStats.waterAmplify += boostOf('/buff_types/water_amplify').flatBoost;
        this.combatDetails.combatStats.natureAmplify += boostOf('/buff_types/nature_amplify').flatBoost;
        this.combatDetails.combatStats.fireAmplify += boostOf('/buff_types/fire_amplify').flatBoost;
        this.combatDetails.combatStats.healingAmplify += boostOf('/buff_types/healing_amplify').flatBoost;

        this.combatDetails.combatStats.attackInterval /= 1 + this.combatDetails.attackLevel / 2000;

        const baseAttackSpeed = this.combatDetails.combatStats.attackSpeed;
        this.combatDetails.combatStats.attackInterval /= 1 + baseAttackSpeed;
        const attackIntervalBoosts = boostsOf('/buff_types/attack_speed');
        const attackIntervalRatioBoost = attackIntervalBoosts
            .map((boost) => boost.ratioBoost)
            .reduce((prev, cur) => prev + cur, 0);
        this.combatDetails.combatStats.attackInterval /= 1 + attackIntervalRatioBoost;
        // The game never lets an attack interval fall below half a second (2026-12-06 dev rule, all servers)
        this.combatDetails.combatStats.attackInterval = Math.max(
            this.combatDetails.combatStats.attackInterval,
            MIN_ATTACK_INTERVAL
        );

        const baseArmor = 0.2 * this.combatDetails.defenseLevel + this.combatDetails.combatStats.armor;
        this.combatDetails.totalArmor = baseArmor;
        const armorBoosts = boostsOf('/buff_types/armor');
        for (const boost of armorBoosts) {
            this.combatDetails.totalArmor += boost.flatBoost;
            this.combatDetails.totalArmor += baseArmor * boost.ratioBoost;
        }

        const baseWaterResistance =
            0.2 * this.combatDetails.defenseLevel + this.combatDetails.combatStats.waterResistance;
        this.combatDetails.totalWaterResistance = baseWaterResistance;
        const waterResistanceBoosts = boostsOf('/buff_types/water_resistance');
        for (const boost of waterResistanceBoosts) {
            this.combatDetails.totalWaterResistance += boost.flatBoost;
            this.combatDetails.totalWaterResistance += baseWaterResistance * boost.ratioBoost;
        }

        const baseNatureResistance =
            0.2 * this.combatDetails.defenseLevel + this.combatDetails.combatStats.natureResistance;
        this.combatDetails.totalNatureResistance = baseNatureResistance;
        const natureResistanceBoosts = boostsOf('/buff_types/nature_resistance');
        for (const boost of natureResistanceBoosts) {
            this.combatDetails.totalNatureResistance += boost.flatBoost;
            this.combatDetails.totalNatureResistance += baseNatureResistance * boost.ratioBoost;
        }

        const baseFireResistance =
            0.2 * this.combatDetails.defenseLevel + this.combatDetails.combatStats.fireResistance;
        this.combatDetails.totalFireResistance = baseFireResistance;
        const fireResistanceBoosts = boostsOf('/buff_types/fire_resistance');
        for (const boost of fireResistanceBoosts) {
            this.combatDetails.totalFireResistance += boost.flatBoost;
            this.combatDetails.totalFireResistance += baseFireResistance * boost.ratioBoost;
        }

        // Expose (2026-12-04, Provoke): a unit that attacked a Provoke caster has its armor and every elemental
        // resistance cut to (1 - fraction) for 6 s. The engine's own debuff type, written only under
        // dragonPlanetRules() (see CombatSimulator._applyExpose); the caster's own `/buff_types/expose` is the
        // source of it and changes nothing on the caster.
        const exposed = buffIndex.get(EXPOSED_BUFF_TYPE);
        if (exposed && exposed.ratioBoost < 0) {
            const keep = Math.max(0, 1 + exposed.ratioBoost);
            this.combatDetails.totalArmor *= keep;
            this.combatDetails.totalWaterResistance *= keep;
            this.combatDetails.totalNatureResistance *= keep;
            this.combatDetails.totalFireResistance *= keep;
        }

        const hpRegenBoosts = boostOf('/buff_types/hp_regen');
        this.combatDetails.combatStats.hpRegenPer10 +=
            this.combatDetails.combatStats.hpRegenPer10 * hpRegenBoosts.ratioBoost;
        this.combatDetails.combatStats.hpRegenPer10 += hpRegenBoosts.flatBoost;

        const mpRegenBoosts = boostOf('/buff_types/mp_regen');
        this.combatDetails.combatStats.mpRegenPer10 +=
            this.combatDetails.combatStats.mpRegenPer10 * mpRegenBoosts.ratioBoost;
        this.combatDetails.combatStats.mpRegenPer10 += mpRegenBoosts.flatBoost;

        this.combatDetails.combatStats.lifeSteal += boostOf('/buff_types/life_steal').flatBoost;
        this.combatDetails.combatStats.physicalThorns += boostOf('/buff_types/physical_thorns').flatBoost;
        this.combatDetails.combatStats.elementalThorns += boostOf('/buff_types/elemental_thorns').flatBoost;
        this.combatDetails.combatStats.combatExperience += boostOf('/buff_types/wisdom').flatBoost;
        this.combatDetails.combatStats.criticalRate += boostOf('/buff_types/critical_rate').flatBoost;
        this.combatDetails.combatStats.criticalDamage += boostOf('/buff_types/critical_damage').flatBoost;

        this.combatDetails.combatStats.castSpeed += boostOf('/buff_types/cast_speed').flatBoost;
        this.combatDetails.combatStats.castSpeed += this.combatDetails['attackLevel'] / 2000;

        const combatDropRateBoosts = boostOf('/buff_types/combat_drop_rate');
        this.combatDetails.combatStats.combatDropRate +=
            (1 + this.combatDetails.combatStats.combatDropRate) * combatDropRateBoosts.ratioBoost;
        this.combatDetails.combatStats.combatDropRate += combatDropRateBoosts.flatBoost;
        const combatRareFindBoosts = boostOf('/buff_types/rare_find');
        this.combatDetails.combatStats.combatRareFind +=
            (1 + this.combatDetails.combatStats.combatRareFind) * combatRareFindBoosts.ratioBoost;
        this.combatDetails.combatStats.combatRareFind += combatRareFindBoosts.flatBoost;
        const combatDropQuantityBoosts = boostOf('/buff_types/combat_drop_quantity');
        this.combatDetails.combatStats.combatDropQuantity +=
            (1 + this.combatDetails.combatStats.combatDropQuantity) * combatDropQuantityBoosts.ratioBoost;
        this.combatDetails.combatStats.combatDropQuantity += combatDropQuantityBoosts.flatBoost;

        const baseThreat = 100 + this.combatDetails.combatStats.threat;
        this.combatDetails.totalThreat = baseThreat;
        const threatBoosts = boostOf('/buff_types/threat');
        // Scaled off baseThreat, which carries the 100-point baseline every unit
        // has. The ratio branch used to `+=` onto combatStats.threat, which at
        // this point still holds the equipment contribution alone — so a Provoke
        // or Taunt landed a unit on gearThreat + 100*ratio instead of
        // 100 + gearThreat + baseThreat*ratio, and a +30% threat buff took a
        // bare player from 100 down to 30: the taunt made them the LEAST likely
        // target the threat roll would pick. Identical to the old zero-ratio
        // branch when nothing boosts threat, which is the common case.
        this.combatDetails.combatStats.threat = baseThreat * (1 + threatBoosts.ratioBoost) + threatBoosts.flatBoost;

        this.combatDetails.combatStats.retaliation += boostOf('/buff_types/retaliation').flatBoost;
        this.combatDetails.combatStats.tenacity += boostOf('/buff_types/tenacity').flatBoost;
    }

    /**
     * Apply a buff or debuff to this unit.
     *
     * The game keeps one instance per (applying unit, target, buff unique): a unit's new application replaces its
     * own previous one on this target, even when the new one is weaker, while applications from different units
     * live side by side and the strongest applies (developer, 2026-12-05). So the expose a bulwark applies after its
     * Overall Resistance dropped replaces the stronger one it applied a moment before, instead of the stronger one
     * running out its 6 s.
     *
     * Without an `applier` (a caller outside the engine's casts: test fixtures, tools) the old rule holds among the
     * sourceless instances: a same-strength reapply refreshes in place, any other strength is added beside it.
     *
     * @param {Object} buff - The buff definition (copied, never mutated)
     * @param {number} currentTime - Simulation time the buff starts
     * @param {Object} [applier] - The unit that applied it (this unit itself for its own drinks and self-casts)
     */
    addBuff(buff, currentTime, applier) {
        // Copied because buff definitions are shared across aura targets and sim
        // runs, and this one is about to be stamped with a start time.
        //
        // A spread rather than structuredClone: every field of a buff is a
        // primitive, so the two produce the same object, and structuredClone
        // takes fifty times longer for it. Buffs are applied on every tea tick,
        // every aura, every curse — it added up to real time.
        const instance = { ...buff, startTime: currentTime };
        // A symbol key: invisible to JSON and structured clone, so a unit reference never leaks into anything that
        // serializes a buff
        instance[BUFF_APPLIER] = applier ?? null;

        let sources = this.buffSources.get(instance.uniqueHrid);
        if (!sources) {
            sources = [];
            this.buffSources.set(instance.uniqueHrid, sources);
        }

        // Drop expired instances, then replace the applier's own one. Sourceless instances keep the old rule:
        // refresh-in-place when the same strength reapplies (recast/re-tick) so lists stay bounded.
        const active = sources.filter((b) => b.startTime + b.duration > currentTime);
        const own = applier
            ? active.findIndex((b) => b[BUFF_APPLIER] === applier)
            : active.findIndex(
                  (b) => !b[BUFF_APPLIER] && b.ratioBoost === instance.ratioBoost && b.flatBoost === instance.flatBoost
              );
        if (own !== -1) {
            active[own] = instance;
        } else {
            active.push(instance);
        }
        this.buffSources.set(instance.uniqueHrid, active);

        this.combatBuffs[instance.uniqueHrid] = this.strongestBuff(active);

        // Record the peak (largest-magnitude, signed) boost the monster ever saw
        // per buff, so a blind fight can report which effects the sim produced.
        if (CAPTURE_BUFFS && capturedMonsterBuffs && !this.isPlayer) {
            const rec = capturedMonsterBuffs.get(instance.uniqueHrid) || {
                uniqueHrid: instance.uniqueHrid,
                typeHrid: instance.typeHrid,
                ratioBoost: 0,
                flatBoost: 0,
            };
            if (Math.abs(instance.ratioBoost) > Math.abs(rec.ratioBoost)) rec.ratioBoost = instance.ratioBoost;
            if (Math.abs(instance.flatBoost) > Math.abs(rec.flatBoost)) rec.flatBoost = instance.flatBoost;
            capturedMonsterBuffs.set(instance.uniqueHrid, rec);
        }

        this.updateCombatDetails();
    }

    /**
     * Pick the strongest source of a buff (largest magnitude — debuffs like
     * curse carry negative boosts, so compare absolute values). The ordering is
     * `compareBuffStrength`, shared with the "is inactive" trigger.
     * @param {Array<Object>} sources - Active buff instances for one uniqueHrid
     * @returns {Object} The strongest buff instance
     */
    strongestBuff(sources) {
        let strongest = sources[0];
        for (let i = 1; i < sources.length; i++) {
            const b = sources[i];
            const order = compareBuffStrength(b.ratioBoost, b.flatBoost, strongest.ratioBoost, strongest.flatBoost);
            // Equal strength from two appliers: the one running longest. Before buffs were kept per applier, a
            // same-strength application from anyone refreshed the one instance, so this is the instance (and the
            // start time) every reader saw then.
            if (order > 0 || (order === 0 && b.startTime + b.duration > strongest.startTime + strongest.duration)) {
                strongest = b;
            }
        }
        return strongest;
    }

    /**
     * Whether `applier` has an instance of this buff on this unit that has not been pruned yet.
     *
     * An "is inactive" trigger never reads a caster's own buff as weaker than its cast: the caster's skill level can
     * move after it cast (a level buff starting or ending), and a fresh candidate a hair stronger than its own
     * running buff must not recast it every cooldown. Deliberately no time check: an instance whose expiry instant
     * has come stays in combatBuffs until its CheckBuffExpirationEvent prunes it, and triggers checked before that
     * event (same instant) must still see it as the caster's own, exactly as the presence reading does. No
     * allocation: this runs on trigger checks.
     *
     * @param {string} uniqueHrid - The buff's unique hrid
     * @param {Object} applier - The unit that would have applied it
     * @returns {boolean}
     */
    hasLiveBuffFrom(uniqueHrid, applier) {
        const sources = this.buffSources.get(uniqueHrid);
        if (!sources) return false;
        for (let i = 0; i < sources.length; i++) {
            if (sources[i][BUFF_APPLIER] === applier) return true;
        }
        return false;
    }

    /**
     * Update fury accuracy and damage buffs in a single batch, calling updateCombatDetails() once.
     *
     * The entries are shaped exactly as the game's own `combatBuffMap` shapes
     * them: Fury's identity is its **unique** hrid, and its **type** is the
     * ordinary `/buff_types/accuracy` / `/buff_types/damage`. That is what puts
     * Fury in the same pool as Berserk and the guild damage buff — measured
     * against the live client, a rating is `base × (1 + d + f)`, not
     * `base × (1 + d) × (1 + f)`. Types the engine invented for itself used to
     * make this the one buff whose sim-built form differed from the folded live
     * form, and the separate factor was only ever exercised by the sim-built
     * one, which is how it went unnoticed.
     *
     * @param {number} furyAmount - Current fury stack count (0-5)
     * @param {number} furyStat - Fury combat stat value
     * @param {number} currentTime - Simulation time for buff start
     * @param {number} duration - Buff duration (fury expire time)
     */
    updateFuryBuffs(furyAmount, furyStat, currentTime, duration) {
        if (furyAmount > 0) {
            this.combatBuffs['/buff_uniques/fury_accuracy'] = {
                uniqueHrid: '/buff_uniques/fury_accuracy',
                typeHrid: '/buff_types/accuracy',
                ratioBoost: furyAmount * furyStat,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: currentTime,
                duration: duration,
            };
            this.combatBuffs['/buff_uniques/fury_damage'] = {
                uniqueHrid: '/buff_uniques/fury_damage',
                typeHrid: '/buff_types/damage',
                ratioBoost: furyAmount * furyStat,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: currentTime,
                duration: duration,
            };
        } else {
            delete this.combatBuffs['/buff_uniques/fury_accuracy'];
            delete this.combatBuffs['/buff_uniques/fury_damage'];
        }
        this.updateCombatDetails();
    }

    /**
     * Set the Fortify buffs: armor and every elemental resistance times `1 + value * stacks` (a ratio boost, so it
     * scales the unit's own base). One recalculation, like `updateFuryBuffs`; entries written straight to
     * `combatBuffs` expire through `removeExpiredBuffs`' sourceless branch.
     *
     * @param {number} stacks - Stack count (0 clears them)
     * @param {number} value - The unit's scaled Fortify value
     * @param {number} currentTime - Simulation time the window starts
     * @param {number} duration - Window length
     */
    setFortifyBuffs(stacks, value, currentTime, duration) {
        for (const type of FORTIFY_BUFF_TYPES) {
            const uniqueHrid = '/buff_uniques/talisman_fortify_' + type;
            if (stacks > 0) {
                this.combatBuffs[uniqueHrid] = {
                    uniqueHrid,
                    typeHrid: '/buff_types/' + type,
                    ratioBoost: stacks * value,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    startTime: currentTime,
                    duration,
                };
            } else {
                delete this.combatBuffs[uniqueHrid];
            }
        }
        this.updateCombatDetails();
    }

    /**
     * Drop the talisman state that lives only within a life: the Overkill store and the Fortify stacks. Called when
     * a player dies. A unit without these mechanics is left exactly as it was (no recalculation).
     */
    clearTalismanFightState() {
        this.overkillStore = 0;
        this.overkillPool = null;
        if (this.fortifyStacks > 0) {
            this.fortifyStacks = 0;
            this.fortifyExpireTime = 0;
            this.setFortifyBuffs(0, 0, 0, 0);
        }
    }

    addPermanentBuff(buff) {
        if (this.permanentBuffs[buff.typeHrid]) {
            this.permanentBuffs[buff.typeHrid].flatBoost += buff.flatBoost;
            this.permanentBuffs[buff.typeHrid].ratioBoost += buff.ratioBoost;
        } else {
            // Clone: buff objects can be shared across party members (extraBuffs/zoneBuffs), so never mutate them
            this.permanentBuffs[buff.typeHrid] = { ...buff };
        }
    }

    generatePermanentBuffs() {
        for (let i = 0; i < this.houseRooms.length; i++) {
            const houseRoom = this.houseRooms[i];
            houseRoom.buffs.forEach((buff) => {
                this.addPermanentBuff(buff);
            });
        }
        if (this.zoneBuffs) {
            this.zoneBuffs.forEach((buff) => {
                this.addPermanentBuff(buff);
            });
        }
        if (this.extraBuffs) {
            this.extraBuffs.forEach((buff) => {
                this.addPermanentBuff(buff);
            });
        }
    }

    removeExpiredBuffs(currentTime) {
        for (const [uniqueHrid, sources] of this.buffSources) {
            const active = sources.filter((b) => b.startTime + b.duration > currentTime);
            if (active.length === sources.length) {
                continue;
            }
            if (active.length === 0) {
                this.buffSources.delete(uniqueHrid);
                delete this.combatBuffs[uniqueHrid];
            } else {
                // Strongest source expired → fall back to the next strongest
                this.buffSources.set(uniqueHrid, active);
                this.combatBuffs[uniqueHrid] = this.strongestBuff(active);
            }
        }

        // Buffs written directly to combatBuffs (fury) have no source list
        for (const buff of Object.values(this.combatBuffs)) {
            if (!this.buffSources.has(buff.uniqueHrid) && buff.startTime + buff.duration <= currentTime) {
                delete this.combatBuffs[buff.uniqueHrid];
            }
        }

        // The Fury counters live beside the buff objects and must expire with them. Left at the old
        // count, the next hit builds on stacks whose buffs were just pruned (a revive after the timer
        // ran out). A still-queued expiry event is kept: it finds zero stacks and clears itself, and
        // a new streak re-arms it, so no second chain starts.
        if (this.furyAmount > 0 && this.furyExpireTime <= currentTime) {
            this.furyAmount = 0;
            this.furyExpireTime = 0;
        }
        if (this.fortifyStacks > 0 && this.fortifyExpireTime <= currentTime) {
            this.fortifyStacks = 0;
            this.fortifyExpireTime = 0;
        }

        this.updateCombatDetails();
    }

    clearBuffs() {
        // One level deep: the map is fresh so the caller cannot disturb it, and
        // each buff is copied so a stamped start time stays local. Runs at every
        // encounter reset, which across a full run is a great many times.
        const buffs = {};
        for (const key in this.permanentBuffs) buffs[key] = { ...this.permanentBuffs[key] };
        this.combatBuffs = buffs;
        this.buffSources = new Map();
        this.furyAmount = 0;
        this.furyExpireTime = 0;
        this.furyExpirationEvent = null;
        this.fortifyStacks = 0;
        this.fortifyExpireTime = 0;
        this.updateCombatDetails();
    }

    /**
     * Drop the three crowd-control statuses and the expiry times that go with
     * them. Split out from `clearCCs` because a caller that deliberately keeps
     * the unit's buffs must not touch `damageTaken`, which is not a status of
     * its own but derived state recomputed from the curse buff.
     */
    clearCCStatuses() {
        this.isStunned = false;
        this.stunExpireTime = null;
        this.isSilenced = false;
        this.silenceExpireTime = null;
        this.isBlinded = false;
        this.blindExpireTime = null;
    }

    clearCCs() {
        this.clearCCStatuses();
        // Back to what the unit's own talismans give: the curse's share goes with its buff
        this.combatDetails.combatStats.damageTaken = this.talismanDamageTaken;
    }

    getBuffBoosts(type) {
        const boosts = [];
        Object.values(this.combatBuffs)
            .filter((buff) => buff.typeHrid === type)
            .forEach((buff) => {
                boosts.push({ ratioBoost: buff.ratioBoost, flatBoost: buff.flatBoost });
            });

        return boosts;
    }

    getBuffBoost(type) {
        const boosts = this.getBuffBoosts(type);

        const boost = {
            ratioBoost: 0,
            flatBoost: 0,
        };

        for (let i = 0; i < boosts.length; i++) {
            boost.ratioBoost += boosts[i]?.ratioBoost ?? 0;
            boost.flatBoost += boosts[i]?.flatBoost ?? 0;
        }

        return boost;
    }

    /**
     * Whether this unit is charging a charged ability right now (the "Charging Status" trigger, 2026-12-04). True
     * from the charge's start until it lands or is interrupted: the event is in the queue exactly that long (a
     * landed, cleared or removed event has `_heapIndex` -1, see EventQueue).
     * @returns {boolean}
     */
    isCharging() {
        const cast = this.chargingCast;
        return Boolean(cast) && cast._heapIndex >= 0 && this.combatDetails.currentHitpoints > 0;
    }

    reset(currentTime = 0) {
        this.chargingCast = null;
        this.clearCCs();
        // Overkill store and Fortify stacks; a wipe restart keeps other buffs, but never these
        this.clearTalismanFightState();

        if (currentTime === 0 || !this.isPlayer) {
            // First combat start or enemy reset: full reset
            this.clearBuffs();
            this.resetCooldowns(currentTime);
        } else {
            // Dungeon wipe restart (players only): remove expired buffs, keep cooldowns
            this.removeExpiredBuffs(currentTime);
        }

        this.updateCombatDetails();
        this.combatDetails.currentHitpoints = this.combatDetails.maxHitpoints;
        this.combatDetails.currentManapoints = this.combatDetails.maxManapoints;
    }

    resetCooldowns(currentTime = 0) {
        this.food.filter((food) => food !== null).forEach((food) => (food.lastUsed = Number.MIN_SAFE_INTEGER));
        this.drinks.filter((drink) => drink !== null).forEach((drink) => (drink.lastUsed = Number.MIN_SAFE_INTEGER));

        const haste = this.combatDetails.combatStats.abilityHaste;

        this.abilities
            .filter((ability) => ability !== null)
            .forEach((ability) => {
                if (this.isPlayer) {
                    ability.lastUsed = Number.MIN_SAFE_INTEGER;
                } else {
                    let cooldownDuration = ability.cooldownDuration;
                    if (haste > 0) {
                        cooldownDuration = (cooldownDuration * 100) / (100 + haste);
                    }
                    if (dragonPlanetRules()) {
                        // 2026-12-04 patch: a monster's first use of each ability opens at a
                        // random 30-70% of its cooldown after spawning (auras, Insanity,
                        // Invincible, Promote and Revive: 10-40%), in zones, the Labyrinth
                        // and guild trials alike. Available at X * cooldown means
                        // lastUsed = spawn - (1 - X) * cooldown.
                        const [low, high] = isFastOpener(ability.hrid) ? [0.1, 0.4] : [0.3, 0.7];
                        const openAt = low + randomSetup() * (high - low);
                        ability.lastUsed = currentTime - Math.floor(cooldownDuration * (1 - openAt));
                    } else if (this.roomLevel > 0) {
                        // Labyrinth: the real game opens each ability at exactly
                        // half its cooldown — measured deterministically from tick
                        // captures (its specials at ~cd/2 ≈ 10-11s on a 20s
                        // cooldown, Toughness at ~15s on 30s, a guardian aura at
                        // 60s on 120s). A zone monster's random [0.5cd, cd) first
                        // availability delays the cast by another ~quarter cooldown
                        // on average, which robs the monster of resistance-buff
                        // uptime (Toughness, guardian aura), under-mitigates it,
                        // and over-credits the player's damage — an over-estimated
                        // clear rate. One monster per lab fight, so nothing needs
                        // the random de-synchronisation a zone pack does.
                        ability.lastUsed = currentTime - Math.floor(cooldownDuration * 0.5);
                    } else {
                        ability.lastUsed =
                            currentTime -
                            Math.floor(cooldownDuration * 0.5) +
                            Math.floor(randomSetup() * cooldownDuration * 0.5);
                    }
                }
            });
    }

    addHitpoints(hitpoints) {
        let hitpointsAdded = 0;

        if (this.combatDetails.currentHitpoints >= this.combatDetails.maxHitpoints) {
            return hitpointsAdded;
        }

        const newHitpoints = Math.min(this.combatDetails.currentHitpoints + hitpoints, this.combatDetails.maxHitpoints);
        hitpointsAdded = newHitpoints - this.combatDetails.currentHitpoints;
        this.combatDetails.currentHitpoints = newHitpoints;

        return hitpointsAdded;
    }

    addManapoints(manapoints) {
        let manapointsAdded = 0;

        if (this.combatDetails.currentManapoints >= this.combatDetails.maxManapoints) {
            return manapointsAdded;
        }

        const newManapoints = Math.min(
            this.combatDetails.currentManapoints + manapoints,
            this.combatDetails.maxManapoints
        );
        manapointsAdded = newManapoints - this.combatDetails.currentManapoints;
        this.combatDetails.currentManapoints = newManapoints;

        return manapointsAdded;
    }
}

export default CombatUnit;
