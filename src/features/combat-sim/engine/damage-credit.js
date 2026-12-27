/**
 * Effective damage: every hit a player lands is shared between the player and the teammates whose effects made it
 * bigger. The rule: each effect is worth what the hit would lose without it, and when several overlap their shares
 * are scaled down together to what the hit would lose without all of them. The dealer keeps the rest, so the party's
 * effective damage is its damage.
 *
 * Credited, when another player applied it:
 * - on the dealer: Amplify, crit chance and crit damage, and attack speed (autos) or cast speed (abilities with no
 *   cooldown), which fill the time the other abilities leave, so their number grows with the speed;
 * - on the monster: damage taken, lower armor and resistances (Provoke's expose included), and lower evasion.
 *
 * Chances are credited at what they are worth on average: a crit was owed to the aura in the share of the crit chance
 * the aura gave, so no draw is needed. An effect cast by several counts only for what the one in force adds over the
 * next strongest, whoever cast that: the rest would be there without it, and stays with the dealer. Damage over time
 * keeps the shares of the hit that started it. Thorns and retaliation are shared for Amplify and the monster's debuffs
 * only. Everything not listed stays with the dealer.
 *
 * It reads the fight after each hit and never draws a random number, so recording it cannot move a result.
 */
import { dragonPlanetRules } from './patch-rules.js';
import CombatUtilities from './combat-utilities.js';
import { MIN_ATTACK_INTERVAL } from './combat-unit.js';

// Read through functions with the names written out: one property access that meets another name on every hit makes V8
// throw its compiled code away each time, which cost the whole sim several percent
const PHYSICAL = {
    amplifyBuff: 'physical_amplify',
    resistanceBuff: 'armor',
    amplify: (stats) => stats.physicalAmplify,
    resistance: (stats) => stats.armor,
    penetration: (stats) => stats.armorPenetration,
    total: (details) => details.totalArmor,
};
const DAMAGE_TYPES = {
    '/damage_types/physical': PHYSICAL,
    '/damage_types/water': {
        amplifyBuff: 'water_amplify',
        resistanceBuff: 'water_resistance',
        amplify: (stats) => stats.waterAmplify,
        resistance: (stats) => stats.waterResistance,
        penetration: (stats) => stats.waterPenetration,
        total: (details) => details.totalWaterResistance,
    },
    '/damage_types/nature': {
        amplifyBuff: 'nature_amplify',
        resistanceBuff: 'nature_resistance',
        amplify: (stats) => stats.natureAmplify,
        resistance: (stats) => stats.natureResistance,
        penetration: (stats) => stats.naturePenetration,
        total: (details) => details.totalNatureResistance,
    },
    '/damage_types/fire': {
        amplifyBuff: 'fire_amplify',
        resistanceBuff: 'fire_resistance',
        amplify: (stats) => stats.fireAmplify,
        resistance: (stats) => stats.fireResistance,
        penetration: (stats) => stats.firePenetration,
        total: (details) => details.totalFireResistance,
    },
};

const STYLES = {
    '/combat_styles/stab': {
        ranged: false,
        max: (details) => details.stabMaxDamage,
        evasion: (details) => details.stabEvasionRating,
        evasionStat: (stats) => stats.stabEvasion,
    },
    '/combat_styles/slash': {
        ranged: false,
        max: (details) => details.slashMaxDamage,
        evasion: (details) => details.slashEvasionRating,
        evasionStat: (stats) => stats.slashEvasion,
    },
    '/combat_styles/smash': {
        ranged: false,
        max: (details) => details.smashMaxDamage,
        evasion: (details) => details.smashEvasionRating,
        evasionStat: (stats) => stats.smashEvasion,
    },
    '/combat_styles/ranged': {
        ranged: true,
        max: (details) => details.rangedMaxDamage,
        evasion: (details) => details.rangedEvasionRating,
        evasionStat: (stats) => stats.rangedEvasion,
    },
    '/combat_styles/magic': {
        ranged: false,
        max: (details) => details.magicMaxDamage,
        evasion: (details) => details.magicEvasionRating,
        evasionStat: (stats) => stats.magicEvasion,
    },
};

