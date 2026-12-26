/**
 * @license MIT. The combat engine is ported from the MWI Combat Simulator, (c) 2024 AmVoidGuy.
 * See third-party/mwi-combat-simulator/ in the Toolasha repository.
 */
import { random, syncEncounterRng } from './rng.js';
import { hasConverged, isStoppingRule } from './wilson.js';

/** How far apart the decision checkpoints sit — each is 1.5x the last */
const STOP_CHECK_GROWTH = 1.5;
import CombatUtilities from './combat-utilities.js';
import { TASK_DAMAGE_OFF, TASK_DAMAGE_PER_MONSTER, normalizeTaskDamageMode } from './task-damage-mode.js';
import AutoAttackEvent from './events/auto-attack-event.js';
import DamageOverTimeEvent from './events/damage-over-time-event.js';
import CheckBuffExpirationEvent from './events/check-buff-expiration-event.js';
import CombatStartEvent from './events/combat-start-event.js';
import ConsumableTickEvent from './events/consumable-tick-event.js';
import CooldownReadyEvent from './events/cooldown-ready-event.js';
import EnemyRespawnEvent from './events/enemy-respawn-event.js';
import EventQueue from './events/event-queue.js';
import PlayerRespawnEvent from './events/player-respawn-event.js';
import RegenTickEvent from './events/regen-tick-event.js';
import StunExpirationEvent from './events/stun-expiration-event.js';
import BlindExpirationEvent from './events/blind-expiration-event.js';
import SilenceExpirationEvent from './events/silence-expiration-event.js';
import CurseExpirationEvent from './events/curse-expiration-event.js';
import WeakenExpirationEvent from './events/weaken-expiration-event.js';
import FuryExpirationEvent from './events/fury-expiration-event.js';
import EnrageTickEvent from './events/enrage-tick-event.js';
import SimResult from './sim-result.js';
import HpMpRecorder from './hpmp-recorder.js';
import { getSimWarnings, recordUnknown, resetSimWarnings } from './sim-warnings.js';
import { DamageCredit } from './damage-credit.js';
import { LowHealthClock } from './low-health-clock.js';
import { recorderFor } from './time-chunks.js';
import AbilityCastEndEvent from './events/ability-cast-end-event.js';
import AwaitCooldownEvent from './events/await-cooldown-event.js';
import Monster from './monster.js';
import Ability from './ability.js';
import { skillLevelMultiplier } from './buff.js';
import { EXPOSED_BUFF_TYPE } from './combat-unit.js';
import { dragonPlanetRules } from './patch-rules.js';

/**
 * How long an attacker of a Provoke caster stays exposed (2026-12-04 patch). In the game's tooltip text
 * ("decreases enemy's armor and resistances by X for 6s"), not in the data: the caster's own expose buff lasts
 * as long as Provoke.
 */
const EXPOSE_DURATION = 6e9;

/**
 * A buff that scales with the damage its cast dealt (`isPerDamageDealt`, Shield Bash, 2026-12-04): its boosts are
 * per point of damage. Fitted 8/8 exactly on the test server: +0.2 x damage to armor and each resistance, 10 s,
 * and like any buff on a player it runs on into the next battle. A cast that dealt nothing (a miss) adds none, so
 * an earlier, stronger one keeps running. Flag off, or any other buff, comes back unchanged.
 * @param {Object} buff - The buff definition
 * @param {number} castDamage - What the cast's damage effects dealt
 * @returns {Object|null} The buff to add, or null for none
 */
function perDamageBuff(buff, castDamage) {
    if (!buff.isPerDamageDealt || !dragonPlanetRules()) return buff;
    if (!(castDamage > 0)) return null;
    return { ...buff, flatBoost: buff.flatBoost * castDamage, ratioBoost: buff.ratioBoost * castDamage };
}

// Player-build capture. Off by default and behind a flag so the normal sim path
// pays nothing; the monster-stat-check "player build" diagnostic turns it on to
// read the sim player's resolved stats at the one faithful moment — the first
// combat start, after generatePermanentBuffs() + reset(0) have folded in the
// persistent buffs (teas/community/guild/house) and before any transient combat
// buff accumulates.
let CAPTURE_PLAYER_DETAILS = false;
let CAPTURE_PLAYER_FOLD_BUFFS = null;
let capturedPlayerDetails = null;
/**
 * Start (fresh) or stop capturing the sim player build.
 * @param {boolean} on - Whether to capture
 * @param {Object|null} [foldBuffs] - Per-type TARGET totals, in the engine's
 *   buff shape keyed by a synthetic unique hrid: what the live sheet carries of
 *   each buff type. The snapshot applies only the difference over what the
 *   player already holds (see {@link snapshotPlayerBuild}), so the sim column
 *   carries the same Toughness/Precision/evasion effects your live sheet does
 *   and every stat group compares like for like — without counting a persistent
 *   buff twice.
 */
export function setPlayerDetailsCapture(on, foldBuffs = null) {
    CAPTURE_PLAYER_DETAILS = Boolean(on);
    CAPTURE_PLAYER_FOLD_BUFFS = on && foldBuffs && Object.keys(foldBuffs).length ? foldBuffs : null;
    capturedPlayerDetails = null;
}
/**
 * @returns {{base: Object, buffed: Object|null}|null} The sim player's resolved
 *   combatDetails at fight start, unbuffed and (when fold buffs were supplied)
 *   with them applied.
 */
export function getCapturedPlayerDetails() {
    return capturedPlayerDetails;
}

/**
 * Snapshot a player's resolved build, and — with fold buffs supplied — a second
 * copy with those buffs applied the way the engine applies any buff: written
 * into `combatBuffs`, then `updateCombatDetails()`. That is the whole point of
 * doing it here rather than post-hoc on the main thread; every stat the engine
 * derives (armour, resistances, evasion, accuracy, max hit, max HP) picks the
 * buffs up by the engine's own formula rather than a reimplementation of it.
 *
 * The player is put back as it was afterwards, so the probe fight this runs
 * inside is unchanged. The compared stats are all plain assignments in
 * `updateCombatDetails`, so the extra passes cannot accumulate into them.
 *
 * @param {Object} player - The sim player
 * @returns {{base: Object, buffed: Object|null}}
 */
function snapshotPlayerBuild(player) {
    const base = structuredClone(player.combatDetails);
    if (!CAPTURE_PLAYER_FOLD_BUFFS) return { base, buffed: null };
    const saved = player.combatBuffs;

    // The fold entries are TARGETS: the total ratio/flat boost of each buff type
    // the live sheet carries. The player at this point already holds its
    // permanent buffs (guild, community, house, achievements — `clearBuffs`
    // seeds them), so adding the live totals on top counted every persistent
    // buff twice (max HP +1%, max hit +3% on a live check). Applied as the
    // difference between the target and what the player already has per type,
    // nothing is double-counted and no fight-start map is needed: a persistent
    // buff comes out at zero delta, a transient one at its full strength.
    const held = new Map();
    for (const buff of Object.values(saved || {})) {
        if (!buff?.typeHrid) continue;
        const entry = held.get(buff.typeHrid) || { ratioBoost: 0, flatBoost: 0 };
        entry.ratioBoost += Number(buff.ratioBoost) || 0;
        entry.flatBoost += Number(buff.flatBoost) || 0;
        held.set(buff.typeHrid, entry);
    }
    const applied = {};
    const deltas = {};
    for (const [uniqueHrid, target] of Object.entries(CAPTURE_PLAYER_FOLD_BUFFS)) {
        const have = held.get(target.typeHrid) || { ratioBoost: 0, flatBoost: 0 };
        const ratioBoost = (Number(target.ratioBoost) || 0) - have.ratioBoost;
        const flatBoost = (Number(target.flatBoost) || 0) - have.flatBoost;
        deltas[target.typeHrid] = { ratioBoost, flatBoost, held: have };
        if (Math.abs(ratioBoost) < 1e-9 && Math.abs(flatBoost) < 1e-9) continue;
        applied[uniqueHrid] = { ...target, ratioBoost, flatBoost, ratioBoostLevelBonus: 0, flatBoostLevelBonus: 0 };
    }

    player.combatBuffs = { ...saved, ...applied };
    player.updateCombatDetails();
    const buffed = structuredClone(player.combatDetails);
    player.combatBuffs = saved;
    player.updateCombatDetails();
    return { base, buffed, deltas };
}

const ONE_SECOND = 1e9;
const HOT_TICK_INTERVAL = 5 * ONE_SECOND;
const DOT_TICK_INTERVAL = 3 * ONE_SECOND;
/**
 * Fortify (talisman): up to this many stacks, each one restarting this window for all of them. Four before the
 * 2026-12-06 test patch, three under it (dragonPlanetRules()).
 */
const FORTIFY_MAX_STACKS = 4;
const FORTIFY_MAX_STACKS_NEW = 3;
// Parry rolls per incoming attack (2026-12-06 dev rule: at most five holders roll)
const PARRY_MAX_ROLLS = 5;
// What each parry heals the ally lowest by health fraction (2026-12-22 test patch), a fixed amount like the two above
const PARRY_HEAL_HITPOINTS = 100;

/**
 * @param {Object|null|undefined} unit
 * @returns {boolean}
 */
const isAlive = (unit) => Boolean(unit) && unit.combatDetails.currentHitpoints > 0;

/**
 * @param {Object} unit
 * @returns {number} Current over maximum hitpoints
 */
const healthFraction = (unit) => unit.combatDetails.currentHitpoints / unit.combatDetails.maxHitpoints;
/**
 * Curse and weaken from sources with different per-hit values (2026-12-06 dev rule): the new value is
 * max(existing, min(existing + perHit, perHit * maxStacks)). One source alone climbs perHit, 2 perHit ... 5 perHit.
 *
 * @param {number} existing - The value now on the unit (0 for none)
 * @param {number} perHit - The per-hit value of the source landing the hit
 * @param {number} maxStacks - The stack cap (5)
 * @returns {number} The value after the hit
 */
function stackedDebuffValue(existing, perHit, maxStacks) {
    return Math.max(existing, Math.min(existing + perHit, perHit * maxStacks));
}
/**
 * The value a curse or weaken hit leaves. With no previous event, or every earlier hit from the same per-hit
 * value, it is perHit * count (the old multiplication, so no last-bit drift); otherwise the stacking formula.
 *
 * @param {Object|null} previous - The unit's expiry event before this hit
 * @param {number} perHit - This hit's per-hit value
 * @param {number} count - The stack count the new event holds (1-5)
 * @param {number} maxStacks - The stack cap
 * @param {string} key - The event field holding the accumulated value
 * @returns {{value: number, uniform: boolean}} The value and whether all hits so far shared one per-hit value
 */
function stackedDebuff(previous, perHit, count, maxStacks, key) {
    const uniform = !previous || (previous.stackUniform === true && previous.stackPerHit === perHit);
    const value = uniform ? perHit * count : stackedDebuffValue(previous[key] ?? 0, perHit, maxStacks);
    return { value, uniform };
}
const FORTIFY_DURATION = 5 * ONE_SECOND;
/** Echo (talisman): the repeat hit deals this share of the damage */
const ECHO_DAMAGE_SCALE = 0.5;
const REGEN_TICK_INTERVAL = 10 * ONE_SECOND;

/**
 * Capacity of the ring that holds player heals and casts for a wipe log, apart
 * from the 200-entry ring of enemy hits. Bounded so a long run stays cheap.
 */
const WIPE_SUPPORT_SIZE = 400;
// The clear-to-next-wave gap is not the flat 3.000 s it looks like. Measured,
// it spreads over a 12-bin table from 3,023 ms to 3,090 ms with a mean of
// 3,036.9 ms, because the spawn aligns to the server's 120 s clock cycle.
// Only the mean and the range are published, not the bins, so the mean stands
// in for the distribution. Observation from the metz-combat-simulator accuracy
// page (https://metzlii.github.io/metz-combat-simulator/), which credits a
// player named Weylan for the measurement.
//
// The measurement was taken in a dungeon, but it is applied to the open-zone
// respawn as well (both share this constant, as they share the branch in
// checkEncounterEnd): the stated mechanism is alignment to a server clock that
// runs regardless of where the fight is, so a dungeon-only value would be the
// less likely of the two guesses. Worth ~37 ms a wave either way.
const ENEMY_RESPAWN_INTERVAL = 3.0369 * ONE_SECOND;
// The live server's rule, kept on purpose under the Dragon Planet rules too. The test server (2026-12-04
// Dragon Planet patch) respawns a dead player in 15 s inside the same battle, the monsters keeping their HP
// (`respawnTime` on the wire, 3 live deaths, all 15 s). The live server is believed unchanged, and the
// test-server sim is also used to model live characters, so this stays 150 s whatever dragonPlanetRules()
// says. A test-server run therefore under-counts battles, XP and drops by about 4-6% when the player dies.
// The default only: a caller comparing the sim against test-server fights (Sim Accuracy) sets the run's
// `playerRespawnInterval` to the 15 s it measured there.
const PLAYER_RESPAWN_INTERVAL = 150 * ONE_SECOND;
// Left flat, unlike ENEMY_RESPAWN_INTERVAL above: the dungeon-wipe restart is
// measured as an even 3.0 s on the same page.
const RESTART_INTERVAL = 3 * ONE_SECOND;
const ENRAGE_TICK_INTERVAL = 60 * ONE_SECOND;

/**
 * A hit log built from HP read after later changes in the same swing, moved back to the HP the hit
 * really left: `delta` is added to the target's before/after HP and to its entry in the party snapshot.
 * @param {Object} log - From buildCombatLog
 * @param {string} hrid - The hit unit
 * @param {number} delta - HP to add (negative to undo a later heal, positive to undo a later hit)
 * @returns {Object} The same log
 */
function shiftLoggedHp(log, hrid, delta) {
    if (!delta || !log || log.error) return log;
    log.afterHp = Math.max(0, log.afterHp + delta);
    log.beforeHp = Math.max(0, log.beforeHp + delta);
    const entry = log.playersHp?.find((p) => p.hrid === hrid);
    if (entry) entry.current = Math.max(0, entry.current + delta);
    return log;
}

/** Whether anyone in the list still stands */
function anyAlive(units) {
    for (const unit of units) if (unit.combatDetails.currentHitpoints > 0) return true;
    return false;
}

/**
 * Whom a monster goes for: one random draw over the candidates' threat. Each one's share starts at the running total
 * minus its own threat, which is not always the previous total to the last bit, so it is worked out that way.
 * @param {Array<Object>} units - The living candidates
 * @returns {Object} The unit picked
 */
function pickByThreat(units) {
    let total = 0;
    for (const unit of units) total += unit.combatDetails.combatStats.threat;
    const roll = random() * total;
    let running = 0;
    for (const unit of units) {
        const threat = unit.combatDetails.combatStats.threat;
        running += threat;
        if (roll >= running - threat && roll < running) return unit;
    }
    throw new Error('No target within the threat roll');
}

class CombatSimulator {
    /**
     * @param {Array} players
     * @param {Object} zone
     * @param {Function} [onProgress] - Optional progress callback receiving { zone, difficultyTier, progress }
     * @param {Labyrinth} [labyrinth] - Optional labyrinth encounter manager (replaces zone encounter logic)
     * @param {string|boolean} [taskDamageMode] - How this run models `taskDamage`:
     *   `off` (the default — no task damage anywhere), `perMonster` (decided per
     *   encounter from each player's own `taskMonsterHrids`) or `everyFight`
     *   (every fight counts as the attacker's task fight, for a run whose spawn
     *   table has already been narrowed to one task monster, or a head-to-head
     *   comparison of task gear). See engine/task-damage-mode.js. A legacy
     *   `isTaskFight` boolean is still accepted and `true` means `everyFight`.
     */
    constructor(players, zone, onProgress, labyrinth, taskDamageMode = TASK_DAMAGE_OFF) {
        this.players = players;
        this.zone = zone;
        this.labyrinth = labyrinth || null;
        this.taskDamageMode = normalizeTaskDamageMode(taskDamageMode);
        /**
         * How long a dead player waits to respawn in an open zone, in ns. The live server's 150 s unless the
         * caller sets otherwise (see PLAYER_RESPAWN_INTERVAL).
         * @type {number}
         */
        this.playerRespawnInterval = PLAYER_RESPAWN_INTERVAL;
        /**
         * Whether a respawning player keeps the buffs it died with, each running out on its own timer. The game
         * developer's rule for the test server's 15 s respawn (2026-12-06 list, point 19); a live probe on
         * 2026-12-07 confirmed full HP/MP and carried-over cooldowns there but could not see buffs. Off by
         * default: the live server's 150 s wait outlasts every buff but a coffee, and its rule is unknown.
         * @type {boolean}
         */
        this.keepBuffsOnRespawn = false;
        this.onProgress = onProgress;
        this.eventQueue = new EventQueue();
        this.simResult = new SimResult(zone, players.length);
        // The result times a wave's first hit against the clock; only the
        // simulator holds it
        this.simResult.clock = () => this.simulationTime;
        /**
         * Per task monster, kills that paid the task bonus and kills that came
         * after the task was already finished. The second number is what makes
         * a long run legible: fight a task monster for a day and most of the
         * day is past the point the task would have ended.
         * @type {Object<string, {onTask: number, offTask: number}>}
         */
        this.taskDamageKills = {};
        /** Whether the run records low-health time and effective damage: nobody reads a labyrinth room's */
        this.keepsPartyFigures = !this.labyrinth;
        /** Whether to work out who caused each hit's damage too. It costs a few percent, so only a run that shows it asks */
        this.creditsDamage = false;
        /** Shares each hit between its dealer and the teammates who helped it; null when nobody asks */
        this.damageCredit = null;
        this.allPlayersDead = false;
        this.encounterIndex = 0;
        this.stopRule = null;
        this.converged = false;

        this.wipeLogs = {
            buffer: new Array(200),
            index: 0,
            count: 0,
            maxSize: 200,
        };
        // Player-side events (heals and ability casts) in a ring of their own,
        // so they can never push the enemy hits that explain a death out of
        // the 200-entry window. Merged back into one timeline by `seq`.
        this.wipeSupport = {
            buffer: new Array(WIPE_SUPPORT_SIZE),
            index: 0,
            count: 0,
            maxSize: WIPE_SUPPORT_SIZE,
        };
        this.wipeSeq = 0;
    }

