// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
import { randomSpawn } from './rng.js';
import { getGameData } from './game-data.js';
import Monster from './monster.js';

/**
 * Chance a dungeon wave is drawn from any one table below the highest it has
 * reached. Measured, not documented — see the note in `getNextWave`.
 */
export const LOWER_TABLE_RATE = 1 / 8;

/**
 * Dungeons whose waves only ever come from the highest table reached. Measured per dungeon, not read off the
 * game data, which holds nothing that sets them apart — see the note in `getNextWave`.
 */
export const HIGHEST_TABLE_ONLY = new Set(['/actions/combat/constellation_temple']);

class Zone {
    constructor(hrid, difficultyTier) {
        this.hrid = hrid;
        this.difficultyTier = difficultyTier;

        const actionDetailMap = getGameData().actionDetailMap;
        const gameZone = actionDetailMap[this.hrid];
        this.monsterSpawnInfo = gameZone.combatZoneInfo.fightInfo;
        this.dungeonSpawnInfo = gameZone.combatZoneInfo.dungeonInfo;
        this.encountersKilled = 1;
        this.buffs = gameZone.buffs;
        this.isDungeon = gameZone.combatZoneInfo.isDungeon;
        this.dungeonsCompleted = 0;
        this.dungeonsFailed = 0;
        this.finalWave = false;

        // Read, never written: monsterSpawnInfo is a live reference into the
        // shared actionDetailMap, so assigning here rewrote the game data every
        // other reader sees. The zone's own value wins, 10 is the fallback —
        // the same default utils/combat-drop-model.js and utils/expected-kills.js
        // apply to the fight's real battlesPerBoss.
        this.battlesPerBoss = this.monsterSpawnInfo?.battlesPerBoss || 10;
    }

    getRandomEncounter() {
        if (!this.monsterSpawnInfo) {
            return [];
        }

        if (this.monsterSpawnInfo.bossSpawns && this.encountersKilled === this.battlesPerBoss) {
            this.encountersKilled = 1;
            return this.monsterSpawnInfo.bossSpawns.map(
                (monster) => new Monster(monster.combatMonsterHrid, monster.difficultyTier + this.difficultyTier)
            );
        }

        if (!this.monsterSpawnInfo.randomSpawnInfo || !this.monsterSpawnInfo.randomSpawnInfo.spawns) {
            this.encountersKilled++;
            return [];
        }

        const totalWeight = this.monsterSpawnInfo.randomSpawnInfo.spawns.reduce((prev, cur) => prev + cur.rate, 0);

        const encounterHrids = [];
        let totalStrength = 0;

        outer: for (let i = 0; i < this.monsterSpawnInfo.randomSpawnInfo.maxSpawnCount; i++) {
            const randomWeight = totalWeight * randomSpawn();
            let cumulativeWeight = 0;

            for (const spawn of this.monsterSpawnInfo.randomSpawnInfo.spawns) {
                cumulativeWeight += spawn.rate;
                if (randomWeight <= cumulativeWeight) {
                    totalStrength += spawn.strength;

                    if (totalStrength <= this.monsterSpawnInfo.randomSpawnInfo.maxTotalStrength) {
                        encounterHrids.push({ hrid: spawn.combatMonsterHrid, difficultyTier: spawn.difficultyTier });
                    } else {
                        break outer;
                    }
                    break;
                }
            }
        }
        this.encountersKilled++;
        return encounterHrids.map((hrid) => new Monster(hrid.hrid, hrid.difficultyTier + this.difficultyTier));
    }

    failWave() {
        this.dungeonsFailed++;
        this.encountersKilled = 1;
    }

