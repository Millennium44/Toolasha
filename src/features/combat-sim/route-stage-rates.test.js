/**
 * What the stage rates must match: the Combat Sim's own result for the same fighter, zone
 * and seed, on one worker with task damage off.
 *
 * The reference side is built from the login by the Combat Sim's own readers and nothing of the module's: the player by
 * `buildPlayerDTO` with the default combat loadout put over it, the community buffs by `getCommunityBuffs`, the coins by
 * `calculateSimRevenue`. The fights are the real engine's. Zones, gear, prices and accounts are made up; every loadout
 * piece is owned, the one case where the two readers are known to differ (state-player-dto.test.js).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ handlers: new Map(), prices: {}, settings: {} }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            if (!io.handlers.has(type)) io.handlers.set(type, new Set());
            io.handlers.get(type).add(fn);
        },
        off: (type, fn) => io.handlers.get(type)?.delete(fn),
        onSocketEvent: vi.fn(),
        offSocketEvent: vi.fn(),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: undefined }),
        set: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        setJSON: async () => true,
        flushAll: async () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (id) => id !== 'ironCow_enabled',
        getSettingValue: (id, value) => io.settings[id] ?? value,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (itemHrid) => io.prices[itemHrid] ?? null,
        isLoaded: () => true,
        on: () => {},
        off: () => {},
    },
}));

import dataManager from '../../core/data-manager.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildHardAccounts,
    buildInitCharacterData,
    itemRow,
    loadoutRow,
    TAKEN_AT,
    WIRE_ID,
} from '../../__fixtures__/account-states.js';
import { stateFromWire, withLevel } from '../../utils/account-state.js';
import {
    applyLoadoutSnapshotToDTO,
    buildGameDataPayload,
    buildPlayerDTO,
    calculateSimRevenue,
    getCommunityBuffs,
} from './combat-sim-adapter.js';
import { DUNGEON, GAME_DATA } from './engine/seeded-fight.fixture.js';
import { stageCommunityBuffs, stageFights, stageKey, stageRates } from './route-stage-rates.js';
import { runEngine } from './same-fight.fixture.js';

const COMBAT = '/action_types/combat';
const FIELD = '/actions/combat/test_field';
const PIT = '/actions/combat/test_pit';
const [RAT, OGRE, TITAN] = ['/monsters/test_rat', '/monsters/test_ogre', '/monsters/test_titan'];
const HOUR_NS = 3600e9;
const item = (name) => `/items/${name}`;
const skill = (name) => `/skills/${name}`;
const ability = (name) => `/abilities/${name}`;

const charm = (name, level) => ({
    [item(`${name}_charm`)]: {
        equipmentDetail: {
            type: '/equipment_types/charm',
            levelRequirements: [{ skillHrid: skill(name), level }],
            combatStats: { focusTraining: skill(name), [`${name}Experience`]: 0.05 },
            combatEnhancementBonuses: { [`${name}Experience`]: 0.005 },
        },
    },
});
const { [item('coffee')]: COFFEE, [item('mayhem_flail')]: FLAIL } = GAME_DATA.itemDetailMap;
const [coffeeTrigger] = COFFEE.consumableDetail.defaultCombatTriggers;
const [coffeeBuff] = COFFEE.consumableDetail.buffs;
const WISDOM_COFFEE = {
    ...COFFEE,
    consumableDetail: {
        ...COFFEE.consumableDetail,
        buffs: [
            {
                ...coffeeBuff,
                uniqueHrid: '/buff_uniques/wisdom_coffee',
                typeHrid: '/buff_types/wisdom',
                flatBoost: 0.12,
                ratioBoost: 0,
            },
        ],
        // Drunk again only once hurt, so that some kills have the bonus and some do not
        defaultCombatTriggers: [
            {
                ...coffeeTrigger,
                conditionHrid: '/combat_trigger_conditions/missing_hp',
                comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                value: 400,
            },
        ],
    },
};

/** The game data of the seeded fights with the accounts' own, every item named by its hrid as the game does */
const CLIENT_DATA = (() => {
    const { [FIELD]: field, [DUNGEON]: dungeon } = GAME_DATA.actionDetailMap;
    const items = {
        ...ACCOUNT_CLIENT_DATA.itemDetailMap,
        ...GAME_DATA.itemDetailMap,
        ...charm('attack', 50),
        ...charm('stamina', 1),
        [item('mayhem_flail')]: {
            equipmentDetail: {
                ...FLAIL.equipmentDetail,
                levelRequirements: [{ skillHrid: skill('melee'), level: 90 }],
            },
        },
        [item('wisdom_coffee')]: WISDOM_COFFEE,
        [item('test_hide')]: {},
        [item('test_coin')]: {},
        [item('test_chest')]: {},
    };
    const { combatZoneInfo } = field;
    const { [OGRE]: ogre, [RAT]: rat } = GAME_DATA.combatMonsterDetailMap;
    const coins = { itemHrid: item('coin'), dropRate: 1, minCount: 10, maxCount: 10, minDifficultyTier: 0 };
    return {
        ...ACCOUNT_CLIENT_DATA,
        ...GAME_DATA,
        houseRoomDetailMap: ACCOUNT_CLIENT_DATA.houseRoomDetailMap,
        abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
        actionDetailMap: {
            ...ACCOUNT_CLIENT_DATA.actionDetailMap,
            [FIELD]: { ...field, hrid: FIELD, type: COMBAT, maxDifficulty: 5 },
            // Small monsters one at a time, and every tenth fight a boss nobody brings down
            [PIT]: {
                ...field,
                hrid: PIT,
                type: COMBAT,
                maxDifficulty: 5,
                combatZoneInfo: {
                    ...combatZoneInfo,
                    fightInfo: {
                        ...combatZoneInfo.fightInfo,
                        bossSpawns: [{ ...combatZoneInfo.fightInfo.bossSpawns[0], combatMonsterHrid: TITAN }],
                        randomSpawnInfo: {
                            ...combatZoneInfo.fightInfo.randomSpawnInfo,
                            maxSpawnCount: 1,
                            maxTotalStrength: 1,
                        },
                    },
                },
            },
            [DUNGEON]: { ...dungeon, hrid: DUNGEON, type: COMBAT, maxDifficulty: 2 },
        },
        combatMonsterDetailMap: {
            ...GAME_DATA.combatMonsterDetailMap,
            [RAT]: { ...rat, dropTable: [...rat.dropTable, coins] },
            [TITAN]: {
                ...ogre,
                hrid: TITAN,
                combatDetails: { ...ogre.combatDetails, staminaLevel: 1_000_000 },
            },
        },
        itemDetailMap: Object.fromEntries(
            Object.entries(items).map(([hrid, detail]) => [hrid, { hrid, isTradable: true, ...detail }])
        ),
    };
})();