    /**
     * Record a unit's death, and credit it against any player's combat task.
     *
     * Every death in the run goes through here rather than straight to the
     * SimResult, which is what makes the task counting complete: a monster
     * killed by thorns or retaliation is as dead as one killed by a swing, and
     * both paths land here.
     *
     * A death is one death. In a party the monster dies once, not once per
     * player, so this is called once and each player's own board is credited
     * once from it — the game gives every member of the party credit for the
     * kill, and their tasks retire independently because their counters are
     * their own.
     *
     * @param {Object} unit - The unit that just died
     */
    recordDeath(unit) {
        this.simResult.addDeath(unit);
        // Loot is priced at the stats held now, not at the end of the run
        if (!unit?.isPlayer) this.simResult.addLootStates(unit, this.players, this.simulationTime);
        this._creditTaskKill(unit, 1);
    }

    /**
     * Finish a unit's death exactly once per life: the count, the loot bucket,
     * the task kill and the alive-time window all close together.
     *
     * Several branches of one action can each see the same corpse (a monster
     * killed by the player's parry mid-ability is seen by the parry branch and
     * again by the end-of-cast check). Keyed by the unit object, not its hrid:
     * a pack of one monster type is several lives. A life begins again at a
     * revive, a player respawn, a wave spawn and a run reset (`_beginLife`).
     *
     * @private
     * @param {Object} unit - The unit that just died
     * @returns {boolean} False when this life's death was already finished
     */
    _finalizeDeath(unit) {
        const finished = (this._finalizedDeaths ??= new WeakSet());
        if (finished.has(unit)) return false;
        finished.add(unit);
        this.recordDeath(unit);
        // Whoever dies carries no stored Overkill (or Fortify) into the next life
        unit.clearTalismanFightState?.();
        if (!unit.isPlayer) {
            this.simResult.updateTimeSpentAlive(unit.hrid, false, this.simulationTime);
        }
        return true;
    }

    /**
     * Open a fresh life for a unit, so its next death counts.
     *
     * @private
     * @param {Object} unit - The unit that is alive again
     */
    _beginLife(unit) {
        this._finalizedDeaths?.delete(unit);
    }

    /**
     * Take a death back when a revive undoes it, tasks included.
     *
     * @param {Object} unit - The revived unit
     * @param {number} time - Current simulation time in nanoseconds
     */
    undoRecordedDeath(unit, time) {
        this.simResult.undoDeath(unit, time);
        this._beginLife(unit);
        if (!unit?.isPlayer) this._creditTaskKill(unit, -1);
    }

    /**
     * Count one kill (or un-count one revive) against every player's tasks.
     *
     * Only in per-monster mode. With task damage off nothing is paying a bonus
     * to stop, and with it forced on every fight the user has asked for the
     * bonus everywhere — silently retiring it partway through a run they
     * deliberately configured would answer a question they did not ask.
     *
     * @private
     * @param {Object} unit - The monster that died
     * @param {number} delta - +1 for a death, -1 for a revive
     */
    _creditTaskKill(unit, delta) {
        if (this.taskDamageMode !== TASK_DAMAGE_PER_MONSTER) return;
        if (!unit || unit.isPlayer || !unit.hrid) return;

        for (const player of this.players) {
            const tasks = player.taskMonsterHrids;
            if (!tasks || !tasks.has(unit.hrid)) continue;

            if (!player.taskMonsterKills) player.taskMonsterKills = new Map();
            const done = player.taskMonsterKills.get(unit.hrid) || 0;
            // Kills are counted up rather than a remainder counted down, so a
            // revive can take one back without having to guess whether the kill
            // it is undoing was the one that finished the task.
            const index = delta > 0 ? done : done + delta;
            player.taskMonsterKills.set(unit.hrid, Math.max(done + delta, 0));

            // No count given is an unbounded task: it pays for the whole run.
            const needed = player.taskMonsterRemaining?.has(unit.hrid)
                ? player.taskMonsterRemaining.get(unit.hrid)
                : null;
            const counted = needed === null || index < needed;

            const tally = (this.taskDamageKills[unit.hrid] ??= { onTask: 0, offTask: 0 });
            if (counted) tally.onTask += delta;
            else tally.offTask += delta;
        }
    }

    addToWipeLogs(logEntry) {
        const { buffer, maxSize } = this.wipeLogs;

        logEntry.seq = this.wipeSeq++;
        buffer[this.wipeLogs.index] = logEntry;
        this.wipeLogs.index = (this.wipeLogs.index + 1) % maxSize;
        this.wipeLogs.count = Math.min(this.wipeLogs.count + 1, maxSize);
    }

    addToWipeSupport(logEntry) {
        const ring = this.wipeSupport;

        logEntry.seq = this.wipeSeq++;
        ring.buffer[ring.index] = logEntry;
        ring.index = (ring.index + 1) % ring.maxSize;
        ring.count = Math.min(ring.count + 1, ring.maxSize);
    }

    /**
     * Wipe-log entry for HP a player gained. Dungeons only, and only HP that
     * actually landed on a living player: a full-health target, a dead one or
     * a monster leaves nothing to explain. `amount` is what `addHitpoints`
     * returned, so the "before" HP is read back off the target rather than
     * captured ahead of the heal.
     *
     * @param {Object} source - Unit doing the healing (must be a player)
     * @param {string} ability - Ability, consumable hrid, or 'lifesteal'
     * @param {Object} target - Unit that was healed (must be a player)
     * @param {number} amount - HP actually gained
     */
    recordHealLog(source, ability, target, amount) {
        if (!this.zone?.isDungeon || !source?.isPlayer || !target?.isPlayer || !(amount > 0)) return;
        const afterHp = target.combatDetails.currentHitpoints;
        const beforeHp = afterHp - amount;
        if (beforeHp <= 0) return;
        const maxHp = target.combatDetails.maxHitpoints;
        this.addToWipeSupport({
            kind: 'heal',
            time: this.simulationTime,
            wave: this.zone.encountersKilled - 1,
            source: source.hrid || 'UNKNOWN_SOURCE',
            ability,
            target: target.hrid || 'UNKNOWN_TARGET',
            amount,
            beforeHp,
            afterHp,
            targetHpPct: maxHp > 0 ? (beforeHp / maxHp) * 100 : 0,
            playersHp: this.players.map((p) => ({
                hrid: p.hrid || 'UNKNOWN_PLAYER',
                current: p.combatDetails?.currentHitpoints ?? 0,
                max: p.combatDetails?.maxHitpoints ?? 0,
            })),
        });
    }

    logAndResetWipeLogs() {
        const logs = this.getOrderedWipeLogs();

        logs.forEach((log) => {
            if (log.error) {
                console.log(log.error);
            }
        });

        this.resetWipeLogs();
    }

    resetWipeLogs() {
        this.wipeLogs.index = 0;
        this.wipeLogs.count = 0;
        this.wipeSupport.index = 0;
        this.wipeSupport.count = 0;
    }

    buildCombatLog(source, ability, target, damageDone) {
        try {
            const sourceHrid = source?.hrid || 'UNKNOWN_SOURCE';
            const targetHrid = target?.hrid || 'UNKNOWN_TARGET';

            const afterHp = target?.combatDetails?.currentHitpoints || 0;
            const beforeHp = Math.max(0, afterHp + damageDone);

            const playersHp = this.players.map((p) => ({
                hrid: p.hrid || 'UNKNOWN_PLAYER',
                current: p.combatDetails?.currentHitpoints ?? 0,
                max: p.combatDetails?.maxHitpoints ?? 0,
            }));

            return {
                kind: 'hit',
                time: this.simulationTime,
                wave: this.zone.encountersKilled - 1,
                source: sourceHrid,
                ability: ability,
                target: targetHrid,
                damage: damageDone,
                beforeHp: beforeHp,
                afterHp: afterHp,
                playersHp: playersHp,
                isCrit: false,
            };
        } catch (e) {
            return {
                error: `[Log generation error] ${e.message}`,
            };
        }
    }

    generateCombatLog(source, ability, target, attackResult) {
        try {
            const sourceHrid = source?.hrid || 'UNKNOWN_SOURCE';
            const targetHrid = target?.hrid || 'UNKNOWN_TARGET';
            const damage = attackResult?.damageDone || 0;

            const afterHp = target?.combatDetails?.currentHitpoints || 0;
            const beforeHp = Math.max(0, afterHp + damage);

            const playersHp = this.players.map((p) => ({
                hrid: p.hrid || 'UNKNOWN_PLAYER',
                current: p.combatDetails?.currentHitpoints ?? 0,
                max: p.combatDetails?.maxHitpoints ?? 0,
            }));

            return {
                kind: 'hit',
                time: this.simulationTime,
                wave: this.zone.encountersKilled - 1,
                source: sourceHrid,
                ability: ability,
                target: targetHrid,
                damage: damage,
                beforeHp: beforeHp,
                afterHp: afterHp,
                playersHp: playersHp,
                isCrit: attackResult?.isCrit || false,
            };
        } catch (e) {
            return {
                error: `[Log generation error] ${e.message}`,
            };
        }
    }

    getOrderedWipeLogs() {
        const read = ({ buffer, maxSize, count, index }) => {
            const out = [];
            for (let i = 0; i < count; i++) out.push(buffer[(index - count + maxSize + i) % maxSize]);
            return out;
        };
        const hits = read(this.wipeLogs);
        const support = read(this.wipeSupport);
        if (support.length === 0) return hits;

        // Both rings are already in order; merge by the sequence number every
        // entry got when it was recorded, which keeps same-tick order (a heal
        // that follows a lethal hit stays after it).
        const logs = [];
        let h = 0;
        let s = 0;
        while (h < hits.length || s < support.length) {
            if (s >= support.length || (h < hits.length && hits[h].seq < support[s].seq)) logs.push(hits[h++]);
            else logs.push(support[s++]);
        }
        return logs;
    }

    saveWipeLogsToSimResult(wave) {
        const logs = this.getOrderedWipeLogs();
        // The party's last 30 s of HP and MP, if this run records them (a
        // dungeon, and only for the first few wipes)
        const hpMp = this.hpMpRecorder?.takePreWipe(this.simulationTime) || null;
        this.simResult.addWipeEvent(logs, this.simulationTime, wave, hpMp);
    }

    /**
     * Run the combat simulation synchronously.
     *
     * A labyrinth run can also stop once its win rate is pinned down closely
     * enough (see stopRule), which is usually long before the time limit and
     * occasionally much later. Time remains the outer bound either way.
     *
     * @param {number} simulationTimeLimit - Simulation time limit in nanoseconds
     * @param {Object} [stopRule] - Labyrinth stopping rule: a hard trial count
     *   (maxTrials), a decision against a bar (decideAgainst), or an interval
     *   width (targetHalfWidth). Ignored outside labyrinth runs.
     * @returns {SimResult}
     */
    simulate(simulationTimeLimit, stopRule = null) {
        resetSimWarnings();
        this.reset();
        this.stopRule = this.labyrinth && isStoppingRule(stopRule) ? stopRule : null;
        this.converged = false;
        // A decision is tested on a growing schedule rather than after every
        // fight. Re-testing a boundary on every new observation crosses it far
        // more often than its nominal confidence implies — the same rate one
        // point under a 70% bar was called "above" 39% of the time when checked
        // each fight, and 19% on this schedule at the same confidence.
        this.nextStopCheck = Number(this.stopRule?.minTrials) || 1;

        let ticks = 0;
        const recorder = this.hpMpRecorder;

        const combatStartEvent = new CombatStartEvent(0);
        this.eventQueue.addEvent(combatStartEvent);

        // Equal sim-time chunks of the run, for the paired error of an upgrade delta (see time-chunks.js). A
        // labyrinth run stops on precision rather than time, so its chunks would not line up with another run's
        const chunks = this.labyrinth ? null : recorderFor(this, simulationTimeLimit);
        let chunkAt = chunks ? chunks.nextBoundary() : Infinity;
        const lowHealth = this.keepsPartyFigures ? new LowHealthClock(this.players) : null;
        // One player alone has nobody to share with
        const credits = this.creditsDamage && this.keepsPartyFigures && this.players.length > 1;
        this.damageCredit = credits ? new DamageCredit() : null;

        while (this.simulationTime < simulationTimeLimit && !this.converged) {
            const nextEvent = this.eventQueue.getNextEvent();
            // The cap bounds simulated time, not just the start of an event.
            // Count the quiet interval, but never award a hit/kill beyond it.
            // Events exactly on the boundary retain their existing behavior.
            const eventAt = Math.min(nextEvent.time, simulationTimeLimit);
            if (lowHealth !== null && eventAt > this.simulationTime) {
                lowHealth.add(eventAt - this.simulationTime, this.enemies !== null);
            }
            if (nextEvent.time > simulationTimeLimit) {
                this.simulationTime = simulationTimeLimit;
                break;
            }
            if (nextEvent.time >= chunkAt) {
                chunks.advanceTo(nextEvent.time);
                chunkAt = chunks.nextBoundary();
            }
            this.processEvent(nextEvent);
            if (recorder !== null && this.simulationTime >= recorder.nextSampleTime) {
                recorder.sample(this.simulationTime);
            }

            ticks++;
            if (ticks === 50000) {
                ticks = 0;
                if (this.onProgress) {
                    this.onProgress({
                        zone: this.zone.hrid,
                        difficultyTier: this.zone.difficultyTier,
                        progress: Math.min(this.simulationTime / simulationTimeLimit, 1),
                    });
                }
            }
        }

        if (chunks) this.simResult.timeChunks = chunks.finish(this.simulationTime);
        if (lowHealth !== null) this.simResult.lowHealthTime = lowHealth.toResult();
        if (this.damageCredit) this.simResult.damageHelped = this.damageCredit.moved;

        this.simResult.isDungeon = this.zone.isDungeon;
        if (this.simResult.isDungeon) {
            this.simResult.dungeonsCompleted = this.zone.dungeonsCompleted;
            this.simResult.dungeonsFailed = this.zone.dungeonsFailed;
            if (this.simResult.dungeonsCompleted < 1) {
                this.simResult.maxWaveReached = 0;
                for (let i = 1; i <= this.zone.dungeonSpawnInfo.maxWaves; i++) {
                    const waveName = '#' + i.toString();
                    const idx = this.simResult.timeSpentAlive.findIndex((e) => e.name === waveName);
                    if (idx === -1 || this.simResult.timeSpentAlive[idx].count === 0) {
                        break;
                    }
                    this.simResult.maxWaveReached = i;
                }
            } else {
                this.simResult.maxWaveReached = this.zone.dungeonSpawnInfo.maxWaves;
            }
        }

        // Labyrinth result tracking
        if (this.labyrinth) {
            this.simResult.isLabyrinth = true;
            // Only attempts that actually finished — win, death or timeout —
            // are counted; the fight still in progress when the run stopped is
            // reported separately rather than scored or subtracted. (The old
            // blanket `attemptCount - 1` subtracted a *resolved* win whenever
            // the time cap landed on the killing blow itself, and a 100%-win
            // run then read 251/250 = "100.4% clear".)
            this.simResult.labyAttemptCount = this.labyrinth.resolvedCount;
            this.simResult.labyUnfinishedAttempts = this.labyrinth.attemptCount - this.labyrinth.resolvedCount;
            if (this.simResult.encounters > this.labyrinth.resolvedCount) {
                // Impossible by construction; if it ever prints, the counters have drifted
                console.warn(
                    `[CombatSimulator] Labyrinth wins (${this.simResult.encounters}) exceed resolved attempts (${this.labyrinth.resolvedCount})`
                );
            }
            this.simResult.labyStoppedOnPrecision = this.converged;
            this.simResult.labyrinthMonsterHrid = this.labyrinth.monsterHrid;
            this.simResult.roomLevel = this.labyrinth.roomLevel;
        }

        this.simResult.simulatedTime = this.simulationTime;
        if (recorder !== null) this.simResult.hpMpSeries = recorder.toSeries(this.simulationTime);
        this.simResult.taskDamageMode = this.taskDamageMode;
        this.simResult.taskDamageKills = this.taskDamageKills;
        this._collectWarnings();

        for (let i = 0; i < this.players.length; i++) {
            this.simResult.setDropRateMultipliers(this.players[i]);
            this.simResult.setPlayerPools(this.players[i]);
            this.simResult.setManaUsed(this.players[i]);
            this.simResult.setTriggerChecks(this.players[i]);
            this.simResult.setAbilityCastSlots(this.players[i]);
        }

        if (this.zone.isDungeon) {
            Object.entries(this.zone.dungeonSpawnInfo.fixedSpawnsMap).forEach(([wave, monsters]) => {
                let waveName = '#' + wave.toString();
                monsters.forEach((monster) => {
                    waveName += ',' + monster.combatMonsterHrid;
                });
                this.simResult.bossSpawns.push(waveName);
            });
        }
        // A dungeon may carry no fightInfo at all (Zone reads it with ?. too); a null here threw away the whole run
        if (this.zone.monsterSpawnInfo?.bossSpawns) {
            for (const boss of this.zone.monsterSpawnInfo.bossSpawns) {
                this.simResult.bossSpawns.push(boss.combatMonsterHrid);
            }
        }

        return this.simResult;
    }

