// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
/**
 * A golden run of the whole simulation loop.
 *
 * Every other engine test exercises one mechanic in isolation; nothing ran the
 * loop end to end, so a subtle change anywhere in it — event ordering, a stat
 * formula, an RNG draw added or removed — could shift every simulated number
 * without failing a single test. This pins one seeded run's exact totals.
 *
 * The pinned numbers are NOT asserted to be *correct* — they are whatever the
 * engine produced on the day they were pinned. Their value is purely that they
 * cannot change unnoticed. If an intentional engine change moves them, re-run
 * the test, eyeball that the movement matches the intent, and update the pins
 * deliberately in the same change. If they move when nothing in the engine was
 * meant to change behavior, that is the bug this test exists to catch.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

import CombatSimulator, { getCapturedPlayerDetails, setPlayerDetailsCapture } from './combat-simulator.js';
import CombatUtilities from './combat-utilities.js';
import AbilityCastEndEvent from './events/ability-cast-end-event.js';
import AutoAttackEvent from './events/auto-attack-event.js';
import AwaitCooldownEvent from './events/await-cooldown-event.js';
import BlindExpirationEvent from './events/blind-expiration-event.js';
import CombatStartEvent from './events/combat-start-event.js';
import CheckBuffExpirationEvent from './events/check-buff-expiration-event.js';
import DamageOverTimeEvent from './events/damage-over-time-event.js';
import EnemyRespawnEvent from './events/enemy-respawn-event.js';
import PlayerRespawnEvent from './events/player-respawn-event.js';
import SilenceExpirationEvent from './events/silence-expiration-event.js';
import StunExpirationEvent from './events/stun-expiration-event.js';
import { getGameData, setGameData } from './game-data.js';
import Labyrinth from './labyrinth.js';
import Monster from './monster.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import Zone from './zone.js';

const ONE_SECOND = 1e9;
const ONE_HOUR = 3600 * ONE_SECOND;

const ZONE_HRID = '/actions/combat/golden_meadow';
const RAT_HRID = '/monsters/golden_rat';
const TOAD_HRID = '/monsters/golden_toad';

/**
 * A monster the engine can fight without any ability or consumable machinery:
 * an unarmed smash attacker, like the fixture player.
 * @param {Object} levels - The seven base levels
 * @param {number} experience - Experience the monster is worth
 * @returns {Object} combatMonsterDetailMap entry
 */
function monster(levels, experience) {
    return {
        experience,
        // Enrage never fires inside these short fights, but the enrage-based
        // XP-rate arithmetic divides by it, so it must be a real duration
        enrageTime: 300 * ONE_SECOND,
        abilities: [],
        combatDetails: {
            ...levels,
            attackInterval: 3500000000,
            combatStats: {
                combatStyleHrids: ['/combat_styles/smash'],
                damageType: '/damage_types/physical',
                // Zero on purpose: the engine falls back to the
                // combatDetails.attackInterval above, as it does for the
                // game's own monsters
                attackInterval: 0,
            },
        },
    };
}

/** The minimal game data the loop reads: one zone, two monsters, one combat style. */
function installGameData() {
    setGameData({
        actionDetailMap: {
            [ZONE_HRID]: {
                buffs: null,
                combatZoneInfo: {
                    isDungeon: false,
                    dungeonInfo: null,
                    fightInfo: {
                        bossSpawns: null,
                        randomSpawnInfo: {
                            maxSpawnCount: 2,
                            maxTotalStrength: 2,
                            spawns: [
                                { combatMonsterHrid: RAT_HRID, difficultyTier: 0, rate: 2, strength: 1 },
                                { combatMonsterHrid: TOAD_HRID, difficultyTier: 0, rate: 1, strength: 1 },
                            ],
                        },
                    },
                },
            },
        },
        combatMonsterDetailMap: {
            [RAT_HRID]: monster(
                {
                    staminaLevel: 10,
                    intelligenceLevel: 5,
                    attackLevel: 40,
                    meleeLevel: 40,
                    defenseLevel: 30,
                    rangedLevel: 1,
                    magicLevel: 1,
                },
                60
            ),
            [TOAD_HRID]: monster(
                {
                    staminaLevel: 20,
                    intelligenceLevel: 5,
                    attackLevel: 55,
                    meleeLevel: 55,
                    defenseLevel: 40,
                    rangedLevel: 1,
                    magicLevel: 1,
                },
                110
            ),
        },
        combatStyleDetailMap: {
            '/combat_styles/smash': {
                skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 },
            },
        },
    });
}

/**
 * An unarmed, unfed, ability-less player: every swing goes through the full
 * attack pipeline (accuracy, damage roll, threat, XP split) with none of the
 * equipment or consumable machinery in the way.
 * @returns {Player}
 */
function fixturePlayer() {
    const player = Player.createFromDTO({
        hrid: 'player1',
        staminaLevel: 70,
        intelligenceLevel: 40,
        attackLevel: 70,
        meleeLevel: 70,
        defenseLevel: 60,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {},
        food: [null, null, null],
        drinks: [null, null, null],
        abilities: [null, null, null, null],
        houseRooms: {},
        debuffOnLevelGap: 0,
    });
    return player;
}

/**
 * One seeded hour in the fixture zone.
 * @param {number} seed - RNG seed
 * @returns {import('./sim-result.js').default}
 */
function goldenRun(seed) {
    installGameData();
    seedSimRng(seed);

    const zone = new Zone(ZONE_HRID, 0);
    const player = fixturePlayer();
    // The worker wires these two on every run; without them the first combat
    // start throws on `extraBuffs.forEach`
    player.zoneBuffs = zone.buffs;
    player.extraBuffs = [];

    const simulator = new CombatSimulator([player], zone);
    return simulator.simulate(ONE_HOUR);
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

/**
 * The wire between the adapter and the per-encounter task rule. The sim runs
 * headless, so a player's combat tasks arrive as plain hrids on the DTO and
 * become the set the engine consults on every swing.
 */
describe('a player DTO carries its own combat tasks', () => {
    /**
     * @param {Array<string>|undefined} taskMonsterHrids - Tasks on the DTO
     * @param {Object<string, number>} [taskMonsterRemaining] - Kills each still wants
     * @returns {Player} The built player
     */
    function playerWithTasks(taskMonsterHrids, taskMonsterRemaining) {
        installGameData();
        return Player.createFromDTO({
            hrid: 'player1',
            staminaLevel: 70,
            intelligenceLevel: 40,
            attackLevel: 70,
            meleeLevel: 70,
            defenseLevel: 60,
            rangedLevel: 1,
            magicLevel: 1,
            equipment: {},
            food: [null, null, null],
            drinks: [null, null, null],
            abilities: [null, null, null, null],
            houseRooms: {},
            debuffOnLevelGap: 0,
            taskMonsterHrids,
            taskMonsterRemaining,
        });
    }

    test('the tasks become a lookup the engine can consult per swing', () => {
        const player = playerWithTasks(['/monsters/jungle_sprite', '/monsters/myconid']);

        expect(player.taskMonsterHrids.has('/monsters/jungle_sprite')).toBe(true);
        expect(player.taskMonsterHrids.has('/monsters/centaur')).toBe(false);
    });

    test('a DTO with no tasks — an import, or a party member — carries none', () => {
        // Null rather than an empty set, and deliberately so: nobody else's
        // taskDamage may stand in for a task board we cannot see.
        expect(playerWithTasks(undefined).taskMonsterHrids).toBeNull();
        expect(playerWithTasks([]).taskMonsterHrids).toBeNull();
    });

    test('the remaining kill counts come across as a map, or null when absent', () => {
        const player = playerWithTasks(['/monsters/jungle_sprite'], { '/monsters/jungle_sprite': 45 });

        expect(player.taskMonsterRemaining.get('/monsters/jungle_sprite')).toBe(45);
        // Absent means an unbounded task, which is what a DTO built before the
        // counts existed already got
        expect(playerWithTasks(['/monsters/jungle_sprite']).taskMonsterRemaining).toBeNull();
        expect(playerWithTasks(['/monsters/jungle_sprite'], {}).taskMonsterRemaining).toBeNull();
    });
});

describe('Ripple cooldown reduction', () => {
    test('reduces the cooldown of an ability first cast at time zero', () => {
        const ability = {
            hrid: '/abilities/instant_test',
            manaCost: 0,
            cooldownDuration: 10 * ONE_SECOND,
            lastUsed: Number.MIN_SAFE_INTEGER,
            abilityEffects: [],
        };
        const source = {
            hrid: 'player1',
            isPlayer: true,
            abilities: [ability],
            abilityManaCosts: new Map(),
            combatDetails: {
                currentHitpoints: 100,
                currentManapoints: 0,
                combatStats: { abilityHaste: 0, blaze: 0, bloom: 0, ripple: 1 },
            },
            addManapoints: () => 10,
        };
        const simulator = new CombatSimulator([source], { hrid: ZONE_HRID, difficultyTier: 0, isDungeon: false });
        simulator.simulationTime = 0;
        simulator.addNextAttackEvent = () => {};
        simulator.checkEncounterEnd = () => false;
        simulator.simResult.addManapointsGained = () => {};

        simulator.tryUseAbility(source, ability);

        expect(ability.lastUsed).toBe(-2 * ONE_SECOND);
    });
});

/**
 * A task is a number of kills, so the bonus it pays has an end. These pin who
 * it is counted for (each player's own board), how often (once per death, not
 * once per attacker), from which paths (a thorns kill is a kill), and in which
 * modes (only per-monster: off pays nothing to stop, and every-fight was asked
 * for explicitly).
 */
describe('a task finishing mid-run', () => {
    const ZONE_STUB = { hrid: ZONE_HRID, difficultyTier: 0, isDungeon: false };

    /**
     * A stand-in player carrying a task board, enough for the kill counting.
     * @param {string} hrid - Player hrid
     * @param {Object<string, number>} tasks - Monster hrid → kills still needed
     * @returns {Object} A unit-shaped stub
     */
    function taskPlayer(hrid, tasks) {
        return {
            hrid,
            isPlayer: true,
            taskMonsterHrids: new Set(Object.keys(tasks)),
            taskMonsterRemaining: new Map(Object.entries(tasks)),
            taskMonsterKills: null,
        };
    }

    /** A monster, as the death paths hand one over. */
    const deadMonster = (hrid) => ({ hrid, isPlayer: false });

    /**
     * @param {Array<Object>} players - Units to run with
     * @param {string} mode - Task damage mode
     * @returns {CombatSimulator} A simulator that has run nothing
     */
    function sim(players, mode = 'perMonster') {
        return new CombatSimulator(players, ZONE_STUB, null, null, mode);
    }

    test('the bonus stops on the kill that finishes the task', () => {
        const player = taskPlayer('player1', { [RAT_HRID]: 3 });
        const simulator = sim([player]);
        const rat = deadMonster(RAT_HRID);

        expect(CombatUtilities.appliesTaskDamage(player, rat, 'perMonster')).toBe(true);
        simulator.recordDeath(rat);
        simulator.recordDeath(rat);
        // Two down, one to go — still paying
        expect(CombatUtilities.appliesTaskDamage(player, rat, 'perMonster')).toBe(true);
        simulator.recordDeath(rat);
        expect(CombatUtilities.appliesTaskDamage(player, rat, 'perMonster')).toBe(false);

        simulator.recordDeath(rat);
        expect(simulator.taskDamageKills[RAT_HRID]).toEqual({ onTask: 3, offTask: 1 });
    });

    test('two tasks on one board retire independently', () => {
        const player = taskPlayer('player1', { [RAT_HRID]: 1, [TOAD_HRID]: 3 });
        const simulator = sim([player]);

        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(CombatUtilities.appliesTaskDamage(player, deadMonster(RAT_HRID), 'perMonster')).toBe(false);
        expect(CombatUtilities.appliesTaskDamage(player, deadMonster(TOAD_HRID), 'perMonster')).toBe(true);
    });

    test("one party member finishing theirs does not retire another's", () => {
        const mine = taskPlayer('player1', { [RAT_HRID]: 1 });
        const theirs = taskPlayer('player2', { [RAT_HRID]: 5 });
        const simulator = sim([mine, theirs]);

        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(CombatUtilities.appliesTaskDamage(mine, deadMonster(RAT_HRID), 'perMonster')).toBe(false);
        expect(CombatUtilities.appliesTaskDamage(theirs, deadMonster(RAT_HRID), 'perMonster')).toBe(true);
    });

    test('a monster dies once, not once per party member', () => {
        // Three players swinging at one rat is one kill each of them is
        // credited with — not three kills off each of their boards.
        const players = [
            taskPlayer('player1', { [RAT_HRID]: 2 }),
            taskPlayer('player2', { [RAT_HRID]: 2 }),
            taskPlayer('player3', { [RAT_HRID]: 2 }),
        ];
        const simulator = sim(players);

        simulator.recordDeath(deadMonster(RAT_HRID));

        for (const player of players) {
            expect(player.taskMonsterKills.get(RAT_HRID)).toBe(1);
            expect(CombatUtilities.appliesTaskDamage(player, deadMonster(RAT_HRID), 'perMonster')).toBe(true);
        }
        expect(simulator.simResult.deaths[RAT_HRID]).toBe(1);
    });

    test('a monster killed by thorns counts like any other kill', () => {
        // Nothing here knows how the monster died: the thorns path reports the
        // death through the same recordDeath every swing does.
        const player = taskPlayer('player1', { [RAT_HRID]: 1 });
        const simulator = sim([player]);

        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(player.taskMonsterKills.get(RAT_HRID)).toBe(1);
        expect(CombatUtilities.appliesTaskDamage(player, deadMonster(RAT_HRID), 'perMonster')).toBe(false);
    });

    test('a revived monster gives its task credit back', () => {
        const player = taskPlayer('player1', { [RAT_HRID]: 1 });
        const simulator = sim([player]);
        const rat = deadMonster(RAT_HRID);

        simulator.recordDeath(rat);
        simulator.undoRecordedDeath(rat, 0);

        expect(player.taskMonsterKills.get(RAT_HRID)).toBe(0);
        expect(CombatUtilities.appliesTaskDamage(player, rat, 'perMonster')).toBe(true);
        expect(simulator.taskDamageKills[RAT_HRID]).toEqual({ onTask: 0, offTask: 0 });
    });

    test('counting is inert with task damage off', () => {
        const player = taskPlayer('player1', { [RAT_HRID]: 1 });
        const simulator = sim([player], 'off');

        simulator.recordDeath(deadMonster(RAT_HRID));
        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(player.taskMonsterKills).toBeNull();
        expect(simulator.taskDamageKills).toEqual({});
    });

    test('and inert in every-fight mode, which was asked for deliberately', () => {
        // Someone comparing task gear head to head wants the bonus on for the
        // whole run; retiring it partway would answer a different question.
        const player = taskPlayer('player1', { [RAT_HRID]: 1 });
        const simulator = sim([player], 'everyFight');

        simulator.recordDeath(deadMonster(RAT_HRID));
        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(player.taskMonsterKills).toBeNull();
        expect(CombatUtilities.appliesTaskDamage(player, deadMonster(RAT_HRID), 'everyFight')).toBe(true);
    });

    test('a task with no remaining count given never finishes', () => {
        // A DTO built before the counts existed, or an import
        const player = {
            hrid: 'player1',
            isPlayer: true,
            taskMonsterHrids: new Set([RAT_HRID]),
            taskMonsterRemaining: null,
        };
        const simulator = sim([player]);

        simulator.recordDeath(deadMonster(RAT_HRID));
        simulator.recordDeath(deadMonster(RAT_HRID));

        expect(CombatUtilities.appliesTaskDamage(player, deadMonster(RAT_HRID), 'perMonster')).toBe(true);
        expect(simulator.taskDamageKills[RAT_HRID]).toEqual({ onTask: 2, offTask: 0 });
    });
});

describe('golden run: one seeded hour, pinned exactly', () => {
    test('the totals are what they were when this was pinned', () => {
        const result = goldenRun(20260806);

        // Encounters fully cleared in the hour (a wipe ends a fight without
        // counting here — the ten player deaths below are those)
        expect(result.encounters).toBe(34);

        // Kills, per monster, and the player's own deaths
        expect(result.deaths).toEqual({
            '/monsters/golden_rat': 39,
            '/monsters/golden_toad': 29,
            player1: 10,
        });

        // Player XP: an unarmed smash attacker trains melee (0.3 primary +
        // 0.35 style split) and attack (0.35 style split), nothing else
        expect(result.experienceGained.player1).toEqual({
            stamina: 0,
            intelligence: 0,
            attack: 2494.130396668348,
            melee: 4631.956450955504,
            defense: 0,
            ranged: 0,
            magic: 0,
        });

        // Damage dealt by the player, and taken from each monster type
        expect(result.totalDamageDealt).toEqual({
            player1: 16520,
            '/monsters/golden_toad': 6107,
            '/monsters/golden_rat': 3723,
        });

        // The run never advances beyond its requested hour.
        expect(result.simulatedTime).toBe(3600000000000);
    });

    test('the same seed reproduces the run draw for draw', () => {
        const first = goldenRun(20260806);
        clearSimRng();
        setGameData(null);
        const second = goldenRun(20260806);

        expect(second.encounters).toBe(first.encounters);
        expect(second.deaths).toEqual(first.deaths);
        expect(second.experienceGained).toEqual(first.experienceGained);
        expect(second.totalDamageDealt).toEqual(first.totalDamageDealt);
        expect(second.simulatedTime).toBe(first.simulatedTime);
    });
});

/**
 * Labyrinth attempt accounting.
 *
 * A clear rate is wins over attempts, so the denominator must count exactly
 * the attempts that finished — win, death or timeout — never the fight still
 * in progress when the run stopped, and never one fewer. The old blanket
 * `attemptCount - 1` subtracted a *resolved* win whenever the time cap landed
 * on the killing blow itself, and a 100%-win run then read 251/250 — the
 * "100.4% clear" a room log actually displayed.
 */
describe('labyrinth attempt accounting', () => {
    const LAB_MONSTER = '/monsters/golden_lab_rat';

    /**
     * One seeded, time-capped labyrinth run against a monster with the given
     * levels. Returns both the result and the labyrinth, so tests can check
     * the result's counts against the engine's own spawn counter.
     * @param {number} seed - RNG seed
     * @param {Object} levels - Monster level block (see monster())
     * @param {number} capSeconds - Simulation time cap
     * @param {number} [exactCap] - Optional exact nanosecond boundary
     * @param {Object} [stopRule] - Optional stopping rule (see hasConverged)
     * @returns {{result: Object, labyrinth: Labyrinth, wins: number[]}}
     */
    function labyrinthRun(seed, levels, capSeconds, exactCap, stopRule) {
        // The golden zone (for SimResult's constructor) plus the lab monster
        setGameData({
            actionDetailMap: {
                [ZONE_HRID]: {
                    buffs: null,
                    combatZoneInfo: {
                        isDungeon: false,
                        dungeonInfo: null,
                        fightInfo: {
                            bossSpawns: null,
                            randomSpawnInfo: { maxSpawnCount: 1, maxTotalStrength: 1, spawns: [] },
                        },
                    },
                },
            },
            combatMonsterDetailMap: { [LAB_MONSTER]: monster(levels, 50) },
            combatStyleDetailMap: {
                '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
            },
        });
        seedSimRng(seed);

        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];

        // Room level 100 = scale factor 1, so the level block is used as-is
        const labyrinth = new Labyrinth(LAB_MONSTER, 100);
        const simulator = new CombatSimulator([player], zone, undefined, labyrinth);
        const wins = [];
        const checkEncounterEnd = simulator.checkEncounterEnd.bind(simulator);
        simulator.checkEncounterEnd = () => {
            const before = simulator.simResult.encounters;
            const ended = checkEncounterEnd();
            if (simulator.simResult.encounters > before) wins.push(simulator.simulationTime);
            return ended;
        };
        return { result: simulator.simulate(exactCap ?? capSeconds * ONE_SECOND, stopRule), labyrinth, wins };
    }

    /** The invariants every labyrinth run must satisfy, whatever the seed */
    function expectSoundCounts(result, labyrinth) {
        // Wins can never exceed finished attempts — this is the 100.4% bug
        expect(result.encounters).toBeLessThanOrEqual(result.labyAttemptCount);
        // Every spawn is either finished or the one fight still in progress
        expect(result.labyAttemptCount + result.labyUnfinishedAttempts).toBe(labyrinth.attemptCount);
        expect([0, 1]).toContain(result.labyUnfinishedAttempts);
        if (result.labyAttemptCount > 0) {
            expect(result.encounters / result.labyAttemptCount).toBeLessThanOrEqual(1);
        }
    }

    // Feeble monster: every fight is a quick kill.
    const FEEBLE = {
        staminaLevel: 3,
        intelligenceLevel: 1,
        attackLevel: 1,
        meleeLevel: 1,
        defenseLevel: 1,
        rangedLevel: 1,
        magicLevel: 1,
    };

    test('an all-win run keeps every win in the denominator, cap-on-kill included', () => {
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const { result, labyrinth, wins } = labyrinthRun(seed, FEEBLE, 60);
            expectSoundCounts(result, labyrinth);
            expect(result.encounters).toBeGreaterThan(0);
            expect(result.simulatedTime).toBe(60 * ONE_SECOND);

            // Replay the same seed, stopping exactly on its first killing blow.
            // This tests boundary accounting without relying on cap overshoot.
            const onKill = labyrinthRun(seed, FEEBLE, 60, wins[0]);
            expectSoundCounts(onKill.result, onKill.labyrinth);
            expect(onKill.result.encounters).toBe(1);
            expect(onKill.result.labyAttemptCount).toBe(1);
            expect(onKill.result.labyUnfinishedAttempts).toBe(0);
        }
    });

    test('an undecided run stops at the fight cap, not at the next check past it', () => {
        // Every fight is won, which never settles a 99.9% bar: only the cap can end the run
        const rule = { decideAgainst: 0.999, minTrials: 40, maxTrials: 100 };
        const { result } = labyrinthRun(3, FEEBLE, 36_000, undefined, rule);
        expect(result.labyStoppedOnPrecision).toBe(true);
        expect(result.labyAttemptCount).toBe(100);
    });

    test('an all-loss run counts the deaths and claims no wins', () => {
        // A monster that flattens the fixture player every fight
        const { result, labyrinth } = labyrinthRun(
            11,
            {
                staminaLevel: 300,
                intelligenceLevel: 50,
                attackLevel: 500,
                meleeLevel: 500,
                defenseLevel: 300,
                rangedLevel: 1,
                magicLevel: 1,
            },
            300
        );
        expectSoundCounts(result, labyrinth);
        expect(result.encounters).toBe(0);
        expect(result.labyAttemptCount).toBeGreaterThan(0);
    });

    test('fights that hit the 120s room timeout resolve as losses, not phantoms', () => {
        // Both sides too tanky to finish: every fight times out
        const { result, labyrinth } = labyrinthRun(
            7,
            {
                staminaLevel: 5000,
                intelligenceLevel: 50,
                attackLevel: 5,
                meleeLevel: 5,
                defenseLevel: 200,
                rangedLevel: 1,
                magicLevel: 1,
            },
            500
        );
        expectSoundCounts(result, labyrinth);
        expect(result.encounters).toBe(0);
        // 500s of 120s timeouts: four resolve, a fifth may be in flight
        expect(result.labyAttemptCount).toBeGreaterThanOrEqual(3);
    });
});