const LEVELS = { stamina: 120, intelligence: 110, attack: 125, melee: 125, defense: 115, ranged: 125, magic: 125 };

/** A login of the seeded fights' flail fighter: its weapon and charm in the default combat loadout, a bow worn */
function fighter({ scale = 1, loadout = {}, pieces = {}, ...overrides } = {}) {
    const base = buildInitCharacterData();
    return buildInitCharacterData({
        characterSkills: base.characterSkills.map((row) => {
            const level = LEVELS[row.skillHrid.split('/').pop()];
            return level ? { ...row, level: Math.round(level * scale) } : row;
        }),
        characterItems: [
            ...base.characterItems,
            itemRow('mayhem_flail', { enhancementLevel: 2, count: 3 }),
            itemRow('mayhem_flail', { enhancementLevel: 7 }),
            itemRow('stamina_charm', { enhancementLevel: 3 }),
            itemRow('cake', { count: 50 }),
        ],
        characterAbilities: ['fracturing_impact', 'stunning_blow', 'sweep'].map((name) => ({
            abilityHrid: ability(name),
            level: 40,
        })),
        combatUnit: { combatAbilities: [] },
        personalActionTypeBuffsMap: { [COMBAT]: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.1, ratioBoost: 0 }] },
        communityBuffs: [
            { hrid: '/community_buff_types/experience', level: 7, isDone: false },
            { hrid: '/community_buff_types/combat_drop_quantity', level: 3, isDone: false },
        ],
        characterQuests: [
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/test_rat',
                goalCount: 100,
                currentCount: 40,
            },
        ],
        characterLoadoutMap: {
            // The skilling one: never the fighter
            3: loadoutRow('Everything', '', { neck: ['necklace_of_efficiency'] }),
            20: loadoutRow(
                'Flail',
                COMBAT,
                { two_hand: ['mayhem_flail'], charm: ['stamina_charm'], ...pieces },
                {
                    foodItemHrids: ['cake', 'stew', 'gummy'].map(item),
                    // An empty slot in the middle
                    drinkItemHrids: [item('coffee'), '', item('wisdom_coffee')],
                    abilityMap: { 2: ability('fracturing_impact'), 3: ability('stunning_blow'), 4: ability('sweep') },
                    ...loadout,
                }
            ),
        },
        ...overrides,
    });
}