    /**
     * Hand the run's skipped-mechanic warnings to the result, so a caller who
     * only ever sees the SimResult still learns the numbers are incomplete.
     */
    _collectWarnings() {
        this.simResult.warnings = getSimWarnings();
    }

    reset() {
        this._finalizedDeaths = new WeakSet();
        this.tempDungeonCount = 0;
        this._pendingDungeonQty = null;
        // Clear-time pairing state (see SimResult.dungeonCleanClearTimeTotal):
        // the timestamp of the last dungeon completion, and whether the run
        // since it was interrupted by a wipe (which drops the pair).
        this.lastDungeonCompletionTime = null;
        this.dungeonPairBroken = true;
        this.simulationTime = 0;
        this.encounterIndex = 0;
        this.eventQueue.clear();
        this.simResult = new SimResult(this.zone, this.players.length);
        this.simResult.clock = () => this.simulationTime;
        // HP/MP samples for the results charts. A labyrinth is a string of
        // short fights with no run or wipe to chart.
        this.hpMpRecorder = this.labyrinth
            ? null
            : new HpMpRecorder(this.players, { preWipe: Boolean(this.zone.isDungeon) });
        // A second simulate() on this instance must not open its first wipe
        // with the previous run's hits and heals (the rings exist once the constructor has run)
        if (this.wipeLogs && this.wipeSupport) this.resetWipeLogs();
    }

    processEvent(event) {
        this.simulationTime = event.time;

        switch (event.type) {
            case CombatStartEvent.type:
                this.processCombatStartEvent(event);
                break;
            case PlayerRespawnEvent.type:
                this.processPlayerRespawnEvent(event);
                break;
            case EnemyRespawnEvent.type:
                this.processEnemyRespawnEvent(event);
                break;
            case AutoAttackEvent.type:
                this.processAutoAttackEvent(event);
                break;
            case ConsumableTickEvent.type:
                this.processConsumableTickEvent(event);
                break;
            case DamageOverTimeEvent.type:
                this.processDamageOverTimeTickEvent(event);
                break;
            case CheckBuffExpirationEvent.type:
                this.processCheckBuffExpirationEvent(event);
                break;
            case RegenTickEvent.type:
                this.processRegenTickEvent(event);
                break;
            case StunExpirationEvent.type:
                this.processStunExpirationEvent(event);
                break;
            case BlindExpirationEvent.type:
                this.processBlindExpirationEvent(event);
                break;
            case SilenceExpirationEvent.type:
                this.processSilenceExpirationEvent(event);
                break;
            case CurseExpirationEvent.type:
                this.processCurseExpirationEvent(event);
                break;
            case WeakenExpirationEvent.type:
                this.processWeakenExpirationEvent(event);
                break;
            case FuryExpirationEvent.type:
                this.processFuryExpirationEvent(event);
                break;
            case EnrageTickEvent.type:
                this.processEnrageTickEvent(event);
                break;
            case AbilityCastEndEvent.type:
                this.tryUseAbility(event.source, event.ability, event.charged === true);
                break;
            case AwaitCooldownEvent.type:
                this.addNextAttackEvent(event.source);
                break;
            case CooldownReadyEvent.type:
                // Only used to check triggers
                break;
        }

        this.checkTriggers();
    }

    processCombatStartEvent(event) {
        for (let i = 0; i < this.players.length; i++) {
            if (event.time === 0) {
                // First combat start event
                this.players[i].generatePermanentBuffs();
            }
            if (this.labyrinth) {
                // Labyrinth: full reset every encounter (independent fights)
                this.players[i].reset(0);
                this._beginLife(this.players[i]);
            } else {
                // A wipe restart deliberately keeps the party's running buffs
                // (reset() only prunes the expired ones), but every one of those
                // players died, and dying swept their expiry checks off the
                // queue. Re-arm them or the survivors of the wipe carry the buff
                // for the rest of the run.
                const wasDown = this.players[i].combatDetails.currentHitpoints <= 0;
                this.players[i].reset(this.simulationTime);
                this._beginLife(this.players[i]);
                if (wasDown) {
                    this._rescheduleBuffExpirations(this.players[i]);
                }
            }
        }

        // The one faithful moment to read the sim player's build: persistent buffs
        // folded, no transient combat buff yet. Snapshot once.
        if (CAPTURE_PLAYER_DETAILS && !capturedPlayerDetails && this.players[0]) {
            capturedPlayerDetails = snapshotPlayerBuild(this.players[0]);
        }

        const regenTickEvent = new RegenTickEvent(this.simulationTime + REGEN_TICK_INTERVAL);
        this.eventQueue.addEvent(regenTickEvent);

        this.startNewEncounter();
    }

    processPlayerRespawnEvent(event) {
        const respawningPlayer = this.players.find((player) => player.hrid === event.hrid);
        // Buffs first, pools second — the order `CombatUnit.reset` already uses,
        // and the only order that can be right. A player who died carrying a
        // transient stamina or intelligence buff (a coffee, a shrine tick, an
        // ally's aura) has a max raised by it; filling the pools before
        // `clearBuffs` recomputes that max left them holding the BUFFED number
        // against the unbuffed cap. Nothing clamps a pool downwards — `addHitpoints`
        // only ever tops up — so the surplus stayed until damage ate through it,
        // and a respawn quietly handed the build hitpoints and manapoints it does
        // not have. A debuff that lowered the max inverted it: the player came
        // back short of full.
        this._beginLife(respawningPlayer);
        // Kept buffs still lapse on schedule: those that ran out while the player was down go now,
        // and the rest get their expiry checks back, which the death swept off the queue
        if (this.keepBuffsOnRespawn) {
            respawningPlayer.removeExpiredBuffs(this.simulationTime);
            this._rescheduleBuffExpirations(respawningPlayer);
            // Statuses only: `clearCCs` would also reset `damageTaken` to the talisman share and
            // drop a kept damage-taken debuff's share until some other buff change recomputed it
            respawningPlayer.clearCCStatuses();
        } else {
            respawningPlayer.clearBuffs();
            respawningPlayer.clearCCs();
        }
        respawningPlayer.combatDetails.currentHitpoints = respawningPlayer.combatDetails.maxHitpoints;
        respawningPlayer.combatDetails.currentManapoints = respawningPlayer.combatDetails.maxManapoints;
        if (this.allPlayersDead) {
            this.allPlayersDead = false;
            this.startAttacks();
        } else {
            this.addNextAttackEvent(respawningPlayer);
        }
    }

    processEnemyRespawnEvent(_event) {
        this.startNewEncounter();
    }

    /**
     * Rewind both sides to the fight in progress: health where it stands now,
     * and a clock already part-spent.
     *
     * Fractions rather than absolute hitpoints, because the simulated player is
     * built from a loadout that may not be what is equipped — matching the
     * proportion carries over, matching the number would not.
     */
    applyLiveState() {
        const live = this.labyrinth.liveState;

        for (const player of this.players) {
            const details = player.combatDetails;
            details.currentHitpoints = Math.max(1, Math.round(details.maxHitpoints * live.playerHpFraction));
            if (Number.isFinite(live.playerMpFraction)) {
                details.currentManapoints = Math.max(0, Math.round(details.maxManapoints * live.playerMpFraction));
            }
        }

        for (const enemy of this.enemies) {
            const details = enemy.combatDetails;
            details.currentHitpoints = Math.max(1, Math.round(details.maxHitpoints * live.monsterHpFraction));
        }

        // Backdate the encounter's start so the room timer expires after the
        // time this fight has left, not a further two minutes
        if (Number.isFinite(live.elapsedNs)) {
            this.labyrinth.updateEncounterStartTime(this.simulationTime - live.elapsedNs);
        }
    }

    startNewEncounter() {
        // Restart the combat/setup streams so this encounter begins from the same
        // random state in every run sharing the seed (no-op when unseeded)
        syncEncounterRng(this.encounterIndex++);

        // Belt and braces for a wave that is still standing when the next one
        // spawns: this.enemies is about to be overwritten, and checkEncounterEnd
        // only ever looks at this.enemies, so anything the outgoing units still
        // have queued would keep swinging forever with nothing able to retire
        // them. Retire their events with them.
        if (this.enemies) {
            for (const enemy of this.enemies) {
                this.eventQueue.clearEventsForUnit(enemy);
            }
        }

        if (this.allPlayersDead) {
            this.allPlayersDead = false;
            // Only a dungeon has a wave run to fail. Zone.failWave() counts a
            // dungeon failure and resets encountersKilled, which outside a
            // dungeon is the counter to the next boss — a death there used to
            // wipe boss progress the game does not reset (see expected-kills,
            // which models no death reset).
            if (!this.labyrinth && this.zone.isDungeon) {
                this.zone.failWave();
            }
        }

        if (this.labyrinth) {
            // Decided here rather than in the loop: a monster spawning is the
            // one moment when every attempt so far has resolved, so stopping on
            // it leaves no half-fought trial to distort the rate. The attempt
            // just spawned is discarded by the count.
            if (this.stopRule) {
                const attempts = this.labyrinth.attemptCount;
                const decides = Number(this.stopRule.decideAgainst) > 0;
                if (!decides || attempts >= this.nextStopCheck) {
                    if (decides) {
                        this.nextStopCheck = Math.max(attempts + 1, Math.ceil(attempts * STOP_CHECK_GROWTH));
                        // The schedule must not step over the fight cap: a run on the bar would go up to half as far again
                        const cap = Number(this.stopRule.maxTrials);
                        if (cap > attempts) this.nextStopCheck = Math.min(this.nextStopCheck, Math.ceil(cap));
                    }
                    if (hasConverged(this.simResult.encounters, attempts, this.stopRule)) {
                        this.converged = true;
                    }
                }
            }
            this.enemies = this.labyrinth.getMonster();
            this.labyrinth.updateEncounterStartTime(this.simulationTime);
        } else if (!this.zone.isDungeon) {
            this.enemies = this.zone.getRandomEncounter();
        } else {
            this.enemies = this.zone.getNextWave();
            this.simResult.updateTimeSpentAlive(
                '#' + (this.zone.encountersKilled - 1).toString(),
                true,
                this.simulationTime
            );
            const currentDungeonCount = this.zone.dungeonsCompleted;
            if (currentDungeonCount > this.tempDungeonCount) {
                this.tempDungeonCount = currentDungeonCount;
                // The completion's chests are valued at the drop quantity held when
                // the boss died (taken in checkEncounterEnd). A completion with no
                // capture reads it now.
                this.simResult.addDungeonQtyStates(this.players, this._pendingDungeonQty, this.simulationTime);
                this._pendingDungeonQty = null;
                // Record the completion-to-completion interval only for a clean
                // pair (a preceding completion with no wipe in between). This is
                // the sim's equivalent of the tracker's key→key pair, and it is
                // what "Avg completion time" should divide, rather than total
                // simulated time (which carries wipes and the unfinished tail).
                if (!this.dungeonPairBroken && this.lastDungeonCompletionTime !== null) {
                    this.simResult.dungeonCleanClearTimeTotal += this.simulationTime - this.lastDungeonCompletionTime;
                    this.simResult.dungeonCleanClearCount++;
                }
                this.lastDungeonCompletionTime = this.simulationTime;
                this.dungeonPairBroken = false;
                this.hpMpRecorder?.markRunStart(this.simulationTime);
                for (let i = 0; i < this.players.length; i++) {
                    // Clearing the dungeon puts a downed party member back on
                    // their feet — a revive by another name, so it owes the same
                    // re-arming a cast revive does. Their expiry checks went with
                    // them when they died and nothing else prunes a buff.
                    //
                    // The crowd control they were under owes the same debt, and
                    // for the same reason. Death sweeps every event naming the
                    // unit, which takes the stun, blind and silence expirations
                    // with it, and nothing at death lowers the flags those
                    // events exist to lower. Stand a player up still carrying
                    // one and there is no longer any event that could ever lift
                    // it: stunned or silenced, they never cast or eat again;
                    // blinded, `addNextAttackEvent` never queues them a swing
                    // again and they stop auto attacking for the rest of the run.
                    //
                    // Only for a player who was down. One still standing at the
                    // clear may be inside a stun that is doing exactly what it
                    // should, with its expiration event intact on the queue —
                    // cancelling that would be the opposite bug.
                    //
                    // Statuses only, not `clearCCs`: that also zeroes
                    // `damageTaken`, which is not a status but the curse buff's
                    // folded value, recomputed by `updateCombatDetails` from a
                    // buff this branch deliberately keeps. Zeroing it here would
                    // desynchronize the two until the next recompute quietly put
                    // it back.
                    const player = this.players[i];
                    const wasDown = player.combatDetails.currentHitpoints <= 0;
                    // Buffs first, pools second — the order a normal respawn uses. Pruning recomputes
                    // the maxima, so filling before it left a revived player holding the pools of a
                    // stamina or intelligence buff that had already expired (or short of a full heal
                    // after an expired max-pool debuff).
                    if (wasDown) {
                        player.clearCCStatuses();
                        player.removeExpiredBuffs(this.simulationTime);
                        this._rescheduleBuffExpirations(player);
                    }
                    player.combatDetails.currentHitpoints = player.combatDetails.maxHitpoints;
                    // A downed player stood back up by the clear is a new life
                    this._beginLife(player);
                    player.combatDetails.currentManapoints = player.combatDetails.maxManapoints;
                }
            }
        }

        this.enemies.forEach((enemy) => {
            enemy.reset(this.simulationTime);
            this._beginLife(enemy);
            this.simResult.updateTimeSpentAlive(enemy.hrid, true, this.simulationTime);
        });

        // Conditional mode: every encounter restarts from the state of a fight
        // already in progress, rather than from full health with a fresh clock.
        // Applied after the resets above, which would otherwise undo it. Running
        // many encounters this way makes each one an independent replay of the
        // same moment, so the win rate over them is the chance of clearing from
        // there — which is a different question from how the room usually goes.
        if (this.labyrinth?.liveState) this.applyLiveState();

        this.eventQueue.clearEventsOfType(EnrageTickEvent.type);
        const enrageTickEvent = new EnrageTickEvent(this.simulationTime + ENRAGE_TICK_INTERVAL, ENRAGE_TICK_INTERVAL);
        this.eventQueue.addEvent(enrageTickEvent);
        this.enrageBeginTime = this.simulationTime;

        this.eventQueue.clearEventsOfType(AbilityCastEndEvent.type);

        this.checkTriggers();
        this.startAttacks();
    }

    startAttacks() {
        const units = [...this.players];
        if (this.enemies) {
            units.push(...this.enemies);
        }

        for (const unit of units) {
            if (unit.combatDetails.currentHitpoints <= 0) {
                continue;
            }

            this.addNextAttackEvent(unit);
        }
    }

    /**
     * Parry stacks: every living unit with parry > 0 gets its own roll against an
     * incoming attack, in random order without replacement, and the first success
     * parries (and retaliates). Two 8% holders therefore parry 1 - 0.92^2, not 8%.
     *
     * @param {Array} targets - Units that could parry the attack
     * @param {number} [maxAttempts] - Cap on distinct units that may roll: five (the game's rule)
     * @returns {Object|undefined} The parrying unit, or undefined
     */
    checkParry(targets, maxAttempts = PARRY_MAX_ROLLS) {
        // Most fights have nobody who parries, and this is asked on every attack
        let eligible = null;
        for (const unit of targets) {
            if (unit && unit.combatDetails.currentHitpoints > 0 && unit.combatDetails.combatStats.parry > 0) {
                (eligible ??= []).push(unit);
            }
        }
        if (eligible === null) return undefined;
        for (let attempt = 0; attempt < maxAttempts && eligible.length; attempt++) {
            const index = Math.floor(random() * eligible.length);
            const [unit] = eligible.splice(index, 1);
            if (random() < unit.combatDetails.combatStats.parry) return unit;
        }
        return undefined;
    }

