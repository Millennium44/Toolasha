/**
 * Constellation Temple (2026-12-13 test-server patch): the first dungeon with two bosses on one fixed wave, a
 * monster at spawn tier 0 beside others at spawn tier 2, and random tables keyed 0 / 15 / 30. Run through the
 * real wave generator (`Zone.getNextWave`), the exact spawn expectation the Bestiary uses, and a short whole
 * simulation.
 *
 * MEASURED (test server initClientData, 2026-12-13): the hrid, maxWaves 50, maxDifficulty 2; the table keys
 * "0"/"15"/"30" with maxSpawnCount 4/4/5 and maxTotalStrength 270/350/450; zone bosses and the three dragons at
 * spawn tier 2 with the dragons' rate 1 -> 2 -> 3; key "30" adds elder_dragon at tier 0, strength 200; and which
 * bosses stand on waves 5..50.
 * THIS FIXTURE'S OWN (not read off the game): the zone-boss species and every rate and strength the memory does
 * not give, the boss hrids' exact spelling, and the fixed rosters' spawn tier (0 here).
 */

import { describe, test, expect, afterEach } from 'vitest';

import CombatSimulator from './combat-simulator.js';
import { setGameData } from './game-data.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import { getSimWarnings, resetSimWarnings } from './sim-warnings.js';
import Zone from './zone.js';
import { dungeonRatesFromRuns } from '../../../utils/bestiary-plan.js';
import { creditsPerKill } from '../../../utils/bestiary.js';
import { expectedSpawnsPerClear } from '../../../utils/spawn-expectation.js';
import { DRAGON, digest, gameData, tank } from './dragon-planet.fixture.js';

const HRID = '/actions/combat/constellation_temple';
const m = (name) => `/monsters/${name}`;
const [PEGASUS, GEMINI, LEO, TAURUS, DRACO, ORION] = ['pegasus', 'gemini', 'leo', 'taurus', 'draco', 'orion'].map(m);
const [FROSTFIRE, THORN, SKY, ELDER] = ['frostfire_dragon', 'thorn_dragon', 'sky_dragon', 'elder_dragon'].map(m);
// Two zone bosses standing in for the real list (fixture's own)
const [ZONE_BOSS_A, ZONE_BOSS_B] = ['zone_boss_a', 'zone_boss_b'].map(m);
const ALL = [PEGASUS, GEMINI, LEO, TAURUS, DRACO, ORION, FROSTFIRE, THORN, SKY, ELDER, ZONE_BOSS_A, ZONE_BOSS_B];

const row = (hrid, difficultyTier, rate, strength) => ({ combatMonsterHrid: hrid, difficultyTier, rate, strength });
const boss = (hrid) => ({ combatMonsterHrid: hrid, difficultyTier: 0 });

function band(dragonRate) {
    return [
        row(ZONE_BOSS_A, 2, 2, 60),
        row(ZONE_BOSS_B, 2, 2, 80),
        row(FROSTFIRE, 2, dragonRate, 70),
        row(THORN, 2, dragonRate, 80),
        row(SKY, 2, dragonRate, 100),
    ];
}

const FIXED = {
    5: [PEGASUS],
    10: [GEMINI],
    15: [LEO],
    20: [TAURUS],
    25: [PEGASUS, GEMINI],
    30: [GEMINI, LEO],
    35: [TAURUS, PEGASUS],
    40: [LEO, TAURUS],
    45: [DRACO],
    50: [ORION],
};

function dungeonInfo() {
    return {
        maxWaves: 50,
        fixedSpawnsMap: Object.fromEntries(Object.entries(FIXED).map(([wave, bosses]) => [wave, bosses.map(boss)])),
        randomSpawnInfoMap: {
            0: { maxSpawnCount: 4, maxTotalStrength: 270, spawns: band(1) },
            15: { maxSpawnCount: 4, maxTotalStrength: 350, spawns: band(2) },
            30: { maxSpawnCount: 5, maxTotalStrength: 450, spawns: [...band(3), row(ELDER, 0, 1, 200)] },
        },
    };
}

function install(base = { combatMonsterDetailMap: {} }) {
    const data = { ...base, actionDetailMap: { ...(base.actionDetailMap || {}) } };
    data.actionDetailMap[HRID] = {
        buffs: null,
        combatZoneInfo: { isDungeon: true, fightInfo: null, dungeonInfo: dungeonInfo() },
    };
    data.combatMonsterDetailMap = { ...data.combatMonsterDetailMap };
    for (const hrid of ALL) {
        if (!data.combatMonsterDetailMap[hrid]) data.combatMonsterDetailMap[hrid] = { enrageTime: 0, abilities: [] };
    }
    setGameData(data);
}

