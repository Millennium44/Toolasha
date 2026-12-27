// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import { randomSetup } from './rng.js';
import { dragonPlanetRules } from './patch-rules.js';
import { compareBuffStrength } from './buff.js';

/** The shortest attack interval, in nanoseconds (half a second) */
export const MIN_ATTACK_INTERVAL = 0.5e9;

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

/** What a Provoke caster carries: whoever attacks it is exposed. It moves no stat of the holder's own. */
const EXPOSE_BUFF_TYPE = '/buff_types/expose';

/** Every buff type a stat rebuild reads, each with a fixed slot in the total arrays below */
const FOLDED_BUFFS = [
    'stamina_level',
    'intelligence_level',
    'attack_level',
    'melee_level',
    'defense_level',
    'ranged_level',
    'magic_level',
    'max_hitpoints',
    'max_manapoints',
    'accuracy',
    'damage',
    'evasion',
    'damage_taken',
    'physical_amplify',
    'water_amplify',
    'nature_amplify',
    'fire_amplify',
    'healing_amplify',
    'attack_speed',
    'armor',
    'water_resistance',
    'nature_resistance',
    'fire_resistance',
    'hp_regen',
    'mp_regen',
    'life_steal',
    'physical_thorns',
    'elemental_thorns',
    'wisdom',
    'critical_rate',
    'critical_damage',
    'cast_speed',
    'combat_drop_rate',
    'rare_find',
    'combat_drop_quantity',
    'threat',
    'retaliation',
    'tenacity',
    // Read by the guild trial units only; elsewhere haste comes from gear
    'ability_haste',
];
const SLOT = Object.fromEntries(FOLDED_BUFFS.map((name, index) => [name, index]));
const EXPOSED_SLOT = FOLDED_BUFFS.length;
const EXPOSE_SLOT = EXPOSED_SLOT + 1;
const SLOT_OF = new Map([
    ...FOLDED_BUFFS.map((name, index) => [`/buff_types/${name}`, index]),
    [EXPOSED_BUFF_TYPE, EXPOSED_SLOT],
    [EXPOSE_BUFF_TYPE, EXPOSE_SLOT],
]);

// Totals per slot for the unit being rebuilt. Shared by every unit: a rebuild fills and reads them in one go.
const ratioTotal = new Float64Array(EXPOSE_SLOT + 1);
const flatTotal = new Float64Array(EXPOSE_SLOT + 1);
const buffCount = new Uint8Array(EXPOSE_SLOT + 1);

/**
 * Put the stats a rebuild adds buffs onto back to their unbuffed values; the rest never move during a run.
 * `abilityHaste` is here for the guild trial units, which add to it after the shared rebuild.
 * @param {Object} stats - The unit's combatStats
 * @param {Object} base - The unbuffed values
 */
export function resetBuffedStats(stats, base) {
    stats.hpRegenPer10 = base.hpRegenPer10;
    stats.mpRegenPer10 = base.mpRegenPer10;
    stats.physicalAmplify = base.physicalAmplify;
    stats.waterAmplify = base.waterAmplify;
    stats.natureAmplify = base.natureAmplify;
    stats.fireAmplify = base.fireAmplify;
    stats.healingAmplify = base.healingAmplify;
    stats.lifeSteal = base.lifeSteal;
    stats.physicalThorns = base.physicalThorns;
    stats.elementalThorns = base.elementalThorns;
    stats.combatExperience = base.combatExperience;
    stats.criticalRate = base.criticalRate;
    stats.criticalDamage = base.criticalDamage;
    stats.castSpeed = base.castSpeed;
    stats.combatDropRate = base.combatDropRate;
    stats.combatRareFind = base.combatRareFind;
    stats.combatDropQuantity = base.combatDropQuantity;
    stats.threat = base.threat;
    stats.retaliation = base.retaliation;
    stats.tenacity = base.tenacity;
    stats.abilityHaste = base.abilityHaste;
}