    /**
     * 2026-12-22 test patch: a parry also heals the living ally lowest by health fraction, the parrier included.
     * Measured on the test server: exactly 100, not raised by Healing Amplify, and also when the counter misses.
     * @param {Object} parrier - The unit that parried
     */
    _processParryHeal(parrier) {
        if (!dragonPlanetRules()) return;
        const allies = (parrier.isPlayer ? this.players : this.enemies)?.filter(isAlive) || [];
        if (allies.length === 0) return;
        const healed = allies.reduce((low, unit) => (healthFraction(unit) < healthFraction(low) ? unit : low));
        const amount = healed.addHitpoints(PARRY_HEAL_HITPOINTS);
        if (!(amount > 0)) return;
        this.simResult.addHitpointsGained(healed, 'parry', amount);
        this.recordHealLog(parrier, 'parry', healed, amount);
    }

    /**
     * One auto attack: the swing, its pierces, and every per-hit side effect
     * the engine models on a swing.
     *
     * **Blaze, bloom and ripple are deliberately absent here.** They are rolled
     * once per *ability cast*, in `tryUseAbility`, and never on an auto attack.
     * This was checked rather than assumed, because a blaze that also fired on
     * autos would be worth several percent of a build's damage, and would show
     * up first against a monster whose resistances dwarf its armour — where an
     * elemental side-channel is the only thing that moves the numbers:
     *
     * - The reference sim this engine is ported from (see
     *   `third-party/mwi-combat-simulator/`) puts the blaze and bloom rolls
     *   inside `tryUseAbility` and nowhere else; its `processAutoAttackEvent`
     *   contains no occurrence of `blaze`, `bloom` or `ripple` on any published
     *   branch. This port matches it, so the absence is parity, not a dropped
     *   port — and the audit that swept this engine against that reference
     *   (`e02a7e5a`) did not flag it either.
     * - Nothing in this repository — no comment, test, fixture or recorded
     *   fight — carries evidence about what the *game* does on an auto attack.
     *   The game's own `abilityDetailMap` has no `/abilities/blaze` entry at
     *   all; `ability.js` synthesises one from `abilityFromCombatStat`, which is
     *   why the stat can only be observed through whatever the sim chooses to
     *   do with it.
     *
     * So the roll is not added here. Adding it would be modelling a mechanic on
     * a guess, and the guess is expensive in the direction that flatters a
     * build. If someone later produces real evidence — a recorded fight where a
     * blaze lands with no ability cast behind it — the roll belongs here,
     * mirroring the ability path exactly: `todoAbilities.push(new
     * Ability('blaze'))` routed through `processAbilityDamageEffect`, which
     * files it under the tally key `'blaze'`. That key is a *counted* source by
     * `isCountedSource` in `labyrinth-replay-check.js`, which is correct for it:
     * that path files a `'miss'` too, so every entry has a counted attempt
     * behind it, unlike a DoT tick or a thorns reflect.
     * `blaze-proc.test.js` pins both halves of the split.
     *
     * Two other asymmetries against the ability path are not bugs either:
     * lifesteal and mana leech are computed inside
     * `CombatUtilities.processAttack` under `if (!abilityEffect)`, i.e.
     * auto-attack-only by construction; and `pierce` here is the
     * `combatStats.pierce` chance, where the ability path uses the effect's own
     * `pierceChance`. Both match the reference sim.
     *
     * @param {Object} event - The AutoAttackEvent being processed
     */
    processAutoAttackEvent(event) {
        const targets = event.source.isPlayer ? this.enemies : this.players;

        if (!targets) {
            return;
        }

        const aliveTargets = targets.filter((unit) => unit && unit.combatDetails.currentHitpoints > 0);
        // At most a wave's worth, so a list is quicker to search than a set is to build
        const attackedTargets = [];
        // Dev rule (2026-12-06): every auto hit can spend stored overkill, so an auto banks what it carries past a
        // kill at once (no pool, so a pierce's next hit spends what the first stored). Ability casts keep their
        // pool: only the first target of a cast spends.

        for (let i = 0; i < aliveTargets.length; i++) {
            let target = aliveTargets[i];
            if (!event.source.isPlayer) {
                // The threat roll has to see the living, not the snapshot taken
                // before the first pierce: rolling against the stale list can
                // pick a player this same attack already killed, hitting a
                // corpse for 0 and counting the death a second time.
                const liveTargets = aliveTargets.filter(
                    (unit) => unit.combatDetails.currentHitpoints > 0 && !attackedTargets.includes(unit)
                );
                if (liveTargets.length === 0) {
                    break;
                }
                if (liveTargets.length === 1) {
                    target = liveTargets[0];
                } else {
                    target = pickByThreat(liveTargets);
                }
            } else if (!target || target.combatDetails.currentHitpoints <= 0) {
                // Player pierce walks the enemies positionally, so index i is
                // untouched by earlier iterations — but it can still have died
                // to a damage-over-time tick between the two. Nothing to pierce.
                break;
            }
            attackedTargets.push(target);
            let source = event.source;

            const parryTarget = this.checkParry(targets);
            if (parryTarget) {
                target = source;
                source = parryTarget;
            }

            // Whether this blow is what put the target down — read before the
            // attack so a corpse can never be credited as a fresh death.
            const targetWasAlive = target.combatDetails.currentHitpoints > 0;

            // Nobody left for a chain to carry on to: the only enemy alive, or the last one in line
            const lastEnemy =
                !parryTarget && !aliveTargets.some((unit) => isAlive(unit) && !attackedTargets.includes(unit));
            const attackResult = this._processAttack(
                source,
                target,
                null,
                lastEnemy ? { lastEnemy } : null,
                parryTarget ? null : 'auto'
            );
            if (this.zone.isDungeon && target.isPlayer && attackResult.didHit && attackResult.damageDone > 0) {
                const log = this.generateCombatLog(source, 'autoAttack', target, attackResult);
                this.addToWipeLogs(log);
            }

            const mayhem = source.combatDetails.combatStats.mayhem > random();

            // 2026-12-06 dev rule: a parry's counterattack adds no curse, fury or weaken stacks
            const parryStacksBlocked = Boolean(parryTarget);

            if (!parryStacksBlocked && attackResult.didHit && source.combatDetails.combatStats.curse > 0) {
                const curseExpireTime = 15000000000;
                const currentCurseEvent = this.eventQueue.getByTypeAndSource(CurseExpirationEvent.type, target);
                let currentCurseAmount = 0;
                if (currentCurseEvent) currentCurseAmount = currentCurseEvent.curseAmount;
                this.eventQueue.clearByTypeAndSource(CurseExpirationEvent.type, target);

                const curseExpirationEvent = new CurseExpirationEvent(
                    this.simulationTime + curseExpireTime,
                    currentCurseAmount,
                    target
                );
                const curseBuff = {
                    uniqueHrid: '/buff_uniques/curse',
                    typeHrid: '/buff_types/damage_taken',
                    ratioBoost: 0,
                    ratioBoostLevelBonus: 0,
                    flatBoost: this._curseValue(source, currentCurseEvent, curseExpirationEvent),
                    flatBoostLevelBonus: 0,
                    startTime: '0001-01-01T00:00:00Z',
                    duration: curseExpireTime,
                };
                target.addBuff(curseBuff, this.simulationTime, source);
                this.eventQueue.addEvent(curseExpirationEvent);
            }

            if (!parryStacksBlocked && source.combatDetails.combatStats.fury > 0) {
                this._processFuryUpdate(source, attackResult.didHit);
            }

            if (!parryStacksBlocked && target.combatDetails.combatStats.weaken > 0) {
                const weakenExpireTime = 15000000000;
                const currentWeakenEvent = this.eventQueue.getByTypeAndSource(WeakenExpirationEvent.type, source);
                let weakenAmount = 0;
                if (currentWeakenEvent) weakenAmount = currentWeakenEvent.weakenAmount;
                this.eventQueue.clearByTypeAndSource(WeakenExpirationEvent.type, source);
                const weakenExpirationEvent = new WeakenExpirationEvent(
                    this.simulationTime + 15000000000,
                    weakenAmount,
                    source
                );
                const weakenBuff = {
                    uniqueHrid: '/buff_uniques/weaken',
                    typeHrid: '/buff_types/damage',
                    ratioBoost: -1 * this._weakenValue(target, currentWeakenEvent, weakenExpirationEvent),
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    startTime: '0001-01-01T00:00:00Z',
                    duration: weakenExpireTime,
                };
                source.addBuff(weakenBuff, this.simulationTime, target);
                this.eventQueue.addEvent(weakenExpirationEvent);
            }

            if (!mayhem || (mayhem && attackResult.didHit) || (mayhem && i === aliveTargets.length - 1)) {
                this.simResult.addAttack(
                    source,
                    target,
                    'autoAttack',
                    attackResult.didHit ? attackResult.damageDone : 'miss',
                    attackResult.didHit && attackResult.isCrit
                );
            }

            if (attackResult.lifeStealHeal > 0) {
                this.simResult.addHitpointsGained(source, 'lifesteal', attackResult.lifeStealHeal);
            }

            if (attackResult.manaLeechMana > 0) {
                this.simResult.addManapointsGained(source, 'manaLeech', attackResult.manaLeechMana);
            }

            // processAttack applies thorns, then retaliation, then life steal, but the HP read here is after
            // all three. The reflected hits are logged at the HP they actually left (before the heal), and
            // the heal after them, so the wipe timeline reads in the order it happened.
            const lifeStealHealed = attackResult.lifeStealHeal > 0 ? attackResult.lifeStealHeal : 0;
            const retaliationDealt = attackResult.retaliationDamageDone > 0 ? attackResult.retaliationDamageDone : 0;

            if (attackResult.thornDamageDone > 0) {
                this.simResult.addAttack(target, source, attackResult.thornType, attackResult.thornDamageDone);
            }
            if (this.zone.isDungeon && attackResult.thornDamageDone > 0 && source.isPlayer) {
                const log = this.buildCombatLog(target, attackResult.thornType, source, attackResult.thornDamageDone);
                this.addToWipeLogs(shiftLoggedHp(log, source.hrid, retaliationDealt - lifeStealHealed));
            }

            if (target.combatDetails.combatStats.retaliation > 0) {
                this.simResult.addAttack(
                    target,
                    source,
                    'retaliation',
                    attackResult.retaliationDamageDone > 0 ? attackResult.retaliationDamageDone : 'miss'
                );
            }
            if (this.zone.isDungeon && attackResult.retaliationDamageDone > 0 && source.isPlayer) {
                const log = this.buildCombatLog(target, 'retaliation', source, attackResult.retaliationDamageDone);
                this.addToWipeLogs(shiftLoggedHp(log, source.hrid, -lifeStealHealed));
            }
            if (lifeStealHealed > 0) this.recordHealLog(source, 'lifesteal', source, lifeStealHealed);
            // After the counter's reflected hits, so the wipe timeline above logs them at the HP they left
            if (parryTarget) this._processParryHeal(parryTarget);

            if (targetWasAlive && target.combatDetails.currentHitpoints === 0) {
                this.eventQueue.clearEventsForUnit(target);
                this._finalizeDeath(target);
            }

            // Could die from reflect damage
            if (
                source.combatDetails.currentHitpoints === 0 &&
                (attackResult.thornDamageDone !== 0 || attackResult.retaliationDamageDone !== 0)
            ) {
                this.eventQueue.clearEventsForUnit(source);
                this._finalizeDeath(source);
                break;
            }

            if (mayhem && !attackResult.didHit) {
                continue;
            }

            if (!attackResult.didHit || parryTarget || source.combatDetails.combatStats.pierce <= random()) {
                break;
            }
        }

        // Auto attacks do not echo: 0 echoes in 101 non-kill autos at Echo 0.168 (test server, 2026-11-18, issue
        // #1036), though the game's dev said they do. Echo fires on ability casts only (`_processEcho` below).

        // Re-arm BEFORE the encounter is torn down, exactly as `tryUseAbility`
        // already does. Two reasons, in order of importance:
        //
        // 1. `addNextAttackEvent` reads `this.enemies` — it picks the ability
        //    target from it, hands it to `shouldTrigger` as the enemy list, and
        //    bails out entirely on `if (!enemies) return;`. Run it after
        //    `checkEncounterEnd` has set `this.enemies = null` and the swing is
        //    neither ability-selected nor queued at all.
        // 2. It matches `tryUseAbility`, which has always re-armed before
        //    `checkEncounterEnd`, so the two call sites order alike.
        //
        // When this blow clears the wave, the swing queued here does not cross
        // it: the wave-cleared branch clears every `AutoAttackEvent`, and the
        // next spawn's `startAttacks` hands the killer, like everyone else, a
        // full interval from the spawn. A wipe clears `AutoAttackEvent` by type
        // too, and a labyrinth resolve or timeout clears the whole queue.
        //
        // A dead source is still never re-armed: `addNextAttackEvent` returns on
        // `currentHitpoints <= 0` and the guard below repeats it, so a source
        // killed by thorns or retaliation on this same exchange stays down.
        if (event.source.combatDetails.currentHitpoints > 0) {
            this.addNextAttackEvent(event.source);
        }
        this.checkEncounterEnd();
    }