describe('Labyrinth as an isolated zone fight', () => {
    afterEach(() => {
        clearSimRng();
    });

    test('a zone fight builds the monster at its zone tier; a lab room at tier 0', () => {
        // Only what Monster needs to resolve a tiered spawn
        setGameData({
            combatMonsterDetailMap: {
                '/monsters/vampire': {
                    hrid: '/monsters/vampire',
                    name: 'Vampire',
                    combatDetails: {
                        currentHitpoints: 100,
                        maxHitpoints: 100,
                        staminaLevel: 10,
                        intelligenceLevel: 10,
                        attackLevel: 10,
                        meleeLevel: 10,
                        defenseLevel: 10,
                        rangedLevel: 10,
                        magicLevel: 10,
                        combatStats: {},
                    },
                    abilities: [],
                    dropTable: [],
                    rareDropTable: [],
                    elite: false,
                },
            },
            abilityDetailMap: {},
            itemDetailMap: {},
            combatStyleDetailMap: {},
        });
        const lab = new Labyrinth('/monsters/vampire', 0);
        const zoneFight = new Labyrinth('/monsters/vampire', 0, [], null, true, { zoneFight: true, difficultyTier: 5 });

        expect(lab.zoneFight).toBe(false);
        expect(lab.difficultyTier).toBe(0);
        expect(zoneFight.zoneFight).toBe(true);
        expect(zoneFight.difficultyTier).toBe(5);
        expect(lab.getMonster()[0].difficultyTier).toBe(0);
        expect(zoneFight.getMonster()[0].difficultyTier).toBe(5);
    });
});

describe('player build snapshot folds buffs as per-type targets', () => {
    afterEach(() => {
        setPlayerDetailsCapture(false);
        clearSimRng();
        setGameData(null);
    });

    /** One seeded run with the capture on, returning the snapshot */
    function snapshotWith(foldBuffs, permanentHpRatio) {
        installGameData();
        seedSimRng(1);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        // A persistent buff the sim's build already carries — the guild
        // max-HP buff, say — seeded the way `clearBuffs` seeds them
        player.extraBuffs = permanentHpRatio
            ? [
                  {
                      uniqueHrid: '/buff_uniques/guild_hp',
                      typeHrid: '/buff_types/max_hitpoints',
                      ratioBoost: permanentHpRatio,
                      ratioBoostLevelBonus: 0,
                      flatBoost: 0,
                      flatBoostLevelBonus: 0,
                      startTime: 0,
                      duration: Number.MAX_SAFE_INTEGER,
                  },
              ]
            : [];
        setPlayerDetailsCapture(true, foldBuffs);
        new CombatSimulator([player], zone).simulate(30 * ONE_SECOND);
        return getCapturedPlayerDetails();
    }

    const target = (ratio) => ({
        '/buff_uniques/toolasha_fold/max_hitpoints': {
            uniqueHrid: '/buff_uniques/toolasha_fold/max_hitpoints',
            typeHrid: '/buff_types/max_hitpoints',
            ratioBoost: ratio,
            flatBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoostLevelBonus: 0,
            startTime: 0,
            duration: Number.MAX_SAFE_INTEGER,
        },
    });

    test('a target equal to what the build already holds changes nothing (no double count)', () => {
        const snap = snapshotWith(target(0.1), 0.1);
        expect(snap.buffed.maxHitpoints).toBe(snap.base.maxHitpoints);
        expect(snap.deltas['/buff_types/max_hitpoints'].ratioBoost).toBeCloseTo(0, 9);
    });

    test('a target above what the build holds applies only the difference', () => {
        const held = snapshotWith(target(0.3), 0.1);
        // Ratios of one type add to the base: the build already at +10% ends at
        // +30% total — the delta applied was +20%, not +30% on top of +10%
        // The fixture's unbuffed HP is 10 × (10 + stamina 70) = 800
        expect(held.base.maxHitpoints).toBe(Math.floor(800 * 1.1));
        expect(held.buffed.maxHitpoints).toBe(Math.floor(800 * 1.3));
        expect(held.deltas['/buff_types/max_hitpoints'].ratioBoost).toBeCloseTo(0.2, 9);
    });
});

/**
 * What a pass of checkEncounterEnd leaves behind.
 *
 * The event queue outlives the encounter, so anything still queued when
 * this.enemies is replaced keeps acting from outside the fight — and
 * checkEncounterEnd only ever looks at this.enemies, so nothing can ever
 * retire it. These tests pin the two ways that used to happen.
 */