async function login(data) {
    // A first login each time: a reconnect of the same character keeps what a login sets once
    dataManager.currentCharacterId = null;
    await Promise.all([...io.handlers.get('init_character_data')].map((handler) => handler(data, { socket: {} })));
    loadoutSnapshot.disable();
    loadoutSnapshot.snapshots = {};
    await loadoutSnapshot.initialize();
}

/** Log in, and the state of the same login */
async function enter(options) {
    const data = fighter(options);
    await login(data);
    return stateFromWire(data, undefined, { clientData: CLIENT_DATA });
}

/** Fights already fought, by all the engine is given: most tests here ask for the same few */
const fought = new Map();
function fightOnce({ gameData, ...params }) {
    if (gameData.itemDetailMap !== CLIENT_DATA.itemDetailMap) return runEngine({ gameData, ...params });
    const key = JSON.stringify(params);
    if (!fought.has(key)) fought.set(key, runEngine({ gameData, ...params }));
    return structuredClone(fought.get(key));
}

/** The engine in the runner's place, keeping what it was asked and what it gave */
function engine() {
    const calls = [];
    const runSimulation = vi.fn(async (params, _onProgress, options) => {
        const result = fightOnce(params);
        calls.push({ params, options, result });
        return result;
    });
    return { calls, deps: { runSimulation, concurrency: () => 1 } };
}

/** Fight and price in one go */
async function ratesOf(state, choices, options = {}, deps = engine().deps) {
    return stageRates(await stageFights(state, choices, { seeds: [5], ...options }, deps));
}

const book = (ask, bid) => ({ ask, bid });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: TAKEN_AT });
    dataManager.initClientData = CLIENT_DATA;
    io.settings = {};
    io.prices = Object.fromEntries(
        ['test_hide', 'test_coin', 'cake', 'stew', 'gummy', 'coffee', 'wisdom_coffee'].map((name, index) => [
            item(name),
            book(120 + 10 * index, 100 + 10 * index),
        ])
    );
});
afterEach(() => vi.useRealTimers());