    checkEncounterEnd() {
        // Labyrinth timeout check
        if (this.labyrinth && this.enemies && this.labyrinth.checkTimeout(this.simulationTime)) {
            // Timeout = loss. Clear everything and immediately restart.
            this.labyrinth.resolvedCount++;
            this.enemies = null;
            this.eventQueue.clear();
            const combatStartEvent = new CombatStartEvent(this.simulationTime);
            this.eventQueue.addEvent(combatStartEvent);
            return true;
        }

        if (this.enemies) {
            for (const enemy of this.enemies) {
                if (!(enemy.combatDetails.currentHitpoints <= 0) || enemy.experienceRate !== 0) continue;
                // A missing or zero enrageTime means the monster never enrages;
                // dividing by it would make experienceRate NaN and silently poison
                // all XP, so treat it as the un-enraged base rate.
                if (!enemy.enrageTime) {
                    enemy.experienceRate = 1.0;
                    continue;
                }
                let aliveDuration = this.simulationTime - this.enrageBeginTime;
                if (aliveDuration > enemy.enrageTime) {
                    aliveDuration = enemy.enrageTime;
                }
                enemy.experienceRate = 1.0 + aliveDuration / enemy.enrageTime;
            }
        }

        let encounterEnded = false;

        // Read once, up front: a pass where thorns kill the last monster and the
        // last player in the same blow satisfies both the wave-cleared branch
        // and the wipe branch, and the two must not both do their accounting.
        const allPlayersDown = !anyAlive(this.players);

        if (this.enemies && !anyAlive(this.enemies)) {
            // Every queued swing goes, the players' as well as the departing
            // monsters'. A wave change resets every auto attack: the next
            // spawn's startAttacks() hands each unit its first swing at the
            // spawn plus its own full interval, whatever the weapon speed.
            //
            // Measured, not assumed: on 2026-09-02 the server's own per-action
            // delay field (`int`) was fitted against five rules for the first
            // swing after a spawn, and this reset won on every axis with zero
            // bias; free-running timers, pausing while no target stands, a
            // swing queued at the spawn and a fixed lead were all strictly
            // worse. It is also the rule shykai's MWI Combat Simulator uses.
            //
            // Retiring only the monsters' swings (2026-09-19, after the
            // metz-combat-simulator) let a player's swing run on into the
            // ~3.04 s gap. That split by weapon speed: a swing due inside the
            // gap is dropped by processAutoAttackEvent's `if (!targets)` with no
            // re-arm, so fast weapons reset anyway, while one slower than the
            // gap (crossbow, bulwark, staff, mace, bow) carried and landed
            // shortly after the spawn — a free fraction of a swing every wave.
            //
            // An in-progress cast is a separate rule and is untouched:
            // startNewEncounter clears AbilityCastEndEvent and restarts it.
            this.eventQueue.clearEventsOfType(AutoAttackEvent.type);
            // A blinded survivor's cadence wake stands in for the swing just
            // retired, so it goes with it: left queued it would fire in the
            // respawn gap, and addNextAttackEvent evaluates abilities before
            // its no-enemies guard, so a ready ability would cast, spend mana
            // and start its cooldown with no target. startAttacks() re-arms
            // the unit at the spawn. Only the blind wakes are flagged; the
            // mana-restoration and other wakes mean something else.
            this.eventQueue.minHeap.data
                .filter((queued) => queued.type === AwaitCooldownEvent.type && queued.blindWake)
                .forEach((queued) => this.eventQueue.minHeap.remove(queued));

            if (!this.labyrinth && this.zone.isDungeon && allPlayersDown) {
                // Wipe wins in a dungeon. A dungeon run ends the moment the
                // party is down: the game does not carry a party out of a wave
                // it did not survive, so there is no wave credit, no respawn
                // timer and no experience for it. The wipe branch below does
                // the accounting for this pass, once.
                this.enemies = null;
            } else if (this.labyrinth) {
                // Labyrinth win: immediate restart (no respawn delay)
                this.labyrinth.resolvedCount++;
                this.enemies = null;
                this.simResult.addEncounterEnd();
                this.eventQueue.clear();
                const combatStartEvent = new CombatStartEvent(this.simulationTime);
                this.eventQueue.addEvent(combatStartEvent);
                return true;
            } else {
                const enemyRespawnEvent = new EnemyRespawnEvent(this.simulationTime + ENEMY_RESPAWN_INTERVAL);
                this.eventQueue.addEvent(enemyRespawnEvent);

                // calc exp before clear
                if (this.enemies.some((enemy) => enemy.experienceRate <= 0)) {
                    console.warn('[CombatSimulator] Some enemies have no experience rate');
                }

                const totalExp = this.enemies
                    .map((enemy) => enemy.experience * enemy.experienceRate)
                    .reduce((a, b) => a + b, 0);
                this.players.forEach((player) => {
                    this.simResult.addExperienceGain(player, totalExp / this.players.length);
                });

                this.enemies = null;

                if (this.zone.isDungeon) {
                    // The wave just cleared is the last when the next spawn will wrap
                    // past maxWaves (Zone.getNextWave). The chest is paid for the
                    // kill, so the quantity is taken now, not 3 s on at the respawn
                    // where a buff may have lapsed. It is recorded at the respawn
                    // with the completion, so the two counts cannot drift apart.
                    if (this.zone.encountersKilled > this.zone.dungeonSpawnInfo.maxWaves) {
                        this._pendingDungeonQty = this.simResult.dungeonQtyKeys(this.players, this.simulationTime);
                    }
                    this.simResult.updateTimeSpentAlive(
                        '#' + (this.zone.encountersKilled - 1).toString(),
                        false,
                        this.simulationTime
                    );
                }
                this.simResult.addEncounterEnd();

                encounterEnded = true;
            }
        }

        this.players.forEach((player) => {
            if (
                player.combatDetails.currentHitpoints <= 0 &&
                !this.eventQueue.containsEventOfTypeAndHrid(PlayerRespawnEvent.type, player.hrid)
            ) {
                if (!this.zone.isDungeon && !this.labyrinth) {
                    const playerRespawnEvent = new PlayerRespawnEvent(
                        this.simulationTime + this.playerRespawnInterval,
                        player.hrid
                    );
                    this.eventQueue.addEvent(playerRespawnEvent);
                }
                this.simResult.addRanOutOfManaCount(player, false, this.simulationTime);
            }
        });

        if (allPlayersDown) {
            if (this.labyrinth) {
                // Labyrinth death = loss. Immediate restart.
                this.labyrinth.resolvedCount++;
                this.enemies = null;
                this.eventQueue.clear();
                const combatStartEvent = new CombatStartEvent(this.simulationTime);
                this.eventQueue.addEvent(combatStartEvent);
                return true;
            } else if (this.zone.isDungeon) {
                // A wipe breaks the clear-time pair: the next completion started
                // from this failed attempt's restart, not from a clean prior
                // completion, so its interval must not enter the average.
                this.dungeonPairBroken = true;
                this.saveWipeLogsToSimResult(this.zone.encountersKilled - 1);
                this.resetWipeLogs();
                this.hpMpRecorder?.clearPreWipe();
                this.hpMpRecorder?.markRunStart(this.simulationTime);

                // Clear combat events but preserve buff expiration and cooldown events
                this.eventQueue.clearEventsOfType(AutoAttackEvent.type);
                this.eventQueue.clearEventsOfType(AbilityCastEndEvent.type);
                this.eventQueue.clearEventsOfType(DamageOverTimeEvent.type);
                this.eventQueue.clearEventsOfType(ConsumableTickEvent.type);
                this.eventQueue.clearEventsOfType(RegenTickEvent.type);
                this.eventQueue.clearEventsOfType(EnrageTickEvent.type);
                this.eventQueue.clearEventsOfType(StunExpirationEvent.type);
                this.eventQueue.clearEventsOfType(BlindExpirationEvent.type);
                this.eventQueue.clearEventsOfType(SilenceExpirationEvent.type);
                this.eventQueue.clearEventsOfType(AwaitCooldownEvent.type);
                // A wave cleared moments before the party went down leaves an
                // EnemyRespawnEvent queued. It fires before the restart below,
                // spawning a wave against a dead party and then having that wave
                // overwritten by the restart's own — the overwritten monsters
                // keep attacking from outside this.enemies, one more phantom per
                // wipe. The run restarts from CombatStartEvent; nothing here
                // should still be waiting to respawn.
                this.eventQueue.clearEventsOfType(EnemyRespawnEvent.type);
                this.enemies = null;

                const combatStartEvent = new CombatStartEvent(this.simulationTime + RESTART_INTERVAL);
                this.eventQueue.addEvent(combatStartEvent);
            } else {
                this.eventQueue.clearEventsOfType(AutoAttackEvent.type);
                this.eventQueue.clearEventsOfType(AbilityCastEndEvent.type);
            }
            encounterEnded = true;
            this.allPlayersDead = true;
        }

        return encounterEnded;
    }

    addNextAttackEvent(source) {
        if (source.combatDetails.currentHitpoints <= 0) {
            return;
        }

        if (source.isStunned) {
            // The game's own documentation: "Stun: Prevents using auto attacks,
            // abilities, and consumables." So a stunned unit has nothing to
            // schedule here, and the return is at the top rather than beside
            // the blind branch below because this function's every remaining
            // path — the ability loop and the auto attack — is one of the
            // things stun forbids. (`Ability.shouldTrigger` already refuses
            // while stunned, so running the loop would be harmless, merely
            // wasted work that reads as if a stunned unit might cast.)
            //
            // Before this guard, stun stopped auto attacks only indirectly:
            // applying it cleared the target's queued AutoAttackEvent and
            // nothing re-armed it until the expiration event. Anything else
            // calling in re-armed it early — `startAttacks()` hands every
            // living unit a swing at each wave spawn, so a unit stunned near
            // the end of a wave started swinging again through the stun.
            //
            // Like blind, this must NOT raise `isOutOfMana`: that flag gates
            // the mana-restoration wakes and feeds `timeOutOfManaSeconds` ->
            // `manaExhaustionFraction`, which the food optimizer reads, so a
            // merely stunned unit would report as mana-starved.
            //
            // `processStunExpirationEvent` lowers `isStunned` before it calls
            // back in, so the unit is re-armed there and resumes normally.
            return;
        }
        // Check both event types via indexed lookups instead of O(n) getMatching
        if (
            this.eventQueue.getByTypeAndSource(AbilityCastEndEvent.type, source) ||
            this.eventQueue.getByTypeAndSource(AutoAttackEvent.type, source)
        ) {
            return;
        }

        let target;
        let friendlies;
        let enemies;
        if (source.isPlayer) {
            target = CombatUtilities.getTarget(this.enemies);
            friendlies = this.players;
            enemies = this.enemies;
        } else {
            target = CombatUtilities.getTarget(this.players);
            friendlies = this.enemies;
            enemies = this.players;
        }

        let usedAbility = false;
        let skipNextAbility = false;

        // Dev rule (2026-12-06): a player's abilities with no cooldown (Fireball, Water Strike, Entangle) sit at
        // the end of the cast priority, whatever slot they are in; the order is otherwise kept. So a player's slots
        // are walked twice, those with a cooldown first.
        const abilities = source.abilities;
        const passes = source.isPlayer ? 2 : 1;
        for (let slot = 0; slot < abilities.length * passes && !usedAbility && !skipNextAbility; slot++) {
            const ability = abilities[slot % abilities.length];
            if (ability == null) continue;
            if (source.isPlayer && (ability.cooldownDuration === 0) !== slot >= abilities.length) continue;
            if (ability.shouldTrigger(this.simulationTime, source, target, friendlies, enemies)) {
                if (!this.canUseAbility(source, ability, true)) {
                    skipNextAbility = true;
                }

                if (!skipNextAbility) {
                    let castDuration = ability.castDuration;
                    castDuration /= 1 + source.combatDetails.combatStats.castSpeed;
                    const abilityCastEndEvent = new AbilityCastEndEvent(
                        this.simulationTime + castDuration,
                        source,
                        ability
                    );
                    if (ability.isCharged && dragonPlanetRules()) {
                        this._beginCharge(source, ability, abilityCastEndEvent);
                    }
                    this.eventQueue.addEvent(abilityCastEndEvent);
                    usedAbility = true;
                }
            }
        }

        if (usedAbility) {
            source.isOutOfMana = false;
            return;
        }

        if (!enemies) {
            return;
        }

        if (source.isBlinded) {
            // Settled from the game's own documentation: "Blind: Prevents using
            // auto attacks." Only auto attacks — which is why this branch sits
            // after the ability loop rather than at the top of the function,
            // where stun returns: a blinded unit still casts. See claim 6 in
            // docs/sim-claim-verification.md.
            //
            // Blind is not a mana state. It has its own flag and its own
            // expiration event, so it must not raise `isOutOfMana` — that flag
            // gates the mana-restoration wakes and feeds the reported
            // exhaustion time, and raising it here made a merely blinded unit
            // read as mana-starved.
            //
            // But the unit's turn still comes round. With no swing queued and
            // that flag down, nothing used to call back in until the blind
            // expired, so an ability coming off cooldown (or a trigger turning
            // true) during the blind could not be cast. A wake one attack
            // interval out keeps the cadence a swing would have: the ability
            // loop above runs again then, and an auto attack still never
            // queues while the blind holds. One wake at a time; the blind's
            // expiry re-arms the swing itself, and a wake that finds a swing or
            // a cast already queued returns at the guard above.
            if (!this.eventQueue.getByTypeAndSource(AwaitCooldownEvent.type, source)) {
                this.eventQueue.addEvent(
                    new AwaitCooldownEvent(
                        this.simulationTime + source.combatDetails.combatStats.attackInterval,
                        source,
                        true
                    )
                );
            }
            return;
        }

        // Measured on the live game, not an accidental fallback: a unit whose
        // highest-priority triggered ability is unaffordable still auto attacks.
        // A character whose cheapest ability costs 10 mana kept swinging at 34,
        // 24, 14 and 4 mana, cadence unbroken. Do not make this pause instead.
        const autoAttackEvent = new AutoAttackEvent(
            this.simulationTime + source.combatDetails.combatStats.attackInterval,
            source
        );
        this.eventQueue.addEvent(autoAttackEvent);
    }

    processConsumableTickEvent(event) {
        if (event.consumable.hitpointRestore > 0) {
            const tickValue = CombatUtilities.calculateTickValue(
                event.consumable.hitpointRestore,
                event.totalTicks,
                event.currentTick
            );
            const hitpointsAdded = event.source.addHitpoints(tickValue);
            this.simResult.addHitpointsGained(event.source, event.consumable.hrid, hitpointsAdded);
            this.recordHealLog(event.source, event.consumable.hrid, event.source, hitpointsAdded);
        }

        if (event.consumable.manapointRestore > 0) {
            const tickValue = CombatUtilities.calculateTickValue(
                event.consumable.manapointRestore,
                event.totalTicks,
                event.currentTick
            );
            const manapointsAdded = event.source.addManapoints(tickValue);
            this.simResult.addManapointsGained(event.source, event.consumable.hrid, manapointsAdded);

            // when oom check ability trigger
            if (event.source.isOutOfMana) {
                const awaitCooldownEvent = new AwaitCooldownEvent(this.simulationTime, event.source);
                this.eventQueue.addEvent(awaitCooldownEvent);
            }
        }

        if (event.currentTick < event.totalTicks) {
            const consumableTickEvent = new ConsumableTickEvent(
                this.simulationTime + HOT_TICK_INTERVAL,
                event.source,
                event.consumable,
                event.totalTicks,
                event.currentTick + 1
            );
            this.eventQueue.addEvent(consumableTickEvent);
        }
    }

    processDamageOverTimeTickEvent(event) {
        // Read before the tick so a corpse can never be credited as a fresh death:
        // a tick landing on an already-dead unit does 0 damage and must not re-kill it.
        const targetWasAlive = event.target.combatDetails.currentHitpoints > 0;

        const tickDamage = CombatUtilities.calculateTickValue(event.damage, event.totalTicks, event.currentTick);
        const damage = Math.min(tickDamage, event.target.combatDetails.currentHitpoints);

        event.target.combatDetails.currentHitpoints -= damage;
        this.simResult.addAttack(event.sourceRef, event.target, 'damageOverTime', damage);
        if (event.helpers) this.damageCredit.tick(event.sourceRef, event.helpers, damage);

        // Wipe logs explain a player wipe; gate on a dungeon as the seven other
        // addToWipeLogs sites do, so DoT ticks cannot evict the killing blow.
        if (this.zone.isDungeon && event.target.isPlayer) {
            const log = this.buildCombatLog('', 'damageOverTime', event.target, damage);
            this.addToWipeLogs(log);
        }

        if (event.currentTick < event.totalTicks) {
            const damageOverTimeTickEvent = new DamageOverTimeEvent(
                this.simulationTime + DOT_TICK_INTERVAL,
                event.sourceRef,
                event.target,
                event.damage,
                event.totalTicks,
                event.currentTick + 1,
                event.combatStyleHrid,
                event.helpers
            );
            this.eventQueue.addEvent(damageOverTimeTickEvent);
        }

        if (targetWasAlive && event.target.combatDetails.currentHitpoints === 0) {
            this.eventQueue.clearEventsForUnit(event.target);
            this._finalizeDeath(event.target);
        }

        this.checkEncounterEnd();
    }

    processRegenTickEvent(_event) {
        const units = [...this.players];
        // Enemy regen is always 0 in game data — skip enemies

        for (const unit of units) {
            if (unit.combatDetails.currentHitpoints <= 0) {
                continue;
            }

            const hitpointRegen = Math.floor(
                unit.combatDetails.maxHitpoints * unit.combatDetails.combatStats.hpRegenPer10
            );
            const hitpointsAdded = unit.addHitpoints(hitpointRegen);
            this.simResult.addHitpointsGained(unit, 'regen', hitpointsAdded);

            const manapointRegen = Math.floor(
                unit.combatDetails.maxManapoints * unit.combatDetails.combatStats.mpRegenPer10
            );
            const manapointsAdded = unit.addManapoints(manapointRegen);
            this.simResult.addManapointsGained(unit, 'regen', manapointsAdded);

            // when oom check ability trigger
            if (unit.isOutOfMana) {
                const awaitCooldownEvent = new AwaitCooldownEvent(this.simulationTime, unit);
                this.eventQueue.addEvent(awaitCooldownEvent);
            }
        }

        const regenTickEvent = new RegenTickEvent(this.simulationTime + REGEN_TICK_INTERVAL);
        this.eventQueue.addEvent(regenTickEvent);
    }

    processCheckBuffExpirationEvent(event) {
        event.source.removeExpiredBuffs(this.simulationTime);
    }

    processStunExpirationEvent(event) {
        event.source.isStunned = false;
        this.addNextAttackEvent(event.source);
    }

    processBlindExpirationEvent(event) {
        event.source.isBlinded = false;
        this.addNextAttackEvent(event.source);
    }

    processSilenceExpirationEvent(event) {
        event.source.isSilenced = false;
    }

    /**
     * The curse a hit leaves on its target. Sources with different per-hit values combine as
     * max(existing, min(existing + perHit, perHit * 5)) (dev rule, 2026-12-06); while every hit so far came
     * from one per-hit value the value is perHit times the stack count, bit for bit what it always was.
     *
     * @private
     * @param {Object} source - The attacker applying the curse
     * @param {Object|null} previousEvent - The target's curse event before this hit
     * @param {Object} event - The new curse event, which carries the accumulated value
     * @returns {number} The curse buff's flat boost
     */
    _curseValue(source, previousEvent, event) {
        const perHit = source.combatDetails.combatStats.curse;
        const { value, uniform } = stackedDebuff(
            previousEvent,
            perHit,
            event.curseAmount,
            CurseExpirationEvent.maxCurseStacks,
            'curseValue'
        );
        event.curseValue = value;
        event.stackUniform = uniform;
        event.stackPerHit = perHit;
        return value;
    }