describe('encounter teardown', () => {
    const DUNGEON_HRID = '/actions/combat/golden_crypt';

    /** A simulator sitting in a two-wave dungeon with the first wave spawned. */
    function dungeonSim() {
        installGameData();
        const gameData = getGameData();
        gameData.actionDetailMap[DUNGEON_HRID] = {
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: null,
                dungeonInfo: {
                    maxWaves: 2,
                    fixedSpawnsMap: {
                        1: [{ combatMonsterHrid: RAT_HRID, difficultyTier: 0 }],
                        2: [{ combatMonsterHrid: TOAD_HRID, difficultyTier: 0 }],
                    },
                    randomSpawnInfoMap: null,
                },
            },
        };
        seedSimRng(7);
        const zone = new Zone(DUNGEON_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = 10 * ONE_SECOND;
        player.reset(sim.simulationTime);
        sim.enemies = zone.getNextWave();
        sim.enemies.forEach((enemy) => enemy.reset(sim.simulationTime));
        // startNewEncounter opens the wave's alive window; this fixture spawns
        // the wave by hand, so open it here too
        sim.simResult.updateTimeSpentAlive('#' + (zone.encountersKilled - 1).toString(), true, sim.simulationTime);
        return sim;
    }

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('a player stood up by a dungeon clear can die again and count', () => {
        const sim = dungeonSim();
        const player = sim.players[0];
        player.combatDetails.currentHitpoints = 0;
        sim._finalizeDeath(player);
        expect(sim.simResult.deaths[player.hrid]).toBe(1);

        // The clear: the next spawn sees a completed dungeon and revives the player
        sim.zone.dungeonsCompleted += 1;
        sim.startNewEncounter();
        expect(player.combatDetails.currentHitpoints).toBe(player.combatDetails.maxHitpoints);

        player.combatDetails.currentHitpoints = 0;
        sim._finalizeDeath(player);
        expect(sim.simResult.deaths[player.hrid]).toBe(2);
    });

    describe('the wipe log carries the party side: heals and casts', () => {
        /** Stand in for a party of three players at the given [hp, max] pairs. */
        function party(sim, pools) {
            sim.players = pools.map(([hp, max], i) => {
                const p = fixturePlayer();
                p.hrid = `player${i + 1}`;
                p.combatDetails.maxHitpoints = max;
                p.combatDetails.currentHitpoints = hp;
                return p;
            });
            return sim.players;
        }

        /** A heal ability effect whose processHeal adds exactly `amount` HP. */
        function healWith(amount) {
            vi.spyOn(CombatUtilities, 'processHeal').mockImplementation((source, effect, target) =>
                target.addHitpoints(amount)
            );
        }

        const effect = (targetType) => ({ combatStyleHrid: '/combat_styles/magic', targetType });
        const heal = { hrid: '/abilities/quick_aid' };
        const hitEntry = (sim, target, beforeHp, afterHp) => ({
            kind: 'hit',
            time: sim.simulationTime,
            source: RAT_HRID,
            ability: 'autoAttack',
            target,
            damage: beforeHp - afterHp,
            beforeHp,
            afterHp,
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        test('lowestHpAlly heals the lowest percentage, not the lowest absolute HP, and logs it', () => {
            const sim = dungeonSim();
            // player1 has more HP in absolute terms (600) but is at 10%; player2 has 500 of 600 (83%)
            const [p1, p2] = party(sim, [
                [600, 6000],
                [500, 600],
            ]);
            healWith(420);

            sim.processAbilityHealEffect(p2, heal, effect('lowestHpAlly'));

            const entries = sim.getOrderedWipeLogs();
            expect(entries).toHaveLength(1);
            expect(entries[0]).toMatchObject({
                kind: 'heal',
                source: p2.hrid,
                ability: heal.hrid,
                target: p1.hrid,
                amount: 420,
                beforeHp: 600,
                afterHp: 1020,
            });
            expect(entries[0].targetHpPct).toBeCloseTo(10, 5);
            expect(entries[0].playersHp.map((p) => p.hrid)).toEqual([p1.hrid, p2.hrid]);
        });

        test('a dead player is never healed or logged, and a full-health heal logs nothing', () => {
            const sim = dungeonSim();
            const [dead, full, hurt] = party(sim, [
                [0, 1000],
                [1000, 1000],
                [400, 1000],
            ]);
            healWith(300);

            sim.processAbilityHealEffect(hurt, heal, effect('allAllies'));

            const entries = sim.getOrderedWipeLogs();
            expect(entries.map((e) => e.target)).toEqual([hurt.hrid]);
            expect(dead.combatDetails.currentHitpoints).toBe(0);
            expect(full.combatDetails.currentHitpoints).toBe(1000);

            // Direct calls refuse the same cases
            sim.recordHealLog(hurt, heal.hrid, dead, 50);
            sim.recordHealLog(hurt, heal.hrid, full, 0);
            expect(sim.getOrderedWipeLogs()).toHaveLength(1);
        });

        test('reset() clears both wipe rings, so a second run does not open with the last one', () => {
            const sim = dungeonSim();
            const [hurt] = party(sim, [[400, 1000]]);
            healWith(300);
            sim.processAbilityHealEffect(hurt, heal, effect('self'));
            expect(sim.getOrderedWipeLogs().length).toBeGreaterThan(0);
            sim.reset();
            expect(sim.getOrderedWipeLogs()).toEqual([]);
        });

        test('outside a dungeon nothing is recorded', () => {
            const sim = dungeonSim();
            const [p1] = party(sim, [[100, 1000]]);
            sim.zone.isDungeon = false;
            healWith(300);

            sim.processAbilityHealEffect(p1, heal, effect('self'));

            expect(sim.getOrderedWipeLogs()).toHaveLength(0);
        });

        test('a heal that follows a lethal hit in the same tick stays after it, and cannot revive the log', () => {
            const sim = dungeonSim();
            const [p1, p2] = party(sim, [
                [300, 1000],
                [200, 1000],
            ]);
            healWith(250);

            sim.addToWipeLogs(hitEntry(sim, p1.hrid, 300, 0));
            p1.combatDetails.currentHitpoints = 0;
            // Same simulated tick: the healer heals the living player, not the one just downed
            sim.processAbilityHealEffect(p2, heal, effect('lowestHpAlly'));

            const entries = sim.getOrderedWipeLogs();
            expect(entries.map((e) => e.kind)).toEqual(['hit', 'heal']);
            expect(entries[1].target).toBe(p2.hrid);
            expect(entries[0].time).toBe(entries[1].time);
        });

        test('a player cast is logged with its single target and no damage fields', () => {
            const sim = dungeonSim();
            const [p1] = party(sim, [[1000, 1000]]);
            const entangle = {
                hrid: '/abilities/entangle',
                manaCost: 0,
                cooldownDuration: 0,
                abilityEffects: [],
            };
            const aoe = { ...entangle, hrid: '/abilities/sweep' };
            entangle.abilityEffects = [{ effectType: '/ability_effect_types/noop', targetType: 'enemy' }];
            sim.enemies[0].combatDetails.currentHitpoints = 50;

            sim.tryUseAbility(p1, entangle);
            sim.tryUseAbility(p1, aoe);

            const [single, area] = sim.getOrderedWipeLogs();
            expect(single).toMatchObject({ kind: 'cast', source: p1.hrid, ability: entangle.hrid });
            expect(single.target).toBe(sim.enemies[0].hrid);
            expect(area.target).toBeUndefined();
            expect(single.damage).toBeUndefined();
        });

        test('the buffers are bounded and heals never evict hits', () => {
            const sim = dungeonSim();
            const [p1] = party(sim, [[500, 1000]]);
            for (let i = 0; i < 150; i++) sim.addToWipeLogs(hitEntry(sim, p1.hrid, 500, 400));
            for (let i = 0; i < 1000; i++) {
                sim.addToWipeSupport({ kind: 'cast', time: sim.simulationTime, source: p1.hrid, ability: 'x' });
            }
            expect(sim.wipeSupport.count).toBe(sim.wipeSupport.maxSize);

            const entries = sim.getOrderedWipeLogs();
            expect(entries.filter((e) => e.kind === 'hit')).toHaveLength(150);
            expect(entries.filter((e) => e.kind === 'cast')).toHaveLength(sim.wipeSupport.maxSize);
            // Strictly in recording order
            const seqs = entries.map((e) => e.seq);
            expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

            sim.resetWipeLogs();
            expect(sim.getOrderedWipeLogs()).toHaveLength(0);
        });
    });

    describe('a dungeon clear revives a downed player against the pools of the buffs still on them', () => {
        /** Down the player carrying a timed buff, then clear the dungeon at `clearAt`. */
        function reviveAfterClear(type, ratioBoost, duration, clearAt) {
            const sim = dungeonSim();
            const player = sim.players[0];
            const poolKey = type === 'intelligence_level' ? 'Manapoints' : 'Hitpoints';
            const unbuffedMax = player.combatDetails[`max${poolKey}`];
            player.addBuff(
                {
                    uniqueHrid: '/buff_uniques/test_pool',
                    typeHrid: `/buff_types/${type}`,
                    ratioBoost,
                    flatBoost: 0,
                    duration,
                },
                sim.simulationTime
            );
            player.combatDetails.currentHitpoints = 0;
            sim.eventQueue.clearEventsForUnit(player);
            sim._finalizeDeath(player);
            sim.simulationTime = clearAt;
            sim.zone.dungeonsCompleted += 1;
            sim.startNewEncounter();
            return { player, poolKey, unbuffedMax };
        }

        test.each([
            ['stamina_level', 0.5],
            ['intelligence_level', 0.5],
            ['stamina_level', -0.3],
        ])('an expired %s buff of %s leaves exactly the unbuffed pool', (type, ratio) => {
            const { player, poolKey, unbuffedMax } = reviveAfterClear(type, ratio, 10 * ONE_SECOND, 30 * ONE_SECOND);
            expect(player.combatBuffs['/buff_uniques/test_pool']).toBeUndefined();
            expect(player.combatDetails[`max${poolKey}`]).toBe(unbuffedMax);
            expect(player.combatDetails[`current${poolKey}`]).toBe(unbuffedMax);
            expect(player.combatDetails.currentHitpoints).toBe(player.combatDetails.maxHitpoints);
            expect(player.combatDetails.currentManapoints).toBe(player.combatDetails.maxManapoints);
        });

        test('an unexpired buff is kept and the pool fills to its raised maximum', () => {
            const { player, poolKey, unbuffedMax } = reviveAfterClear(
                'stamina_level',
                0.5,
                100 * ONE_SECOND,
                30 * ONE_SECOND
            );
            expect(player.combatBuffs['/buff_uniques/test_pool']).toBeDefined();
            expect(player.combatDetails[`max${poolKey}`]).toBeGreaterThan(unbuffedMax);
            expect(player.combatDetails[`current${poolKey}`]).toBe(player.combatDetails[`max${poolKey}`]);
        });

        test('with no buff at all the pools fill to the build', () => {
            const sim = dungeonSim();
            const player = sim.players[0];
            const { maxHitpoints, maxManapoints } = player.combatDetails;
            player.combatDetails.currentHitpoints = 0;
            sim.eventQueue.clearEventsForUnit(player);
            sim._finalizeDeath(player);
            sim.zone.dungeonsCompleted += 1;
            sim.startNewEncounter();
            expect(player.combatDetails.currentHitpoints).toBe(maxHitpoints);
            expect(player.combatDetails.currentManapoints).toBe(maxManapoints);
        });
    });

    test('a wipe moments after a wave was cleared leaves nothing queued to respawn', () => {
        const sim = dungeonSim();

        // The wave dies...
        sim.enemies.forEach((enemy) => (enemy.combatDetails.currentHitpoints = 0));
        expect(sim.checkEncounterEnd()).toBe(true);
        expect(sim.eventQueue.containsEventOfType(EnemyRespawnEvent.type)).toBe(true);

        // ...and a damage-over-time tick finishes the party before it fires
        sim.simulationTime += ONE_SECOND;
        sim.players.forEach((player) => (player.combatDetails.currentHitpoints = 0));
        expect(sim.checkEncounterEnd()).toBe(true);

        expect(sim.eventQueue.containsEventOfType(EnemyRespawnEvent.type)).toBe(false);
    });

    test('and no phantom attacker survives the restart', () => {
        const sim = dungeonSim();

        sim.enemies.forEach((enemy) => (enemy.combatDetails.currentHitpoints = 0));
        sim.checkEncounterEnd();
        sim.simulationTime += ONE_SECOND;
        sim.players.forEach((player) => (player.combatDetails.currentHitpoints = 0));
        sim.checkEncounterEnd();

        // Drive the queue until the restart has spawned the next wave
        for (let i = 0; i < 50 && !sim.enemies; i++) {
            sim.processEvent(sim.eventQueue.getNextEvent());
        }
        expect(sim.enemies).toBeTruthy();

        const known = new Set([...sim.players, ...sim.enemies]);
        const stray = sim.eventQueue.getMatching((event) => event.source && !known.has(event.source));
        expect(stray).toBeNull();
    });

    test('a pass that both clears the wave and wipes the party counts once, as a wipe', () => {
        // Thorns can kill the last monster and the last player in the same blow.
        // A dungeon run ends when the party is down, so the wave is not credited
        const sim = dungeonSim();

        sim.enemies.forEach((enemy) => (enemy.combatDetails.currentHitpoints = 0));
        sim.players.forEach((player) => (player.combatDetails.currentHitpoints = 0));

        expect(sim.checkEncounterEnd()).toBe(true);

        // No wave credit, no experience, nothing waiting to respawn
        expect(sim.simResult.encounters).toBe(0);
        expect(sim.simResult.experienceGained.player1).toBeUndefined();
        expect(sim.eventQueue.containsEventOfType(EnemyRespawnEvent.type)).toBe(false);

        // Exactly one restart, and one failure once it runs
        const restarts = sim.eventQueue.minHeap.data.filter((e) => e.type === CombatStartEvent.type);
        expect(restarts).toHaveLength(1);
        expect(sim.allPlayersDead).toBe(true);
        sim.startNewEncounter();
        expect(sim.zone.dungeonsFailed).toBe(1);
        expect(sim.zone.dungeonsCompleted).toBe(0);
    });
});

/**
 * Deaths counted by the auto-attack path.
 *
 * Pierce keeps one attack swinging, and a monster picks its next victim by
 * threat. Rolling that against the list of targets alive when the attack
 * *started* can pick a player this same attack already killed: the corpse takes
 * a second 0-damage hit and is counted dead twice.
 */
describe('pierce does not kill anyone twice', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    /**
     * One monster auto-attack with guaranteed pierce into a two-player party
     * standing at a single hitpoint each.
     * @param {number} seed - RNG seed
     * @returns {CombatSimulator}
     */
    function pierceSwing(seed) {
        installGameData();
        seedSimRng(seed);
        const zone = new Zone(ZONE_HRID, 0);
        const players = ['player1', 'player2'].map((hrid) => {
            const player = fixturePlayer();
            player.hrid = hrid;
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = [];
            return player;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((player) => {
            player.reset(sim.simulationTime);
            player.combatDetails.currentHitpoints = 1;
        });
        sim.enemies = [new Monster(TOAD_HRID, 0)];
        sim.enemies[0].reset(sim.simulationTime);
        // Always pierce, so one swing walks the whole party
        sim.enemies[0].combatDetails.combatStats.pierce = 1;

        sim.processAutoAttackEvent(new AutoAttackEvent(sim.simulationTime, sim.enemies[0]));
        return sim;
    }

    test('a player is counted dead once, however many times the swing pierces', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const sim = pierceSwing(seed);
            for (const player of sim.players) {
                const down = player.combatDetails.currentHitpoints === 0;
                expect(sim.simResult.deaths[player.hrid] ?? 0).toBe(down ? 1 : 0);
            }
            clearSimRng();
            setGameData(null);
        }
    });

    test('and no corpse takes a zero-damage hit', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const sim = pierceSwing(seed);
            const landed = sim.simResult.attacks[TOAD_HRID] ?? {};
            for (const byTarget of Object.values(landed)) {
                expect(byTarget.autoAttack?.[0] ?? 0).toBe(0);
            }
            clearSimRng();
            setGameData(null);
        }
    });

    test('a surviving high-threat player is not hit twice by one piercing swing', () => {
        const sim = pierceSwing(7);
        const [tank, other] = sim.players;

        // Re-run the swing with both players healthy enough to survive it. A
        // zero-threat second player makes the first threat roll deterministic:
        // without excluding prior targets, both pierce hits land on the tank.
        sim.simResult.attacks = {};
        sim.eventQueue.clear();
        for (const player of sim.players) {
            player.combatDetails.maxHitpoints = 1_000_000;
            player.combatDetails.currentHitpoints = 1_000_000;
            player.combatDetails.smashEvasionRating = 0;
        }
        tank.combatDetails.combatStats.threat = 100;
        other.combatDetails.combatStats.threat = 0;
        sim.enemies[0].combatDetails.smashAccuracyRating = 1_000_000;

        sim.processAutoAttackEvent(new AutoAttackEvent(sim.simulationTime, sim.enemies[0]));

        const attemptsAgainst = (player) =>
            Object.values(sim.simResult.attacks[TOAD_HRID]?.[player.hrid]?.autoAttack ?? {}).reduce(
                (sum, count) => sum + count,
                0
            );
        expect(attemptsAgainst(tank)).toBe(1);
        expect(attemptsAgainst(other)).toBe(1);
    });
});

