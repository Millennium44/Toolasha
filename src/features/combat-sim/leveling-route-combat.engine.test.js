/**
 * The combat route on the real engine: what it shows is what the engine's own fights come to. Apart from
 * `leveling-route-combat.test.js`, whose zones are made up, because it simulates for real and is slow.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ prices: {}, market: {} }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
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
        getSettingValue: (_id, value) => value,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (itemHrid, level = 0) => io.prices[`${itemHrid}|${level}`] ?? null,
        get marketData() {
            return io.market;
        },
        isLoaded: () => true,
        on: () => {},
        off: () => {},
    },
}));

import dataManager from '../../core/data-manager.js';
import { _resetMarketValues } from '../../utils/market-values.js';
import { GAME_DATA } from './engine/seeded-fight.fixture.js';
import { combatRoute } from './leveling-route-combat.js';
import { runEngine } from './same-fight.fixture.js';

const COMBAT = '/action_types/combat';
const CHARM = '/item_locations/charm';
const FIELD = '/actions/combat/test_field';
const NAMES = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const item = (name) => `/items/${name}`;
const skill = (name) => `/skills/${name}`;
const zone = (name) => `/actions/combat/${name}`;
const piece = (name, enhancementLevel = 0) => ({ itemHrid: item(name), enhancementLevel });

/** Total XP on reaching each level, 200 the last */
const TABLE = Array.from({ length: 201 }, (_, level) => (level < 2 ? 0 : 1000 * (level - 1) ** 2));

const charm = (name, level, bonus, extra = {}) => ({
    isTradable: true,
    equipmentDetail: {
        type: '/equipment_types/charm',
        levelRequirements: [{ skillHrid: skill(name), level }],
        combatStats: { focusTraining: skill(name), [`${name}Experience`]: bonus, ...extra },
        combatEnhancementBonuses: { [`${name}Experience`]: bonus / 10 },
    },
});
const CHARMS = {
    [item('trainee_attack_charm')]: { ...charm('attack', 1, 0.01), isTradable: false },
    [item('basic_attack_charm')]: charm('attack', 25, 0.02),
    [item('advanced_attack_charm')]: charm('attack', 50, 0.035),
    [item('expert_attack_charm')]: charm('attack', 75, 0.05),
    [item('basic_melee_charm')]: charm('melee', 25, 0.02),
    [item('basic_defense_charm')]: charm('defense', 25, 0.02),
    // Trains nothing a flail trains
    [item('basic_magic_charm')]: charm('magic', 25, 0.02),
    [item('sharp_attack_charm')]: charm('attack', 25, 0.2, { smashDamage: 0.1 }),
};

const ZONES = ['alpha', 'beta', 'gamma', 'delta'];
const CLIENT = {
    ...GAME_DATA,
    levelExperienceTable: TABLE,
    abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
    houseRoomDetailMap: {},
    openableLootDropMap: {},
    shopItemDetailMap: {
        '/shop_items/trainee_attack_charm': {
            itemHrid: item('trainee_attack_charm'),
            costs: [{ itemHrid: item('coin'), count: 5000 }],
        },
    },
    actionDetailMap: {
        [FIELD]: { ...GAME_DATA.actionDetailMap[FIELD], hrid: FIELD, type: COMBAT, maxDifficulty: 5 },
        [zone('vault')]: {
            hrid: zone('vault'),
            type: COMBAT,
            maxDifficulty: 2,
            combatZoneInfo: { isDungeon: true },
        },
        '/actions/milking/cow': { hrid: '/actions/milking/cow', type: '/action_types/milking' },
        ...Object.fromEntries(
            ZONES.map((name) => [
                zone(name),
                { hrid: zone(name), type: COMBAT, maxDifficulty: 3, combatZoneInfo: { isDungeon: false } },
            ])
        ),
    },
    combatMonsterDetailMap: {
        ...GAME_DATA.combatMonsterDetailMap,
        ...Object.fromEntries(
            ZONES.map((name) => [
                `/monsters/${name}`,
                {
                    dropTable: [
                        { itemHrid: item(`${name}_hide`), dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 },
                    ],
                    rareDropTable: [],
                },
            ])
        ),
    },
    itemDetailMap: Object.fromEntries(
        Object.entries({
            ...GAME_DATA.itemDetailMap,
            ...CHARMS,
            [item('coin')]: { isTradable: false },
            ...Object.fromEntries(ZONES.map((name) => [item(`${name}_hide`), {}])),
        }).map(([hrid, detail]) => [hrid, { hrid, isTradable: true, ...detail }])
    ),
};