    /**
     * The weaken a hit leaves on its attacker; same rule as `_curseValue`.
     *
     * @private
     * @param {Object} target - The defender whose Weaken stat applies
     * @param {Object|null} previousEvent - The attacker's weaken event before this hit
     * @param {Object} event - The new weaken event, which carries the accumulated value
     * @returns {number} The weaken (a share, to be negated into the damage ratio)
     */
    _weakenValue(target, previousEvent, event) {
        const perHit = target.combatDetails.combatStats.weaken;
        const { value, uniform } = stackedDebuff(
            previousEvent,
            perHit,
            event.weakenAmount,
            WeakenExpirationEvent.maxWeakenStacks,
            'weakenValue'
        );
        event.weakenValue = value;
        event.stackUniform = uniform;
        event.stackPerHit = perHit;
        return value;
    }

    processCurseExpirationEvent(event) {
        event.source.removeExpiredBuffs(this.simulationTime);
    }

    processWeakenExpirationEvent(event) {
        event.source.removeExpiredBuffs(this.simulationTime);
    }

    processFuryExpirationEvent(event) {
        const source = event.source;
        // The timer was pushed back after this event was queued, which is the
        // normal case — every landed hit refreshes it. Re-arm for the new time
        // rather than expiring stacks the unit still has
        if (source.furyAmount > 0 && source.furyExpireTime > this.simulationTime) {
            const next = new FuryExpirationEvent(source.furyExpireTime, source.furyAmount, source);
            source.furyExpirationEvent = next;
            this.eventQueue.addEvent(next);
            return;
        }
        source.furyAmount = 0;
        source.furyExpireTime = 0;
        source.furyExpirationEvent = null;
        source.updateFuryBuffs(0, 0, 0, 0);
    }

    _processFuryUpdate(source, didHit) {
        const FURY_EXPIRE_TIME = 15000000000;
        const MAX_FURY_STACK = 5;

        const oldAmount = source.furyAmount;
        const newAmount = didHit ? Math.min(oldAmount + 1, MAX_FURY_STACK) : Math.floor(oldAmount / 2);

        source.furyAmount = newAmount;

        if (newAmount > 0) {
            source.furyExpireTime = this.simulationTime + FURY_EXPIRE_TIME;
            // The timer moves on every swing, and rewriting the queue each time
            // meant a scan and a fresh array per attack. The queued event checks
            // the clock when it fires and re-arms itself if the timer has moved,
            // so one event per fury streak is enough.
            //
            // `_heapIndex` goes to −1 when an event leaves the queue, which is
            // how a unit reset that cleared the queue is noticed without anyone
            // having to remember to clear a flag.
            const pending = source.furyExpirationEvent;
            if (!pending || pending._heapIndex < 0) {
                const expiry = new FuryExpirationEvent(source.furyExpireTime, newAmount, source);
                source.furyExpirationEvent = expiry;
                this.eventQueue.addEvent(expiry);
            }
        } else {
            source.furyExpireTime = 0;
        }

        // Only recalculate combat stats if stacks actually changed
        if (newAmount !== oldAmount) {
            source.updateFuryBuffs(
                newAmount,
                source.combatDetails.combatStats.fury,
                this.simulationTime,
                FURY_EXPIRE_TIME
            );
        } else if (newAmount > 0) {
            // A capped hit refreshes Fury's timer without changing its strength.
            // Keep the buff timestamps in sync: any unrelated buff expiry calls
            // removeExpiredBuffs(), which otherwise prunes Fury at its old time.
            for (const hrid of ['/buff_uniques/fury_accuracy', '/buff_uniques/fury_damage']) {
                const buff = source.combatBuffs?.[hrid];
                if (buff) buff.startTime = this.simulationTime;
            }
        }
    }

    processEnrageTickEvent(event) {
        if (!this.enemies) return;
        const maxEnrageStack = 10;
        this.enemies
            .filter((enemy) => enemy.combatDetails.currentHitpoints > 0)
            .forEach((enemy) => {
                // A missing or zero enrageTime means the monster never enrages;
                // dividing by it would floor to Infinity and jump straight to max stacks.
                if (!enemy.enrageTime) {
                    return;
                }
                const nowStack = Math.min(maxEnrageStack, Math.floor(event.encounterTime / enemy.enrageTime));

                if (nowStack <= 0) {
                    return;
                }

                const enrageDamageBuff = {
                    uniqueHrid: '/buff_uniques/enrage_damage',
                    typeHrid: '/buff_types/damage',
                    ratioBoost: nowStack * 0.1,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    startTime: '0001-01-01T00:00:00Z',
                    duration: ENRAGE_TICK_INTERVAL,
                };
                const enrageAccuracyBuff = {
                    uniqueHrid: '/buff_uniques/enrage_accuracy',
                    typeHrid: '/buff_types/accuracy',
                    ratioBoost: nowStack * 0.1,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    startTime: '0001-01-01T00:00:00Z',
                    duration: ENRAGE_TICK_INTERVAL,
                };
                enemy.addBuff(enrageDamageBuff, this.simulationTime, enemy);
                enemy.addBuff(enrageAccuracyBuff, this.simulationTime, enemy);

                this.simResult.maxEnrageStack = Math.max(this.simResult.maxEnrageStack, nowStack);
            });

        const enrageTickEvent = new EnrageTickEvent(
            this.simulationTime + ENRAGE_TICK_INTERVAL,
            event.encounterTime + ENRAGE_TICK_INTERVAL
        );
        this.eventQueue.addEvent(enrageTickEvent);
    }

    checkTriggers() {
        let triggeredSomething;

        do {
            triggeredSomething = false;

            for (const player of this.players) {
                if (player.combatDetails.currentHitpoints > 0) {
                    if (this.checkTriggersForUnit(player, this.players, this.enemies)) {
                        triggeredSomething = true;
                    }
                }
            }

            if (this.enemies) {
                for (const enemy of this.enemies) {
                    if (enemy.combatDetails.currentHitpoints > 0) {
                        if (this.checkTriggersForUnit(enemy, this.enemies, this.players)) {
                            triggeredSomething = true;
                        }
                    }
                }
            }
        } while (triggeredSomething);
    }

    checkTriggersForUnit(unit, friendlies, enemies) {
        // Still fatal, unlike the unknown-mechanic paths above. This is not the
        // game having grown a feature the engine has not learned — it is the
        // engine's own bookkeeping being wrong, and a corpse that goes on eating
        // and casting poisons every number downstream of it.
        if (unit.combatDetails.currentHitpoints <= 0) {
            throw new Error('Checking triggers for a dead unit');
        }

        // A stunned unit eats and drinks nothing (Consumable.shouldTrigger refuses every slot)
        if (unit.isStunned) return false;

        // The target is worked out at the first filled slot: monsters have none, and this is asked of every unit
        // after every event
        let triggeredSomething = false;
        let target;
        for (let kind = 0; kind < 2; kind++) {
            const slots = kind === 0 ? unit.food : unit.drinks;
            for (let i = 0; i < slots.length; i++) {
                const consumable = slots[i];
                if (!consumable) continue;
                if (target === undefined) target = CombatUtilities.getTarget(enemies);
                if (
                    consumable.shouldTrigger(this.simulationTime, unit, target, friendlies, enemies) &&
                    this.tryUseConsumable(unit, consumable)
                ) {
                    triggeredSomething = true;
                }
            }
        }

        return triggeredSomething;
    }

    tryUseConsumable(source, consumable) {
        if (source.combatDetails.currentHitpoints <= 0) {
            return false;
        }

        consumable.lastUsed = this.simulationTime;
        let consumeCooldown = consumable.cooldownDuration;
        if (source.combatDetails.combatStats.drinkConcentration > 0 && consumable.catagoryHrid.includes('drink')) {
            consumeCooldown = consumeCooldown / (1 + source.combatDetails.combatStats.drinkConcentration);
        } else if (source.combatDetails.combatStats.foodHaste > 0 && consumable.catagoryHrid.includes('food')) {
            consumeCooldown = consumeCooldown / (1 + source.combatDetails.combatStats.foodHaste);
        }
        const cooldownReadyEvent = new CooldownReadyEvent(this.simulationTime + consumeCooldown);
        this.eventQueue.addEvent(cooldownReadyEvent);

        this.simResult.addConsumableUse(source, consumable);

        if (consumable.recoveryDuration === 0) {
            if (consumable.hitpointRestore > 0) {
                const hitpointsAdded = source.addHitpoints(consumable.hitpointRestore);
                this.simResult.addHitpointsGained(source, consumable.hrid, hitpointsAdded);
                this.recordHealLog(source, consumable.hrid, source, hitpointsAdded);
            }

            if (consumable.manapointRestore > 0) {
                const manapointsAdded = source.addManapoints(consumable.manapointRestore);
                this.simResult.addManapointsGained(source, consumable.hrid, manapointsAdded);

                // when oom check ability trigger
                if (source.isOutOfMana) {
                    const awaitCooldownEvent = new AwaitCooldownEvent(this.simulationTime, source);
                    this.eventQueue.addEvent(awaitCooldownEvent);
                }
            }
        } else {
            const consumableTickEvent = new ConsumableTickEvent(
                this.simulationTime + HOT_TICK_INTERVAL,
                source,
                consumable,
                consumable.recoveryDuration / HOT_TICK_INTERVAL,
                1
            );
            this.eventQueue.addEvent(consumableTickEvent);
        }

        for (const buff of consumable.buffs) {
            // Flat objects, so a spread is the same copy structuredClone makes
            // and fifty times quicker — this one runs on every drink tick
            const currentBuff = { ...buff };
            if (source.combatDetails.combatStats.drinkConcentration > 0 && consumable.catagoryHrid.includes('drink')) {
                currentBuff.ratioBoost *= 1 + source.combatDetails.combatStats.drinkConcentration;
                currentBuff.flatBoost *= 1 + source.combatDetails.combatStats.drinkConcentration;
                currentBuff.duration = currentBuff.duration / (1 + source.combatDetails.combatStats.drinkConcentration);
            }
            source.addBuff(currentBuff, this.simulationTime, source);
            const checkBuffExpirationEvent = new CheckBuffExpirationEvent(
                this.simulationTime + currentBuff.duration,
                source
            );
            this.eventQueue.addEvent(checkBuffExpirationEvent);
        }

        return true;
    }

    canUseAbility(source, ability, oomCheck) {
        if (source.combatDetails.currentHitpoints <= 0) {
            return false;
        }

        if (source.combatDetails.currentManapoints < ability.manaCost) {
            if (source.isPlayer && oomCheck) {
                this.simResult.addRanOutOfManaCount(source, true, this.simulationTime);
                const haste = source.combatDetails.combatStats.abilityHaste;
                const period = haste > 0 ? (ability.cooldownDuration * 100) / (100 + haste) : ability.cooldownDuration;
                this.simResult.addCastRefused(source, ability, this.simulationTime, period || 0);
            }
            return false;
        }
        if (source.isPlayer && oomCheck) {
            this.simResult.addRanOutOfManaCount(source, false, this.simulationTime);
        }
        return true;
    }

    /**
     * Start charging a charged ability (Dragonbreath, 2026-12-04 patch; new rules only). Its cooldown starts now
     * and the cast lands when `event` fires, as a charged cast. A stun or silence on the caster before then removes
     * the event the way it cancels any cast: the breath is lost and its cooldown keeps running from this start, so
     * there is no instant re-charge. Both measured by a sim author over ~4 h and 396 breath hits on the test server.
     *
     * No mana is paid here: the start only checks the caster can afford it (canUseAbility, before this is called).
     * The 100 is paid when the breath lands (tryUseAbility), so an interrupted breath spends none. Measured live
     * 2026-12-04: every landing showed -100 at landing (369/369), no drop at any charge start, and 0 of 62 stunned
     * or silenced breaths spent mana.
     *
     * @private
     * @param {Object} source - The caster
     * @param {Object} ability - The charged ability
     * @param {Object} event - Its AbilityCastEndEvent, about to be queued
     */
    _beginCharge(source, ability, event) {
        ability.lastUsed = this.simulationTime;
        event.charged = true;
        source.chargingCast = event;
    }

    /**
     * Spend a cast's mana, and count it for a player.
     * @private
     * @param {Object} source - The caster
     * @param {Object} ability - The ability cast
     * @param {number} [cost] - What is spent, when not the ability's full cost (a charged cast landing short)
     */
    _payAbilityMana(source, ability, cost = ability.manaCost) {
        if (source.isPlayer) {
            this.simResult.addCastMade(source, ability);
            if (source.abilityManaCosts.has(ability.hrid)) {
                source.abilityManaCosts.set(ability.hrid, source.abilityManaCosts.get(ability.hrid) + cost);
            } else {
                source.abilityManaCosts.set(ability.hrid, cost);
            }
        }

        source.combatDetails.currentManapoints -= cost;
    }

    /**
     * Land a cast.
     * @param {Object} source - The caster
     * @param {Object} ability - The ability
     * @param {boolean} [charged] - A charged cast landing (see _beginCharge): its mana is paid now, at the landing
     * @returns {boolean} Whether it was cast
     */
    tryUseAbility(source, ability, charged = false) {
        if (charged) {
            source.chargingCast = null;
            if (source.combatDetails.currentHitpoints <= 0) return false;
            // The charge's start checked the caster could afford it. Should its mana have dropped below the cost
            // since (nothing in the sim drains a caster's mana but its own casts), the breath still lands and spends what is
            // there, never going below 0. UNMEASURED: the game might cancel the breath instead; landing keeps a
            // started charge's outcome the same as in every case that was measured.
            const cost = Math.min(ability.manaCost, Math.max(0, source.combatDetails.currentManapoints));
            this._payAbilityMana(source, ability, cost);
        } else {
            if (!this.canUseAbility(source, ability, true)) {
                return false;
            }
            this._payAbilityMana(source, ability);
            ability.lastUsed = this.simulationTime;
        }
        // A charged cast keeps the lastUsed its charge's start set: the cooldown runs from the start

        if (this.zone?.isDungeon && source.isPlayer) {
            // First living enemy is what a single-target effect will pick;
            // getTarget draws no random numbers, so logging cannot move the run
            const single = ability.abilityEffects?.some((effect) => effect.targetType === 'enemy');
            const castTarget = single ? CombatUtilities.getTarget(this.enemies) : null;
            const cast = {
                kind: 'cast',
                time: this.simulationTime,
                wave: this.zone.encountersKilled - 1,
                source: source.hrid || 'UNKNOWN_SOURCE',
                ability: ability.hrid,
            };
            if (castTarget) cast.target = castTarget.hrid;
            this.addToWipeSupport(cast);
        }

        const todoAbilities = [ability];

        if (source.combatDetails.combatStats.blaze > 0 && random() < source.combatDetails.combatStats.blaze) {
            const blaze = new Ability('blaze');
            // Dev rule (2026-12-06): Blaze gets no Ability Damage bonus and cannot be parried
            for (const effect of blaze.abilityEffects) effect.isBlaze = true;
            todoAbilities.push(blaze);
        }

        if (source.combatDetails.combatStats.bloom > 0 && random() < source.combatDetails.combatStats.bloom) {
            todoAbilities.push(new Ability('bloom'));
        }

        for (const todoAbility of todoAbilities) {
            // What this cast's damage effects dealt, for a later buff effect of the same cast that scales with it
            // (Shield Bash's armor and resistance buff, 2026-12-04)
            let castDamage = 0;
            for (const abilityEffect of todoAbility.abilityEffects) {
                switch (abilityEffect.effectType) {
                    case '/ability_effect_types/buff':
                        this.processAbilityBuffEffect(source, todoAbility, abilityEffect, castDamage);
                        break;
                    case '/ability_effect_types/damage':
                        castDamage += this.processAbilityDamageEffect(source, todoAbility, abilityEffect) || 0;
                        break;
                    case '/ability_effect_types/heal':
                        this.processAbilityHealEffect(source, todoAbility, abilityEffect);
                        break;
                    case '/ability_effect_types/spend_hp':
                        this.processAbilitySpendHpEffect(source, todoAbility, abilityEffect);
                        break;
                    case '/ability_effect_types/revive':
                        this.processAbilityReviveEffect(source, todoAbility, abilityEffect);
                        break;
                    case '/ability_effect_types/promote': {
                        this.eventQueue.clearEventsForUnit(source);
                        const promotedMonster = this.processAbilityPromoteEffect(source, todoAbility, abilityEffect);
                        promotedMonster.reset(this.simulationTime);
                        // Dev rule (2026-12-06): the replacement starts with the pawn's HP% and MP% (floored;
                        // reset() already gave it fresh cooldowns). A living pawn keeps 1 HP at least.
                        {
                            const pawn = source.combatDetails;
                            const promoted = promotedMonster.combatDetails;
                            const hpFraction = pawn.maxHitpoints > 0 ? pawn.currentHitpoints / pawn.maxHitpoints : 1;
                            const mpFraction = pawn.maxManapoints > 0 ? pawn.currentManapoints / pawn.maxManapoints : 1;
                            promoted.currentHitpoints = Math.max(1, Math.floor(hpFraction * promoted.maxHitpoints));
                            promoted.currentManapoints = Math.floor(mpFraction * promoted.maxManapoints);
                        }
                        const enemyIndex = this.enemies.indexOf(source);
                        if (enemyIndex !== -1) {
                            this.enemies[enemyIndex] = promotedMonster;
                            this.simResult.updateTimeSpentAlive(source.hrid, false, this.simulationTime);
                            this.simResult.updateTimeSpentAlive(promotedMonster.hrid, true, this.simulationTime);
                        }
                        source = promotedMonster;
                        this.addNextAttackEvent(source);
                        break;
                    }
                    default:
                        // Skipping one effect of one ability costs the damage or
                        // healing that effect would have done; throwing costs
                        // every number in the run
                        recordUnknown('ability effect type', abilityEffect.effectType, todoAbility.hrid);
                        break;
                }
            }
        }

        if (source.combatDetails.combatStats.ripple > 0 && random() < source.combatDetails.combatStats.ripple) {
            const manapointsAdded = source.addManapoints(10);
            this.simResult.addManapointsGained(source, 'ripple', manapointsAdded);
            // Gate and floor both on the haste-scaled cooldown — the same value
            // Ability.shouldTrigger() checks readiness against — rather than the
            // raw cooldownDuration. (Provably output-neutral either way: the
            // floor only ever caps how far lastUsed is pushed back, and once
            // elapsed + 2s clears the scaled cooldown the ability reads as ready
            // regardless of which duration capped it; a mismatched raw floor
            // never flips that boolean. Unified anyway so the two cooldown reads
            // in this method can't drift out of sync by accident.)
            const haste = source.combatDetails.combatStats.abilityHaste;
            for (const ab of source.abilities) {
                // `Number.isFinite` rather than truthiness: the only value the
                // two disagree on is the legitimate timestamp 0, which a cast
                // finishing at simulation time zero would carry. Hardening, not
                // an observed bug -- reaching it needs an ability with
                // castDuration 0, and no such ability is known.
                if (ab && Number.isFinite(ab.lastUsed)) {
                    const scaledCooldown =
                        haste > 0 ? (ab.cooldownDuration * 100) / (100 + haste) : ab.cooldownDuration;
                    const remainingCooldown = ab.lastUsed + scaledCooldown - this.simulationTime;
                    if (remainingCooldown > 0) {
                        ab.lastUsed = Math.max(ab.lastUsed - ONE_SECOND * 2, this.simulationTime - scaledCooldown);
                    }
                }
            }
        }

        this.addNextAttackEvent(source);

        // Could die from reflect damage
        if (source.combatDetails.currentHitpoints === 0) {
            this.eventQueue.clearEventsForUnit(source);
            this._finalizeDeath(source);
        }

        this.checkEncounterEnd();

        return true;
    }