/** A ranged attack's crit chance is its own plus this much of its chance to hit */
const RANGED_CRIT_PER_HIT_CHANCE = 0.3;

/** Amounts are kept in this fraction of a hitpoint, which doubles add up without rounding */
const GRAIN = 1024;

/** What a unit takes of a hit at this much armor or resistance */
function takenRatio(resistance, penetration) {
    if (resistance < 0) return (100 - resistance) / 100;
    return 100 / (100 + (penetration > 0 ? resistance / (1 + penetration) : resistance));
}

/** The mean of a hit's roll when it does not crit, as a share of its maximum */
function averageRoll(dealer, style, effect) {
    const max = style.max(dealer.combatDetails);
    if (effect === null) return (Math.max(1, (dealer.talismanMechanics?.consistency || 0) * max) + max) / (2 * max);
    let flat = effect.damageFlat + (effect.armorDamageRatio || 0) * dealer.combatDetails.totalArmor;
    if (effect.overallResistanceDamageRatio > 0 && dragonPlanetRules()) {
        flat += effect.overallResistanceDamageRatio * CombatUtilities.overallResistance(dealer);
    }
    const top = effect.damageRatio * max + flat;
    return top > 0 ? (1 + flat + top) / (2 * top) : 1;
}

// What follows gives the hit without some of its help, as a share of the hit. Effects of one kind add up before they
// multiply the hit, so each function is asked about one effect or about all of its kind the same way.

function withoutResistance(penetration, target, type, exposed, ratio, flat, expose) {
    const details = target.combatDetails;
    const keep = 1 + exposed;
    if (!(keep > 0)) return 1;
    const total = type.total(details);
    const base = 0.2 * details.defenseLevel + type.resistance(details.combatStats);
    const without = (total / keep - base * ratio - flat) * (keep - expose);
    return takenRatio(without, penetration) / takenRatio(total, penetration);
}

/** A crit without `lost` of the crit chance it was rolled at: that share of the crits would have been plain hits */
function withoutCritChance(dealer, style, effect, chance, lost) {
    const { criticalRate, criticalDamage } = dealer.combatDetails.combatStats;
    const rolled = criticalRate + (style.ranged ? RANGED_CRIT_PER_HIT_CHANCE * chance : 0);
    const possible = Math.min(1, rolled);
    const owed = (possible - Math.min(1, rolled - lost)) / possible;
    return 1 - owed * (1 - averageRoll(dealer, style, effect) / (1 + criticalDamage));
}

function withoutEvasion(dealer, target, style, effect, isCrit, chance, ratio, flat) {
    const details = target.combatDetails;
    const rating = style.evasion(details);
    const base = (10 + details.defenseLevel) * (1 + style.evasionStat(details.combatStats));
    // The chance is a / (a + e), with e the evasion to the power 1.4
    const kept = 1 / (chance + (1 - chance) * Math.pow((rating - base * ratio - flat) / rating, 1.4));
    if (!isCrit || !style.ranged) return kept;
    // A ranged attack that is likelier to land is likelier to crit, too
    return kept * withoutCritChance(dealer, style, effect, chance, RANGED_CRIT_PER_HIT_CHANCE * chance * (1 - kept));
}

function withoutAttackSpeed(dealer, ratio) {
    const total = dealer.attackSpeedBuffs;
    const interval = dealer.unflooredAttackInterval;
    const slower = (interval * (1 + total)) / (1 + total - ratio);
    return Math.max(interval, MIN_ATTACK_INTERVAL) / Math.max(slower, MIN_ATTACK_INTERVAL);
}

// Who helped the hit being shared, and by what share of it. Reused by every hit: read them before the next one
const owners = [];
const shares = [];
let count = 0;

/** Note one effect; returns whether it helped at all */
function note(owner, without) {
    const share = 1 - without;
    if (!(share > 0)) return false;
    owners[count] = owner;
    shares[count++] = share;
    return true;
}