/** The unit that applied a buff instance (see `CombatUnit.addBuff`); null when the caller named none */
const BUFF_APPLIER = Symbol('buffApplier');

/** The buff types damage credit reads, by the name it knows them under (see damage-credit.js) */
const creditedBuffs = (...names) => new Map(names.map((name) => [`/buff_types/${name}`, name]));
/** On a player, who deals the damage */
const CREDITED_ON_PLAYERS = creditedBuffs(
    'physical_amplify',
    'water_amplify',
    'nature_amplify',
    'fire_amplify',
    'critical_rate',
    'critical_damage',
    'attack_speed',
    'cast_speed'
);
/** On a monster, who takes it */
const CREDITED_ON_MONSTERS = creditedBuffs(
    'damage_taken',
    'armor',
    'water_resistance',
    'nature_resistance',
    'fire_resistance',
    'evasion'
).set(EXPOSED_BUFF_TYPE, 'exposed');

/** A buff in force on a unit that another player put there */
class PlayerBuff {
    constructor(buff, kind, sources) {
        this.buff = buff;
        this.kind = kind;
        this.owner = buff[BUFF_APPLIER];
        this.sources = sources;
    }

    /** The strongest other application of the same buff, which would be in force without this one */
    _nextBest() {
        const sources = this.sources;
        let next = null;
        for (let i = 0; i < sources.length; i++) {
            const b = sources[i];
            if (b === this.buff) continue;
            if (next === null || compareBuffStrength(b.ratioBoost, b.flatBoost, next.ratioBoost, next.flatBoost) > 0) {
                next = b;
            }
        }
        return next;
    }

    /** The flat boost beyond what would be in force without this application */
    get flatAdded() {
        const flat = this.buff.flatBoost;
        return this.sources.length > 1 ? flat - (this._nextBest()?.flatBoost ?? 0) : flat;
    }