    /**
     * A special ability's buff can scale with the caster's skill level. Returns a
     * scaled clone when the buff carries that scaling, and the buff unchanged
     * otherwise — so an ordinary buff is added byte-for-byte as before. Both the
     * allAllies and self branches route through this so they can never drift.
     * @param {Object} source - The caster; its combatDetails supply the skill level.
     * @param {Object} ability - The ability applying the buff (isSpecialAbility gate).
     * @param {Object} buff - The buff definition.
     * @returns {Object} The scaled clone, or the original buff when no scaling applies.
     */
    scaledBuff(source, ability, buff) {
        // combatDetails tracks only stamina/intelligence/attack/melee/defense/
        // ranged/magic levels; a buff may still name a combat skill outside that
        // set (e.g. /skills/power, whose level combatDetails folds into melee).
        // An unresolved level is undefined, and undefined * perSkillLevel is NaN,
        // which the multiply below would smear onto flatBoost and ratioBoost and
        // silently poison the buffed stat for the whole fight. No resolvable
        // level means no scaling (a null multiplier): return the buff unchanged,
        // exactly as the pre-scaling self branch delivered it. The multiplier is
        // shared with the "is inactive" trigger's comparison (Trigger), which
        // must compute exactly what this stores.
        const multiplier = skillLevelMultiplier(source, ability.isSpecialAbility, buff);
        if (multiplier === null) {
            return buff;
        }
        const currentBuff = { ...buff };
        currentBuff.flatBoost *= multiplier;
        currentBuff.ratioBoost *= multiplier;
        return currentBuff;
    }

    processAbilityBuffEffect(source, ability, abilityEffect, castDamage = 0) {
        if (abilityEffect.targetType === 'allAllies') {
            const targets = source.isPlayer ? this.players : this.enemies;
            for (const target of targets.filter((unit) => unit && unit.combatDetails.currentHitpoints > 0)) {
                for (const definition of abilityEffect.buffs) {
                    const buff = perDamageBuff(definition, castDamage);
                    if (!buff) continue;
                    target.addBuff(this.scaledBuff(source, ability, buff), this.simulationTime, source);
                    const checkBuffExpirationEvent = new CheckBuffExpirationEvent(
                        this.simulationTime + buff.duration,
                        target
                    );
                    this.eventQueue.addEvent(checkBuffExpirationEvent);
                }
            }
            return;
        }

        if (abilityEffect.targetType !== 'self') {
            recordUnknown('buff ability target type', abilityEffect.targetType, ability.hrid);
            return;
        }

        for (const definition of abilityEffect.buffs) {
            const buff = perDamageBuff(definition, castDamage);
            if (!buff) continue;
            source.addBuff(this.scaledBuff(source, ability, buff), this.simulationTime, source);
            const checkBuffExpirationEvent = new CheckBuffExpirationEvent(this.simulationTime + buff.duration, source);
            this.eventQueue.addEvent(checkBuffExpirationEvent);
        }
    }

    processAbilityDamageEffect(source, ability, abilityEffect) {
        let targets;
        switch (abilityEffect.targetType) {
            case 'enemy':
            case 'allEnemies':
                targets = source.isPlayer ? this.enemies : this.players;
                break;
            default:
                recordUnknown('damage ability target type', abilityEffect.targetType, ability.hrid);
                targets = null;
                break;
        }

        if (!targets) {
            return;
        }

        const overkillPool = this._openOverkillPool(source);
        // What the cast's own hits dealt (not a parry's counter, not an Echo), returned for a per-damage buff
        let dealt = 0;
        const avoidTarget = [];
        // Who this cast struck (not parried), for Echo below
        const hitTargets = [];
        let wasParried = false;

        // An ability with no cooldown is cast as often as cast speed allows; a Blaze comes with some other cast
        const pace = ability.cooldownDuration === 0 && !abilityEffect.isBlaze ? 'cast' : null;

        // Blaze cannot be parried (2026-12-06 dev rule)
        let isSkipParry = Boolean(abilityEffect.isBlaze);

        for (let target of targets.filter((unit) => unit && unit.combatDetails.currentHitpoints > 0)) {
            let parryTarget;
            if (!isSkipParry) {
                parryTarget = this.checkParry(targets);
                isSkipParry = true; // parry check only once on first target
            }

            if (parryTarget) {
                const tempTarget = source;
                const tempSource = parryTarget;

                const attackResult = this._processAttack(tempSource, tempTarget, null);

                this.simResult.addAttack(
                    tempSource,
                    tempTarget,
                    'parry',
                    attackResult.didHit ? attackResult.damageDone : 'miss',
                    attackResult.didHit && attackResult.isCrit
                );

                if (attackResult.lifeStealHeal > 0) {
                    this.simResult.addHitpointsGained(tempSource, 'lifesteal', attackResult.lifeStealHeal);
                    this.recordHealLog(tempSource, 'lifesteal', tempSource, attackResult.lifeStealHeal);
                }
                this._processParryHeal(tempSource);

                if (attackResult.manaLeechMana > 0) {
                    this.simResult.addManapointsGained(tempSource, 'manaLeech', attackResult.manaLeechMana);
                }

                if (attackResult.thornDamageDone > 0) {
                    this.simResult.addAttack(
                        tempTarget,
                        tempSource,
                        attackResult.thornType,
                        attackResult.thornDamageDone
                    );
                }
                if (tempTarget.combatDetails.combatStats.retaliation > 0) {
                    this.simResult.addAttack(
                        tempTarget,
                        tempSource,
                        'retaliation',
                        attackResult.retaliationDamageDone > 0 ? attackResult.retaliationDamageDone : 'miss'
                    );
                }

                if (tempTarget.combatDetails.currentHitpoints === 0) {
                    this.eventQueue.clearEventsForUnit(tempTarget);
                    this._finalizeDeath(tempTarget);
                }

                // Could die from reflect damage
                if (
                    tempSource.combatDetails.currentHitpoints === 0 &&
                    (attackResult.thornDamageDone !== 0 || attackResult.retaliationDamageDone !== 0)
                ) {
                    this.eventQueue.clearEventsForUnit(tempSource);
                    this._finalizeDeath(tempSource);
                }
            } else {
                targets = targets.filter(
                    (unit) => unit && !avoidTarget.includes(unit.hrid) && unit.combatDetails.currentHitpoints > 0
                );
                if (!source.isPlayer && targets.length > 0 && abilityEffect.targetType === 'enemy') {
                    target = pickByThreat(targets);
                    avoidTarget.push(target.hrid);
                }
                if (targets.length <= 0) {
                    break;
                }

                const attackResult = this._processAttack(source, target, abilityEffect, null, pace);
                // Read before the next hit shares itself out
                const helpers =
                    this.damageCredit && abilityEffect.damageOverTimeRatio > 0 ? this.damageCredit.lastShares() : null;
                hitTargets.push(target);
                if (attackResult.didHit) dealt += attackResult.damageDone;

                if (this.zone.isDungeon && target.isPlayer && attackResult.didHit && attackResult.damageDone > 0) {
                    const log = this.generateCombatLog(source, ability.hrid, target, attackResult);
                    this.addToWipeLogs(log);
                }

                if (attackResult.hpDrain > 0) {
                    this.simResult.addHitpointsGained(source, ability.hrid, attackResult.hpDrain);
                    this.recordHealLog(source, ability.hrid, source, attackResult.hpDrain);
                }

                if (attackResult.didHit && abilityEffect.buffs) {
                    for (const buff of abilityEffect.buffs) {
                        target.addBuff(buff, this.simulationTime, source);
                        const checkBuffExpirationEvent = new CheckBuffExpirationEvent(
                            this.simulationTime + buff.duration,
                            target
                        );
                        this.eventQueue.addEvent(checkBuffExpirationEvent);
                    }
                }

                if (abilityEffect.damageOverTimeRatio > 0 && attackResult.damageDone > 0) {
                    const damageOverTimeEvent = new DamageOverTimeEvent(
                        this.simulationTime + DOT_TICK_INTERVAL,
                        source,
                        target,
                        attackResult.damageDone * abilityEffect.damageOverTimeRatio,
                        abilityEffect.damageOverTimeDuration / DOT_TICK_INTERVAL,
                        1,
                        abilityEffect.combatStyleHrid,
                        helpers
                    );
                    this.eventQueue.addEvent(damageOverTimeEvent);
                }

                if (
                    attackResult.didHit &&
                    abilityEffect.stunChance > 0 &&
                    random() < (abilityEffect.stunChance * 100) / (100 + target.combatDetails.combatStats.tenacity)
                ) {
                    target.isStunned = true;
                    target.stunExpireTime = this.simulationTime + abilityEffect.stunDuration;
                    // Clear all 3 event types via indexed lookups instead of O(n) clearMatching
                    this.eventQueue.clearByTypeAndSource(AutoAttackEvent.type, target);
                    this.eventQueue.clearByTypeAndSource(AbilityCastEndEvent.type, target);
                    this.eventQueue.clearByTypeAndSource(StunExpirationEvent.type, target);
                    const stunExpirationEvent = new StunExpirationEvent(target.stunExpireTime, target);
                    this.eventQueue.addEvent(stunExpirationEvent);
                }

                if (
                    attackResult.didHit &&
                    abilityEffect.blindChance > 0 &&
                    random() < (abilityEffect.blindChance * 100) / (100 + target.combatDetails.combatStats.tenacity)
                ) {
                    target.isBlinded = true;
                    target.blindExpireTime = this.simulationTime + abilityEffect.blindDuration;
                    this.eventQueue.clearByTypeAndSource(BlindExpirationEvent.type, target);
                    const cancelledSwing = this.eventQueue.getByTypeAndSource(AutoAttackEvent.type, target);
                    if (this.eventQueue.clearByTypeAndSource(AutoAttackEvent.type, target)) {
                        // Nothing is evaluated at the blind-hit time: the
                        // unit's turn was the cancelled swing's due time, so a
                        // ready ability must not cast before it. The first
                        // wake keeps that due time (later wakes are at the
                        // attack interval) and the wake dispatcher runs the
                        // ability loop then. A wake with another meaning
                        // (mana restoration) is left alone; it re-enters
                        // addNextAttackEvent and reaches the blind branch.
                        const wake = this.eventQueue.getByTypeAndSource(AwaitCooldownEvent.type, target);
                        if (!wake || wake.blindWake) {
                            this.eventQueue.clearByTypeAndSource(AwaitCooldownEvent.type, target);
                            this.eventQueue.addEvent(new AwaitCooldownEvent(cancelledSwing.time, target, true));
                        }
                    }
                    const blindExpirationEvent = new BlindExpirationEvent(target.blindExpireTime, target);
                    this.eventQueue.addEvent(blindExpirationEvent);
                }

                if (
                    attackResult.didHit &&
                    abilityEffect.silenceChance > 0 &&
                    random() < (abilityEffect.silenceChance * 100) / (100 + target.combatDetails.combatStats.tenacity)
                ) {
                    target.isSilenced = true;
                    target.silenceExpireTime = this.simulationTime + abilityEffect.silenceDuration;
                    this.eventQueue.clearByTypeAndSource(SilenceExpirationEvent.type, target);
                    if (this.eventQueue.clearByTypeAndSource(AbilityCastEndEvent.type, target)) {
                        this.addNextAttackEvent(target);
                    }
                    const silenceExpirationEvent = new SilenceExpirationEvent(target.silenceExpireTime, target);
                    this.eventQueue.addEvent(silenceExpirationEvent);
                }

                if (attackResult.didHit && source.combatDetails.combatStats.curse > 0) {
                    const curseExpireTime = 15000000000;
                    const currentCurseEvent = this.eventQueue.getByTypeAndSource(CurseExpirationEvent.type, target);
                    let currentCurseAmount = 0;
                    if (currentCurseEvent) currentCurseAmount = currentCurseEvent.curseAmount;
                    this.eventQueue.clearByTypeAndSource(CurseExpirationEvent.type, target);

                    const curseExpirationEvent = new CurseExpirationEvent(
                        this.simulationTime + curseExpireTime,
                        currentCurseAmount,
                        target
                    );
                    const curseBuff = {
                        uniqueHrid: '/buff_uniques/curse',
                        typeHrid: '/buff_types/damage_taken',
                        ratioBoost: 0,
                        ratioBoostLevelBonus: 0,
                        flatBoost: this._curseValue(source, currentCurseEvent, curseExpirationEvent),
                        flatBoostLevelBonus: 0,
                        startTime: '0001-01-01T00:00:00Z',
                        duration: curseExpireTime,
                    };
                    target.addBuff(curseBuff, this.simulationTime, source);
                    this.eventQueue.addEvent(curseExpirationEvent);
                }

                if (target.combatDetails.combatStats.weaken > 0) {
                    const weakenExpireTime = 15000000000;
                    const currentWeakenEvent = this.eventQueue.getByTypeAndSource(WeakenExpirationEvent.type, source);
                    let weakenAmount = 0;
                    if (currentWeakenEvent) weakenAmount = currentWeakenEvent.weakenAmount;
                    this.eventQueue.clearByTypeAndSource(WeakenExpirationEvent.type, source);
                    const weakenExpirationEvent = new WeakenExpirationEvent(
                        this.simulationTime + weakenExpireTime,
                        weakenAmount,
                        source
                    );
                    const weakenBuff = {
                        uniqueHrid: '/buff_uniques/weaken',
                        typeHrid: '/buff_types/damage',
                        ratioBoost: -1 * this._weakenValue(target, currentWeakenEvent, weakenExpirationEvent),
                        ratioBoostLevelBonus: 0,
                        flatBoost: 0,
                        flatBoostLevelBonus: 0,
                        startTime: '0001-01-01T00:00:00Z',
                        duration: weakenExpireTime,
                    };
                    source.addBuff(weakenBuff, this.simulationTime, target);
                    this.eventQueue.addEvent(weakenExpirationEvent);
                }

                if (source.combatDetails.combatStats.fury > 0) {
                    this._processFuryUpdate(source, attackResult.didHit);
                }

                this.simResult.addAttack(
                    source,
                    target,
                    ability.hrid,
                    attackResult.didHit ? attackResult.damageDone : 'miss',
                    attackResult.didHit && attackResult.isCrit
                );

                if (attackResult.thornDamageDone > 0) {
                    this.simResult.addAttack(target, source, attackResult.thornType, attackResult.thornDamageDone);
                }
                if (this.zone.isDungeon && attackResult.thornDamageDone > 0 && source.isPlayer) {
                    const log = this.buildCombatLog(
                        target,
                        attackResult.thornType,
                        source,
                        attackResult.thornDamageDone
                    );
                    this.addToWipeLogs(log);
                }

                // A Dragonbreath strikes nothing back (`noReflect`), so it must not log a retaliation miss
                if (target.combatDetails.combatStats.retaliation > 0 && !attackResult.noReflect) {
                    this.simResult.addAttack(
                        target,
                        source,
                        'retaliation',
                        attackResult.retaliationDamageDone > 0 ? attackResult.retaliationDamageDone : 'miss'
                    );
                }
                if (this.zone.isDungeon && attackResult.retaliationDamageDone > 0 && source.isPlayer) {
                    const log = this.buildCombatLog(target, 'retaliation', source, attackResult.retaliationDamageDone);
                    this.addToWipeLogs(log);
                }

                if (target.combatDetails.currentHitpoints === 0) {
                    this.eventQueue.clearEventsForUnit(target);
                    this._finalizeDeath(target);
                }

                if (attackResult.didHit && abilityEffect.pierceChance > random()) {
                    continue;
                }
            }

            if (parryTarget) {
                wasParried = true;
                break;
            }

            if (abilityEffect.targetType === 'enemy') {
                break;
            }
        }

        if (!wasParried) this._processEcho(source, ability.hrid, abilityEffect, hitTargets, pace);
        this._closeOverkillPool(source, overkillPool);
        return dealt;
    }