/**
 * A revived monster is still one spawn.
 *
 * `simResult.deaths[monsterHrid]` is read as a kill count: the combat adapter
 * prices a run's loot by multiplying it against the drop table, and
 * utils/expected-kills.js models the same quantity as spawns per battle. Loot
 * is a spawn's, not a knockdown's, so a monster raised and killed again must
 * still be one.
 */
describe('revive takes the death back', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    const REVIVE_EFFECT = {
        targetType: 'deadAlly',
        combatStyleHrid: '/combat_styles/magic',
        damageFlat: 100,
        damageRatio: 0,
    };

    test('killed, revived, killed again is one kill for drops', () => {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;

        const healer = new Monster(RAT_HRID, 0);
        const victim = new Monster(TOAD_HRID, 0);
        [healer, victim].forEach((monster) => monster.reset(sim.simulationTime));
        sim.enemies = [healer, victim];
        sim.simResult.updateTimeSpentAlive(victim.hrid, true, sim.simulationTime);

        // First death
        victim.combatDetails.currentHitpoints = 0;
        sim.simResult.addDeath(victim);
        sim.simResult.updateTimeSpentAlive(victim.hrid, false, sim.simulationTime);

        // Raised
        sim.simulationTime += ONE_SECOND;
        sim.processAbilityReviveEffect(healer, { hrid: '/abilities/revive' }, REVIVE_EFFECT);
        expect(victim.combatDetails.currentHitpoints).toBeGreaterThan(0);
        expect(sim.simResult.deaths[TOAD_HRID] ?? 0).toBe(0);

        // And killed for good
        sim.simulationTime += ONE_SECOND;
        victim.combatDetails.currentHitpoints = 0;
        sim.simResult.addDeath(victim);
        sim.simResult.updateTimeSpentAlive(victim.hrid, false, sim.simulationTime);

        expect(sim.simResult.deaths[TOAD_HRID]).toBe(1);
        const entry = sim.simResult.timeSpentAlive.find((e) => e.name === TOAD_HRID);
        expect(entry.count).toBe(1);
    });

    /**
     * Dying clears every event that names the unit, expiry checks included, and
     * nothing else prunes a buff. A revived unit whose checks were not re-armed
     * kept a timed buff for the rest of the encounter.
     */
    test('a revived unit keeps its buffs only for what is left of their duration', () => {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const players = ['player1', 'player2'].map((hrid) => {
            const p = fixturePlayer();
            p.hrid = hrid;
            p.zoneBuffs = zone.buffs;
            p.extraBuffs = [];
            return p;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((p) => p.reset(sim.simulationTime));

        const victim = players[1];
        victim.addBuff(
            {
                uniqueHrid: '/buff_uniques/test_aura',
                typeHrid: '/buff_types/damage',
                flatBoost: 0,
                ratioBoost: 0.3,
                duration: 10 * ONE_SECOND,
            },
            sim.simulationTime
        );
        const expiry = sim.simulationTime + 10 * ONE_SECOND;

        // Down, which is what sweeps the buff's own expiry check off the queue
        victim.combatDetails.currentHitpoints = 0;
        sim.simResult.addDeath(victim);
        sim.eventQueue.clearEventsForUnit(victim);

        sim.simulationTime += ONE_SECOND;
        sim.processAbilityReviveEffect(players[0], { hrid: '/abilities/revive' }, REVIVE_EFFECT);

        const checks = sim.eventQueue.minHeap.data.filter(
            (event) => event.type === 'checkBuffExpiration' && event.source === victim
        );
        expect(checks.map((event) => event.time)).toContain(expiry);

        // And the buff really goes when that check fires
        sim.simulationTime = expiry;
        victim.removeExpiredBuffs(sim.simulationTime);
        expect(victim.combatBuffs['/buff_uniques/test_aura']).toBeUndefined();
    });

    test('a revived ally loses crowd control without losing a still-active curse', () => {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const players = ['player1', 'player2'].map((hrid) => {
            const player = fixturePlayer();
            player.hrid = hrid;
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = [];
            return player;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((player) => player.reset(sim.simulationTime));
        sim.enemies = [new Monster(RAT_HRID, 0)];
        sim.enemies[0].reset(sim.simulationTime);

        const victim = players[1];
        victim.addBuff(
            {
                uniqueHrid: '/buff_uniques/curse',
                typeHrid: '/buff_types/damage_taken',
                ratioBoost: 0,
                flatBoost: 0.25,
                duration: 15 * ONE_SECOND,
            },
            sim.simulationTime
        );
        expect(victim.combatDetails.combatStats.damageTaken).toBeCloseTo(0.25, 10);
        victim.isStunned = true;
        victim.isBlinded = true;
        victim.isSilenced = true;
        victim.stunExpireTime = 4 * ONE_SECOND;
        victim.blindExpireTime = 4 * ONE_SECOND;
        victim.silenceExpireTime = 4 * ONE_SECOND;
        sim.eventQueue.addEvent(new StunExpirationEvent(victim.stunExpireTime, victim));
        sim.eventQueue.addEvent(new BlindExpirationEvent(victim.blindExpireTime, victim));
        sim.eventQueue.addEvent(new SilenceExpirationEvent(victim.silenceExpireTime, victim));

        victim.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(victim);
        sim.simulationTime += ONE_SECOND;
        sim.processAbilityReviveEffect(players[0], { hrid: '/abilities/revive' }, REVIVE_EFFECT);

        expect(victim.combatDetails.currentHitpoints).toBeGreaterThan(0);
        expect(victim.isStunned).toBe(false);
        expect(victim.isBlinded).toBe(false);
        expect(victim.isSilenced).toBe(false);
        expect(victim.stunExpireTime).toBeNull();
        expect(victim.blindExpireTime).toBeNull();
        expect(victim.silenceExpireTime).toBeNull();
        expect(victim.combatDetails.combatStats.damageTaken).toBeCloseTo(0.25, 10);
        expect(sim.eventQueue.getByTypeAndSource(AutoAttackEvent.type, victim)).not.toBeNull();
    });

    test('but a revived player still shows every time they went down', () => {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const players = ['player1', 'player2'].map((hrid) => {
            const p = fixturePlayer();
            p.hrid = hrid;
            p.zoneBuffs = zone.buffs;
            p.extraBuffs = [];
            return p;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((p) => p.reset(sim.simulationTime));

        players[1].combatDetails.currentHitpoints = 0;
        sim.simResult.addDeath(players[1]);

        sim.processAbilityReviveEffect(players[0], { hrid: '/abilities/revive' }, REVIVE_EFFECT);

        expect(sim.simResult.deaths.player2).toBe(1);
    });
});

/**
 * Boss progress in an ordinary zone.
 *
 * Zone.failWave() counts a dungeon failure and resets encountersKilled — which
 * outside a dungeon is the count towards the next boss. Running it on any death
 * wiped boss progress in ordinary zones, a reset the game does not do
 * (utils/expected-kills.js models none either).
 */
describe('dying in an ordinary zone', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('keeps the progress towards the next boss', () => {
        installGameData();
        seedSimRng(11);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();

        zone.getRandomEncounter();
        zone.getRandomEncounter();
        const progress = zone.encountersKilled;
        expect(progress).toBeGreaterThan(1);

        sim.allPlayersDead = true;
        sim.startNewEncounter();

        expect(zone.encountersKilled).toBeGreaterThan(progress);
        expect(zone.dungeonsFailed).toBe(0);
    });
});

/**
 * A monster with a missing or zero enrageTime must not poison XP.
 *
 * checkEncounterEnd divides by enrageTime to compute experienceRate; a
 * degenerate 0/absent value made it NaN, and NaN slips past both the `=== 0`
 * re-check and the `<= 0` warning, silently zeroing every awarded XP total.
 */
describe('a monster with no enrage time', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('yields finite XP instead of NaN', () => {
        installGameData();
        seedSimRng(7);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = 5 * ONE_SECOND;
        sim.enrageBeginTime = 0;
        player.reset(sim.simulationTime);

        const victim = new Monster(TOAD_HRID, 0);
        victim.reset(sim.simulationTime);
        // Degenerate game data: enrageTime absent/zero
        victim.enrageTime = 0;
        victim.combatDetails.currentHitpoints = 0;
        sim.enemies = [victim];

        sim.checkEncounterEnd();

        expect(victim.experienceRate).toBe(1.0);
        const xp = sim.simResult.experienceGained.player1;
        Object.values(xp).forEach((value) => expect(Number.isFinite(value)).toBe(true));
        expect(xp.melee).toBeGreaterThan(0);
    });
});

/**
 * A damage-over-time tick must never re-kill a corpse.
 *
 * Every melee death site reads targetWasAlive before the blow so a zero-damage
 * hit on a downed unit is not credited as a fresh death; the DoT tick lacked
 * that guard. It is currently unreachable (clearEventsForUnit drops queued DoT
 * ticks on death), but one event-ordering change from double-counting a kill —
 * and deaths[monsterHrid] prices a run's loot.
 */
describe('a damage-over-time tick on a corpse', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('does not count a second death on an already-dead unit', () => {
        installGameData();
        seedSimRng(5);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;

        const victim = new Monster(TOAD_HRID, 0);
        victim.reset(sim.simulationTime);
        sim.enemies = [victim];

        // Already down and already counted once
        victim.combatDetails.currentHitpoints = 0;
        sim.simResult.addDeath(victim);
        expect(sim.simResult.deaths[TOAD_HRID]).toBe(1);

        const tick = new DamageOverTimeEvent(sim.simulationTime, player, victim, 100, 5, 1, '/combat_styles/smash');
        sim.processDamageOverTimeTickEvent(tick);

        expect(sim.simResult.deaths[TOAD_HRID]).toBe(1);
    });
});

/**
 * A damage-over-time tick outside a dungeon must not fill the wipe-log buffer.
 *
 * The other seven addToWipeLogs sites gate on zone.isDungeon; the DoT tick did
 * not, so in a dungeon its per-tick lines evict the damage that explains a wipe
 * from the 200-entry ring buffer. Diagnostic only — no simulated number moves.
 */
describe('a damage-over-time tick outside a dungeon', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('writes no wipe-log line', () => {
        installGameData();
        seedSimRng(6);
        const zone = new Zone(ZONE_HRID, 0);
        expect(zone.isDungeon).toBe(false);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;

        const victim = new Monster(TOAD_HRID, 0);
        victim.reset(sim.simulationTime);
        sim.enemies = [victim];

        const tick = new DamageOverTimeEvent(sim.simulationTime, player, victim, 100, 5, 1, '/combat_styles/smash');
        sim.processDamageOverTimeTickEvent(tick);

        expect(sim.wipeLogs.count).toBe(0);
    });
});

/**
 * "Avg completion time" must match the in-game dungeon tracker's key→key
 * definition: the mean of completion-to-completion intervals over consecutive
 * successful runs. The old `simulatedTime / dungeonsCompleted` divided the whole
 * simulated window (including the unfinished final run, and any wipe time) by
 * only the completed runs, so it read systematically longer than a real clear.
 */
describe('dungeon clean clear-time metric', () => {
    const DUNGEON_HRID = '/actions/combat/golden_crypt';

    function installDungeon(maxWaves = 2) {
        installGameData();
        getGameData().actionDetailMap[DUNGEON_HRID] = {
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: { bossSpawns: null },
                dungeonInfo: {
                    maxWaves,
                    fixedSpawnsMap: {
                        1: [{ combatMonsterHrid: RAT_HRID, difficultyTier: 0 }],
                        2: [{ combatMonsterHrid: TOAD_HRID, difficultyTier: 0 }],
                    },
                    randomSpawnInfoMap: null,
                },
            },
        };
    }

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('averages completion-to-completion intervals, excluding the unfinished tail', () => {
        installDungeon();
        seedSimRng(11);
        const zone = new Zone(DUNGEON_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];

        const result = new CombatSimulator([player], zone).simulate(600 * ONE_SECOND);

        // The fixture player clears these trivial waves every time
        expect(result.isDungeon).toBe(true);
        expect(result.dungeonsFailed).toBe(0);
        expect(result.dungeonsCompleted).toBeGreaterThan(2);

        // With no wipes, every completion after the first forms a clean pair
        expect(result.dungeonCleanClearCount).toBe(result.dungeonsCompleted - 1);
        expect(result.dungeonCleanClearTimeTotal).toBeGreaterThan(0);

        const cleanAvg = result.dungeonCleanClearTimeTotal / result.dungeonCleanClearCount;
        const naiveAvg = result.simulatedTime / result.dungeonsCompleted;

        // The naive average carries the unfinished final run's elapsed time in
        // its numerator without crediting it, so it is strictly larger.
        expect(cleanAvg).toBeLessThan(naiveAvg);

        // Each clean pair is exactly one completion-to-completion interval; they
        // are consistent, so the total is an integer multiple of one cycle.
        const perCycle = result.dungeonCleanClearTimeTotal / result.dungeonCleanClearCount;
        expect(perCycle).toBeGreaterThan(0);
    });

    test('a wipe breaks the clear-time pair', () => {
        installDungeon();
        seedSimRng(3);
        const zone = new Zone(DUNGEON_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = 10 * ONE_SECOND;
        player.reset(sim.simulationTime);
        sim.enemies = zone.getNextWave();
        sim.enemies.forEach((enemy) => enemy.reset(sim.simulationTime));
        // Open the wave's alive window that startNewEncounter would have opened
        sim.simResult.updateTimeSpentAlive('#' + (zone.encountersKilled - 1).toString(), true, sim.simulationTime);

        // Clear the wave, then wipe the party
        sim.enemies.forEach((enemy) => (enemy.combatDetails.currentHitpoints = 0));
        sim.checkEncounterEnd();
        sim.simulationTime += ONE_SECOND;
        sim.players.forEach((p) => (p.combatDetails.currentHitpoints = 0));
        sim.checkEncounterEnd();

        expect(sim.dungeonPairBroken).toBe(true);
    });
});

/**
 * The other two doors a downed player comes back through.
 *
 * A cast revive re-arms the buff expiry checks that dying swept off the queue.
 * Nothing else prunes a buff, so every other path that puts a corpse back on its
 * feet owes the same re-arming: clearing a dungeon heals the whole party
 * (survivors and corpses alike), and a wipe restart resets the party while
 * deliberately keeping its still-running buffs. Both left a timed buff running
 * for the rest of the run — an accuracy or damage aura that never lapses is a
 * free permanent upgrade the player does not have.
 */
describe('a buff does not outlive its duration when a downed player is put back up', () => {
    const DUNGEON_HRID = '/actions/combat/golden_crypt';
    const TEST_BUFF = {
        uniqueHrid: '/buff_uniques/test_aura',
        typeHrid: '/buff_types/damage',
        flatBoost: 0,
        ratioBoost: 0.3,
        duration: 10 * ONE_SECOND,
    };

    /** A two-wave dungeon of fixed rosters — the wave draw is not what is under test. */
    function installDungeon() {
        installGameData();
        getGameData().actionDetailMap[DUNGEON_HRID] = {
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: { bossSpawns: null },
                dungeonInfo: {
                    maxWaves: 2,
                    fixedSpawnsMap: {
                        1: [{ combatMonsterHrid: RAT_HRID, difficultyTier: 0 }],
                        2: [{ combatMonsterHrid: TOAD_HRID, difficultyTier: 0 }],
                    },
                    randomSpawnInfoMap: null,
                },
            },
        };
    }

    /**
     * A seeded dungeon sim with `count` players, each buffed and ready to fight.
     * @param {number} count - Party size
     * @returns {{sim: CombatSimulator, zone: Zone, players: Player[]}}
     */
    function buffedParty(count) {
        installDungeon();
        seedSimRng(3);
        const zone = new Zone(DUNGEON_HRID, 0);
        const players = Array.from({ length: count }, (_, i) => {
            const player = fixturePlayer();
            player.hrid = 'player' + (i + 1);
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = [];
            return player;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((player) => player.reset(sim.simulationTime));
        players.forEach((player) => player.addBuff(TEST_BUFF, sim.simulationTime));
        return { sim, zone, players };
    }

    /**
     * The buff-expiry checks standing for one unit.
     * @param {CombatSimulator} sim - The simulator to read
     * @param {Object} unit - The unit the checks must name
     * @returns {number[]} Their event times
     */
    function expiryChecks(sim, unit) {
        return sim.eventQueue.minHeap.data
            .filter((event) => event.type === 'checkBuffExpiration' && event.source === unit)
            .map((event) => event.time);
    }

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('clearing the dungeon re-arms the checks of a party member who died on the way', () => {
        const { sim, zone, players } = buffedParty(2);
        const expiry = sim.simulationTime + TEST_BUFF.duration;

        // One player goes down mid-run; in a dungeon nobody respawns, so they
        // stay down until the clear. Dying is what sweeps their expiry check.
        const victim = players[1];
        victim.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(victim);
        expect(expiryChecks(sim, victim)).toEqual([]);

        // The next wave wraps past maxWaves — the clear that heals the party
        zone.encountersKilled = 3;
        sim.enemies = null;
        sim.simulationTime += ONE_SECOND;
        sim.startNewEncounter();

        expect(zone.dungeonsCompleted).toBe(1);
        expect(victim.combatDetails.currentHitpoints).toBe(victim.combatDetails.maxHitpoints);
        expect(expiryChecks(sim, victim)).toContain(expiry);

        // And the buff really goes when that check fires
        sim.simulationTime = expiry;
        victim.removeExpiredBuffs(sim.simulationTime);
        expect(victim.combatBuffs[TEST_BUFF.uniqueHrid]).toBeUndefined();
    });

    test('a quantity buff that lapses between the boss kill and the respawn still pays the clear', () => {
        const { sim, zone, players } = buffedParty(1);
        const player = players[0];
        player.addBuff(
            {
                uniqueHrid: '/buff_uniques/test_quantity',
                typeHrid: '/buff_types/combat_drop_quantity',
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoost: 0.2,
                flatBoostLevelBonus: 0,
                duration: 10 * ONE_SECOND,
            },
            sim.simulationTime
        );

        // Fight the last wave and kill the boss while the buff is up
        zone.getNextWave();
        sim.enemies = zone.getNextWave();
        sim.enemies.forEach((enemy) => enemy.reset(sim.simulationTime));
        sim.simResult.updateTimeSpentAlive('#' + (zone.encountersKilled - 1).toString(), true, sim.simulationTime);
        sim.simulationTime += 5 * ONE_SECOND;
        sim.enemies.forEach((enemy) => (enemy.combatDetails.currentHitpoints = 0));
        sim.checkEncounterEnd();

        // The buff lapses in the gap before the respawn fires
        sim.simulationTime += 8 * ONE_SECOND;
        player.removeExpiredBuffs(sim.simulationTime);
        expect(player.combatDetails.combatStats.combatDropQuantity).toBe(0);
        sim.startNewEncounter();

        expect(zone.dungeonsCompleted).toBe(1);
        // One record for the one completion, at the quantity held at the kill
        expect(sim.simResult.dungeonQtyStates.player1).toEqual({ 0.2: 1 });
    });

    test('a wipe restart re-arms the checks the wipe itself threw away', () => {
        const { sim, players } = buffedParty(1);
        const expiry = sim.simulationTime + TEST_BUFF.duration;

        const victim = players[0];
        victim.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(victim);
        sim.allPlayersDead = true;
        sim.enemies = null;

        // The CombatStartEvent the wipe schedules. reset() keeps the buff by
        // design (it is still inside its duration), so the check must come back.
        sim.simulationTime += ONE_SECOND;
        sim.processCombatStartEvent({ time: sim.simulationTime });

        expect(victim.combatBuffs[TEST_BUFF.uniqueHrid]).toBeDefined();
        expect(expiryChecks(sim, victim)).toContain(expiry);

        sim.simulationTime = expiry;
        victim.removeExpiredBuffs(sim.simulationTime);
        expect(victim.combatBuffs[TEST_BUFF.uniqueHrid]).toBeUndefined();
    });
});

/**
 * A wave transition resets every auto attack.
 *
 * The measured rule (the server's own per-action delay field, 2026-09-02): the
 * first swing after a spawn lands one full attack interval after the spawn, for
 * every player, whatever their weapon speed. Nothing a player had queued before
 * the clear crosses into the next wave.
 *
 * The weapon-speed split this replaces is why both speeds are pinned. Retiring
 * only the monsters' swings at the clear let a player's swing run on into the
 * ~3.04 s gap: a fast build's swing fell inside the gap and was dropped there
 * with no re-arm, so it reset anyway, while a build slower than the gap carried
 * its swing past the spawn and landed it early. The fixture's interval is
 * ~2.90 s; the slow party wears a -20% attack speed buff for ~3.62 s.
 *
 * The fixture party is deliberately sturdy and ability-less: nobody dies, is
 * stunned, blinded or silenced, so every swing time is the auto-attack rule.
 */
describe('a wave transition and the swings that cross it', () => {
    const PARTY_SECONDS = 600;
    const RESPAWN_GAP = 3.0369 * ONE_SECOND;

    /**
     * A party member tough enough to survive the fixture zone for a whole run.
     * @param {string} hrid - Unique player identifier
     * @returns {Player} The party member
     */
    function partyPlayer(hrid) {
        return Player.createFromDTO({
            hrid,
            staminaLevel: 110,
            intelligenceLevel: 40,
            attackLevel: 70,
            meleeLevel: 70,
            defenseLevel: 100,
            rangedLevel: 1,
            magicLevel: 1,
            equipment: {},
            food: [null, null, null],
            drinks: [null, null, null],
            abilities: [null, null, null, null],
            houseRooms: {},
            debuffOnLevelGap: 0,
        });
    }

    /**
     * One seeded party run, with every respawn gap and every spawn recorded.
     *
     * A gap opens on the pass that sets `this.enemies` to null — in this open
     * zone that is the wave-cleared branch and nothing else — and every auto
     * attack processed while the list is null fell inside it. At each spawn the
     * swing every player has queued is read straight after `startAttacks`.
     * Gaps and spawns with somebody down are dropped: a corpse has no swing.
     * @param {number} seed - RNG seed
     * @param {number} partySize - Number of players in the party
     * @param {Array<Object>} [extraBuffs] - Permanent buffs every player wears
     * @returns {Object} The run's players, gaps, spawns and attack interval
     */
    function partyRun(seed, partySize, extraBuffs = []) {
        installGameData();
        seedSimRng(seed);

        const zone = new Zone(ZONE_HRID, 0);
        const players = [];
        for (let i = 1; i <= partySize; i++) {
            const player = partyPlayer(`party${i}`);
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = extraBuffs;
            players.push(player);
        }

        const simulator = new CombatSimulator(players, zone);
        const gaps = [];
        const spawns = [];
        let openGap = null;
        const processAutoAttack = simulator.processAutoAttackEvent.bind(simulator);
        simulator.processAutoAttackEvent = (event) => {
            const hadEnemies = Boolean(simulator.enemies);
            if (!hadEnemies && openGap) {
                openGap.swings.push(event.source.hrid);
            }
            processAutoAttack(event);
            if (hadEnemies && !simulator.enemies) {
                openGap = {
                    killer: event.source.hrid,
                    aliveAtOpen: players.filter((player) => player.combatDetails.currentHitpoints > 0).length,
                    swings: [],
                };
                gaps.push(openGap);
            }
        };
        const processRespawn = simulator.processEnemyRespawnEvent.bind(simulator);
        simulator.processEnemyRespawnEvent = (event) => {
            processRespawn(event);
            openGap = null;
            spawns.push({
                at: simulator.simulationTime,
                alive: players.filter((player) => player.combatDetails.currentHitpoints > 0).length,
                swings: players.map(
                    (player) => simulator.eventQueue.getByTypeAndSource(AutoAttackEvent.type, player)?.time ?? null
                ),
            });
        };

        simulator.simulate(PARTY_SECONDS * ONE_SECOND);
        return {
            players,
            gaps: gaps.filter((gap) => gap.aliveAtOpen === partySize),
            spawns: spawns.filter((spawn) => spawn.alive === partySize),
            attackInterval: players[0].combatDetails.combatStats.attackInterval,
        };
    }

    /** A permanent -20% attack speed buff: a ~2.90 s fixture swing becomes ~3.62 s, slower than the gap. */
    const SLOW_BUFF = {
        uniqueHrid: '/buff_uniques/test_slow_swing',
        typeHrid: '/buff_types/attack_speed',
        ratioBoost: -0.2,
        ratioBoostLevelBonus: 0,
        flatBoost: 0,
        flatBoostLevelBonus: 0,
        startTime: '0001-01-01T00:00:00Z',
        duration: 0,
    };

    test('no player swing lands inside a respawn gap', () => {
        const { gaps, attackInterval } = partyRun(20260806, 3);

        // A fast build: its swing would fall inside the gap if anything carried
        expect(attackInterval).toBeLessThan(RESPAWN_GAP);
        // Enough waves that this is a pattern rather than an accident
        expect(gaps.length).toBeGreaterThanOrEqual(10);
        for (const gap of gaps) {
            expect(gap.swings).toEqual([]);
        }
    });

    test.each([
        ['faster', []],
        ['slower', [SLOW_BUFF]],
    ])('a build %s than the gap takes its first swing one full interval after the spawn', (_label, buffs) => {
        const { spawns, attackInterval } = partyRun(20260806, 3, buffs);

        if (buffs.length) {
            expect(attackInterval).toBeGreaterThan(RESPAWN_GAP);
        } else {
            expect(attackInterval).toBeLessThan(RESPAWN_GAP);
        }
        // Respawns only: the combat start goes through CombatStartEvent
        expect(spawns.length).toBeGreaterThanOrEqual(10);
        for (const spawn of spawns) {
            for (const swing of spawn.swings) {
                expect(swing).not.toBeNull();
                expect(swing - spawn.at).toBeCloseTo(attackInterval, 0);
            }
        }
    });
});

/**
 * Crowd control across a dungeon clear.
 *
 * Dying sweeps every event that names the unit, which takes the stun, blind and
 * silence expirations with it, and nothing at death lowers the flags those
 * events exist to lower. The dungeon clear then stands the body up. If it does
 * not lower them itself, nothing ever will: there is no event left that could.
 *
 * The flags are not symmetrical in how they disable a player, so the tests are
 * not either. A stuck stun or silence blocks `shouldTrigger`, so abilities and
 * consumables stop forever while autos carry on; a stuck blind sends
 * `addNextAttackEvent` down its else branch, which queues nothing at all — that
 * one is a player who simply stops fighting, which is why the "can they still
 * act" assertion below is written against blind.
 */
describe('crowd control does not survive a dungeon-clear revive', () => {
    const DUNGEON_HRID = '/actions/combat/golden_oubliette';

    /** A two-wave dungeon of fixed rosters — the wave draw is not what is under test. */
    function installDungeon() {
        installGameData();
        getGameData().actionDetailMap[DUNGEON_HRID] = {
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: { bossSpawns: null },
                dungeonInfo: {
                    maxWaves: 2,
                    fixedSpawnsMap: {
                        1: [{ combatMonsterHrid: RAT_HRID, difficultyTier: 0 }],
                        2: [{ combatMonsterHrid: TOAD_HRID, difficultyTier: 0 }],
                    },
                    randomSpawnInfoMap: null,
                },
            },
        };
    }

    /**
     * A seeded dungeon sim with `count` players, one second into the run.
     * @param {number} count - Party size
     * @returns {{sim: CombatSimulator, zone: Zone, players: Player[]}}
     */
    function party(count) {
        installDungeon();
        seedSimRng(11);
        const zone = new Zone(DUNGEON_HRID, 0);
        const players = Array.from({ length: count }, (_, i) => {
            const player = fixturePlayer();
            player.hrid = 'player' + (i + 1);
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = [];
            return player;
        });
        const sim = new CombatSimulator(players, zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        players.forEach((player) => player.reset(sim.simulationTime));
        return { sim, zone, players };
    }

    /**
     * Wrap the wave counter past maxWaves and spawn, which is the clear.
     * @param {CombatSimulator} sim - The simulator to advance
     * @param {Zone} zone - Its zone
     */
    function clearTheDungeon(sim, zone) {
        zone.encountersKilled = 3;
        sim.enemies = null;
        sim.simulationTime += ONE_SECOND;
        sim.startNewEncounter();
        expect(zone.dungeonsCompleted).toBe(1);
    }

    /**
     * Kill a player the way the engine does: zero them and sweep their events,
     * their queued crowd-control expiration among them.
     * @param {CombatSimulator} sim - The simulator holding the queue
     * @param {Object} victim - The player to put down
     */
    function kill(sim, victim) {
        victim.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(victim);
    }

    /**
     * Events of one type standing for one unit.
     * @param {CombatSimulator} sim - The simulator to read
     * @param {string} type - The event type
     * @param {Object} unit - The unit the events must name
     * @returns {Object[]} The matching events
     */
    function eventsFor(sim, type, unit) {
        return sim.eventQueue.minHeap.data.filter((event) => event.type === type && event.source === unit);
    }

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('a player stunned, then killed, is not still stunned after the clear', () => {
        const { sim, zone, players } = party(2);
        const victim = players[1];

        victim.isStunned = true;
        victim.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        sim.eventQueue.addEvent(new StunExpirationEvent(victim.stunExpireTime, victim));

        kill(sim, victim);
        expect(eventsFor(sim, StunExpirationEvent.type, victim)).toEqual([]);

        clearTheDungeon(sim, zone);

        expect(victim.combatDetails.currentHitpoints).toBe(victim.combatDetails.maxHitpoints);
        expect(victim.isStunned).toBe(false);
        // Not merely lowered: no stale time left behind either. A trigger reads
        // `stunExpireTime === currentTime`, so a stale one is a live landmine.
        expect(victim.stunExpireTime).toBeNull();
    });

    test('a player blinded, then killed, is not still blinded after the clear', () => {
        const { sim, zone, players } = party(2);
        const victim = players[1];

        victim.isBlinded = true;
        victim.blindExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        sim.eventQueue.addEvent(new BlindExpirationEvent(victim.blindExpireTime, victim));

        kill(sim, victim);
        clearTheDungeon(sim, zone);

        expect(victim.isBlinded).toBe(false);
        expect(victim.blindExpireTime).toBeNull();
    });

    test('a player silenced, then killed, is not still silenced after the clear', () => {
        const { sim, zone, players } = party(2);
        const victim = players[1];

        victim.isSilenced = true;
        victim.silenceExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        sim.eventQueue.addEvent(new SilenceExpirationEvent(victim.silenceExpireTime, victim));

        kill(sim, victim);
        clearTheDungeon(sim, zone);

        expect(victim.isSilenced).toBe(false);
        expect(victim.silenceExpireTime).toBeNull();
    });

    test('the revived player can actually act on the next wave, not merely read as free', () => {
        // Blind is the flag that proves it. A lowered `isBlinded` and a queued
        // swing are two different things: `addNextAttackEvent` queues nothing
        // while the flag is up, so a half-fix that only lowered flags after
        // `startAttacks` had already run would pass the assertions above and
        // still leave this player standing there doing nothing.
        const { sim, zone, players } = party(2);
        const victim = players[1];

        victim.isBlinded = true;
        victim.blindExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        sim.eventQueue.addEvent(new BlindExpirationEvent(victim.blindExpireTime, victim));

        kill(sim, victim);
        clearTheDungeon(sim, zone);

        expect(eventsFor(sim, AutoAttackEvent.type, victim).length).toBe(1);
        expect(victim.isOutOfMana).toBe(false);
    });

    test('a player still standing keeps the stun that is legitimately running', () => {
        const { sim, zone, players } = party(2);
        const [standing, victim] = players;

        standing.isStunned = true;
        standing.stunExpireTime = sim.simulationTime + 30 * ONE_SECOND;
        sim.eventQueue.addEvent(new StunExpirationEvent(standing.stunExpireTime, standing));
        const expireTime = standing.stunExpireTime;

        // Somebody has to be down, or the revive branch is not exercised at all
        kill(sim, victim);
        clearTheDungeon(sim, zone);

        expect(standing.isStunned).toBe(true);
        expect(standing.stunExpireTime).toBe(expireTime);
        expect(eventsFor(sim, StunExpirationEvent.type, standing).map((event) => event.time)).toEqual([expireTime]);
    });

    test('the clear does not quietly cancel a curse the revived player is carrying', () => {
        // `clearCCs` would have: it zeroes `damageTaken`, which is not a status
        // but the folded value of a buff this branch keeps on purpose. Zeroed
        // here, it would come back at the next `updateCombatDetails` — a stat
        // that disagrees with the buff behind it, for an interval nobody set.
        const { sim, zone, players } = party(2);
        const victim = players[1];

        victim.addBuff(
            {
                uniqueHrid: '/buff_uniques/curse',
                typeHrid: '/buff_types/damage_taken',
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoost: 0.25,
                flatBoostLevelBonus: 0,
                duration: 15000000000,
            },
            sim.simulationTime
        );
        expect(victim.combatDetails.combatStats.damageTaken).toBeCloseTo(0.25, 10);

        victim.isStunned = true;
        victim.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        kill(sim, victim);
        clearTheDungeon(sim, zone);

        expect(victim.isStunned).toBe(false);
        expect(victim.combatBuffs['/buff_uniques/curse']).toBeDefined();
        expect(victim.combatDetails.combatStats.damageTaken).toBeCloseTo(0.25, 10);
    });
});

/**
 * `isOutOfMana` is the fork's own bookkeeping for a unit parked waiting on
 * mana. Three mana-restoration paths read it to decide whether to wake the
 * unit, and the exhaustion window it opens is what `timeOutOfManaSeconds` and
 * `manaExhaustionFraction` report to the food optimizer. So it has to mean
 * exactly one thing, and blindness is not that thing.
 */
describe('out-of-mana is a mana state and nothing else', () => {
    /**
     * A solo fight standing one second in, with the player's own events swept
     * so `addNextAttackEvent` is reached rather than short-circuited by the
     * swing already queued for them.
     * @returns {{sim: CombatSimulator, player: Object}} The simulator and its player
     */
    function soloFight() {
        installGameData();
        seedSimRng(11);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        player.reset(sim.simulationTime);
        sim.startNewEncounter();
        sim.eventQueue.clearEventsForUnit(player);
        return { sim, player };
    }

    /**
     * The least an ability has to be for `addNextAttackEvent` to consider it:
     * it triggers, it costs, and it takes no time to cast.
     * @param {number} manaCost - What the cast costs
     * @returns {Object} A stand-in ability
     */
    function alwaysTriggers(manaCost) {
        return {
            hrid: '/abilities/fixture',
            manaCost,
            castDuration: 0,
            lastUsed: 0,
            shouldTrigger: () => true,
        };
    }

    /**
     * Events of one type standing for one unit.
     * @param {CombatSimulator} sim - The simulator to read
     * @param {string} type - The event type
     * @param {Object} unit - The unit the events must name
     * @returns {Object[]} The matching events
     */
    function queued(sim, type, unit) {
        return sim.eventQueue.minHeap.data.filter((event) => event.type === type && event.source === unit);
    }

    test('blindness does not mark a unit out of mana', () => {
        // Deliberately NOT asserted here: whether a blinded unit queues a swing
        // at all. The engine currently queues nothing, that is inherited and
        // unmeasured (claim 6 in docs/sim-claim-verification.md), and pinning
        // it would make the eventual correction look like a regression. The
        // flag is what this change is about and the flag is all this checks.
        const { sim, player } = soloFight();
        player.isBlinded = true;
        player.combatDetails.currentManapoints = player.combatDetails.maxManapoints;

        sim.addNextAttackEvent(player);

        expect(player.isOutOfMana).toBe(false);
    });

    test('blindness does not mark a unit out of mana when its ability was also unaffordable', () => {
        // The two states at once, which is where the old code was worst: a
        // blinded unit that also could not afford its ability. Giving it mana
        // to spare instead would not test this at all — the cast would succeed
        // and return before the blind branch is ever reached.
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 4;
        player.isBlinded = true;

        sim.addNextAttackEvent(player);

        // The unit flag stays down. What the ability actually cost this unit is
        // `simResult`'s business, and `canUseAbility` records that honestly on
        // its own — the flag is the wake gate, not the ledger.
        expect(player.isOutOfMana).toBe(false);
    });

    test('a blinded survivor cadence wake does not outlive the wave clear', () => {
        // The wake stands in for the swing the clear retires. Left queued it
        // fires in the respawn gap, where addNextAttackEvent evaluates
        // abilities before its no-enemies guard: a ready ability would cast
        // with no target, spend mana and start its cooldown.
        const { sim, player } = soloFight();
        player.isBlinded = true;
        sim.addNextAttackEvent(player);
        expect(queued(sim, AwaitCooldownEvent.type, player).length).toBe(1);
        // A wake with another meaning (mana restoration) must survive the clear.
        const other = { ...player };
        sim.eventQueue.addEvent(new AwaitCooldownEvent(sim.simulationTime + ONE_SECOND, other));

        sim.enemies.forEach((enemy) => {
            enemy.combatDetails.currentHitpoints = 0;
        });
        sim.checkEncounterEnd();

        expect(queued(sim, AwaitCooldownEvent.type, player)).toEqual([]);
        expect(queued(sim, AwaitCooldownEvent.type, other).length).toBe(1);
    });

    test('a blind landing between turns keeps the cancelled swing due time for the first wake', () => {
        const { sim, player } = soloFight();
        const monster = sim.enemies[0];
        const interval = player.combatDetails.combatStats.attackInterval;
        const due = sim.simulationTime + interval;
        sim.eventQueue.addEvent(new AutoAttackEvent(due, player));
        sim.simulationTime = due - ONE_SECOND / 2;
        vi.spyOn(CombatUtilities, 'processAttack').mockReturnValue({
            didHit: true,
            damageDone: 0,
            isCrit: false,
            hpDrain: 0,
            thornDamageDone: 0,
            retaliationDamageDone: 0,
        });
        try {
            sim.processAbilityDamageEffect(
                monster,
                { hrid: '/abilities/fixture_blind' },
                { targetType: 'enemy', blindChance: 1, blindDuration: 5 * ONE_SECOND, damageOverTimeRatio: 0 }
            );
        } finally {
            vi.restoreAllMocks();
        }

        expect(player.isBlinded).toBe(true);
        const wakes = queued(sim, AwaitCooldownEvent.type, player);
        expect(wakes.length).toBe(1);
        expect(wakes[0].time).toBe(due);
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
    });

    test('a blind landing between turns does not let a ready ability cast before the swing was due', () => {
        const { sim, player } = soloFight();
        const monster = sim.enemies[0];
        const interval = player.combatDetails.combatStats.attackInterval;
        const due = sim.simulationTime + interval;
        sim.eventQueue.addEvent(new AutoAttackEvent(due, player));
        sim.simulationTime = due - ONE_SECOND / 2;
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 500;
        vi.spyOn(CombatUtilities, 'processAttack').mockReturnValue({
            didHit: true,
            damageDone: 0,
            isCrit: false,
            hpDrain: 0,
            thornDamageDone: 0,
            retaliationDamageDone: 0,
        });
        try {
            sim.processAbilityDamageEffect(
                monster,
                { hrid: '/abilities/fixture_blind' },
                { targetType: 'enemy', blindChance: 1, blindDuration: 5 * ONE_SECOND, damageOverTimeRatio: 0 }
            );
        } finally {
            vi.restoreAllMocks();
        }

        // Nothing cast at the blind-hit time; the wake stands at the due time.
        expect(queued(sim, AbilityCastEndEvent.type, player)).toEqual([]);
        const wakes = queued(sim, AwaitCooldownEvent.type, player);
        expect(wakes.length).toBe(1);
        expect(wakes[0].time).toBe(due);

        // At the due time the wake runs the ability loop and the cast lands.
        sim.simulationTime = due;
        sim.processEvent(sim.eventQueue.getByTypeAndSource(AwaitCooldownEvent.type, player));
        const casts = queued(sim, AbilityCastEndEvent.type, player);
        expect(casts.length).toBe(1);
        expect(casts[0].time).toBe(due);
    });

    test('in the wipe log, reflected hits come before the life steal of the same swing, at the HP they left', () => {
        const { sim, player } = soloFight();
        sim.zone.isDungeon = true;
        player.combatDetails.currentHitpoints = 100;
        // processAttack applies thorns (30), retaliation (10), then life steal (20): 100 -> 70 -> 60 -> 80
        vi.spyOn(CombatUtilities, 'processAttack').mockImplementation(() => {
            player.combatDetails.currentHitpoints = 80;
            return {
                didHit: false,
                damageDone: 0,
                isCrit: false,
                hpDrain: 0,
                thornType: 'physicalThorns',
                thornDamageDone: 30,
                retaliationDamageDone: 10,
                lifeStealHeal: 20,
                manaLeechMana: 0,
            };
        });
        try {
            sim.processAutoAttackEvent({ source: player });
        } finally {
            vi.restoreAllMocks();
        }
        const entries = sim.getOrderedWipeLogs().map((e) => [e.kind, e.ability, e.beforeHp, e.afterHp]);
        expect(entries).toEqual([
            ['hit', 'physicalThorns', 100, 70],
            ['hit', 'retaliation', 70, 60],
            ['heal', 'lifesteal', 60, 80],
        ]);
    });

    test('a unit that cannot afford its triggered ability still swings', () => {
        // Measured on the live game, and the reason this is a test rather than
        // a detail: a character whose cheapest ability costs 10 mana was driven
        // down to exhaustion and its `atkCounter` kept rising at 34, 24, 14 and
        // 4 mana — below every ability it owned — with an unbroken cadence. A
        // unit idling for mana would have produced no attacks there. Anyone
        // making the unaffordable case pause instead breaks this.
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 4;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AutoAttackEvent.type, player).length).toBe(1);
        expect(queued(sim, AbilityCastEndEvent.type, player)).toEqual([]);
    });

    test('an affordable cast clears a stale out-of-mana flag', () => {
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 500;
        player.isOutOfMana = true;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AbilityCastEndEvent.type, player).length).toBe(1);
        expect(player.isOutOfMana).toBe(false);
    });

    test('the fallback swing does not clear the flag, because it is the starved case', () => {
        // The commonest way to reach the auto attack with the flag already up
        // is that the ability was unaffordable — which is precisely what the
        // flag means. Clearing it here would suppress the wake that mana
        // restoration owes this unit, so the flag is lowered only by the one
        // event that proves the unit is no longer blocked: an affordable cast.
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 4;
        player.isOutOfMana = true;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AutoAttackEvent.type, player).length).toBe(1);
        expect(player.isOutOfMana).toBe(true);
    });
});

