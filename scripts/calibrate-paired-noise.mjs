#!/usr/bin/env node
/**
 * Calibration of the Combat Sim upgrade rows' paired error (`rateDeltaNoisePct` with paired options,
 * src/features/combat-sim/upgrade-advisor.js). Not part of the test suite or the gates.
 *
 * For each scenario it runs K replicate pairs (baseline vs a small upgrade, the two runs of a pair sharing a seed,
 * each pair on its own seed) on the real engine, the way the upgrade analysis runs them (one worker, task damage
 * off, `deriveSeed(seed, 0)`, the result cloned as a worker's postMessage clones it), and reports per metric:
 * - the empirical sd of the delta across replicates;
 * - the mean paired error (one SE, as stored in `noise`; the printed ± is SIGNIFICANCE_Z x it);
 * - their ratio (the stored error carries Student's t for the df of its estimate, floor(n/2)-1 (`pairedSpread`), so a
 *   calibrated ratio is that t factor, about 1.05 at 50 chunks and 1.15 at 20, not 1.00);
 * - coverage: the share of replicates whose delta lies within its own printed 95% ± of the mean delta (target 95%),
 *   with a Wilson 95% interval;
 * - the spread (CV) of the error across replicates, and the mean lag-1 autocorrelation of the per-chunk paired
 *   residuals the error is built from (about -1/n when neighboring chunks are independent; positive means the error
 *   is understated).
 *
 * Game data: the abilities, triggers and combat styles are the real ones (engine/guild-trial-game-data.fixture.js,
 * the test server's init_client_data), the enhancement table is the real one (src/__fixtures__/wire/
 * enhancement-scaling.js). The zone, dungeon, monsters and items are synthetic, in the shapes the game sends:
 * the repo holds no real zone, dungeon or item tables. Scenario `zone` is the fixture #1141 was calibrated on.
 *
 * Usage (from the repo root; plain node, no vitest):
 *   node scripts/calibrate-paired-noise.mjs run --scenario zone --k 24 --hours 100 --out <dir>
 *   node scripts/calibrate-paired-noise.mjs summarize <dir>
 * `run` options: --scenario (zone, zone-noboss, zone-null, dungeon, dungeon-clear, dungeon-crush, dungeon-rare-fail,
 * dungeon-rare-gain, dungeon-party, dungeon-slight, party, identical-zone, identical-party, identical-dungeon;
 * comma list), --k (pairs, default 10), --hours (default 100), --from (first replicate index, default 0: replicate
 * i runs on seed 1000 + 7919 i, so a second invocation with --from continues the same sequence), --out (directory
 * for the per-replicate rows, default <os tmpdir>/toolasha-calibration). Each replicate is one JSON line in
 * <out>/<scenario>-<hours>h.jsonl, appended, so K accumulates over several invocations. `summarize` prints the
 * table of every file in the directory.
 *
 * Cost (2026-11-28, one core each): a 100 h pair takes about 2 s in the solo zone and the dungeon and 4.5 s in the
 * three-player party, a 10 h pair a tenth of that. K=100 at 100 h is about 3.5 min solo and 7.5 min in the party;
 * split a run past a shell's time limit with --from (the rows append). The full table in the commit that added this
 * script (K=100 per scenario at 100, 10 and 5 h, K=10 identical, K=60 null) took about 25 min on four processes.
 */