    /**
     * Overkill (talisman): start gathering what one attack carries past its targets' last hitpoints. Every kill of
     * an area cast (or a pierce, or the echo that follows) adds to one pool, banked into the store when the attack
     * is done, so the whole sum lands on the next direct hit rather than spilling into the cast's next target (the
     * game's dev, 2026-11-18). A unit without the mechanic gets no pool and nothing changes for it.
     *
     * @private
     * @param {Object} source - The attacker
     * @returns {{amount: number}|null} The pool, to hand to `_closeOverkillPool`
     */
    _openOverkillPool(source) {
        if (!(source?.talismanMechanics?.overkill > 0)) return null;
        const pool = { amount: 0 };
        source.overkillPool = pool;
        return pool;
    }

    /**
     * Bank an attack's gathered overkill. A source that died during its own attack (thorns, retaliation) has
     * already lost its store, and the pool goes with it.
     *
     * @private
     * @param {Object} source - The attacker
     * @param {{amount: number}|null} pool - From `_openOverkillPool`
     */
    _closeOverkillPool(source, pool) {
        if (!pool) return;
        if (source.overkillPool === pool) source.overkillPool = null;
        if (pool.amount > 0 && source.combatDetails.currentHitpoints > 0) {
            source.overkillStore = (source.overkillStore || 0) + pool.amount;
        }
    }

    /**
     * One attack, plus the talisman state it sets off: Fortify stacks on the player attacked (on a landed hit under
     * the old rule; on every enemy attack, hit or miss, under the 2026-12-06 test patch). The only way the engine
     * resolves an auto attack, a parry or an ability hit.
     *
     * @private
     * @param {Object} source - Attacking unit
     * @param {Object} target - Defending unit
     * @param {Object|null} abilityEffect - Ability effect, or null for an auto attack
     * @param {Object|null} [options] - Passed to `CombatUtilities.processAttack`
     * @param {'auto'|'cast'|null} [pace] - What decides how often this attack happens (see DamageCredit)
     * @returns {Object} The attack result
     */
    _processAttack(source, target, abilityEffect, options = null, pace = null) {
        // A window that has run out is gone before this hit is mitigated, whether or not its expiry event has fired
        if (target.fortifyStacks > 0 && target.fortifyExpireTime <= this.simulationTime) {
            target.removeExpiredBuffs(this.simulationTime);
        }
        const attackResult = CombatUtilities.processAttack(source, target, abilityEffect, this.taskDamageMode, options);
        if (this.damageCredit) {
            this.damageCredit.attack(source, target, abilityEffect, attackResult, pace);
        }
        const newRules = dragonPlanetRules();
        // 2026-12-06 test patch: "gains a stack every time an enemy attacks you, instead of when taking damage"
        const fortifies = newRules ? !source.isPlayer : attackResult.didHit;
        if (fortifies && target.isPlayer) this._applyFortify(target, newRules);
        if (newRules) this._applyExpose(source, target);
        return attackResult;
    }

    /**
     * Provoke's expose (2026-12-04 patch): an enemy that attacks a unit holding an expose buff has its armor and
     * every elemental resistance cut by min(cap, buff ratio x the holder's Overall Resistance / 100) for 6 s. The
     * ratio is the data's 0.04 + 0.0004 per level, the cap its ratioBoostCap (0.5). Measured at the cap only.
     * Applied after the attack resolves, on a miss as well as a hit ("when attacked"); neither choice is measured.
     * Each holder keeps one expose on an attacker: a new one (weaker after the holder's OR dropped) replaces its own
     * previous one at once, while exposes from different holders coexist and the strongest applies (see addBuff).
     *
     * @private
     * @param {Object} attacker - The unit that attacked
     * @param {Object} holder - The unit attacked
     */
    _applyExpose(attacker, holder) {
        if (attacker === holder || attacker.isPlayer === holder.isPlayer) return;
        if (attacker.combatDetails.currentHitpoints <= 0 || holder.combatDetails.currentHitpoints <= 0) return;
        if (holder.lacksExpose?.()) return;
        for (const key in holder.combatBuffs) {
            const buff = holder.combatBuffs[key];
            if (buff.typeHrid !== '/buff_types/expose' || !(buff.ratioBoost > 0)) continue;
            let fraction = (buff.ratioBoost * CombatUtilities.overallResistance(holder)) / 100;
            if (buff.ratioBoostCap > 0) fraction = Math.min(buff.ratioBoostCap, fraction);
            if (!(fraction > 0)) continue;
            attacker.addBuff(
                {
                    uniqueHrid: buff.uniqueHrid + '_on_attacker',
                    typeHrid: EXPOSED_BUFF_TYPE,
                    ratioBoost: -fraction,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    duration: EXPOSE_DURATION,
                },
                this.simulationTime,
                holder
            );
            this.eventQueue.addEvent(new CheckBuffExpirationEvent(this.simulationTime + EXPOSE_DURATION, attacker));
        }
    }

    /**
     * Fortify (talisman): a landed hit on the wearer adds a stack (up to 4) and restarts the 5 s window; every stack
     * expires together. Each stack adds the scaled value to armor and the three elemental resistances. Under the
     * 2026-12-06 test patch any enemy attack adds the stack and the cap is 3; the stack still lands after the
     * attack resolves, so it never mitigates the attack that raised it.
     *
     * @private
     * @param {Object} target - The player who was attacked
     * @param {boolean} [newRules] - dragonPlanetRules(), read by the caller
     */
    _applyFortify(target, newRules = dragonPlanetRules()) {
        const value = target.talismanMechanics?.fortify;
        if (!(value > 0) || target.combatDetails.currentHitpoints <= 0) return;
        const now = this.simulationTime;
        const live = target.fortifyStacks > 0 && target.fortifyExpireTime > now;
        const cap = newRules ? FORTIFY_MAX_STACKS_NEW : FORTIFY_MAX_STACKS;
        target.fortifyStacks = Math.min(cap, (live ? target.fortifyStacks : 0) + 1);
        target.fortifyExpireTime = now + FORTIFY_DURATION;
        target.setFortifyBuffs(target.fortifyStacks, value, now, FORTIFY_DURATION);
        this.eventQueue.addEvent(new CheckBuffExpirationEvent(target.fortifyExpireTime, target));
    }

    /**
     * Echo (talisman): a damage cast repeats once, with the Echo chance, as a
     * second hit at half damage on every target it struck that is still standing. The repeat rolls its own accuracy
     * and crit, goes through the normal damage path (so Smite, Shatter and Overkill apply), is credited to the same
     * ability, and does not itself echo or repeat the attack's side effects (stun, DoT, buffs,
     * thorns, retaliation, life steal, mana leech, curse, fury). An attack that killed its target does not echo.
     * Parries and thorns never echo, and neither do auto attacks (measured 2026-11-18, #1036). Heals echo too: see `_processHealEcho`.
     *
     * @private
     * @param {Object} source - The attacker
     * @param {string} label - The ability hrid the echo is credited to
     * @param {Object|null} abilityEffect - The damage effect
     * @param {Array<Object>} hitTargets - The units the attack struck
     * @param {'cast'|null} [pace] - As the cast's own (see DamageCredit)
     */
    _processEcho(source, label, abilityEffect, hitTargets, pace = null) {
        const echo = source.talismanMechanics?.echo;
        if (!(echo > 0) || hitTargets.length === 0) return;
        // Thorns or retaliation may have just put the caster down; a dead caster does not echo
        if (source.combatDetails.currentHitpoints <= 0) return;
        const standing = hitTargets.filter((unit) => unit.combatDetails.currentHitpoints > 0);
        if (standing.length === 0 || !(random() < echo)) return;
        for (const target of standing) {
            const attackResult = CombatUtilities.processAttack(source, target, abilityEffect, this.taskDamageMode, {
                damageScale: ECHO_DAMAGE_SCALE,
                isEcho: true,
            });
            this.damageCredit?.attack(source, target, abilityEffect, attackResult, pace);
            this.simResult.addAttack(
                source,
                target,
                label,
                attackResult.didHit ? attackResult.damageDone : 'miss',
                attackResult.didHit && attackResult.isCrit
            );
            if (target.combatDetails.currentHitpoints === 0) {
                this.eventQueue.clearEventsForUnit(target);
                this._finalizeDeath(target);
            }
        }
    }

    /**
     * Echo on a heal: with the Echo chance the heal repeats once at half strength on everyone it healed who is
     * still standing (the game's tooltip: repeat damage/heal at half strength; the dev, 2026-11-18: "or heal
     * boost"). One roll per cast, like a damage echo. The half heal rolls its own amount and is rounded up the way
     * an echoed hit is; neither has been measured on a heal.
     *
     * @private
     * @param {Object} source - The healer
     * @param {Object} ability - The heal ability
     * @param {Object} abilityEffect - Its heal effect
     * @param {Array<Object>} healedTargets - Who the cast healed
     */
    _processHealEcho(source, ability, abilityEffect, healedTargets) {
        const echo = source.talismanMechanics?.echo;
        if (!(echo > 0) || healedTargets.length === 0) return;
        if (source.combatDetails.currentHitpoints <= 0) return;
        const standing = healedTargets.filter((unit) => unit.combatDetails.currentHitpoints > 0);
        if (standing.length === 0 || !(random() < echo)) return;
        for (const target of standing) {
            const amountHealed = CombatUtilities.processHeal(source, abilityEffect, target, ECHO_DAMAGE_SCALE);
            this.simResult.addHitpointsGained(target, ability.hrid, amountHealed);
            this.recordHealLog(source, ability.hrid, target, amountHealed);
        }
    }

    processAbilityHealEffect(source, ability, abilityEffect) {
        // Checked here rather than inside CombatUtilities.processHeal, which by
        // then is mid-loop over allies with some already healed
        if (abilityEffect.combatStyleHrid !== '/combat_styles/magic') {
            recordUnknown('heal combat style', abilityEffect.combatStyleHrid, ability.hrid);
            return;
        }

        if (abilityEffect.targetType === 'allAllies') {
            const targets = source.isPlayer ? this.players : this.enemies;
            const healed = [];
            for (const target of targets.filter((unit) => unit && unit.combatDetails.currentHitpoints > 0)) {
                const amountHealed = CombatUtilities.processHeal(source, abilityEffect, target);
                this.simResult.addHitpointsGained(target, ability.hrid, amountHealed);
                this.recordHealLog(source, ability.hrid, target, amountHealed);
                healed.push(target);
            }
            this._processHealEcho(source, ability, abilityEffect, healed);
            return;
        }

        if (abilityEffect.targetType === 'lowestHpAlly') {
            const targets = source.isPlayer ? this.players : this.enemies;
            let healTarget;
            for (const target of targets.filter((unit) => unit && unit.combatDetails.currentHitpoints > 0)) {
                if (!healTarget) {
                    healTarget = target;
                    continue;
                }
                if (
                    target.combatDetails.currentHitpoints / target.combatDetails.maxHitpoints <
                    healTarget.combatDetails.currentHitpoints / healTarget.combatDetails.maxHitpoints
                ) {
                    healTarget = target;
                }
            }

            if (healTarget) {
                const amountHealed = CombatUtilities.processHeal(source, abilityEffect, healTarget);
                this.simResult.addHitpointsGained(healTarget, ability.hrid, amountHealed);
                this.recordHealLog(source, ability.hrid, healTarget, amountHealed);
                this._processHealEcho(source, ability, abilityEffect, [healTarget]);
            }
            return;
        }

        if (abilityEffect.targetType !== 'self') {
            recordUnknown('heal ability target type', abilityEffect.targetType, ability.hrid);
            return;
        }

        const amountHealed = CombatUtilities.processHeal(source, abilityEffect, source);
        this.simResult.addHitpointsGained(source, ability.hrid, amountHealed);
        this.recordHealLog(source, ability.hrid, source, amountHealed);
        this._processHealEcho(source, ability, abilityEffect, [source]);
    }

    /**
     * Re-arm the buff expiry checks a death threw away.
     *
     * Dying clears every event naming the unit (`clearEventsForUnit`), and that
     * sweep takes the `CheckBuffExpirationEvent`s standing for buffs which were
     * still legitimately running. Nothing else prunes a buff — `removeExpiredBuffs`
     * only ever runs off one of those events — so a revived unit kept whatever it
     * was carrying until the next encounter reset, long past the buff's own
     * duration. Every still-future expiry is re-queued at its own original
     * instant, so a buff neither outlives nor loses its remaining time.
     *
     * Weaker sources are queued too, not just the effective buff: when the
     * strongest source expires first, `removeExpiredBuffs` promotes the next one,
     * and that promotion also needs an event of its own to be checked.
     *
     * @param {Object} unit - The revived unit
     */
    _rescheduleBuffExpirations(unit) {
        const expiries = new Set();
        for (const sources of unit.buffSources.values()) {
            for (const buff of sources) expiries.add(buff.startTime + buff.duration);
        }
        for (const buff of Object.values(unit.combatBuffs)) {
            expiries.add(buff.startTime + buff.duration);
        }
        for (const time of expiries) {
            // A permanent buff carries a string start time and no duration, which
            // is how it falls out here rather than being scheduled to expire
            if (Number.isFinite(time) && time > this.simulationTime) {
                this.eventQueue.addEvent(new CheckBuffExpirationEvent(time, unit));
            }
        }
    }

    processAbilityReviveEffect(source, ability, abilityEffect) {
        if (abilityEffect.targetType !== 'deadAlly') {
            recordUnknown('revive ability target type', abilityEffect.targetType, ability.hrid);
            return;
        }

        // Both checks come before the respawn event is cleared. Bailing out
        // after that point would leave the target dead with nothing scheduled
        // to bring it back — the one state this path can genuinely corrupt.
        if (abilityEffect.combatStyleHrid !== '/combat_styles/magic') {
            recordUnknown('revive combat style', abilityEffect.combatStyleHrid, ability.hrid);
            return;
        }

        const targets = source.isPlayer ? this.players : this.enemies;
        const reviveTarget = targets.find((unit) => unit && unit.combatDetails.currentHitpoints <= 0);

        if (reviveTarget) {
            this.eventQueue.clearByTypeAndHrid(PlayerRespawnEvent.type, reviveTarget.hrid);

            reviveTarget.removeExpiredBuffs(this.simulationTime);
            this._rescheduleBuffExpirations(reviveTarget);

            const amountHealed = CombatUtilities.processRevive(source, abilityEffect, reviveTarget);
            this.simResult.addHitpointsGained(reviveTarget, ability.hrid, amountHealed);

            this.addNextAttackEvent(reviveTarget);

            // A monster back on its feet has not been killed yet: take the
            // recorded death back so the adapter's kill count (and the loot it
            // prices from it) counts the spawn once, when it stays down.
            this.undoRecordedDeath(reviveTarget, this.simulationTime);
        }
    }

    processAbilityPromoteEffect(source, _ability, _abilityEffect) {
        const promotionHrids = ['/monsters/enchanted_rook', '/monsters/enchanted_knight', '/monsters/enchanted_bishop'];
        const randomPromotionIndex = Math.floor(random() * promotionHrids.length);
        return new Monster(promotionHrids[randomPromotionIndex], source.difficultyTier);
    }

    processAbilitySpendHpEffect(source, ability, abilityEffect) {
        if (abilityEffect.targetType !== 'self') {
            recordUnknown('spend hp ability target type', abilityEffect.targetType, ability.hrid);
            return;
        }

        const hpSpent = CombatUtilities.processSpendHp(source, abilityEffect);
        this.simResult.addHitpointsSpent(source, ability.hrid, hpSpent);
    }
}

export default CombatSimulator;