/**
 * The three crowd-control effects, as the game's own in-client documentation
 * defines them:
 *
 *   Blind: Prevents using auto attacks.
 *   Silence: Prevents using abilities.
 *   Stun: Prevents using auto attacks, abilities, and consumables.
 *
 * Stun is the only one of the three that was ever enforced indirectly. Applying
 * it cleared the target's queued swing and nothing re-armed it until the stun
 * expired — which holds only while nothing else calls `addNextAttackEvent`, and
 * things do: `startAttacks()` arms every living unit at each wave spawn, so a
 * unit stunned near the end of a wave was handed a swing by the next spawn and
 * attacked straight through its stun. The guard at the top of
 * `addNextAttackEvent` is what makes the state, rather than the queue, decide.
 */
describe('stun stops every action, blind and silence stop one each', () => {
    /**
     * A solo fight standing one second in, with the player's own events swept
     * so `addNextAttackEvent` is reached rather than short-circuited by the
     * swing already queued for them.
     * @returns {{sim: CombatSimulator, player: Object}} The simulator and its player
     */
    function soloFight() {
        installGameData();
        seedSimRng(11);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        player.reset(sim.simulationTime);
        sim.startNewEncounter();
        sim.eventQueue.clearEventsForUnit(player);
        return { sim, player };
    }

    /**
     * The least an ability has to be for `addNextAttackEvent` to consider it.
     * It triggers unconditionally on purpose: the real `Ability.shouldTrigger`
     * refuses while stunned or silenced, and a stub that copied those refusals
     * would only prove itself. This one leaves the refusing to the simulator.
     * @param {number} manaCost - What the cast costs
     * @returns {Object} A stand-in ability
     */
    function alwaysTriggers(manaCost) {
        return {
            hrid: '/abilities/fixture',
            manaCost,
            castDuration: 0,
            lastUsed: 0,
            shouldTrigger: () => true,
        };
    }

    /**
     * Events of one type standing for one unit.
     * @param {CombatSimulator} sim - The simulator to read
     * @param {string} type - The event type
     * @param {Object} unit - The unit the events must name
     * @returns {Object[]} The matching events
     */
    function queued(sim, type, unit) {
        return sim.eventQueue.minHeap.data.filter((event) => event.type === type && event.source === unit);
    }

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('a stunned unit is handed nothing at all', () => {
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = player.combatDetails.maxManapoints;
        player.isStunned = true;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
        expect(queued(sim, AbilityCastEndEvent.type, player)).toEqual([]);
    });

    test('a wave spawn does not re-arm a stunned unit', () => {
        // The bug in its original shape. The stun's own bookkeeping is intact —
        // the queue was cleared when it landed, the expiration event is
        // standing — and the next wave's `startAttacks` still used to hand the
        // unit a swing, because it only ever asked whether the unit was alive.
        const { sim, player } = soloFight();
        player.isStunned = true;
        player.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        sim.eventQueue.addEvent(new StunExpirationEvent(player.stunExpireTime, player));

        sim.startAttacks();

        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
        expect(queued(sim, StunExpirationEvent.type, player).length).toBe(1);
    });

    test('a unit whose stun expires swings again', () => {
        // The ordering this pins is inside `processStunExpirationEvent`: it
        // lowers `isStunned` *before* calling `addNextAttackEvent`. Lower it
        // afterwards and the new guard is still true at that moment, so the
        // unit is never re-armed and stands there for the rest of the run.
        const { sim, player } = soloFight();
        player.isStunned = true;
        player.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        const stunExpirationEvent = new StunExpirationEvent(player.stunExpireTime, player);

        sim.startAttacks();
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);

        sim.simulationTime = player.stunExpireTime;
        sim.processStunExpirationEvent(stunExpirationEvent);

        expect(player.isStunned).toBe(false);
        expect(queued(sim, AutoAttackEvent.type, player).length).toBe(1);
    });

    test('a blind expiring mid-stun does not re-arm a stunned unit', () => {
        // The blind wake reaches the same addNextAttackEvent as the wave
        // spawn and the await-cooldown wake do; this pins that the stun
        // guard there is not somehow bypassed when the call arrives via
        // processBlindExpirationEvent instead.
        const { sim, player } = soloFight();
        player.isStunned = true;
        player.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        player.isBlinded = true;
        player.blindExpireTime = sim.simulationTime + ONE_SECOND;
        const blindExpirationEvent = new BlindExpirationEvent(player.blindExpireTime, player);

        sim.processBlindExpirationEvent(blindExpirationEvent);

        expect(player.isBlinded).toBe(false);
        expect(player.isStunned).toBe(true);
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
        expect(queued(sim, AbilityCastEndEvent.type, player)).toEqual([]);
    });

    test('an await-cooldown wake does not re-arm a stunned unit', () => {
        // Same call path, reached from the mana-restoration wake instead.
        const { sim, player } = soloFight();
        player.isStunned = true;
        player.stunExpireTime = sim.simulationTime + 3 * ONE_SECOND;
        const awaitCooldownEvent = new AwaitCooldownEvent(sim.simulationTime, player);

        sim.processEvent(awaitCooldownEvent);

        expect(player.isStunned).toBe(true);
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
        expect(queued(sim, AbilityCastEndEvent.type, player)).toEqual([]);
    });

    test('a stun does not mark a unit out of mana', () => {
        // Same reason blindness must not: `isOutOfMana` gates the
        // mana-restoration wakes and feeds `timeOutOfManaSeconds` /
        // `manaExhaustionFraction`, which the food optimizer reads. The unit is
        // given an ability it cannot afford, which is the case that would have
        // reached the mana bookkeeping had the guard let it through.
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = 4;
        player.isStunned = true;

        sim.addNextAttackEvent(player);

        expect(player.isOutOfMana).toBe(false);
    });

    test('a blinded unit still casts, because blind stops auto attacks only', () => {
        const { sim, player } = soloFight();
        player.abilities = [alwaysTriggers(10)];
        player.combatDetails.currentManapoints = player.combatDetails.maxManapoints;
        player.isBlinded = true;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AbilityCastEndEvent.type, player).length).toBe(1);
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
    });

    test('a blinded unit casts an ability that comes off cooldown during the blind', () => {
        // Nothing triggers at the moment the blind lands, so the unit falls
        // through to the blind branch. Its ability comes ready a second later,
        // well inside a ten-second blind. Driven through the real event loop:
        // what is at stake is whether anything calls back in before the blind
        // expires, not what addNextAttackEvent does when called.
        const { sim, player } = soloFight();
        const start = sim.simulationTime;
        const readyAt = start + ONE_SECOND;
        let casts = 0;
        player.abilities = [
            {
                hrid: '/abilities/fixture',
                manaCost: 0,
                castDuration: 0,
                lastUsed: 0,
                shouldTrigger: (time) => casts === 0 && time >= readyAt,
            },
        ];
        player.combatDetails.currentManapoints = player.combatDetails.maxManapoints;
        player.isBlinded = true;
        player.blindExpireTime = start + 10 * ONE_SECOND;
        sim.eventQueue.addEvent(new BlindExpirationEvent(player.blindExpireTime, player));
        const tryUseAbility = sim.tryUseAbility.bind(sim);
        let castAt = null;
        sim.tryUseAbility = (source, ability) => {
            if (source === player) {
                casts++;
                castAt = sim.simulationTime;
                return true;
            }
            return tryUseAbility(source, ability);
        };
        let swungWhileBlind = false;
        const processAutoAttack = sim.processAutoAttackEvent.bind(sim);
        sim.processAutoAttackEvent = (event) => {
            if (event.source === player && player.isBlinded) swungWhileBlind = true;
            processAutoAttack(event);
        };

        sim.addNextAttackEvent(player);
        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);

        while (sim.eventQueue.minHeap.data.length && sim.simulationTime < player.blindExpireTime) {
            const event = sim.eventQueue.getNextEvent();
            if (event.time >= player.blindExpireTime) break;
            sim.simulationTime = event.time;
            sim.processEvent(event);
        }

        expect(casts).toBe(1);
        expect(castAt).toBeGreaterThanOrEqual(readyAt);
        expect(castAt).toBeLessThan(player.blindExpireTime);
        expect(swungWhileBlind).toBe(false);
        expect(player.isOutOfMana).toBe(false);
    });

    test('a blinded unit with nothing to cast keeps one wake standing, never a swing', () => {
        const { sim, player } = soloFight();
        player.isBlinded = true;

        sim.addNextAttackEvent(player);
        sim.addNextAttackEvent(player);

        expect(queued(sim, AutoAttackEvent.type, player)).toEqual([]);
        const wakes = queued(sim, AwaitCooldownEvent.type, player);
        expect(wakes.length).toBe(1);
        expect(wakes[0].time - sim.simulationTime).toBe(player.combatDetails.combatStats.attackInterval);
    });

    test('a silenced unit still swings, because silence stops abilities only', () => {
        // No ability is given, because the stub above would cast through a
        // silence that the real `Ability.shouldTrigger` refuses. What is at
        // stake here is the other half: silence must leave the auto attack
        // alone, and a stun guard placed too broadly would take it away.
        const { sim, player } = soloFight();
        player.isSilenced = true;

        sim.addNextAttackEvent(player);

        expect(queued(sim, AutoAttackEvent.type, player).length).toBe(1);
    });
});