/**
 * Fill `owners` and `shares` for one hit.
 * @param {Object} dealer - Who dealt it
 * @param {Object} target - Who took it
 * @param {Object} type - A DAMAGE_TYPES row
 * @param {string|null} amplifyBuff - The Amplify that raises it, null when none does
 * @param {Object|null} style - A STYLES row; null on a reflected hit, which has no roll of its own to read
 * @param {Object|null} effect - The ability effect, null on an auto attack
 * @param {boolean} isCrit
 * @param {number} chance - The chance it had to land
 * @param {'auto'|'cast'|null} pace - See `DamageCredit.attack`
 */
function findHelp(dealer, target, type, amplifyBuff, style, effect, isCrit, chance, pace) {
    count = 0;
    const onDealer = dealer.buffsFromOtherPlayers();
    const onTarget = target.buffsFromOtherPlayers();
    if (onDealer.length === 0 && onTarget.length === 0) return;

    const stats = dealer.combatDetails.combatStats;
    // The hit without any of it, one kind after another
    let without = 1;

    let amplify = 0;
    for (let i = 0; i < onDealer.length; i++) {
        const entry = onDealer[i];
        const kind = entry.kind;
        if (kind === amplifyBuff) {
            const flat = entry.flatAdded;
            if (note(entry.owner, 1 - flat / (1 + type.amplify(stats)))) amplify += flat;
        } else if (kind === 'critical_rate') {
            if (!isCrit) continue;
            const plainer = withoutCritChance(dealer, style, effect, chance, entry.flatAdded);
            if (note(entry.owner, plainer)) without *= plainer;
        } else if (kind === 'critical_damage') {
            if (!isCrit) continue;
            const lost = entry.flatAdded / (1 + stats.criticalDamage);
            if (note(entry.owner, 1 - lost)) without *= 1 - lost;
        } else if (kind === 'attack_speed') {
            if (pace !== 'auto') continue;
            const slower = withoutAttackSpeed(dealer, entry.ratioAdded);
            if (note(entry.owner, slower)) without *= slower;
        } else if (kind === 'cast_speed') {
            if (pace !== 'cast') continue;
            const slower = 1 - entry.flatAdded / (1 + stats.castSpeed);
            if (note(entry.owner, slower)) without *= slower;
        }
    }
    if (amplify > 0) without *= 1 - amplify / (1 + type.amplify(stats));

    if (onTarget.length > 0) {
        // Shatter pierces further on a crit. A reflected hit does not say whether it was one, so it is read without
        const shatter = isCrit ? dealer.talismanMechanics?.shatter || 0 : 0;
        const penetration = type.penetration(stats) + shatter;
        let exposed = 0;
        for (let i = 0; i < onTarget.length; i++) {
            if (onTarget[i].kind === 'exposed') exposed += onTarget[i].buff.ratioBoost;
        }
        const damageTaken = 1 + target.combatDetails.combatStats.damageTaken;
        let taken = 0;
        let ratio = 0;
        let flat = 0;
        let expose = 0;
        let evasionRatio = 0;
        let evasionFlat = 0;
        for (let i = 0; i < onTarget.length; i++) {
            const entry = onTarget[i];
            if (entry.owner === dealer) continue;
            const kind = entry.kind;
            if (kind === 'damage_taken') {
                const more = entry.flatAdded;
                if (note(entry.owner, 1 - more / damageTaken)) taken += more;
            } else if (kind === type.resistanceBuff) {
                const r = entry.ratioAdded;
                const f = entry.flatAdded;
                if (note(entry.owner, withoutResistance(penetration, target, type, exposed, r, f, 0))) {
                    ratio += r;
                    flat += f;
                }
            } else if (kind === 'exposed') {
                const r = entry.ratioAdded;
                if (note(entry.owner, withoutResistance(penetration, target, type, exposed, 0, 0, r))) expose += r;
            } else if (kind === 'evasion' && style !== null) {
                const r = entry.ratioAdded;
                const f = entry.flatAdded;
                if (note(entry.owner, withoutEvasion(dealer, target, style, effect, isCrit, chance, r, f))) {
                    evasionRatio += r;
                    evasionFlat += f;
                }
            }
        }
        if (count < 2) return;
        if (taken > 0) without *= 1 - taken / damageTaken;
        if (ratio < 0 || flat < 0 || expose < 0) {
            without *= withoutResistance(penetration, target, type, exposed, ratio, flat, expose);
        }
        if (evasionRatio < 0 || evasionFlat < 0) {
            without *= withoutEvasion(dealer, target, style, effect, isCrit, chance, evasionRatio, evasionFlat);
        }
    }
    if (count < 2) return;
    let sum = 0;
    for (let i = 0; i < count; i++) sum += shares[i];
    const all = 1 - without;
    if (sum > all) for (let i = 0; i < count; i++) shares[i] *= all / sum;
}