describe('the rates are the Combat Sim’s own', () => {
    test('the same fighter, zone and seed give the same result, and the same figures from it', async () => {
        const state = await enter();
        const gameData = buildGameDataPayload();
        const dto = buildPlayerDTO();
        expect(applyLoadoutSnapshotToDTO(dto, loadoutSnapshot.snapshots['20'], gameData, { keepWorn: true })).toBe(
            true
        );
        const expected = runEngine({
            gameData,
            playerDTOs: [dto],
            zoneHrid: FIELD,
            difficultyTier: 1,
            hours: 100,
            communityBuffs: getCommunityBuffs(),
            seed: 5,
            taskDamageMode: 'off',
        });

        const sim = engine();
        const stage = await stageFights(state, [{ zoneHrid: FIELD, difficultyTier: 1 }], { seeds: [5] }, sim.deps);
        const [row] = stageRates(stage);

        // What the comparison covered, so that it cannot pass on two empty runs
        expect(dto.taskMonsterHrids).toEqual(['/monsters/test_rat']);
        expect(dto.equipment['/equipment_types/charm']).toEqual({ hrid: item('stamina_charm'), enhancementLevel: 3 });
        expect(dto.drinks.map((entry) => entry?.hrid ?? null)).toEqual([item('coffee'), null, item('wisdom_coffee')]);
        expect(getCommunityBuffs()).toEqual({ mooPass: true, comExp: 7, comDrop: 3 });
        expect(stageCommunityBuffs(state)).toEqual(getCommunityBuffs());
        expect(expected.encounters).toBeGreaterThan(1000);
        expect(expected.consumablesUsed.player1[item('wisdom_coffee')]).toBeGreaterThan(10);

        expect(sim.calls).toHaveLength(1);
        expect(sim.calls[0].result).toStrictEqual(expected);
        expect(sim.calls[0].options).toMatchObject({ preempt: false, workers: 1 });
        expect(sim.calls[0].params.taskDamageMode).toBe('off');

        const revenue = calculateSimRevenue(expected, gameData, 'player1', 100);
        const gained = Object.entries(expected.experienceGained.player1).filter(([, amount]) => amount > 0);
        expect(gained.length).toBeGreaterThan(1);
        expect(stage).toMatchObject({ status: 'done', characterId: WIRE_ID, fighter: 'loadout:20', warnings: [] });
        expect(row.status).toBe('ok');
        expect(Object.keys(row.xp).sort()).toEqual(gained.map(([name]) => skill(name)).sort());
        for (const [name, amount] of gained) expect(row.xp[skill(name)].perHour).toBeCloseTo(amount / 100, 6);
        expect(row.deaths.perHour).toBeCloseTo((expected.deaths.player1 || 0) / 100, 9);
        expect(row.encounters.perHour).toBeCloseTo(expected.encounters / 100, 9);
        expect(row.coins).toMatchObject({ known: true, unpriced: [], partial: [], valuedAt: null });
        expect(row.coins.perHour).toBeCloseTo(revenue.netPerHour, 6);
        expect(row.coins.sells).toEqual(
            revenue.dropEntries
                .filter((drop) => drop.itemHrid !== item('coin'))
                .map((drop) => ({
                    itemHrid: drop.itemHrid,
                    unitsPerHour: drop.countPerHour,
                    revenuePerHour: drop.totalValue,
                }))
        );
        const coins = revenue.dropEntries.find((drop) => drop.itemHrid === item('coin'));
        expect(coins.countPerHour).toBeGreaterThan(100);
        expect(row.coins.coinDrops.perHour).toBeCloseTo(coins.countPerHour, 6);
    });

    test('nothing of the character being played decides a fight', async () => {
        const state = await enter();
        const mine = engine();
        await stageFights(state, [{ zoneHrid: FIELD }], { seeds: [5] }, mine.deps);
        const before = dataManager.getCurrentCharacterId();
        await enter({
            scale: 0.5,
            communityBuffs: [],
            character: { id: 900_099, name: 'Player02', gameMode: 'standard' },
        });
        expect(dataManager.getCurrentCharacterId()).not.toBe(before);
        const other = engine();
        await stageFights(state, [{ zoneHrid: FIELD }], { seeds: [5] }, other.deps);
        expect(other.calls[0].params).toStrictEqual(mine.calls[0].params);
        expect(other.calls[0].result).toStrictEqual(mine.calls[0].result);
    });

    test('the combat tasks of the day change neither the fight nor its key; a level changes both', async () => {
        const state = await enter();
        const idle = { ...state, combat: { ...state.combat, taskMonsterHrids: [], taskMonsterRemaining: {} } };
        expect(state.combat.taskMonsterHrids).toHaveLength(1);
        expect(stageKey(state)).toBe(stageKey(idle));

        const later = withLevel(state, skill('attack'), 126, state.skills[skill('attack')].experience);
        expect(stageKey(later)).not.toBe(stageKey(state));
        const sim = engine();
        for (const each of [state, idle, later])
            await stageFights(each, [{ zoneHrid: FIELD }], { seeds: [5] }, sim.deps);
        expect(sim.calls[1].result).toStrictEqual(sim.calls[0].result);
        expect(sim.calls[0].params.playerDTOs[0].taskMonsterHrids).toEqual([]);
        expect(sim.calls[2].result.experienceGained).not.toEqual(sim.calls[0].result.experienceGained);
    });

    test('a state without community buffs or Moo Pass fights without them', async () => {
        const state = await enter({ communityBuffs: [], mooPassBuffs: [] });
        expect(stageCommunityBuffs(state)).toEqual({ mooPass: false, comExp: 0, comDrop: 0 });
        expect(stageCommunityBuffs(state)).toEqual(getCommunityBuffs());
    });
});