/**
 * What a respawn puts back.
 *
 * A respawn does two things that fight each other: it fills the player's pools
 * to their maximum, and it clears the combat buffs — and a stamina or
 * intelligence buff is part of what set that maximum. Filling first leaves the
 * player holding the buffed number against the unbuffed cap, and nothing in the
 * engine ever clamps a pool downwards (`addHitpoints` only tops up), so the
 * surplus survives until damage eats through it. `CombatUnit.reset` has always
 * cleared first and filled second; this pins the same order at the only other
 * place a pool is refilled from scratch.
 */
describe('a respawn fills the pools the build actually has', () => {
    /**
     * A solo player standing in the fixture zone, dead, with one transient buff
     * of the given type still on the books.
     * @param {string} typeHrid - The buff type to apply
     * @param {number} ratioBoost - Its ratio boost
     * @param {number} [duration] - Its duration in ns, from time 0 (the respawn comes at 150 s)
     * @returns {Object} The simulator and its player
     */
    function downedWithBuff(typeHrid, ratioBoost, duration = 600 * ONE_SECOND) {
        installGameData();
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        player.reset(0);

        player.addBuff(
            {
                uniqueHrid: '/buff_uniques/fixture_respawn',
                typeHrid,
                ratioBoost,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: 0,
                duration,
            },
            0
        );

        player.combatDetails.currentHitpoints = 0;
        player.combatDetails.currentManapoints = 0;
        sim.simulationTime = 150 * ONE_SECOND;
        sim.enemies = null;
        sim.allPlayersDead = false;
        return { sim, player };
    }

    test('a stamina buff that dies with the player does not come back as spare hitpoints', () => {
        // Stamina level is what maxHitpoints is computed from, so a stamina
        // coffee is the everyday version of this: die with one running and the
        // old order handed the respawn the coffee's hitpoints without the coffee.
        const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0.5);
        const buffedMax = player.combatDetails.maxHitpoints;

        sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

        expect(player.combatDetails.maxHitpoints).toBeLessThan(buffedMax);
        expect(player.combatDetails.currentHitpoints).toBe(player.combatDetails.maxHitpoints);
    });

    test('an intelligence buff does not come back as spare manapoints', () => {
        const { sim, player } = downedWithBuff('/buff_types/intelligence_level', 0.5);
        const buffedMax = player.combatDetails.maxManapoints;

        sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

        expect(player.combatDetails.maxManapoints).toBeLessThan(buffedMax);
        expect(player.combatDetails.currentManapoints).toBe(player.combatDetails.maxManapoints);
    });

    test('a debuff that dies with the player does not leave the respawn short', () => {
        // The same ordering, the other way round: clearing a stamina DEBUFF
        // raises the maximum, and filling first left the player standing up at
        // less than full.
        const { sim, player } = downedWithBuff('/buff_types/stamina_level', -0.3);
        const debuffedMax = player.combatDetails.maxHitpoints;

        sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

        expect(player.combatDetails.maxHitpoints).toBeGreaterThan(debuffedMax);
        expect(player.combatDetails.currentHitpoints).toBe(player.combatDetails.maxHitpoints);
    });

    describe("the test server's respawn keeps buffs (keepBuffsOnRespawn)", () => {
        test('a buff still running comes back with the player, and the pool fills to the buffed max', () => {
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0.5);
            const buffedMax = player.combatDetails.maxHitpoints;
            sim.keepBuffsOnRespawn = true;

            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

            expect(player.combatBuffs['/buff_uniques/fixture_respawn']).toBeDefined();
            expect(player.combatDetails.maxHitpoints).toBe(buffedMax);
            expect(player.combatDetails.currentHitpoints).toBe(buffedMax);
        });

        test('a buff that ran out while the player was down is gone at the respawn', () => {
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0.5, 100 * ONE_SECOND);
            const buffedMax = player.combatDetails.maxHitpoints;
            sim.keepBuffsOnRespawn = true;

            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

            expect(player.combatBuffs['/buff_uniques/fixture_respawn']).toBeUndefined();
            expect(player.combatDetails.maxHitpoints).toBeLessThan(buffedMax);
            expect(player.combatDetails.currentHitpoints).toBe(player.combatDetails.maxHitpoints);
        });

        test('a kept buff still lapses on time: dying swept its expiry check, the respawn re-arms it', () => {
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0.5, 200 * ONE_SECOND);
            sim.keepBuffsOnRespawn = true;
            // What the death did: every queued event of the player's is gone
            sim.eventQueue.clearEventsForUnit(player);

            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

            const check = sim.eventQueue.getMatching(
                (event) => event.type === CheckBuffExpirationEvent.type && event.source === player
            );
            expect(check).not.toBe(null);
            expect(check.time).toBe(200 * ONE_SECOND);
            sim.simulationTime = check.time;
            sim.processCheckBuffExpirationEvent(check);
            expect(player.combatBuffs['/buff_uniques/fixture_respawn']).toBeUndefined();
        });

        test('a damage-taken debuff still running is still counted after the respawn (#1277)', () => {
            // Clearing the crowd-control statuses must not also reset `damageTaken`
            // to the talisman share: the kept debuff's share stays until it lapses
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0);
            player.addBuff(
                {
                    uniqueHrid: '/buff_uniques/fixture_damage_taken',
                    typeHrid: '/buff_types/damage_taken',
                    ratioBoost: 0,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0.1,
                    flatBoostLevelBonus: 0,
                    startTime: 0,
                    duration: 600 * ONE_SECOND,
                },
                0
            );
            sim.keepBuffsOnRespawn = true;

            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

            expect(player.combatBuffs['/buff_uniques/fixture_damage_taken']).toBeDefined();
            expect(player.combatDetails.combatStats.damageTaken).toBeCloseTo(player.talismanDamageTaken + 0.1, 10);
        });

        test('without keepBuffsOnRespawn the damage-taken debuff goes with the death', () => {
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0);
            player.addBuff(
                {
                    uniqueHrid: '/buff_uniques/fixture_damage_taken',
                    typeHrid: '/buff_types/damage_taken',
                    ratioBoost: 0,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0.1,
                    flatBoostLevelBonus: 0,
                    startTime: 0,
                    duration: 600 * ONE_SECOND,
                },
                0
            );
            expect(player.combatDetails.combatStats.damageTaken).toBeCloseTo(player.talismanDamageTaken + 0.1, 10);

            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));

            expect(player.combatBuffs['/buff_uniques/fixture_damage_taken']).toBeUndefined();
            expect(player.combatDetails.combatStats.damageTaken).toBe(player.talismanDamageTaken);
        });

        test("off by default: the live server's respawn clears the buff", () => {
            const { sim, player } = downedWithBuff('/buff_types/stamina_level', 0.5);
            expect(sim.keepBuffsOnRespawn).toBe(false);
            sim.processPlayerRespawnEvent(new PlayerRespawnEvent(sim.simulationTime, player.hrid));
            expect(player.combatBuffs['/buff_uniques/fixture_respawn']).toBeUndefined();
        });
    });
});