    getNextWave() {
        if (this.encountersKilled > this.dungeonSpawnInfo.maxWaves) {
            this.dungeonsCompleted++;
            this.encountersKilled = 1;
        }

        const waveNum = this.encountersKilled;
        const fixedSpawns = this.dungeonSpawnInfo.fixedSpawnsMap[waveNum.toString()];

        if (fixedSpawns) {
            this.encountersKilled++;
            return fixedSpawns.map(
                (monster) => new Monster(monster.combatMonsterHrid, monster.difficultyTier + this.difficultyTier)
            );
        }

        // Random spawn path.
        //
        // The map's keys gate which tables a wave may draw from, and a wave is
        // drawn whole from exactly ONE of them: no roster mixes species the way
        // a pooled union of the eligible tables would, and no monster appears
        // below its own table's key. Every non-zero key is also a fixed wave in
        // the live dungeons, so the check above wins the tie and a key-20 table
        // is first drawn from on wave 21.
        //
        // The table is NOT always the highest eligible one. In a census of
        // Pirate Cove (keys 0/20/40) and Sinister Circus (0/15/40), 283 of the
        // 3267 waves with two or three eligible tables are rosters the highest
        // table cannot produce, and all 3267 are possible draws from one of the
        // tables. That much is arithmetic, not a fit.
        //
        // How often a lower table is drawn is a fit. The likelihood is exact per
        // roster -- the chance the draw loop below produces that multiset from a
        // given table, strength cutoff included -- so a lower draw that could
        // have come from the current table adds no false confidence. One fixed
        // weight per lower table gives, with 95% profile intervals:
        //
        //   Pirate Cove      2344 waves  0.123 [0.112, 0.134]
        //   Sinister Circus   923 waves  0.116 [0.097, 0.135]
        //   both             3267 waves  0.121 [0.112, 0.131]
        //
        // 1/8 = 0.125 costs chi2 = 0.57 against that estimate and 1/7 = 0.1429
        // costs 18.6 (p < 0.0001). zone-table-rate.test.js holds the counts and
        // repeats the fit.
        //
        // The rate was 1/7 before. It came from an earlier 3078 waves, mostly
        // Chimerical Den, at 0.1335 [0.1226, 0.1448], an interval that holds
        // both fractions. Those counts were taken while the census could count a
        // wave twice after a character switch, and their raw rosters are gone,
        // so they cannot be corrected. Weighting the two sets by their errors
        // all the same gives 0.126 [0.119, 0.134]: 1/8 is inside and 1/7 is not.
        // What the newer census lacks is Chimerical Den itself, whose own
        // earlier waves (0.12 to 0.14 by band) do not tell the two apart.
        //
        // Each lower table has its own fixed weight: sharing one budget between
        // them loses by 25 in log-likelihood, and the earlier waves agreed (24).
        // Nor does the weight taper with distance below the current key: 0.122
        // one step below and 0.120 two steps below.
        //
        // Constellation Temple (keys 0/15/30) does not do this. None of its
        // recorded waves with a choice of tables needs a lower one, the fit
        // puts the rate at 0 and 1/8 is far outside its interval, so it is in
        // HIGHEST_TABLE_ONLY. Its waves are held in the same test.
        const randomSpawnInfoMap = this.dungeonSpawnInfo.randomSpawnInfoMap;

        if (!randomSpawnInfoMap || typeof randomSpawnInfoMap !== 'object') {
            this.encountersKilled++;
            return [];
        }

        const waveKeys = Object.keys(randomSpawnInfoMap)
            .map(Number)
            .sort((a, b) => a - b);

        if (waveKeys.length === 0) {
            this.encountersKilled++;
            return [];
        }

        // >= makes a key-K table eligible from wave K on, but wave K itself is
        // always caught by the fixedSpawnsMap check above in every live
        // dungeon -- see the note above and zone.test.js's "every random spawn
        // table's key is a fixed wave" describe block.
        const eligibleKeys = waveKeys.filter((key) => waveNum >= key);

        let monsterSpawns = null;

        if (eligibleKeys.length > 0) {
            let chosenKey = eligibleKeys[eligibleKeys.length - 1];
            const lowerCount = eligibleKeys.length - 1;

            if (lowerCount > 0) {
                // The rate is capped at an equal share of every eligible table.
                // Uncapped, eight eligible lower tables claim 8 x 1/8 = exactly
                // 1 of the roll, so the current table -- the wave's own band --
                // would stop being drawn at all. The cap degrades that to a
                // uniform draw over all eligible tables instead. It never binds
                // below eight lower tables, so it cannot move any dungeon in the
                // game today: the deepest has three tables.
                const lowerRate = HIGHEST_TABLE_ONLY.has(this.hrid) ? 0 : LOWER_TABLE_RATE;
                const rate = Math.min(lowerRate, 1 / eligibleKeys.length);
                const roll = randomSpawn();
                if (roll < rate * lowerCount) {
                    const index = Math.min(Math.floor(roll / rate), lowerCount - 1);
                    chosenKey = eligibleKeys[index];
                }
            }

            monsterSpawns = randomSpawnInfoMap[chosenKey];
        }

        // Fallback to first available spawn info if no range matched
        if (!monsterSpawns || !monsterSpawns.spawns) {
            monsterSpawns = randomSpawnInfoMap[waveKeys[0]];
        }

        // Final safety — if still broken, skip wave instead of crashing
        if (!monsterSpawns?.spawns) {
            this.encountersKilled++;
            return [];
        }

        const totalWeight = monsterSpawns.spawns.reduce((prev, cur) => prev + cur.rate, 0);

        const encounterHrids = [];
        let totalStrength = 0;

        outer: for (let i = 0; i < monsterSpawns.maxSpawnCount; i++) {
            const randomWeight = totalWeight * randomSpawn();
            let cumulativeWeight = 0;

            for (const spawn of monsterSpawns.spawns) {
                cumulativeWeight += spawn.rate;
                if (randomWeight <= cumulativeWeight) {
                    totalStrength += spawn.strength;

                    if (totalStrength <= monsterSpawns.maxTotalStrength) {
                        encounterHrids.push({
                            hrid: spawn.combatMonsterHrid,
                            difficultyTier: spawn.difficultyTier,
                        });
                    } else {
                        break outer;
                    }
                    break;
                }
            }
        }
        this.encountersKilled++;
        return encounterHrids.map((hrid) => new Monster(hrid.hrid, hrid.difficultyTier + this.difficultyTier));
    }
}

export default Zone;