import { register } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The advisor imports the sim runner, which imports the worker bundle (`?worker`, a rollup plugin) and, through
// whats-new, the virtual changelog modules. Neither is reached by the paired error; stub both.
const HOOKS = `
export async function resolve(specifier, context, next) {
    if (specifier.endsWith('?worker')) return { url: 'data:text/javascript,export default class W {}', shortCircuit: true };
    if (specifier.startsWith('virtual:')) return { url: 'data:text/javascript,export default ""', shortCircuit: true };
    return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(HOOKS));

const ROOT = resolve(import.meta.dirname, '..');
const load = (path) => import(pathToFileURL(join(ROOT, path)).href);

const { TRIAL_GAME_DATA } = await load('src/features/combat-sim/engine/guild-trial-game-data.fixture.js');
const { ENHANCEMENT_TABLE } = await load('src/__fixtures__/wire/enhancement-scaling.js');
const { setGameData } = await load('src/features/combat-sim/engine/game-data.js');
const { seedSimRng, deriveSeed, clearSimRng } = await load('src/features/combat-sim/engine/rng.js');
const { default: Zone } = await load('src/features/combat-sim/engine/zone.js');
const { default: Player } = await load('src/features/combat-sim/engine/player.js');
const { default: CombatSimulator } = await load('src/features/combat-sim/engine/combat-simulator.js');
const { buildPlayerExtraBuffs } = await load('src/features/combat-sim/engine/extra-buffs.js');
const advisor = await load('src/features/combat-sim/upgrade-advisor.js');
const { profitScale } = await load('src/features/combat-sim/trigger-tuning.js');
const { computeMetrics, computeDeltas, rateDeltaNoisePct, chunkProfits, tInflation, SIGNIFICANCE_Z } = advisor;

const HOUR = 3600 * 1e9;
/** Per-replicate rows land outside the repo unless --out says otherwise */
const DEFAULT_OUT = join(tmpdir(), 'toolasha-calibration');
const METRICS = ['dps', 'xp', 'profit', 'encounters', 'deaths'];

// ---------------------------------------------------------------------------------------------------------------
// Game data
// ---------------------------------------------------------------------------------------------------------------

const ZONE = '/actions/combat/calib_field';
/** The same zone without its boss: tells a boss-every-N-battles cycle apart from the chunking */
const ZONE_NO_BOSS = '/actions/combat/calib_meadow';
// A real dungeon hrid and chest, so the key maps price its entry and chest keys (combat-sim-adapter.js
// DUNGEON_CHEST_ENTRY_KEYS); its waves are synthetic, in Chimerical Den's shape (zone.test.js REAL_DUNGEONS)
const DUNGEON = '/actions/combat/chimerical_den';
const CHEST = '/items/chimerical_chest';
const HOUSE = '/house_rooms/calib_study';
const WEAPON = '/items/calib_mace';

function monster(hrid, levels, experience, combatStats, abilities, drops) {
    return {
        hrid,
        name: hrid,
        isBoss: false,
        enrageTime: 600e9,
        experience,
        combatDetails: { ...levels, combatStats },
        abilities,
        dropTable: drops,
        rareDropTable: [
            { itemHrid: '/items/calib_gem', dropRate: 0.002, minCount: 1, maxCount: 1, minDifficultyTier: 0 },
        ],
    };
}

const levels = (stamina, intelligence, attack, melee, defense) => ({
    staminaLevel: stamina,
    intelligenceLevel: intelligence,
    attackLevel: attack,
    meleeLevel: melee,
    defenseLevel: defense,
    rangedLevel: 1,
    magicLevel: 1,
});

const smashStats = (acc, dmg) => ({
    combatStyleHrids: ['/combat_styles/smash'],
    damageType: '/damage_types/physical',
    attackInterval: 3000000000,
    smashAccuracy: acc,
    smashDamage: dmg,
    armor: 20,
});

const drop = (itemHrid, dropRate, minCount, maxCount) => ({
    itemHrid,
    dropRate,
    minCount,
    maxCount,
    minDifficultyTier: 0,
    dropRatePerDifficultyTier: 0,
});

const food = (hrid, cooldownDuration, hitpointRestore, manapointRestore, condition, value) => ({
    hrid,
    name: hrid,
    categoryHrid: '/item_categories/food',
    consumableDetail: {
        cooldownDuration,
        hitpointRestore,
        manapointRestore,
        recoveryDuration: 0,
        buffs: null,
        defaultCombatTriggers: [
            {
                dependencyHrid: '/combat_trigger_dependencies/self',
                conditionHrid: condition,
                comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                value,
            },
        ],
    },
});

/** Dungeon waves in Chimerical Den's shape: 50 waves, random tables keyed 0 / 10 / 30, a fixed roster every 5th */
function dungeonInfo() {
    const fixedSpawnsMap = {};
    for (let wave = 5; wave <= 50; wave += 5) {
        fixedSpawnsMap[String(wave)] =
            wave === 50
                ? [{ combatMonsterHrid: '/monsters/calib_ogre', difficultyTier: 0 }]
                : [{ combatMonsterHrid: '/monsters/calib_toad', difficultyTier: 0 }];
    }
    const band = (spawns) => ({ maxSpawnCount: 2, maxTotalStrength: 2, spawns });
    return {
        maxWaves: 50,
        fixedSpawnsMap,
        randomSpawnInfoMap: {
            0: band([{ combatMonsterHrid: '/monsters/calib_rat', difficultyTier: 0, rate: 1, strength: 1 }]),
            10: band([
                { combatMonsterHrid: '/monsters/calib_rat', difficultyTier: 0, rate: 2, strength: 1 },
                { combatMonsterHrid: '/monsters/calib_toad', difficultyTier: 0, rate: 1, strength: 2 },
            ]),
            30: band([
                { combatMonsterHrid: '/monsters/calib_rat', difficultyTier: 0, rate: 1, strength: 1 },
                { combatMonsterHrid: '/monsters/calib_toad', difficultyTier: 0, rate: 2, strength: 2 },
            ]),
        },
        rewardDropTable: [{ itemHrid: CHEST, dropRate: 1, minCount: 1, maxCount: 1 }],
    };
}

const fieldZone = (hrid, bossSpawns) => ({
    hrid,
    buffs: null,
    combatZoneInfo: {
        isDungeon: false,
        dungeonInfo: null,
        fightInfo: {
            bossSpawns,
            battlesPerBoss: bossSpawns ? 10 : 0,
            randomSpawnInfo: {
                maxSpawnCount: 3,
                maxTotalStrength: 4,
                spawns: [
                    { combatMonsterHrid: '/monsters/calib_rat', difficultyTier: 0, rate: 3, strength: 1 },
                    { combatMonsterHrid: '/monsters/calib_toad', difficultyTier: 0, rate: 2, strength: 2 },
                ],
            },
        },
    },
});

const GAME_DATA = {
    ...TRIAL_GAME_DATA,
    enhancementLevelTotalBonusMultiplierTable: ENHANCEMENT_TABLE,
    actionDetailMap: {
        [ZONE]: fieldZone(ZONE, [{ combatMonsterHrid: '/monsters/calib_ogre', difficultyTier: 0, strength: 3 }]),
        [ZONE_NO_BOSS]: fieldZone(ZONE_NO_BOSS, null),
        [DUNGEON]: {
            hrid: DUNGEON,
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: { randomSpawnInfo: null, bossSpawns: null, battlesPerBoss: 0 },
                dungeonInfo: dungeonInfo(),
            },
        },
    },
    combatMonsterDetailMap: {
        ...TRIAL_GAME_DATA.combatMonsterDetailMap,
        '/monsters/calib_rat': monster(
            '/monsters/calib_rat',
            levels(60, 40, 70, 70, 60),
            40,
            smashStats(0.3, 0.3),
            [{ abilityHrid: '/abilities/scratch', level: 20, minDifficultyTier: 0 }],
            [drop('/items/calib_hide', 0.6, 1, 3), drop('/items/calib_coin', 1, 5, 15)]
        ),
        '/monsters/calib_toad': monster(
            '/monsters/calib_toad',
            levels(90, 50, 85, 90, 75),
            75,
            smashStats(0.4, 0.5),
            [{ abilityHrid: '/abilities/stunning_blow', level: 20, minDifficultyTier: 0 }],
            [drop('/items/calib_slime', 0.5, 1, 2), drop('/items/calib_coin', 1, 10, 30)]
        ),
        '/monsters/calib_ogre': monster(
            '/monsters/calib_ogre',
            levels(200, 80, 130, 140, 100),
            400,
            smashStats(0.6, 0.9),
            [
                { abilityHrid: '/abilities/fracturing_impact', level: 30, minDifficultyTier: 0 },
                { abilityHrid: '/abilities/berserk', level: 30, minDifficultyTier: 0 },
            ],
            [drop('/items/calib_ogre_tooth', 0.3, 1, 1), drop('/items/calib_coin', 1, 100, 200)]
        ),
    },
    itemDetailMap: {
        [WEAPON]: {
            hrid: WEAPON,
            name: 'Calib Mace',
            equipmentDetail: {
                type: '/equipment_types/two_hand',
                combatStats: {
                    combatStyleHrids: ['/combat_styles/smash'],
                    damageType: '/damage_types/physical',
                    attackInterval: 3200000000,
                    smashAccuracy: 0.5,
                    smashDamage: 0.6,
                    primaryTraining: '/skills/melee',
                    focusTraining: '',
                },
                combatEnhancementBonuses: { smashAccuracy: 0.006, smashDamage: 0.007 },
            },
        },
        '/items/calib_plate': {
            hrid: '/items/calib_plate',
            name: 'Calib Plate',
            equipmentDetail: {
                type: '/equipment_types/body',
                combatStats: { armor: 40, maxHitpointsRatio: 0, smashEvasion: 0.05 },
                combatEnhancementBonuses: { armor: 1 },
            },
        },
        '/items/calib_cake': food('/items/calib_cake', 20e9, 400, 0, '/combat_trigger_conditions/missing_hp', 400),
        '/items/calib_gummy': food('/items/calib_gummy', 30e9, 0, 200, '/combat_trigger_conditions/missing_mp', 200),
        '/items/calib_hide': { hrid: '/items/calib_hide', name: 'Hide' },
        '/items/calib_slime': { hrid: '/items/calib_slime', name: 'Slime' },
        '/items/calib_coin': { hrid: '/items/calib_coin', name: 'Coin' },
        '/items/calib_gem': { hrid: '/items/calib_gem', name: 'Gem' },
        '/items/calib_ogre_tooth': { hrid: '/items/calib_ogre_tooth', name: 'Tooth' },
    },
    houseRoomDetailMap: {
        [HOUSE]: {
            hrid: HOUSE,
            actionBuffs: [
                {
                    uniqueHrid: '/buff_uniques/calib_wisdom',
                    typeHrid: '/buff_types/wisdom',
                    ratioBoost: 0,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0.005,
                    flatBoostLevelBonus: 0.005,
                    duration: 0,
                },
                {
                    uniqueHrid: '/buff_uniques/calib_gathering',
                    typeHrid: '/buff_types/gathering',
                    ratioBoost: 0,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0.01,
                    flatBoostLevelBonus: 0.01,
                    duration: 0,
                },
            ],
            globalBuffs: null,
        },
    },
};

/** Every price the runs can reach, held the way `seedSimPriceCache` holds them (a miss would call live pricing) */
const PRICES = new Map([
    ['drop|/items/calib_hide', { priced: true, unitValue: 120 }],
    ['drop|/items/calib_slime', { priced: true, unitValue: 300 }],
    ['drop|/items/calib_coin', { priced: true, unitValue: 1 }],
    ['drop|/items/calib_gem', { priced: true, unitValue: 250000 }],
    ['drop|/items/calib_ogre_tooth', { priced: true, unitValue: 5000 }],
    [`drop|${CHEST}`, { priced: true, unitValue: 60000 }],
    ['buy|/items/calib_cake', { priced: true, unitCost: 150 }],
    ['buy|/items/calib_gummy', { priced: true, unitCost: 300 }],
    ['key|/items/chimerical_entry_key', 8000],
    ['key|/items/chimerical_chest_key', 12000],
]);

/** The #1141 player: a smash two-hander with Frenzy, Maim and Stunning Blow, HP and MP food on their triggers */
function dto({ hrid = 'player1', weaponLevel = 5, houseLevel = 3, plateLevel = 2, stamina = 115 } = {}) {
    return {
        hrid,
        staminaLevel: stamina,
        intelligenceLevel: 80,
        attackLevel: 95,
        meleeLevel: 100,
        defenseLevel: 105,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {
            '/equipment_types/two_hand': { hrid: WEAPON, enhancementLevel: weaponLevel },
            '/equipment_types/body': { hrid: '/items/calib_plate', enhancementLevel: plateLevel },
        },
        food: [{ hrid: '/items/calib_cake' }, { hrid: '/items/calib_gummy' }, null],
        drinks: [null, null, null],
        abilities: [
            { hrid: '/abilities/frenzy', level: 30 },
            { hrid: '/abilities/maim', level: 30 },
            { hrid: '/abilities/stunning_blow', level: 25 },
            null,
        ],
        houseRooms: { [HOUSE]: houseLevel },
        debuffOnLevelGap: 0,
    };
}

/** A build that never wipes in the dungeon */
const sturdy = (opts) => ({ ...dto(opts), staminaLevel: 190, defenseLevel: 170, intelligenceLevel: 140 });

/** A build that wipes now and then */
const shaky = (opts) => ({ ...dto(opts), staminaLevel: 132, defenseLevel: 122, intelligenceLevel: 100 });

/** A build the dungeon barely slows */
const crusher = (opts) => ({ ...sturdy(opts), attackLevel: 250, meleeLevel: 260, staminaLevel: 250 });

const sturdyMates = () => [sturdy({ hrid: 'player2' }), sturdy({ hrid: 'player3', weaponLevel: 8 })];

/** Two teammates beside the analysed player1: one sturdier, one weaker (so monsters' targeting spreads the hits) */
const teammates = () => [
    dto({ hrid: 'player2', weaponLevel: 8, plateLevel: 6, stamina: 130 }),
    dto({ hrid: 'player3', weaponLevel: 2, plateLevel: 0, stamina: 100 }),
];

/**
 * Each scenario: the zone, the party (baseline and candidate), and whether the candidate runs on the baseline's seed.
 * The analysed player is always player1, the one whose build changes.
 */
const SCENARIOS = {
    // (a) #1141's fixture and case: weapon +1, shared seed
    zone: { zone: ZONE, baseline: () => [dto()], candidate: () => [dto({ weaponLevel: 6 })] },
    // The zone without its boss (a 400-xp ogre every 10 battles, about one per 15-minute chunk)
    'zone-noboss': { zone: ZONE_NO_BOSS, baseline: () => [dto()], candidate: () => [dto({ weaponLevel: 6 })] },
    // A true null: the same build on a different seed (the error of a difference of two independent runs)
    'zone-null': { zone: ZONE, baseline: () => [dto()], candidate: () => [dto()], seedOffset: 1 },
    // (b) a solo dungeon, weapon +1
    dungeon: { zone: DUNGEON, baseline: () => [dto()], candidate: () => [dto({ weaponLevel: 6 })] },
    // The same dungeon cleared every attempt: income arrives in one lump per completed run (#1629)
    'dungeon-clear': { zone: DUNGEON, baseline: () => [sturdy()], candidate: () => [sturdy({ weaponLevel: 6 })] },
    // ...and by a build so far past it that every wave takes nearly the same time
    'dungeon-crush': { zone: DUNGEON, baseline: () => [crusher()], candidate: () => [crusher({ weaponLevel: 11 })] },
    // ...and by one that fails a run now and then, so replicates fall on both sides of the no-wipe rule
    'dungeon-rare-fail': { zone: DUNGEON, baseline: () => [shaky()], candidate: () => [shaky({ weaponLevel: 6 })] },
    // The same build against an upgrade whose gain is mostly fewer wipes
    'dungeon-rare-gain': { zone: DUNGEON, baseline: () => [shaky()], candidate: () => [shaky({ plateLevel: 5 })] },
    // A party of three that clears every attempt
    'dungeon-party': {
        zone: DUNGEON,
        baseline: () => [sturdy(), ...sturdyMates()],
        candidate: () => [sturdy({ weaponLevel: 6 }), ...sturdyMates()],
    },
    // A change far smaller than a level: the two runs stay close to each other
    'dungeon-slight': { zone: DUNGEON, baseline: () => [crusher()], candidate: () => [crusher({ plateLevel: 3 })] },
    // (c) a party of three in the zone, player1's weapon +1
    party: {
        zone: ZONE,
        baseline: () => [dto(), ...teammates()],
        candidate: () => [dto({ weaponLevel: 6 }), ...teammates()],
    },
    // (d) the same fights: an EXP-only house room level (wisdom; its gathering line does not reach combat drops)
    'identical-zone': {
        zone: ZONE,
        baseline: () => [dto()],
        candidate: () => [dto({ houseLevel: 4 })],
        identical: true,
    },
    'identical-party': {
        zone: ZONE,
        baseline: () => [dto(), ...teammates()],
        candidate: () => [dto({ houseLevel: 4 }), ...teammates()],
        identical: true,
    },
    'identical-dungeon': {
        zone: DUNGEON,
        baseline: () => [dto()],
        candidate: () => [dto({ houseLevel: 4 })],
        identical: true,
    },
};

// ---------------------------------------------------------------------------------------------------------------
// Running a pair
// ---------------------------------------------------------------------------------------------------------------

/** One run as the worker makes it (combat-sim-worker-entry.js), on `deriveSeed(seed, 0)` as a one-worker run is */
function simulate(dtos, zoneHrid, hours, seed) {
    seedSimRng(deriveSeed(seed, 0));
    try {
        const zone = new Zone(zoneHrid, 0);
        const players = dtos.map((one) => {
            const cloned = structuredClone(one);
            const player = Player.createFromDTO(cloned);
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = buildPlayerExtraBuffs([], cloned);
            return player;
        });
        const sim = new CombatSimulator(players, zone, null, null, 'off');
        return structuredClone(sim.simulate(hours * HOUR));
    } finally {
        clearSimRng();
    }
}

/** Lag-1 autocorrelation of a residual series (null when it has no spread) */
function lag1(residuals) {
    let squares = 0;
    let cross = 0;
    for (let i = 0; i < residuals.length; i++) {
        squares += residuals[i] ** 2;
        if (i > 0) cross += residuals[i] * residuals[i - 1];
    }
    return squares > 0 ? cross / squares : null;
}

/** The per-chunk residuals `pairedDeltaNoise` takes the spread of, metric by metric (see its ratioNoisePct) */
function residualsOf(base, cand, bm, cm, hours, playerHrid) {
    const a = base.timeChunks || [];
    const b = cand.timeChunks || [];
    if (a.length !== b.length || a.length < 2) return {};
    const ratioResiduals = (read) => {
        const pairs = a.map((chunk, i) => [Number(read(chunk)) || 0, Number(read(b[i])) || 0]);
        const sumB = pairs.reduce((s, [x]) => s + x, 0);
        if (!(sumB > 0)) return null;
        const r = pairs.reduce((s, [, y]) => s + y, 0) / sumB;
        return pairs.map(([x, y]) => y - r * x);
    };
    const out = {
        dps: ratioResiduals((c) => c.damage?.[playerHrid]),
        xp: ratioResiduals((c) => c.xp?.[playerHrid]),
        encounters: ratioResiduals((c) => c.encounters),
        deaths: ratioResiduals((c) => c.deaths?.[playerHrid]),
    };
    const pricing = { gameData: GAME_DATA, playerHrid, hours, priceCache: PRICES, saleTaxRate: null };
    const pa = chunkProfits(base, bm, pricing);
    const pb = chunkProfits(cand, cm, pricing);
    if (pa && pb) {
        const total = a.reduce((s, c) => s + Number(c.t), 0);
        const diffs = pa.map((p, i) => pb[i] - p);
        const whole = diffs.reduce((s, d) => s + d, 0);
        out.profit = diffs.map((d, i) => d - (Number(a[i].t) / total) * whole);
    }
    return out;
}

/** One replicate pair: every metric's delta, its paired error, whether it was paired, and the residuals' lag-1 r */
function replicate(name, index, hours) {
    const scenario = SCENARIOS[name];
    const seed = 1000 + index * 7919;
    const started = Date.now();
    const base = simulate(scenario.baseline(), scenario.zone, hours, seed);
    const cand = simulate(scenario.candidate(), scenario.zone, hours, seed + (scenario.seedOffset || 0));
    const P = 'player1';
    const bm = computeMetrics(base, GAME_DATA, P, hours, { priceCache: PRICES });
    const cm = computeMetrics(cand, GAME_DATA, P, hours, { priceCache: PRICES });
    const deltas = computeDeltas(bm, cm);
    const scale = profitScale({ profit: bm.profitPerHour, revenue: bm.revenuePerHour, cost: bm.costPerHour });
    // Profit in percent of profitScale(baseline): the unit noise.profit is in and significantDeltas judges it on
    const delta = { ...deltas, profit: ((cm.profitPerHour - bm.profitPerHour) / scale) * 100 };
    const noise = rateDeltaNoisePct(base, cand, P, {
        baseline: bm,
        upgraded: cm,
        gameData: GAME_DATA,
        hours,
        priceCache: PRICES,
        saleTaxRate: null,
    });
    const residuals = residualsOf(base, cand, bm, cm, hours, P);
    const chunks = base.timeChunks?.length || 0;
    const row = {
        scenario: name,
        hours,
        index,
        seed,
        ms: Date.now() - started,
        chunks,
        chunkMinutes: chunks ? base.timeChunks[0].t / 60e9 : null,
        unpriced: [...new Set([...(bm.unpriced || []), ...(cm.unpriced || [])])],
        profitScale: scale,
        baseline: {
            dps: bm.dps,
            xpPerHour: bm.xpPerHour,
            encountersPerHour: bm.encountersPerHour,
            profitPerHour: bm.profitPerHour,
            deaths: base.deaths?.[P] || 0,
            numberOfPlayers: base.numberOfPlayers,
            dungeonsCompleted: base.dungeonsCompleted ?? null,
            dungeonsFailed: base.dungeonsFailed ?? null,
        },
        candidateDeaths: cand.deaths?.[P] || 0,
        metrics: {},
    };
    for (const key of METRICS) {
        row.metrics[key] = {
            delta: delta[key],
            noise: noise[key],
            paired: Boolean(noise.pairedBy?.[key]),
            lag1: residuals[key] ? lag1(residuals[key]) : null,
            residuals: residuals[key] || null,
        };
    }
    return row;
}

// ---------------------------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------------------------

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
    if (xs.length < 2) return NaN;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
/** Wilson 95% interval of a proportion */
function wilson(hits, n) {
    if (!n) return [NaN, NaN];
    const z = 1.96;
    const p = hits / n;
    const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
    const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
    return [centre - half, centre + half];
}
const fixed = (value, digits, width) => (Number.isFinite(value) ? value.toFixed(digits) : '-').padStart(width);
const pct = (value) => `${(value * 100).toFixed(0)}%`;

/** Whether a row's figure would print as exact (its 95% range rounds to nothing at the precision shown) */
function printsExact(key, m, row) {
    if (m.delta === 0) return false;
    const range = SIGNIFICANCE_Z * m.noise;
    if (key === 'profit') return (range / 100) * row.profitScale * 24 < 1;
    return range < 0.005;
}

function summarize(rows) {
    const lines = [];
    const groups = new Map();
    for (const row of rows) {
        const key = `${row.scenario} ${row.hours}h`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    for (const [label, group] of groups) {
        const K = group.length;
        const first = group[0];
        const base = (read) => mean(group.map((r) => read(r.baseline)));
        const chunkMin = first.chunkMinutes;
        let info =
            `${label}: K=${K}, ${first.chunks} chunks of ${fixed(chunkMin, 1, 0)} min, ${first.baseline.numberOfPlayers} player(s);` +
            ` baseline dps ${fixed(
                base((b) => b.dps),
                1,
                0
            )}, eph ${fixed(
                base((b) => b.encountersPerHour),
                1,
                0
            )},` +
            ` profit/h ${fixed(
                base((b) => b.profitPerHour),
                0,
                0
            )}, deaths/run ${fixed(
                base((b) => b.deaths),
                1,
                0
            )}`;
        if (first.baseline.dungeonsCompleted != null && SCENARIOS[first.scenario]?.zone === DUNGEON) {
            const done = base((b) => b.dungeonsCompleted);
            const failed = base((b) => b.dungeonsFailed);
            info += `, clears/run ${fixed(done, 1, 0)} (${fixed((first.hours * 60) / Math.max(1, done + failed), 1, 0)} min per attempt), fails/run ${fixed(failed, 1, 0)}`;
        }
        const unpriced = [...new Set(group.flatMap((r) => r.unpriced))];
        if (unpriced.length) info += `; UNPRICED ${unpriced.join(', ')}`;
        lines.push(info);
        const expected = first.chunks > 3 ? tInflation(Math.floor(first.chunks / 2) - 1) : NaN;
        lines.push(
            `  metric      paired  meanΔ%   empSD%  meanSE%  SE/emp (calibrated ${fixed(expected, 3, 0)})  SE cv  coverage [95% CI]     lag1 r`
        );
        for (const key of METRICS) {
            const ms = group.map((r) => r.metrics[key]);
            const deltas = ms.map((m) => m.delta);
            const noises = ms.map((m) => m.noise);
            const paired = ms.filter((m) => m.paired).length;
            const m = mean(deltas);
            const emp = sd(deltas);
            const se = mean(noises);
            const hits = ms.filter((x) => Math.abs(x.delta - m) <= SIGNIFICANCE_Z * x.noise + 1e-12).length;
            const [lo, hi] = wilson(hits, K);
            const lags = ms.map((x) => x.lag1).filter((x) => x != null);
            const exact = group.filter((r) => printsExact(key, r.metrics[key], r)).length;
            const zeroBoth = ms.filter((x) => x.delta === 0 && x.noise === 0).length;
            let verdict;
            if (emp < 1e-9) {
                verdict = `identical: delta sd 0; error 0 on ${zeroBoth}/${K} ("no change"), prints exact ${exact}/${K}`;
            } else {
                verdict =
                    `${fixed(se / emp, 2, 6)}${' '.repeat(23)}${fixed(sd(noises) / se, 2, 5)}  ` +
                    `${pct(hits / K).padStart(4)} [${pct(lo)}-${pct(hi)}]`.padEnd(20) +
                    `${fixed(lags.length ? mean(lags) : NaN, 3, 6)}`;
            }
            lines.push(
                `  ${key.padEnd(11)} ${`${paired}/${K}`.padStart(6)} ${fixed(m, 3, 7)} ${fixed(emp, 3, 8)} ${fixed(se, 3, 8)}  ${verdict}`
            );
        }
        lines.push('');
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------

function option(args, name, fallback) {
    const at = args.indexOf(`--${name}`);
    return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
}

function readRows(dir) {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((file) => file.endsWith('.jsonl'))
        .sort()
        .flatMap((file) =>
            readFileSync(join(dir, file), 'utf8')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line))
        );
}

const [command, ...args] = process.argv.slice(2);
if (command === 'run') {
    const names = option(args, 'scenario', 'zone').split(',');
    const K = Number(option(args, 'k', 10));
    const hours = Number(option(args, 'hours', 100));
    const from = Number(option(args, 'from', 0));
    const out = resolve(option(args, 'out', DEFAULT_OUT));
    for (const name of names) if (!SCENARIOS[name]) throw new Error(`Unknown scenario ${name}`);
    mkdirSync(out, { recursive: true });
    setGameData(GAME_DATA);
    for (const name of names) {
        const file = join(out, `${name}-${hours}h.jsonl`);
        const rows = [];
        for (let i = from; i < from + K; i++) {
            const row = replicate(name, i, hours);
            appendFileSync(file, JSON.stringify(row) + '\n');
            rows.push(row);
            console.log(`${name} ${hours}h replicate ${i} (${row.ms} ms)`);
        }
        console.log(summarize(rows));
    }
    setGameData(null);
} else if (command === 'summarize') {
    console.log(summarize(readRows(resolve(args[0] || DEFAULT_OUT))));
} else {
    console.log(
        'Usage: node scripts/calibrate-paired-noise.mjs run --scenario <names> --k <n> --hours <h> [--from <i>] [--out <dir>]'
    );
    console.log('       node scripts/calibrate-paired-noise.mjs summarize [<dir>]');
    console.log(`Scenarios: ${Object.keys(SCENARIOS).join(', ')}`);
    process.exitCode = command ? 1 : 0;
}
