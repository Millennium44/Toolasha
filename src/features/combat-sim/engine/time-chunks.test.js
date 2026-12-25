/**
 * Equal sim-time chunks of a run (time-chunks.js): what the upgrade analysis measures the paired error of a delta
 * from. The chunks must add up to the run they cut, line up between two runs of the same length, and stay small.
 */
import { describe, test, expect, afterEach } from 'vitest';

import CombatSimulator from './combat-simulator.js';
import { getGameData, setGameData } from './game-data.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import {
    MIN_TIME_CHUNK_NS,
    TIME_CHUNKS_PER_RUN,
    TimeChunkRecorder,
    recorderFor,
    timeChunkCount,
} from './time-chunks.js';
import Zone from './zone.js';

const ONE_HOUR = 3600 * 1e9;
const ZONE_HRID = '/actions/combat/golden_meadow';
const RAT_HRID = '/monsters/golden_rat';
const TOAD_HRID = '/monsters/golden_toad';

function monster(levels, experience) {
    return {
        experience,
        enrageTime: 300 * 1e9,
        abilities: [],
        combatDetails: {
            ...levels,
            attackInterval: 3500000000,
            combatStats: {
                combatStyleHrids: ['/combat_styles/smash'],
                damageType: '/damage_types/physical',
                attackInterval: 0,
            },
        },
    };
}

/** The golden run's zone (combat-simulator.test.js): two monsters, an unarmed smash player */
function installGameData() {
    const levels = (attack, defense, stamina) => ({
        staminaLevel: stamina,
        intelligenceLevel: 5,
        attackLevel: attack,
        meleeLevel: attack,
        defenseLevel: defense,
        rangedLevel: 1,
        magicLevel: 1,
    });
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
            [RAT_HRID]: monster(levels(40, 30, 10), 60),
            [TOAD_HRID]: monster(levels(55, 40, 20), 110),
        },
        combatStyleDetailMap: {
            '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
        },
    });
}

/**
 * One seeded run of the golden zone.
 * @param {number} hours
 * @param {Array<Object>} [extraBuffs] - Buffs on the player (a wisdom buff changes XP and nothing else)
 */
function run(hours, extraBuffs = []) {
    installGameData();
    seedSimRng(7);
    const zone = new Zone(ZONE_HRID, 0);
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
    player.zoneBuffs = zone.buffs;
    player.extraBuffs = extraBuffs;
    return new CombatSimulator([player], zone).simulate(hours * ONE_HOUR);
}

const sum = (chunks, read) => chunks.reduce((total, chunk) => total + (read(chunk) || 0), 0);

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('how many chunks a run is cut into', () => {
    test('fifty for a long run, fewer when a chunk would be shorter than fifteen minutes, never none', () => {
        expect(timeChunkCount(100 * ONE_HOUR)).toBe(TIME_CHUNKS_PER_RUN);
        expect(timeChunkCount(10_000 * ONE_HOUR)).toBe(TIME_CHUNKS_PER_RUN);
        expect(timeChunkCount(5 * ONE_HOUR)).toBe(20);
        expect(timeChunkCount(1 * ONE_HOUR)).toBe(4);
        expect(timeChunkCount(MIN_TIME_CHUNK_NS / 2)).toBe(1);
        expect(timeChunkCount(0)).toBe(1);
    });
});