export class DamageCredit {
    constructor() {
        /** dealer hrid → helper hrid → damage of the dealer's that the helper is credited with */
        this.moved = {};
    }

    /**
     * Share out one attack, straight after it resolved and before it applies anything (a curse, a Maim) or its
     * target falls.
     * @param {Object} source - The attacker
     * @param {Object} target - The unit attacked
     * @param {Object|null} effect - The ability effect, null for an auto attack
     * @param {Object} result - What `processAttack` returned
     * @param {'auto'|'cast'|null} pace - What decides how often this attack happens: attack speed, cast speed, or
     *   neither (a cooldown, a parry)
     */
    attack(source, target, effect, result, pace) {
        count = 0;
        if (
            source.isPlayer
                ? !(result.damageDone > 0)
                : !(result.thornDamageDone > 0 || result.retaliationDamageDone > 0)
        ) {
            return;
        }
        const stats = source.combatDetails.combatStats;
        const styleHrid = effect !== null ? effect.combatStyleHrid : stats.combatStyleHrid;
        const type = DAMAGE_TYPES[effect !== null ? effect.damageType : stats.damageType];
        const style = STYLES[styleHrid];
        if (!type || !style) return;
        if (source.isPlayer) {
            findHelp(source, target, type, type.amplifyBuff, style, effect, result.isCrit, result.hitChance, pace);
            this._record(source, result.damageDone);
            return;
        }
        if (result.thornDamageDone > 0) this._reflect(target, source, type, result.thornDamageDone);
        if (result.retaliationDamageDone > 0) this._reflect(target, source, PHYSICAL, result.retaliationDamageDone);
        count = 0;
    }

    /** Thorns and retaliation: before the 2026-12-04 patch they took no Amplify */
    _reflect(owner, attacker, type, damage) {
        findHelp(owner, attacker, type, dragonPlanetRules() ? type.amplifyBuff : null, null, null, false, 1, null);
        this._record(owner, damage);
    }

    _record(dealer, damage) {
        if (count === 0) return;
        const byOwner = (this.moved[dealer.hrid] ??= {});
        for (let i = 0; i < count; i++) {
            const owner = owners[i].hrid;
            byOwner[owner] = (byOwner[owner] || 0) + Math.floor(damage * shares[i] * GRAIN) / GRAIN;
        }
    }

    /**
     * The shares of the attack just shared out, for the damage over time it goes on to deal.
     * @returns {Array<{owner: Object, share: number}>|null} Null when nobody helped
     */
    lastShares() {
        return count > 0 ? shares.slice(0, count).map((share, i) => ({ owner: owners[i], share })) : null;
    }

    /**
     * Share out a tick of damage over time the way the hit that started it was.
     * @param {Object} dealer - Who dealt that hit
     * @param {Array<{owner: Object, share: number}>} helpers - From `lastShares`
     * @param {number} damage - The tick's
     */
    tick(dealer, helpers, damage) {
        count = 0;
        for (const { owner, share } of helpers) note(owner, 1 - share);
        this._record(dealer, damage);
        count = 0;
    }
}