describe('player respawn interval', () => {
    /**
     * A solo player in the fixture zone, killed mid-fight, after the end-of-encounter pass has run.
     * @param {number} [interval] - The run's respawn interval in ns, or the engine's default
     * @returns {number} How long after the death the respawn is queued, in seconds
     */
    function respawnDelaySeconds(interval) {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        if (interval !== undefined) sim.playerRespawnInterval = interval;
        sim.reset();
        player.reset(0);
        sim.startNewEncounter();
        sim.simulationTime = 40 * ONE_SECOND;
        player.combatDetails.currentHitpoints = 0;
        sim.checkEncounterEnd();
        const queued = sim.eventQueue.getMatching(
            (event) => event.type === PlayerRespawnEvent.type && event.hrid === player.hrid
        );
        expect(queued).not.toBe(null);
        return (queued.time - sim.simulationTime) / ONE_SECOND;
    }

    test("the live server's 150 s by default", () => {
        expect(respawnDelaySeconds()).toBe(150);
    });

    test("a run set to the test server's 15 s queues the respawn 15 s on", () => {
        expect(respawnDelaySeconds(15 * ONE_SECOND)).toBe(15);
    });
});

describe('casts refused for mana', () => {
    function starvedFight() {
        installGameData();
        seedSimRng(11);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        player.reset(sim.simulationTime);
        sim.startNewEncounter();
        const ability = { hrid: '/abilities/fixture', manaCost: 10, castDuration: 0, lastUsed: 0, abilityEffects: [] };
        return { sim, player, ability };
    }

    test('refusals are once per ability per cooldown period however often re-tested, and casts are counted', () => {
        const { sim, player, ability } = starvedFight();
        ability.cooldownDuration = 10 * ONE_SECOND;
        player.combatDetails.currentManapoints = 4;

        // checkTriggers re-tests after every event; three tests inside one period are one refusal
        for (let i = 0; i < 3; i++) expect(sim.canUseAbility(player, ability, true)).toBe(false);
        expect(sim.simResult.manaCastsRefused[player.hrid]).toBe(1);

        // Still starved once the cooldown has elapsed: the ability would have been cast again, so a second refusal
        sim.simulationTime += 10 * ONE_SECOND;
        expect(sim.canUseAbility(player, ability, true)).toBe(false);
        expect(sim.simResult.manaCastsRefused[player.hrid]).toBe(2);

        player.combatDetails.currentManapoints = 10;
        expect(sim.tryUseAbility(player, ability)).toBe(true);
        expect(sim.simResult.manaCastsMade[player.hrid]).toBe(1);
        expect(sim.simResult.abilityCasts[player.hrid]).toEqual({ '/abilities/fixture': 1 });
        expect(sim.simResult.playerRanOutOfMana[player.hrid]).toBe(true);
    });

    test('a permanently starved player reports the same refusals per hour from 1 chunk or 4', () => {
        const hours = 4;
        function refusalsOver(durationHours, eventGapSeconds) {
            const { sim, player, ability } = starvedFight();
            ability.cooldownDuration = 30 * ONE_SECOND;
            player.combatDetails.currentManapoints = 0;
            const end = sim.simulationTime + durationHours * 3600 * ONE_SECOND;
            for (let t = sim.simulationTime; t < end; t += eventGapSeconds * ONE_SECOND) {
                sim.simulationTime = t;
                sim.canUseAbility(player, ability, true);
            }
            return sim.simResult.manaCastsRefused[player.hrid];
        }

        const oneChunk = refusalsOver(hours, 0.5) / hours;
        const fourChunks = (4 * refusalsOver(hours / 4, 0.5)) / hours;
        expect(Math.abs(fourChunks - oneChunk) / oneChunk).toBeLessThan(0.02);
        // and density-independent
        expect(refusalsOver(1, 0.5)).toBe(refusalsOver(1, 1.5));
    });
});