describe('charms', () => {
    test('the charms of a zone share its fight, and each has what its own fight would give, Wisdom Coffee included', async () => {
        const state = await enter();
        const charms = [
            undefined,
            null,
            { itemHrid: item('attack_charm'), enhancementLevel: 5 },
            { itemHrid: item('attack_charm'), enhancementLevel: 0 },
        ];
        const shared = engine();
        const rows = await ratesOf(
            state,
            charms.map((each) => ({ zoneHrid: FIELD, charm: each })),
            {},
            shared.deps
        );
        expect(shared.calls).toHaveLength(1);

        const alone = engine();
        for (const [index, each] of charms.entries()) {
            const [own] = await ratesOf(state, [{ zoneHrid: FIELD, charm: each }], {}, alone.deps);
            expect(Object.keys(rows[index].xp).sort()).toEqual(Object.keys(own.xp).sort());
            for (const hrid of Object.keys(own.xp)) {
                expect(rows[index].xp[hrid].perHour / own.xp[hrid].perHour).toBeCloseTo(1, 9);
            }
            expect(rows[index].coins).toEqual(own.coins);
        }
        expect(alone.calls).toHaveLength(4);
        const attack = rows.map((row) => row.xp[skill('attack')]?.perHour ?? 0);
        expect(attack[2]).toBeGreaterThan(attack[3]);
        expect(attack[3]).toBeGreaterThan(attack[1]);
        expect(attack[1]).toBeGreaterThan(attack[0]);
    });

    test('a charm that adds to all experience is fought for itself', async () => {
        const state = await enter();
        const hrid = item('stamina_charm');
        const detail = CLIENT_DATA.itemDetailMap[hrid].equipmentDetail;
        const gameData = {
            ...buildGameDataPayload(),
            itemDetailMap: {
                ...CLIENT_DATA.itemDetailMap,
                [hrid]: {
                    ...CLIENT_DATA.itemDetailMap[hrid],
                    equipmentDetail: { ...detail, combatStats: { ...detail.combatStats, combatExperience: 0.1 } },
                },
            },
        };
        const sim = engine();
        await stageFights(
            state,
            [{ zoneHrid: FIELD }, { zoneHrid: FIELD, charm: null }],
            { seeds: [5], gameData },
            sim.deps
        );
        expect(sim.calls).toHaveLength(2);
    });

    test('a level that crosses what the charm asks for', async () => {
        const state = withLevel(await enter(), skill('attack'), 49, 0);
        const choice = { zoneHrid: FIELD, charm: { itemHrid: item('attack_charm'), enhancementLevel: 0 } };
        const sim = engine();
        const [locked] = await ratesOf(state, [choice], {}, sim.deps);
        expect(locked).toMatchObject({ status: 'charm_level', xp: null, totalXp: null, deaths: null, coins: null });
        expect(sim.calls).toHaveLength(0);
        const [open] = await ratesOf(withLevel(state, skill('attack'), 50, 1), [choice], {}, sim.deps);
        expect(open.status).toBe('ok');
        expect(open.xp[skill('attack')].perHour).toBeGreaterThan(0);
    });

    test('something else in the charm’s place, or nothing the game knows', async () => {
        const rows = await ratesOf(await enter(), [
            { zoneHrid: FIELD, charm: { itemHrid: item('mayhem_flail'), enhancementLevel: 0 } },
            { zoneHrid: FIELD, charm: { itemHrid: item('no_such_charm'), enhancementLevel: 0 } },
        ]);
        expect(rows.map((row) => row.status)).toEqual(['not_a_charm', 'not_a_charm']);
    });
});