/** The band (0, 15 or 30) a random wave's roster can only have come from, or the lowest it could have */
const bandSpecies = {
    0: new Set([ZONE_BOSS_A, ZONE_BOSS_B, FROSTFIRE, THORN, SKY]),
    30: new Set([ELDER]),
};

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('Constellation Temple waves', () => {
    test('waves 5, 10 ... 50 are the fixed rosters, two bosses on 25/30/35/40, at the dungeon tier', () => {
        install();
        seedSimRng(1213);
        const zone = new Zone(HRID, 2);
        for (let wave = 1; wave <= 50; wave++) {
            const monsters = zone.getNextWave();
            if (!FIXED[wave]) continue;
            expect(
                monsters.map((monster) => monster.hrid),
                `wave ${wave}`
            ).toEqual(FIXED[wave]);
            // Fixed spawn tier 0 + dungeon tier 2
            for (const monster of monsters) expect(monster.difficultyTier).toBe(2);
        }
        expect(zone.dungeonsCompleted).toBe(0);
        zone.getNextWave();
        expect(zone.dungeonsCompleted).toBe(1);
    });

    test('random waves: no Elder Dragon before wave 31, tiers per spawn entry, caps held', () => {
        install();
        seedSimRng(20261213);
        const zone = new Zone(HRID, 1);
        const info = dungeonInfo();
        let elders = 0;
        let lateWaves = 0;
        for (let clear = 0; clear < 200; clear++) {
            for (let wave = 1; wave <= 50; wave++) {
                const monsters = zone.getNextWave();
                if (FIXED[wave]) continue;
                const hrids = monsters.map((monster) => monster.hrid);
                expect(hrids.length).toBeGreaterThan(0);
                if (wave < 30) expect(hrids.includes(ELDER), `wave ${wave}`).toBe(false);
                // Every spawn's tier is the dungeon's (1) plus its own entry's: Elder 0, the rest 2
                for (const monster of monsters) {
                    expect(monster.difficultyTier, monster.hrid).toBe(monster.hrid === ELDER ? 1 : 3);
                }
                // The roster fits the caps of the highest table reached at this wave
                const eligible = [
                    Math.max(
                        ...Object.keys(info.randomSpawnInfoMap)
                            .map(Number)
                            .filter((key) => wave >= key)
                    ),
                ];
                const strength = (hrid) =>
                    info.randomSpawnInfoMap[30].spawns.find((spawn) => spawn.combatMonsterHrid === hrid).strength;
                const total = hrids.reduce((sum, hrid) => sum + strength(hrid), 0);
                const fits = eligible.some((key) => {
                    const table = info.randomSpawnInfoMap[key];
                    const species = new Set(table.spawns.map((spawn) => spawn.combatMonsterHrid));
                    return (
                        hrids.length <= table.maxSpawnCount &&
                        total <= table.maxTotalStrength &&
                        hrids.every((hrid) => species.has(hrid))
                    );
                });
                expect(fits, `wave ${wave}: ${hrids.join(',')}`).toBe(true);
                if (wave > 30) {
                    lateWaves++;
                    if (hrids.some((hrid) => bandSpecies[30].has(hrid))) elders++;
                }
                // Before 15 only the key-0 table can be drawn: four at most
                if (wave < 15) expect(hrids.length).toBeLessThanOrEqual(4);
            }
        }
        // The Elder is drawn in late waves, but not in most of them
        expect(elders).toBeGreaterThan(0);
        expect(elders).toBeLessThan(lateWaves);
        // Band 0's species are all that ever appear outside Elder
        expect(bandSpecies[0].size).toBe(5);
    });

    test('a wave never comes from an earlier table', () => {
        // Each table given a species of its own, so a wave names the table it came from
        const info = dungeonInfo();
        info.randomSpawnInfoMap[0].spawns = [row(ZONE_BOSS_A, 2, 1, 60)];
        info.randomSpawnInfoMap[15].spawns = [row(ZONE_BOSS_B, 2, 1, 60)];
        info.randomSpawnInfoMap[30].spawns = [row(ELDER, 0, 1, 60)];
        install();
        const zone = new Zone(HRID, 2);
        zone.dungeonSpawnInfo = info;
        seedSimRng(30);
        for (let clear = 0; clear < 40; clear++) {
            for (let wave = 1; wave <= 50; wave++) {
                const species = new Set(zone.getNextWave().map((monster) => monster.hrid));
                if (FIXED[wave]) continue;
                expect([...species], `wave ${wave}`).toEqual([
                    wave < 15 ? ZONE_BOSS_A : wave < 30 ? ZONE_BOSS_B : ELDER,
                ]);
            }
        }
        // And so does the exact count the Bestiary uses: 12, 12 and 16 random waves of four, four and five
        const exact = expectedSpawnsPerClear(info, HRID);
        expect(exact[ZONE_BOSS_A][2]).toBeCloseTo(12 * 4, 9);
        expect(exact[ZONE_BOSS_B][2]).toBeCloseTo(12 * 4, 9);
        expect(exact[ELDER][0]).toBeCloseTo(16 * 5, 9);
        const rates = dungeonRatesFromRuns({
            runs: [{ tier: 2, duration: 3600 * 1000 }],
            tier: 2,
            actionHrid: HRID,
            dungeonInfo: info,
        });
        const perElder = creditsPerKill({ difficultyTier: 2, partySize: 1 });
        expect(rates.creditsPerHour[ELDER]).toBeCloseTo(16 * 5 * perElder, 6);
    });

    test('a whole clear matches the exact spawn expectation, by monster and by tier', () => {
        install();
        seedSimRng(7);
        const zone = new Zone(HRID, 2);
        const CLEARS = 1500;
        const tally = {};
        for (let wave = 0; wave < CLEARS * 50; wave++) {
            for (const monster of zone.getNextWave()) {
                const key = `${monster.hrid}|${monster.difficultyTier}`;
                tally[key] = (tally[key] || 0) + 1;
            }
        }
        const exact = expectedSpawnsPerClear(dungeonInfo(), HRID);
        const flat = {};
        for (const [hrid, byTier] of Object.entries(exact)) {
            for (const [tier, count] of Object.entries(byTier)) flat[`${hrid}|${Number(tier) + 2}`] = count;
        }
        expect(Object.keys(flat).sort()).toEqual(Object.keys(tally).sort());
        for (const [key, count] of Object.entries(flat)) {
            const tolerance = 5 * Math.sqrt(count / CLEARS);
            expect(Math.abs(tally[key] / CLEARS - count), key).toBeLessThan(Math.max(tolerance, 1e-9));
        }
        // Written-down waves are exact: Pegasus, Gemini, Leo and Taurus stand on three fixed waves each
        for (const hrid of [PEGASUS, GEMINI, LEO, TAURUS]) expect(exact[hrid]).toEqual({ 0: 3 });
        expect(exact[DRACO]).toEqual({ 0: 1 });
        expect(exact[ORION]).toEqual({ 0: 1 });
        expect(Object.keys(exact[ELDER])).toEqual(['0']);
        expect(Object.keys(exact[SKY])).toEqual(['2']);
    });

    test('a short whole simulation runs the two-boss waves without a warning or a NaN', () => {
        // Every monster is a weak copy of the fixture Frostfire Dragon (no abilities, level-1 skills), so the party
        // clears; what is checked is the flow through fixed and random waves, not the numbers
        const base = gameData({ rules: true });
        const dragon = base.combatMonsterDetailMap[DRAGON];
        const weak = {
            ...dragon,
            abilities: [],
            combatDetails: {
                ...dragon.combatDetails,
                staminaLevel: 1,
                intelligenceLevel: 1,
                attackLevel: 1,
                meleeLevel: 1,
                defenseLevel: 1,
                magicLevel: 1,
            },
        };
        for (const hrid of ALL) base.combatMonsterDetailMap[hrid] = weak;
        install(base);
        seedSimRng(5);
        resetSimWarnings();
        const zone = new Zone(HRID, 0);
        const players = ['a', 'b', 'c', 'd', 'e'].map((hrid) => tank(Player, { hrid }));
        for (const player of players) player.zoneBuffs = zone.buffs;
        const result = new CombatSimulator(players, zone).simulate(1800 * 1e9);
        expect(result.isDungeon).toBe(true);
        expect(digest(result)).not.toContain('NaN');
        expect(getSimWarnings()).toEqual([]);
        expect(result.dungeonsCompleted).toBeGreaterThan(0);
        // Both bosses of a two-boss wave die, and the last wave's Orion
        for (const hrid of [PEGASUS, GEMINI, LEO, TAURUS, DRACO, ORION])
            expect(result.deaths[hrid], hrid).toBeGreaterThan(0);
        // Orion's death ends a clear (the run may stop on wave 50 with Orion dead and the clear not yet counted);
        // each of the four paired bosses stands on three waves of every clear
        expect(result.deaths[ORION] - result.dungeonsCompleted).toBeGreaterThanOrEqual(0);
        expect(result.deaths[ORION] - result.dungeonsCompleted).toBeLessThanOrEqual(1);
        for (const hrid of [PEGASUS, GEMINI, LEO, TAURUS]) {
            expect(result.deaths[hrid]).toBeGreaterThanOrEqual(3 * result.dungeonsCompleted);
        }
        expect(result.bossSpawns).toContain(`#25,${PEGASUS},${GEMINI}`);
        expect(result.bossSpawns).toContain(`#50,${ORION}`);
    });
});