/** A flail fighter, every combat skill at one level but those named */
function account({ level = 60, levels = {}, worn = null, items = [], gameMode = 'standard', ...more } = {}) {
    return {
        v: 1,
        takenAt: 1_000_000,
        characterId: 7,
        gameMode,
        coins: 0,
        items,
        skills: Object.fromEntries(
            NAMES.map((name) => {
                const own = levels[name] ?? level;
                return [skill(name), { level: own, experience: TABLE[own] }];
            })
        ),
        houseRooms: {},
        kits: {
            [COMBAT]: {
                equipment: {
                    '/item_locations/two_hand': piece('mayhem_flail', 7),
                    ...(worn ? { [CHARM]: worn } : {}),
                },
                drinks: [],
                from: 'worn',
            },
        },
        ambient: { communityBuffs: [], personalBuffs: {}, guildBuffs: {}, achievementBuffs: {}, expiring: [] },
        combat: {
            from: 'worn',
            abilities: [{ hrid: '/abilities/fracturing_impact', level: 40, triggers: null }, null, null, null, null],
            food: [null, null, null],
            drinks: [null, null, null],
            talismans: [],
            tokenUpgrades: {},
            shrineLevels: {},
            mooPass: false,
            taskMonsterHrids: [],
            taskMonsterRemaining: {},
        },
        ...more,
    };
}

const deps = (more = {}) => ({
    concurrency: () => 2,
    capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    ...more,
});

beforeEach(() => {
    io.prices = Object.fromEntries(ZONES.map((name) => [`${item(`${name}_hide`)}|0`, { ask: 1100, bid: 1000 }]));
    io.market = {};
    dataManager.initClientData = CLIENT;
    dataManager.characterData = { character: { id: 7, gameMode: 'standard' }, communityBuffs: [] };
    dataManager.currentCharacterId = 7;
});
afterEach(() => {
    vi.restoreAllMocks();
    _resetMarketValues();
});

test('on the real engine, a route is what the engine’s own fights come to', async () => {
    const hrids = [0, 2].map((difficultyTier) => ({ zoneHrid: FIELD, difficultyTier }));
    const state = account({ level: 125, worn: piece('basic_attack_charm', 5) });
    const engine = async (params) => runEngine(params);
    const request = { goal: { skillHrid: skill('attack'), level: 127 }, today: hrids[0], places: hrids, charms: [] };
    const result = await combatRoute(state, request, {}, deps({ runSimulation: engine }));
    expect(result.status).toBe('done');
    const [stage] = result.stages;
    // Two levels of one skill in one zone: between the engine's own rate at either end
    const rate = (levels) => {
        const each = [3, 4].map((seed) => {
            const fight = runEngine({
                gameData: { ...CLIENT, talismansEnabled: false, dragonPlanetRules: true },
                playerDTOs: [
                    {
                        hrid: 'player1',
                        ...Object.fromEntries(NAMES.map((name) => [`${name}Level`, levels[skill(name)]])),
                        equipment: {
                            '/equipment_types/two_hand': { hrid: item('mayhem_flail'), enhancementLevel: 7 },
                            '/equipment_types/charm': { hrid: item('basic_attack_charm'), enhancementLevel: 5 },
                        },
                        food: [null, null, null],
                        drinks: [null, null, null],
                        abilities: state.combat.abilities,
                        houseRooms: {},
                        debuffOnLevelGap: 0,
                    },
                ],
                zoneHrid: stage.zoneHrid,
                difficultyTier: stage.difficultyTier,
                hours: 100,
                communityBuffs: { mooPass: false, comExp: 0, comDrop: 0 },
                seed,
                taskDamageMode: 'off',
            });
            return fight.experienceGained.player1.attack / 100;
        });
        return (each[0] + each[1]) / 2;
    };
    const ends = [rate(stage.from), rate(stage.to)];
    const perHour = stage.xpPerHour[skill('attack')];
    expect(perHour).toBeGreaterThan(Math.min(...ends) * 0.9999);
    expect(perHour).toBeLessThan(Math.max(...ends) * 1.0001);
    expect(stage.hours).toBeCloseTo((TABLE[127] - TABLE[125]) / perHour, 6);
});