describe('hard cases', () => {
    test('gear and an ability the levels do not allow are named until the level that allows them', async () => {
        const state = withLevel(withLevel(await enter(), skill('melee'), 89, 0), skill('intelligence'), 49, 0);
        const warningsOf = async (each) => (await stageFights(each, [], {}, engine().deps)).warnings;
        expect(await warningsOf(state)).toHaveLength(2);
        expect(await warningsOf(withLevel(state, skill('melee'), 90, 1))).toHaveLength(1);
        const both = withLevel(withLevel(state, skill('melee'), 90, 1), skill('intelligence'), 50, 1);
        expect(await warningsOf(both)).toEqual([]);
    });

    test('an Iron Cow: no tax, and told by which setting its drops are valued', async () => {
        const [standard] = await ratesOf(await enter(), [{ zoneHrid: FIELD }]);
        const cow = { character: { id: WIRE_ID, name: 'Player01', gameMode: 'ironcow' } };
        const [ironCow] = await ratesOf(await enter(cow), [{ zoneHrid: FIELD }]);
        expect(ironCow.xp).toEqual(standard.xp);
        expect(ironCow.coins.valuedAt).toBe('market');
        expect(ironCow.coins.perHour).toBeGreaterThan(standard.coins.perHour);
        expect(ironCow.coins.coinDrops).toEqual(standard.coins.coinDrops);
        io.settings.profitCalc_ironCowValuation = 'vendor';
        const [vendor] = await ratesOf(await enter(cow), [{ zoneHrid: FIELD }]);
        expect(vendor.coins.valuedAt).toBe('vendor');
    });

    test('a fighter that dies now and then still has rates, with its deaths', async () => {
        const [row] = await ratesOf(await enter({ scale: 0.7 }), [{ zoneHrid: FIELD }]);
        expect(row.status).toBe('ok');
        expect(row.deaths.perHour).toBeGreaterThan(0.1);
        expect(row.totalXp.perHour).toBeGreaterThan(0);
    });

    test('a fighter that wins its first fights and stays on the boss cannot clear the zone', async () => {
        const sim = engine();
        const [row] = await ratesOf(await enter({ scale: 0.7 }), [{ zoneHrid: PIT }], {}, sim.deps);
        expect(sim.calls[0].result.encounters).toBe(9);
        expect(row).toMatchObject({ status: 'cannot_clear', xp: null, totalXp: null, encounters: null, coins: null });
        expect(row.deaths.perHour).toBeGreaterThan(1);
    });

    test('a fighter that wins a fight every ten hours, dying all the while, is slow and not stuck', async () => {
        const sim = engine();
        const choice = { zoneHrid: FIELD, difficultyTier: 5 };
        const [row] = await ratesOf(await enter({ scale: 0.35 }), [choice], {}, sim.deps);
        expect(sim.calls[0].result.encounters).toBeLessThan(40);
        expect(row.status).toBe('ok');
        expect(row.deaths.perHour).toBeGreaterThan(20);
    });

    test('a dungeon: rates once it is finished, none when it never is', async () => {
        io.prices[item('test_chest')] = book(5000, 4000);
        const sim = engine();
        const [done] = await ratesOf(await enter(), [{ zoneHrid: DUNGEON }], {}, sim.deps);
        expect(sim.calls[0].result.dungeonsCompleted).toBeGreaterThan(0);
        expect(done.status).toBe('ok');
        // Keys, chests and all: the full result's own figure, not the part of it that is kept
        const { netPerHour } = calculateSimRevenue(sim.calls[0].result, buildGameDataPayload(), 'player1', 100);
        expect(done.coins.known).toBe(true);
        expect(done.coins.sells.map((drop) => drop.itemHrid)).toContain(item('test_chest'));
        expect(done.coins.perHour).toBeCloseTo(netPerHour, 6);
        const [never] = await ratesOf(await enter({ scale: 0.4 }), [{ zoneHrid: DUNGEON }], {}, sim.deps);
        expect(sim.calls[1].result.encounters).toBeGreaterThan(0);
        expect(never).toMatchObject({ status: 'cannot_clear', xp: null, coins: null });
    });

    test('no food, no drinks, no charm', async () => {
        const state = await enter({
            loadout: { foodItemHrids: ['', '', ''], drinkItemHrids: ['', '', ''] },
        });
        expect(state.combat.drinks).toEqual([null, null, null]);
        const [row] = await ratesOf(state, [{ zoneHrid: FIELD, charm: null }]);
        expect(row.status).toBe('ok');
        expect(row.coins.estimated).toEqual([]);
    });
});