    /** The same for the ratio boost */
    get ratioAdded() {
        const ratio = this.buff.ratioBoost;
        return this.sources.length > 1 ? ratio - (this._nextBest()?.ratioBoost ?? 0) : ratio;
    }
}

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
    /** No instance in `buffSources` ends before this, so an expiration check earlier than it has nothing to drop */
    _nextSourceEnd = Infinity;
    /** The same for the buffs written straight to `combatBuffs`; -Infinity after such a write, until a check reads them */
    _nextDirectEnd = -Infinity;
    permanentBuffs = {};
    zoneBuffs = {};
    extraBuffs = {};
    /**
     * `combatBuffs` as parallel arrays in the same order, so a rebuild need not walk the object. The engine's own
     * writes keep them in step (`_writeBuff`, `_dropBuff`). A new map is noticed by itself; a buff written by hand into
     * the same map is seen only by the next direct `updateCombatDetails` or `refreshCombatDetails`, so call one after.
     */
    _foldedKeys = [];
    _foldedSlots = [];
    _foldedTypes = [];
    _foldedRatios = [];
    _foldedFlats = [];
    _foldedCount = 0;
    /** The `combatBuffs` object the arrays were read from; another one means they have to be read again */
    _foldedMap = null;
    /** Set for the length of a rebuild whose buffs are already in the arrays */
    _foldFromArrays = false;
    /** Whether the stats still match those buffs; false forces a rebuild */
    _statsFresh = false;
    /** See `buffsFromOtherPlayers`; null until asked for, and when it cannot be carried over */
    _playerBuffs = null;
    /** The `combatBuffs` object that list was read from */
    _playerBuffsMap = null;
    /** The attack interval before its floor of half a second, and the attack speed buffs in it */
    unflooredAttackInterval = 0;
    attackSpeedBuffs = 0;
    furyAmount = 0;
    furyExpireTime = 0;
    /** The expiry currently in the queue, so a refreshed timer need not rewrite it */
    furyExpirationEvent = null;

    constructor() {}

    /**
     * Total every active buff by type into the shared scratch arrays.
     *
     * The buffs are read off `combatBuffs` into the unit's own arrays first, unless `_rebuild` vouches for those.
     * The totals are only good until the next unit's rebuild, so read them straight after.
     * @private
     */
    _foldBuffs() {
        if (!this._foldFromArrays) this._readBuffs();
        ratioTotal.fill(0);
        flatTotal.fill(0);
        buffCount.fill(0);
        const slots = this._foldedSlots;
        const ratios = this._foldedRatios;
        const flats = this._foldedFlats;
        const count = this._foldedCount;
        for (let i = 0; i < count; i++) {
            const slot = slots[i];
            if (slot === -1) continue;
            ratioTotal[slot] += ratios[i];
            flatTotal[slot] += flats[i];
            buffCount[slot]++;
        }
        this._statsFresh = true;
    }

    /**
     * Read `combatBuffs` into the parallel arrays, in order.
     * @private
     */
    _readBuffs() {
        let count = 0;
        for (const key in this.combatBuffs) this._noteBuff(count++, key, this.combatBuffs[key]);
        this._foldedCount = count;
        this._foldedMap = this.combatBuffs;
    }

    /** @private */
    _noteBuff(index, key, buff) {
        this._foldedKeys[index] = key;
        this._foldedSlots[index] = SLOT_OF.get(buff.typeHrid) ?? -1;
        this._foldedTypes[index] = buff.typeHrid;
        this._foldedRatios[index] = buff.ratioBoost;
        this._foldedFlats[index] = buff.flatBoost;
    }

    /**
     * Where a buff sits in the arrays, or -1. Searched from the end: what comes and goes is added after the
     * permanent buffs.
     * @param {string} key - Its key in `combatBuffs`
     * @returns {number}
     * @private
     */
    _buffIndex(key) {
        const keys = this._foldedKeys;
        for (let i = this._foldedCount - 1; i >= 0; i--) if (keys[i] === key) return i;
        return -1;
    }

    /**
     * Whether this unit surely holds no expose buff, asked on every attack against it. False when unsure.
     * @returns {boolean}
     */
    lacksExpose() {
        return this._foldedMap === this.combatBuffs && !this._foldedSlots.includes(EXPOSE_SLOT);
    }

    /**
     * Put a buff into `combatBuffs` and the arrays. The stats go stale only when what they read moved. Call
     * `_settleBuffs` once every write of the change is in.
     * @param {string} key - Its key in `combatBuffs`
     * @param {Object} buff - The buff
     * @private
     */
    _writeBuff(key, buff) {
        if (this._playerBuffs) this._notePlayerBuff(key, this.combatBuffs[key], buff);
        this.combatBuffs[key] = buff;
        if (this._foldedMap !== this.combatBuffs) return;
        const index = this._buffIndex(key);
        if (index === -1) {
            this._noteBuff(this._foldedCount++, key, buff);
        } else {
            if (
                this._foldedTypes[index] === buff.typeHrid &&
                this._foldedRatios[index] === buff.ratioBoost &&
                this._foldedFlats[index] === buff.flatBoost
            ) {
                return;
            }
            this._noteBuff(index, key, buff);
        }
        this._statsFresh = false;
    }

    /**
     * Take a buff out of `combatBuffs` and the arrays (see `_writeBuff`).
     * @param {string} key - Its key in `combatBuffs`
     * @private
     */
    _dropBuff(key) {
        if (this._playerBuffs) this._notePlayerBuff(key, this.combatBuffs[key], undefined);
        delete this.combatBuffs[key];
        if (this._foldedMap !== this.combatBuffs) return;
        const index = this._buffIndex(key);
        if (index === -1) return;
        const last = --this._foldedCount;
        for (let i = index; i < last; i++) {
            this._foldedKeys[i] = this._foldedKeys[i + 1];
            this._foldedSlots[i] = this._foldedSlots[i + 1];
            this._foldedTypes[i] = this._foldedTypes[i + 1];
            this._foldedRatios[i] = this._foldedRatios[i + 1];
            this._foldedFlats[i] = this._foldedFlats[i + 1];
        }
        this._statsFresh = false;
    }

    /**
     * Rebuild the stats if the writes since the last rebuild moved them.
     * @private
     */
    _settleBuffs() {
        if (this._foldedMap !== this.combatBuffs) {
            this.refreshCombatDetails();
        } else if (!this._statsFresh) {
            this._foldFromArrays = true;
            try {
                this.updateCombatDetails();
            } finally {
                this._foldFromArrays = false;
            }
        }
    }

    /**
     * A stat with its buffs on top, added one buff at a time: `value + flat + base * ratio` for each. Summing the
     * boosts first would round differently once two buffs of a type are up, and move seeded results.
     * @param {number} base - The unbuffed stat
     * @param {number} slot - The buff type's slot
     * @returns {number}
     * @private
     */
    _boosted(base, slot) {
        if (buffCount[slot] === 0) return base;
        if (buffCount[slot] === 1) return base + flatTotal[slot] + base * ratioTotal[slot];
        let value = base;
        for (let i = 0; i < this._foldedCount; i++) {
            if (this._foldedSlots[i] !== slot) continue;
            value += this._foldedFlats[i];
            value += base * this._foldedRatios[i];
        }
        return value;
    }

    /**
     * A combat level with its buffs on top; the ratio share goes on before the flat one.
     * @param {number} base - The unbuffed level
     * @param {number} slot - The buff type's slot
     * @returns {number}
     * @private
     */
    _boostedLevel(base, slot) {
        if (buffCount[slot] === 0) return base;
        if (buffCount[slot] === 1) return base + base * ratioTotal[slot] + flatTotal[slot];
        let value = base;
        for (let i = 0; i < this._foldedCount; i++) {
            if (this._foldedSlots[i] !== slot) continue;
            value += base * this._foldedRatios[i];
            value += this._foldedFlats[i];
        }
        return value;
    }

    /**
     * The totals of one buff type as the rebuild in progress has them.
     * @param {string} typeHrid - Buff type
     * @returns {{ratioBoost: number, flatBoost: number}}
     * @private
     */
    _foldedBoost(typeHrid) {
        const slot = SLOT_OF.get(typeHrid);
        return { ratioBoost: ratioTotal[slot], flatBoost: flatTotal[slot] };
    }

    /**
     * Rebuild the stats only if a buff changed since they were last built.
     *
     * The stats follow from the unit's own levels and gear, which do not change during a run, and its buffs. A drink
     * that ticks again, an aura recast at the same strength, a full Fury stack renewed or a reset with nothing on it
     * would rebuild to the same numbers. The buffs are compared by value and in order (the order decides rounding).
     * Whatever changes levels or a folded stat directly calls `updateCombatDetails` or clears `_statsFresh`; changed
     * gear needs `updateCombatDetails`, since a rebuild for the fight's own buffs reuses the last gear totals.
     *
     * This walks `combatBuffs` itself, so it also sees a buff written there by hand; the engine's own writes use
     * `_settleBuffs`, which already knows.
     */
    refreshCombatDetails() {
        if (this._statsFresh) {
            let i = 0;
            let same = true;
            for (const key in this.combatBuffs) {
                const buff = this.combatBuffs[key];
                if (
                    i >= this._foldedCount ||
                    buff.typeHrid !== this._foldedTypes[i] ||
                    buff.ratioBoost !== this._foldedRatios[i] ||
                    buff.flatBoost !== this._foldedFlats[i]
                ) {
                    same = false;
                    break;
                }
                this._foldedKeys[i] = key;
                i++;
            }
            if (same && i === this._foldedCount) {
                this._foldedMap = this.combatBuffs;
                return;
            }
        }
        this.updateCombatDetails();
    }

    updateCombatDetails() {
        this._foldBuffs();
        const details = this.combatDetails;
        const stats = details.combatStats;

        if (this.isPlayer) {
            stats.hpRegenPer10 = 0.01 + stats.hpRegenPer10;
            stats.mpRegenPer10 = 0.01 + stats.mpRegenPer10;
        }

        details.staminaLevel = this._boostedLevel(this.staminaLevel, SLOT.stamina_level);
        details.intelligenceLevel = this._boostedLevel(this.intelligenceLevel, SLOT.intelligence_level);
        details.attackLevel = this._boostedLevel(this.attackLevel, SLOT.attack_level);
        details.meleeLevel = this._boostedLevel(this.meleeLevel, SLOT.melee_level);
        details.defenseLevel = this._boostedLevel(this.defenseLevel, SLOT.defense_level);
        details.rangedLevel = this._boostedLevel(this.rangedLevel, SLOT.ranged_level);
        details.magicLevel = this._boostedLevel(this.magicLevel, SLOT.magic_level);

        // Max HP/MP buffs (e.g. the guild shrine's +2%) are applied in the formula, not written back to combatStats,
        // so a repeated updateCombatDetails call can't re-accumulate them. Rounded to the nearest point, as the game
        // does (150 stamina and 322.5 from gear is 1923, measured in a labyrinth fight; the client rounds too).
        details.maxHitpoints = Math.round(
            (10 * (10 + details.staminaLevel) + stats.maxHitpoints + flatTotal[SLOT.max_hitpoints]) *
                (1 + stats.maxHitpointsRatio + ratioTotal[SLOT.max_hitpoints])
        );
        details.maxManapoints = Math.round(
            (10 * (10 + details.intelligenceLevel) + stats.maxManapoints + flatTotal[SLOT.max_manapoints]) *
                (1 + stats.maxManapointsRatio + ratioTotal[SLOT.max_manapoints])
        );

        // Fury is in these two pools, not on top of them. It types itself
        // `/buff_types/accuracy` and `/buff_types/damage` exactly as the game
        // does (see `updateFuryBuffs`), so it is summed in with Berserk
        // and the guild damage buff and the rating is `base × (1 + d + f)`.
        const accuracyFactor = 1 + ratioTotal[SLOT.accuracy];
        const damageFactor = 1 + ratioTotal[SLOT.damage];
        const accuracyBase = 10 + details.attackLevel;
        const meleeBase = 10 + details.meleeLevel;
        const evasionBase = 10 + details.defenseLevel;

        details.stabAccuracyRating = accuracyBase * (1 + stats.stabAccuracy) * accuracyFactor;
        details.slashAccuracyRating = accuracyBase * (1 + stats.slashAccuracy) * accuracyFactor;
        details.smashAccuracyRating = accuracyBase * (1 + stats.smashAccuracy) * accuracyFactor;
        details.rangedAccuracyRating = accuracyBase * (1 + stats.rangedAccuracy) * accuracyFactor;
        details.magicAccuracyRating = accuracyBase * (1 + stats.magicAccuracy) * accuracyFactor;

        details.stabMaxDamage = meleeBase * (1 + stats.stabDamage) * damageFactor;
        details.slashMaxDamage = meleeBase * (1 + stats.slashDamage) * damageFactor;
        details.smashMaxDamage = meleeBase * (1 + stats.smashDamage) * damageFactor;
        details.rangedMaxDamage = (10 + details.rangedLevel) * (1 + stats.rangedDamage) * damageFactor;
        details.magicMaxDamage = (10 + details.magicLevel) * (1 + stats.magicDamage) * damageFactor;

        details.stabEvasionRating = this._boosted(evasionBase * (1 + stats.stabEvasion), SLOT.evasion);
        details.slashEvasionRating = this._boosted(evasionBase * (1 + stats.slashEvasion), SLOT.evasion);
        details.smashEvasionRating = this._boosted(evasionBase * (1 + stats.smashEvasion), SLOT.evasion);
        details.rangedEvasionRating = this._boosted(evasionBase * (1 + stats.rangedEvasion), SLOT.evasion);
        details.magicEvasionRating = this._boosted(evasionBase * (1 + stats.magicEvasion), SLOT.evasion);

        details.defensiveMaxDamage = evasionBase * (1 + stats.defensiveDamage) * damageFactor;

        // when equiped bulwark
        if (this.equipment?.['/equipment_types/two_hand']?.hrid.includes('bulwark')) {
            details.smashMaxDamage += details.defensiveMaxDamage;
        }

        stats.damageTaken = this.talismanDamageTaken + flatTotal[SLOT.damage_taken];

        stats.physicalAmplify += flatTotal[SLOT.physical_amplify];
        stats.waterAmplify += flatTotal[SLOT.water_amplify];
        stats.natureAmplify += flatTotal[SLOT.nature_amplify];
        stats.fireAmplify += flatTotal[SLOT.fire_amplify];
        stats.healingAmplify += flatTotal[SLOT.healing_amplify];

        let attackInterval = stats.attackInterval;
        attackInterval /= 1 + details.attackLevel / 2000;
        attackInterval /= 1 + stats.attackSpeed;
        attackInterval /= 1 + ratioTotal[SLOT.attack_speed];
        // The game never lets an attack interval fall below half a second (2026-12-06 dev rule, all servers)
        stats.attackInterval = Math.max(attackInterval, MIN_ATTACK_INTERVAL);
        this.unflooredAttackInterval = attackInterval;
        this.attackSpeedBuffs = ratioTotal[SLOT.attack_speed];

        const defenseShare = 0.2 * details.defenseLevel;
        details.totalArmor = this._boosted(defenseShare + stats.armor, SLOT.armor);
        details.totalWaterResistance = this._boosted(defenseShare + stats.waterResistance, SLOT.water_resistance);
        details.totalNatureResistance = this._boosted(defenseShare + stats.natureResistance, SLOT.nature_resistance);
        details.totalFireResistance = this._boosted(defenseShare + stats.fireResistance, SLOT.fire_resistance);

        // Expose (2026-12-04, Provoke): a unit that attacked a Provoke caster has its armor and every elemental
        // resistance cut to (1 - fraction) for 6 s. The engine's own debuff type, written only under
        // dragonPlanetRules() (see CombatSimulator._applyExpose); the caster's own `/buff_types/expose` is the
        // source of it and changes nothing on the caster.
        if (ratioTotal[EXPOSED_SLOT] < 0) {
            const keep = Math.max(0, 1 + ratioTotal[EXPOSED_SLOT]);
            details.totalArmor *= keep;
            details.totalWaterResistance *= keep;
            details.totalNatureResistance *= keep;
            details.totalFireResistance *= keep;
        }

        stats.hpRegenPer10 += stats.hpRegenPer10 * ratioTotal[SLOT.hp_regen];
        stats.hpRegenPer10 += flatTotal[SLOT.hp_regen];
        stats.mpRegenPer10 += stats.mpRegenPer10 * ratioTotal[SLOT.mp_regen];
        stats.mpRegenPer10 += flatTotal[SLOT.mp_regen];

        stats.lifeSteal += flatTotal[SLOT.life_steal];
        stats.physicalThorns += flatTotal[SLOT.physical_thorns];
        stats.elementalThorns += flatTotal[SLOT.elemental_thorns];
        stats.combatExperience += flatTotal[SLOT.wisdom];
        stats.criticalRate += flatTotal[SLOT.critical_rate];
        stats.criticalDamage += flatTotal[SLOT.critical_damage];

        stats.castSpeed += flatTotal[SLOT.cast_speed];
        stats.castSpeed += details.attackLevel / 2000;

        stats.combatDropRate += (1 + stats.combatDropRate) * ratioTotal[SLOT.combat_drop_rate];
        stats.combatDropRate += flatTotal[SLOT.combat_drop_rate];
        stats.combatRareFind += (1 + stats.combatRareFind) * ratioTotal[SLOT.rare_find];
        stats.combatRareFind += flatTotal[SLOT.rare_find];
        stats.combatDropQuantity += (1 + stats.combatDropQuantity) * ratioTotal[SLOT.combat_drop_quantity];
        stats.combatDropQuantity += flatTotal[SLOT.combat_drop_quantity];

        const baseThreat = 100 + stats.threat;
        details.totalThreat = baseThreat;
        // Scaled off baseThreat, which carries the 100-point baseline every unit has: a +30% threat buff takes a
        // bare player from 100 to 130, never down to 30.
        stats.threat = baseThreat * (1 + ratioTotal[SLOT.threat]) + flatTotal[SLOT.threat];

        stats.retaliation += flatTotal[SLOT.retaliation];
        stats.tenacity += flatTotal[SLOT.tenacity];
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
        let active = 0;
        let own = -1;
        for (let i = 0; i < sources.length; i++) {
            const b = sources[i];
            if (!(b.startTime + b.duration > currentTime)) continue;
            if (own === -1) {
                const mine = applier
                    ? b[BUFF_APPLIER] === applier
                    : !b[BUFF_APPLIER] && b.ratioBoost === instance.ratioBoost && b.flatBoost === instance.flatBoost;
                if (mine) own = active;
            }
            sources[active++] = b;
        }
        sources.length = active;
        if (own !== -1) {
            sources[own] = instance;
        } else {
            sources.push(instance);
        }
        const end = currentTime + instance.duration;
        // An end that is not a number counts as expired: the lowest bound, which no later buff can raise
        if (!(end >= this._nextSourceEnd)) this._nextSourceEnd = end > -Infinity ? end : -Infinity;

        // The same boost may still lead (an aura recast by one of several casters): then the stats cannot have moved
        this._writeBuff(instance.uniqueHrid, this.strongestBuff(sources));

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

        this._settleBuffs();
    }

    /**
     * Carry one change of `combatBuffs` over to the list of other players' buffs, which costs less than building it
     * anew: a monster in a dungeon has several put on it and dies within seconds.
     * @param {string} key - The buff's `uniqueHrid`
     * @param {Object|undefined} before - The buff in force so far
     * @param {Object|undefined} after - The one replacing it; undefined when it ends
     * @private
     */
    _notePlayerBuff(key, before, after) {
        const list = this._playerBuffs;
        const kind = this._creditedKind(after);
        for (let i = 0; before !== undefined && i < list.length; i++) {
            if (list[i].buff !== before) continue;
            if (kind === undefined) {
                list.splice(i, 1);
            } else {
                list[i].buff = after;
                list[i].owner = after[BUFF_APPLIER];
            }
            return;
        }
        if (kind !== undefined) list.push(new PlayerBuff(after, kind, this.buffSources.get(key)));
    }

    /** The name damage credit knows a buff under, if a player other than this unit applied it and it reads the type */
    _creditedKind(buff) {
        const applier = buff?.[BUFF_APPLIER];
        if (!applier || applier === this || !applier.isPlayer) return undefined;
        return (this.isPlayer ? CREDITED_ON_PLAYERS : CREDITED_ON_MONSTERS).get(buff.typeHrid);
    }

    /**
     * The buffs in force on this unit that a player other than itself applied and that damage credit reads. The
     * list is kept until one changes.
     * @returns {Array<PlayerBuff>}
     */
    buffsFromOtherPlayers() {
        if (this._playerBuffs && this._playerBuffsMap === this.combatBuffs) return this._playerBuffs;
        const list = [];
        // Every buff with an applier has a source list, so the permanent ones need not be looked at
        for (const [key, sources] of this.buffSources) {
            const buff = this.combatBuffs[key];
            const kind = this._creditedKind(buff);
            if (kind !== undefined) list.push(new PlayerBuff(buff, kind, sources));
        }
        this._playerBuffs = list;
        this._playerBuffsMap = this.combatBuffs;
        return list;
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
        this._nextDirectEnd = -Infinity;
        if (furyAmount > 0) {
            this._writeBuff('/buff_uniques/fury_accuracy', {
                uniqueHrid: '/buff_uniques/fury_accuracy',
                typeHrid: '/buff_types/accuracy',
                ratioBoost: furyAmount * furyStat,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: currentTime,
                duration: duration,
            });
            this._writeBuff('/buff_uniques/fury_damage', {
                uniqueHrid: '/buff_uniques/fury_damage',
                typeHrid: '/buff_types/damage',
                ratioBoost: furyAmount * furyStat,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: currentTime,
                duration: duration,
            });
        } else {
            this._dropBuff('/buff_uniques/fury_accuracy');
            this._dropBuff('/buff_uniques/fury_damage');
        }
        this._settleBuffs();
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
        this._nextDirectEnd = -Infinity;
        for (const type of FORTIFY_BUFF_TYPES) {
            const uniqueHrid = '/buff_uniques/talisman_fortify_' + type;
            if (stacks > 0) {
                this._writeBuff(uniqueHrid, {
                    uniqueHrid,
                    typeHrid: '/buff_types/' + type,
                    ratioBoost: stacks * value,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    startTime: currentTime,
                    duration,
                });
            } else {
                this._dropBuff(uniqueHrid);
            }
        }
        this._settleBuffs();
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
        // Every application queues a check of its own, so most find nothing to drop
        if (!(this._nextSourceEnd > currentTime)) {
            let next = Infinity;
            for (const [uniqueHrid, sources] of this.buffSources) {
                // Most lists have nothing to drop, so look before building a new one
                let expired = false;
                for (let i = 0; i < sources.length; i++) {
                    const end = sources[i].startTime + sources[i].duration;
                    if (!(end > currentTime)) expired = true;
                    else if (end < next) next = end;
                }
                if (!expired) continue;
                const active = sources.filter((b) => b.startTime + b.duration > currentTime);
                if (active.length === 0) {
                    this.buffSources.delete(uniqueHrid);
                    this._dropBuff(uniqueHrid);
                } else {
                    // Strongest source expired → fall back to the next strongest
                    this.buffSources.set(uniqueHrid, active);
                    // It holds the list just replaced, even when the same instance still leads
                    this._playerBuffs = null;
                    this._writeBuff(uniqueHrid, this.strongestBuff(active));
                }
            }
            this._nextSourceEnd = next;
        }

        // Buffs written directly to combatBuffs (fury) have no source list
        if (this._nextDirectEnd <= currentTime) {
            let next = Infinity;
            for (const key in this.combatBuffs) {
                const buff = this.combatBuffs[key];
                if (this.buffSources.has(buff.uniqueHrid)) continue;
                const end = buff.startTime + buff.duration;
                if (end <= currentTime) {
                    this._dropBuff(buff.uniqueHrid);
                } else if (end < next) {
                    // A permanent buff has no numeric end, and neither comparison holds for it
                    next = end;
                }
            }
            this._nextDirectEnd = next;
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

        this._settleBuffs();
    }

    clearBuffs() {
        // One level deep: the map is fresh so the caller cannot disturb it, and
        // each buff is copied so a stamped start time stays local. Runs at every
        // encounter reset, which across a full run is a great many times.
        const buffs = {};
        for (const key in this.permanentBuffs) buffs[key] = { ...this.permanentBuffs[key] };
        this.combatBuffs = buffs;
        this.buffSources = new Map();
        this._nextSourceEnd = Infinity;
        this._nextDirectEnd = -Infinity;
        this.furyAmount = 0;
        this.furyExpireTime = 0;
        this.furyExpirationEvent = null;
        this.fortifyStacks = 0;
        this.fortifyExpireTime = 0;
        this.refreshCombatDetails();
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
        const stats = this.combatDetails.combatStats;
        if (stats.damageTaken !== this.talismanDamageTaken) {
            stats.damageTaken = this.talismanDamageTaken;
            this._statsFresh = false;
        }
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

        this.refreshCombatDetails();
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