describe('a run cut into chunks', () => {
    test('the chunks add up to the run, in equal windows', () => {
        const result = run(5);
        const chunks = result.timeChunks;

        expect(chunks).toHaveLength(20);
        for (const chunk of chunks) expect(chunk.t).toBeCloseTo(ONE_HOUR / 4, 0);
        expect(sum(chunks, (c) => c.t)).toBeCloseTo(result.simulatedTime, 0);
        expect(sum(chunks, (c) => c.encounters)).toBe(result.encounters);
        expect(sum(chunks, (c) => c.damage?.player1)).toBeCloseTo(result.totalDamageDealt.player1, 6);
        const xp = Object.values(result.experienceGained.player1).reduce((s, v) => s + v, 0);
        expect(sum(chunks, (c) => c.xp?.player1)).toBeCloseTo(xp, 6);
        for (const [hrid, count] of Object.entries(result.deaths)) {
            expect(sum(chunks, (c) => c.deaths?.[hrid])).toBe(count);
        }
        for (const [monsterHrid, buckets] of Object.entries(result.lootStates.player1 || {})) {
            for (const [key, kills] of Object.entries(buckets)) {
                expect(sum(chunks, (c) => c.lootStates?.player1?.[monsterHrid]?.[key])).toBe(kills);
            }
        }
    });

    test('a chunk keeps only what moved in it, so a long run stays a few numbers a chunk', () => {
        const chunks = run(5).timeChunks;
        // Nothing consumed, no dungeon: those keys are absent rather than zero
        expect(chunks.every((chunk) => chunk.consumables === undefined && chunk.dungeons === undefined)).toBe(true);
        expect(JSON.stringify(chunks).length / chunks.length).toBeLessThan(400);
    });

    test("a party's dungeon run: every player's chunks add up to that player's totals, completions to the run's", () => {
        // What the paired error of a party member's or a dungeon's upgrade row is built from (pairedDeltaNoise
        // reads each tally under the analysed player's hrid, and prices each chunk's completions)
        installGameData();
        const DUNGEON_HRID = '/actions/combat/test_den';
        const data = getGameData();
        setGameData({
            ...data,
            actionDetailMap: {
                ...data.actionDetailMap,
                [DUNGEON_HRID]: {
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
                },
            },
        });
        seedSimRng(7);
        const zone = new Zone(DUNGEON_HRID, 0);
        const players = ['player1', 'player2'].map((hrid) => {
            const player = Player.createFromDTO({
                hrid,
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
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = [];
            return player;
        });
        const result = new CombatSimulator(players, zone).simulate(2 * ONE_HOUR);
        const chunks = result.timeChunks;

        expect(chunks).toHaveLength(8);
        expect(result.dungeonsCompleted).toBeGreaterThan(0);
        expect(sum(chunks, (c) => c.dungeons)).toBe(result.dungeonsCompleted);
        expect(sum(chunks, (c) => c.encounters)).toBe(result.encounters);
        for (const hrid of ['player1', 'player2']) {
            expect(result.totalDamageDealt[hrid]).toBeGreaterThan(0);
            expect(sum(chunks, (c) => c.damage?.[hrid])).toBeCloseTo(result.totalDamageDealt[hrid], 6);
            const xp = Object.values(result.experienceGained[hrid]).reduce((s, v) => s + v, 0);
            expect(sum(chunks, (c) => c.xp?.[hrid])).toBeCloseTo(xp, 6);
            expect(Object.keys(result.dungeonQtyStates?.[hrid] || {}).length).toBeGreaterThan(0);
            for (const [key, count] of Object.entries(result.dungeonQtyStates[hrid])) {
                expect(sum(chunks, (c) => c.dungeonQtyStates?.[hrid]?.[key])).toBe(count);
            }
        }
        for (const [hrid, count] of Object.entries(result.deaths)) {
            expect(sum(chunks, (c) => c.deaths?.[hrid])).toBe(count);
        }
    });

    test('a buff that only changes experience leaves every other chunk tally exactly where it was', () => {
        const wisdom = {
            uniqueHrid: '/buff_uniques/test_wisdom',
            typeHrid: '/buff_types/wisdom',
            ratioBoost: 0,
            flatBoost: 0.1,
            duration: 0,
        };
        const plain = run(5).timeChunks;
        const wise = run(5, [wisdom]).timeChunks;

        expect(wise.map((c) => c.damage)).toEqual(plain.map((c) => c.damage));
        expect(wise.map((c) => c.encounters)).toEqual(plain.map((c) => c.encounters));
        expect(wise.map((c) => c.deaths)).toEqual(plain.map((c) => c.deaths));
        wise.forEach((chunk, i) => {
            if (plain[i].xp?.player1) expect(chunk.xp.player1 / plain[i].xp.player1).toBeCloseTo(1.1, 9);
        });
    });
});

describe('the recorder on its own', () => {
    test('a quiet stretch over several boundaries closes each with nothing in it, and a revive lands negative', () => {
        const tally = { encounters: 0, deaths: { m: 0 } };
        const recorder = new TimeChunkRecorder(100 * MIN_TIME_CHUNK_NS, () => structuredClone(tally));
        const width = (100 * MIN_TIME_CHUNK_NS) / recorder.count;

        tally.encounters = 3;
        tally.deaths.m = 2;
        recorder.advanceTo(width * 3.5);
        // The kill was taken back in the fourth window
        tally.deaths.m = 1;
        const chunks = recorder.finish(100 * MIN_TIME_CHUNK_NS);

        expect(chunks).toHaveLength(recorder.count);
        expect(chunks[0]).toEqual({ t: width, encounters: 3, deaths: { m: 2 } });
        expect(chunks[1]).toEqual({ t: width });
        expect(chunks[2]).toEqual({ t: width });
        expect(chunks[3]).toEqual({ t: width, deaths: { m: -1 } });
        expect(sum(chunks, (c) => c.t)).toBeCloseTo(100 * MIN_TIME_CHUNK_NS, 0);
    });

    test('a loot bucket a revive deleted (it fell to zero) is a -1 in the chunk the revive landed in', () => {
        const tally = { deaths: { m: 0 }, lootStates: { player1: { m: {} } } };
        const recorder = new TimeChunkRecorder(100 * MIN_TIME_CHUNK_NS, () => structuredClone(tally));
        const width = (100 * MIN_TIME_CHUNK_NS) / recorder.count;

        tally.deaths.m = 1;
        tally.lootStates.player1.m['0|0|0'] = 1;
        recorder.advanceTo(width * 1.5);
        // undoDeath: the kill is taken back and the bucket, now 0, is deleted
        tally.deaths.m = 0;
        delete tally.lootStates.player1.m['0|0|0'];
        const chunks = recorder.finish(100 * MIN_TIME_CHUNK_NS);

        expect(chunks[0].lootStates).toEqual({ player1: { m: { '0|0|0': 1 } } });
        expect(chunks[1]).toEqual({ t: width, deaths: { m: -1 }, lootStates: { player1: { m: { '0|0|0': -1 } } } });
        expect(sum(chunks, (c) => c.lootStates?.player1?.m?.['0|0|0'])).toBe(0);
    });

    test('a run stopped short of its limit ends its last chunk where it stopped', () => {
        const recorder = new TimeChunkRecorder(10 * ONE_HOUR, () => ({ encounters: 0 }));
        const chunks = recorder.finish(ONE_HOUR);
        expect(sum(chunks, (c) => c.t)).toBeCloseTo(ONE_HOUR, 0);
        expect(chunks.length).toBeLessThan(recorder.count);
    });
});

describe('time out of mana per chunk', () => {
    test('a spell open across a boundary is split between the chunks, and they add up', () => {
        const spell = { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 };
        const simulator = { simResult: { playerRanOutOfManaTime: { player1: spell } }, players: [{ hrid: 'player1' }] };
        const recorder = recorderFor(simulator, 4 * MIN_TIME_CHUNK_NS);
        const width = MIN_TIME_CHUNK_NS;

        Object.assign(spell, { isOutOfMana: true, startTimeForOutOfMana: width * 0.75 });
        recorder.advanceTo(width * 1.25);
        Object.assign(spell, { isOutOfMana: false, totalTimeForOutOfMana: width * 0.5 });
        const chunks = recorder.finish(4 * width);

        expect(chunks.map((chunk) => chunk.oom?.player1 ?? 0)).toEqual([width * 0.25, width * 0.25, 0, 0]);
    });
});