describe('coins', () => {
    test('a drop or a drink nobody prices leaves the coins unknown and the experience known', async () => {
        const stage = await stageFights(await enter(), [{ zoneHrid: FIELD }], { seeds: [5] }, engine().deps);
        delete io.prices[item('test_hide')];
        delete io.prices[item('coffee')];
        const [row] = stageRates(stage);
        expect(row.status).toBe('ok');
        expect(row.totalXp.perHour).toBeGreaterThan(0);
        expect(row.coins).toMatchObject({ known: false, perHour: null, spread: null });
        expect([...row.coins.unpriced].sort()).toEqual([item('coffee'), item('test_hide')]);
    });

    test('the same fights at new prices, with no new simulation; held prices keep the old ones', async () => {
        const sim = engine();
        const stage = await stageFights(await enter(), [{ zoneHrid: FIELD }], { seeds: [5] }, sim.deps);
        const priceCache = new Map();
        const [before] = stageRates(stage, { priceCache });
        io.prices[item('test_hide')] = book(1200, 1000);
        const [after] = stageRates(stage);
        expect(after.coins.perHour).toBeGreaterThan(before.coins.perHour);
        expect(after.xp).toEqual(before.xp);
        expect(stageRates(stage, { priceCache })[0].coins).toEqual(before.coins);
        expect(sim.calls).toHaveLength(1);
        // Plain data: a caller may store it
        expect(stageRates(JSON.parse(JSON.stringify(stage)))[0].coins).toEqual(after.coins);
    });

    test('fights of another character are not priced', async () => {
        const stage = await stageFights(await enter(), [{ zoneHrid: FIELD }], { seeds: [5] }, engine().deps);
        await enter({ character: { id: 900_099, name: 'Player02', gameMode: 'standard' } });
        expect(() => stageRates(stage)).toThrow(expect.objectContaining({ problem: 'character' }));
    });
});