describe('loot is recorded at the buffs a downed player still has', () => {
    const COFFEE = {
        uniqueHrid: '/buff_uniques/test_lucky',
        typeHrid: '/buff_types/combat_drop_rate',
        ratioBoost: 0,
        ratioBoostLevelBonus: 0,
        flatBoost: 0.15,
        flatBoostLevelBonus: 0,
        duration: 100 * ONE_SECOND,
    };

    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    test('a coffee that lapses while its drinker is down no longer lifts teammates kills', () => {
        installGameData();
        const zone = new Zone(ZONE_HRID, 0);
        const down = fixturePlayer();
        const up = fixturePlayer();
        down.hrid = 'player1';
        up.hrid = 'player2';
        for (const p of [down, up]) {
            p.zoneBuffs = zone.buffs;
            p.extraBuffs = [];
        }
        const sim = new CombatSimulator([down, up], zone);
        sim.reset();
        down.reset(0);
        up.reset(0);
        down.addBuff(COFFEE, 0);
        up.addBuff(COFFEE, 0);

        // A kill while the coffee is up credits it to both
        sim.simulationTime = 50 * ONE_SECOND;
        sim.recordDeath({ hrid: RAT_HRID, isPlayer: false });

        // The drinker goes down; death sweeps their expiry checks, so the
        // lapsed coffee stays folded into their stats
        down.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(down);
        sim.simulationTime = 150 * ONE_SECOND;
        up.removeExpiredBuffs(sim.simulationTime);
        sim.recordDeath({ hrid: RAT_HRID, isPlayer: false });

        const states = sim.simResult.lootStates;
        expect(states.player1[RAT_HRID]).toEqual({ '0.15|0|0': 1, '0|0|0': 1 });
        expect(states.player2[RAT_HRID]).toEqual({ '0.15|0|0': 1, '0|0|0': 1 });
        // Read without pruning anything: the downed unit's own state is untouched
        expect(down.combatBuffs[COFFEE.uniqueHrid]).toBeDefined();
    });
});

/**
 * A death is finished once per life. A monster killed by the player's parry in
 * the middle of its own ability was recorded by the parry branch and again by
 * the end-of-cast check, doubling its kill count, loot bucket, task progress
 * and alive-time window.
 */
describe('a death is finished once per life', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    const DAMAGE_ABILITY = () => ({
        hrid: '/abilities/test_smash',
        manaCost: 0,
        cooldownDuration: 10 * ONE_SECOND,
        lastUsed: Number.MIN_SAFE_INTEGER,
        abilityEffects: [
            {
                effectType: '/ability_effect_types/damage',
                targetType: 'enemy',
                combatStyleHrid: '/combat_styles/smash',
                damageType: '/damage_types/physical',
                damageFlat: 5,
                damageOverTimeRatio: 0,
                damageRatio: 1,
                armorDamageRatio: 0,
                hpDrainRatio: 0,
                bleedChance: 0,
                bleedRatio: 0,
                bleedDuration: 0,
                blindChance: 0,
                blindDuration: 0,
                stunChance: 0,
                stunDuration: 0,
                silenceChance: 0,
                silenceDuration: 0,
                pierceChance: 0,
                buffs: null,
            },
        ],
    });

    /**
     * One monster at 1 HP casts a single-target damage ability while the player
     * parries it; the parry kills the caster.
     * @param {number} seed - RNG seed
     * @returns {Object|null} The sim and monster, or null when the parry missed
     */
    function parryKill(seed) {
        installGameData();
        seedSimRng(seed);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        player.taskMonsterHrids = new Set([RAT_HRID]);
        player.taskMonsterRemaining = null;
        const sim = new CombatSimulator([player], zone, null, null, 'perMonster');
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        player.reset(sim.simulationTime);
        const rat = new Monster(RAT_HRID, 0);
        rat.reset(sim.simulationTime);
        rat.combatDetails.currentHitpoints = 1;
        sim.enemies = [rat, new Monster(TOAD_HRID, 0)];
        sim.enemies[1].reset(sim.simulationTime);
        sim.simResult.updateTimeSpentAlive(RAT_HRID, true, sim.simulationTime);
        sim.checkParry = () => player;
        sim.tryUseAbility(rat, DAMAGE_ABILITY());
        return rat.combatDetails.currentHitpoints === 0 ? { sim, rat, player } : null;
    }

    test('a caster killed by the parry is one death, one loot kill, one task kill, one alive window', () => {
        let killed = 0;
        for (let seed = 1; seed <= 60; seed++) {
            const run = parryKill(seed);
            if (!run) continue;
            killed++;
            const { sim, player } = run;
            expect(sim.simResult.deaths[RAT_HRID]).toBe(1);
            expect(sim.taskDamageKills[RAT_HRID]).toEqual({ onTask: 1, offTask: 0 });
            expect(player.taskMonsterKills.get(RAT_HRID)).toBe(1);
            const alive = sim.simResult.timeSpentAlive.find((e) => e.name === RAT_HRID);
            expect(alive.count).toBe(1);
            expect(alive.timeSpentAlive).toBe(0);
            const buckets = Object.values(sim.simResult.lootStates?.[player.hrid]?.[RAT_HRID] ?? {});
            expect(buckets.reduce((a, b) => a + b, 0)).toBe(1);
        }
        expect(killed).toBeGreaterThan(0);
    });

    test('a unit that is revived and dies again counts its second death', () => {
        const run = (() => {
            for (let seed = 1; seed <= 60; seed++) {
                const r = parryKill(seed);
                if (r) return r;
            }
            return null;
        })();
        expect(run).not.toBeNull();
        const { sim, rat } = run;
        sim.simulationTime += ONE_SECOND;
        sim.undoRecordedDeath(rat, sim.simulationTime);
        expect(sim.simResult.deaths[RAT_HRID]).toBe(0);
        rat.combatDetails.currentHitpoints = 0;
        sim._finalizeDeath(rat);
        sim._finalizeDeath(rat);
        expect(sim.simResult.deaths[RAT_HRID]).toBe(1);
        // A respawn also opens a new life
        sim._beginLife(rat);
        sim._finalizeDeath(rat);
        expect(sim.simResult.deaths[RAT_HRID]).toBe(2);
    });

    test('a normal kill by an auto attack still records one death', () => {
        installGameData();
        seedSimRng(3);
        const zone = new Zone(ZONE_HRID, 0);
        const player = fixturePlayer();
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = [];
        const sim = new CombatSimulator([player], zone);
        sim.reset();
        sim.simulationTime = ONE_SECOND;
        const rat = new Monster(RAT_HRID, 0);
        rat.reset(sim.simulationTime);
        sim.enemies = [rat, new Monster(TOAD_HRID, 0)];
        sim.simResult.updateTimeSpentAlive(RAT_HRID, true, sim.simulationTime);
        rat.combatDetails.currentHitpoints = 0;
        sim._finalizeDeath(rat);
        expect(sim.simResult.deaths[RAT_HRID]).toBe(1);
        expect(sim.simResult.timeSpentAlive.find((e) => e.name === RAT_HRID).count).toBe(1);
    });
});