describe('seeds, hours and endings', () => {
    test('two seeds: the mean, and how far apart they were', async () => {
        const sim = engine();
        const [row] = await ratesOf(await enter(), [{ zoneHrid: FIELD }], { seeds: [5, 6] }, sim.deps);
        const each = sim.calls.map(({ result }) => result.encounters / (result.simulatedTime / HOUR_NS));
        expect(each).toHaveLength(2);
        expect(row.encounters.perHour).toBeCloseTo((each[0] + each[1]) / 2, 9);
        expect(row.encounters.spread).toBeCloseTo(Math.abs(each[0] - each[1]), 9);
        const [single] = await ratesOf(await enter(), [{ zoneHrid: FIELD }]);
        expect(single.encounters.spread).toBeNull();
    });

    test('several simulations at once give the rows one at a time would', async () => {
        const state = await enter();
        const choices = [{ zoneHrid: FIELD }, { zoneHrid: FIELD, charm: null }, { zoneHrid: FIELD, difficultyTier: 1 }];
        const one = await ratesOf(state, choices, { seeds: [5, 6] });
        const { deps } = engine();
        const run = deps.runSimulation.getMockImplementation();
        // The later asked, the sooner done
        let wait = 40;
        deps.runSimulation.mockImplementation(async (...args) => {
            await new Promise((resolve) => setTimeout(resolve, (wait -= 10)));
            return run(...args);
        });
        const many = await ratesOf(state, choices, { seeds: [5, 6] }, { ...deps, concurrency: () => 3 });
        expect(many).toEqual(one);
        expect(deps.runSimulation).toHaveBeenCalledTimes(4);
    });

    test('too few hours, and seeds that are none, alike or not whole, are refused', async () => {
        const state = await enter();
        const { deps } = engine();
        for (const options of [
            { hours: 99 },
            { hours: NaN },
            { hours: Infinity },
            { seeds: [] },
            { seeds: [1, 1] },
            { seeds: [0.5] },
        ]) {
            await expect(stageFights(state, [{ zoneHrid: FIELD }], options, deps)).rejects.toThrow(RangeError);
        }
        expect(deps.runSimulation).not.toHaveBeenCalled();
    });

    test('a zone or tier the game does not have, among one it has, in the order asked', async () => {
        const rows = await ratesOf(await enter(), [
            { zoneHrid: '/actions/combat/nowhere' },
            { zoneHrid: '/actions/milking/cow' },
            { zoneHrid: FIELD, difficultyTier: 6 },
            { zoneHrid: DUNGEON, difficultyTier: 3 },
            { zoneHrid: FIELD, difficultyTier: 1.5 },
            { zoneHrid: FIELD },
        ]);
        expect(rows.map((row) => row.status)).toEqual([
            'unknown_zone',
            'unknown_zone',
            'unknown_tier',
            'unknown_tier',
            'unknown_tier',
            'ok',
        ]);
        expect(rows[0].totalXp).toBeNull();
    });

    test('nothing asked: nothing fought', async () => {
        const stage = await stageFights(await enter(), [], {}, engine().deps);
        expect(stage).toMatchObject({ status: 'done', fights: [] });
        expect(stageRates(stage)).toEqual([]);
    });

    test('a simulation that fails says why, and the next zone is still fought', async () => {
        const { deps } = engine();
        const run = deps.runSimulation.getMockImplementation();
        deps.runSimulation.mockImplementation((params, ...rest) => {
            if (params.zoneHrid === PIT) return Promise.reject(new Error('Worker died'));
            return run(params, ...rest);
        });
        const rows = await ratesOf(await enter(), [{ zoneHrid: PIT }, { zoneHrid: FIELD }], { seeds: [5, 6] }, deps);
        expect(rows[0]).toMatchObject({ status: 'failed', reason: 'Worker died', xp: null, coins: null, deaths: null });
        expect(rows[1].status).toBe('ok');
    });

    test('stopped by its signal: what finished is whole, the rest says stopped', async () => {
        const stop = new AbortController();
        const progress = [];
        const { deps } = engine();
        const stage = await stageFights(
            await enter(),
            [{ zoneHrid: FIELD }, { zoneHrid: PIT }],
            {
                seeds: [5],
                signal: stop.signal,
                onProgress: (step) => {
                    progress.push(step);
                    stop.abort();
                },
            },
            deps
        );
        expect(progress).toEqual([{ done: 1, total: 2 }]);
        expect(stage.status).toBe('stopped');
        expect(stageRates(stage).map((row) => [row.status, row.totalXp === null])).toEqual([
            ['ok', false],
            ['stopped', true],
        ]);
        expect(deps.runSimulation).toHaveBeenCalledTimes(1);
    });

    test('stopped between the seeds of one zone: no rate from half of them', async () => {
        const stop = new AbortController();
        const stage = await stageFights(
            await enter(),
            [{ zoneHrid: FIELD }],
            { seeds: [5, 6], signal: stop.signal, onProgress: () => stop.abort() },
            engine().deps
        );
        expect(stageRates(stage)[0]).toMatchObject({ status: 'stopped', xp: null });
    });

    test('canceled by a Stop elsewhere, or stopped before it began', async () => {
        const { deps } = engine();
        deps.runSimulation.mockRejectedValue(new Error('Cancelled'));
        const state = await enter();
        const stage = await stageFights(state, [{ zoneHrid: FIELD }, { zoneHrid: PIT }], { seeds: [5] }, deps);
        expect(stage.fights.map((row) => row.status)).toEqual(['stopped', 'stopped']);
        expect(deps.runSimulation).toHaveBeenCalledTimes(1);

        const never = engine();
        const signal = AbortSignal.abort();
        const early = await stageFights(state, [{ zoneHrid: FIELD }], { signal }, never.deps);
        expect(early.status).toBe('stopped');
        expect(never.deps.runSimulation).not.toHaveBeenCalled();
    });

    test('a state without a combat kit, and a page without game data', async () => {
        const { deps } = engine();
        await enter();
        await expect(
            stageFights(buildHardAccounts().ownedTwice, [{ zoneHrid: FIELD }], {}, deps)
        ).rejects.toMatchObject({
            problem: 'fighter',
        });
        const state = await enter();
        await expect(stageFights(state, [], { gameData: null }, deps)).rejects.toMatchObject({ problem: 'game_data' });
    });

    test('the state is not written to', async () => {
        const state = await enter();
        const before = structuredClone(state);
        await stageFights(state, [{ zoneHrid: FIELD, charm: null }], { seeds: [5] }, engine().deps);
        expect(state).toEqual(before);
    });
});
