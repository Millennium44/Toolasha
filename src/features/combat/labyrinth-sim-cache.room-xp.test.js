/**
 * What a cleared combat room is forecast to pay.
 *
 * The numbers are the live server's (2026-10-03): room logs paid `level x 50` times 1.8155, 1.7751, 1.7593 and
 * 1.9327 for four loadouts of one character, while the forecast said 1.565 for all of them. The build's own wisdom
 * (house, guild, achievements, Moo Pass) and its charm's skill experience were missing.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const adapter = vi.hoisted(() => ({ gameData: null }));
const sim = vi.hoisted(() => ({ runs: 0 }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => null,
        characterData: null,
        getInitClientData: () => adapter.gameData,
        getCurrentCharacterId: () => 'me',
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {}, onSocketEvent: () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: { get: async () => null, getJSON: async () => null, set: async () => true, setJSON: async () => true },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => adapter.gameData,
    buildPlayerDTO: () => null,
    getLabyrinthMonsters: () => [],
    getCommunityBuffs: () => ({}),
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    runLabyrinthSimulation: async () => {
        sim.runs++;
        return { encounters: 10, labyAttemptCount: 10, simulatedTime: 600e9 };
    },
    runBlindBuffProbe: async () => [],
    runPlayerStatProbe: async () => null,
    cancelSimulation: () => {},
}));

const { simCacheMethods } = await import('./labyrinth-sim-cache.js');

const wisdom = (name, flatBoost) => ({
    uniqueHrid: `/buff_uniques/${name}`,
    typeHrid: '/buff_types/wisdom',
    ratioBoost: 0,
    ratioBoostLevelBonus: 0,
    flatBoost,
    flatBoostLevelBonus: 0,
    startTime: '0001-01-01T00:00:00Z',
    duration: 0,
});

const charm = (skill, experience, slot = 'charm') => ({
    equipmentDetail: {
        type: `/equipment_types/${slot}`,
        combatStats: { focusTraining: `/skills/${skill}`, [`${skill}Experience`]: experience },
        combatEnhancementBonuses: {},
    },
});

const GAME = {
    itemDetailMap: {
        '/items/sword': {
            equipmentDetail: {
                type: '/equipment_types/main_hand',
                combatStats: {
                    combatStyleHrids: ['/combat_styles/slash'],
                    damageType: '/damage_types/physical',
                    attackInterval: 3e9,
                    primaryTraining: '/skills/melee',
                },
                combatEnhancementBonuses: {},
            },
        },
        '/items/melee_charm': charm('melee', 0.08),
        // A focus the sword does not train: no share of the award goes to it
        '/items/magic_charm': charm('magic', 0.08),
        '/items/defense_charm': charm('defense', 0.08),
    },
    houseRoomDetailMap: { '/house_rooms/gym': { actionBuffs: [], globalBuffs: [wisdom('house', 0.031)] } },
    combatStyleDetailMap: {
        '/combat_styles/slash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1, '/skills/defense': 1 } },
    },
    abilityDetailMap: {},
    enhancementLevelTotalBonusMultiplierTable: [0],
    abilitySlotsLevelRequirementList: [0, 1, 1, 1, 1, 1],
};

const build = (charmHrid, overrides = {}) => ({
    hrid: 'player1',
    staminaLevel: 100,
    intelligenceLevel: 100,
    attackLevel: 100,
    meleeLevel: 100,
    defenseLevel: 100,
    rangedLevel: 1,
    magicLevel: 1,
    debuffOnLevelGap: 0,
    equipment: {
        '/equipment_types/main_hand': { hrid: '/items/sword', enhancementLevel: 0 },
        ...(charmHrid ? { '/equipment_types/charm': { hrid: charmHrid, enhancementLevel: 0 } } : {}),
    },
    food: [null, null, null],
    drinks: [null, null, null],
    abilities: [null, null, null, null, null],
    houseRooms: { '/house_rooms/gym': 1 },
    guildCombatBuffs: [wisdom('guild', 0.015)],
    achievementCombatBuffs: [wisdom('achievement', 0.02)],
    achievementBuffsOff: [],
    scrollBuffs: [],
    mooPass: true,
    ...overrides,
});

// Labyrinth upgrade 0.12 + crates 0.15 + community buff 0.295
const RUN_BONUS = 0.565;

describe('the experience a cleared combat room pays', () => {
    let ctx;
    let builds;

    beforeEach(() => {
        adapter.gameData = GAME;
        sim.runs = 0;
        builds = { 1: build('/items/melee_charm'), 2: build('/items/defense_charm') };
        ctx = {
            ...simCacheMethods,
            combatCache: new Map(),
            _combatCacheMeta: new Map(),
            _snapshotContentFingerprint: () => 'fp',
            _persistCombatCacheEntry: () => {},
            getLabyrinthLoadoutId: (monster) => (monster === '/monsters/mimic' ? 2 : 1),
            buildLabyrinthPlayerDTO: (id) => builds[id],
            getLabyrinthCombatBuffs: () => [],
            getCombatExperienceBonus: () => RUN_BONUS,
        };
    });

    test('counts house, guild, achievement and Moo Pass wisdom and the charm', async () => {
        const result = await ctx.computeCombatClear('/monsters/pyre_hunter', 244);
        // 1.681 x 1.08, the 1.8155 the game paid
        expect(result.xpPerRoom).toBeCloseTo(244 * 50 * 1.81548, 6);
        expect(result.xpPerHour).toBeGreaterThan(0);
    });

    test('each room uses its own loadout, on a cached read as well', async () => {
        await ctx.computeCombatClear('/monsters/pyre_hunter', 244);
        await ctx.computeCombatClear('/monsters/mimic', 244);
        // 0.3 to melee with no bonus, 0.7 to defense with the charm's
        const mimic = 244 * 50 * 1.681 * (0.3 + 0.7 * 1.08);
        expect(ctx.getCachedCombatResult('/monsters/mimic', 244).xpPerRoom).toBeCloseTo(mimic, 6);
        expect(ctx.getCachedCombatResult('/monsters/pyre_hunter', 244).xpPerRoom).toBeCloseTo(244 * 50 * 1.81548, 6);
        expect(sim.runs).toBe(2);
    });

    test('a cached room follows a Moo Pass ending, and keeps its figure while the build cannot be read', async () => {
        vi.useFakeTimers();
        try {
            const first = await ctx.computeCombatClear('/monsters/pyre_hunter', 244);
            vi.advanceTimersByTime(60000);
            builds[1] = null;
            expect(ctx.getCachedCombatResult('/monsters/pyre_hunter', 244).xpPerRoom).toBeCloseTo(first.xpPerRoom, 6);
            builds[1] = build('/items/melee_charm', { mooPass: false });
            expect(ctx.getCachedCombatResult('/monsters/pyre_hunter', 244).xpPerRoom).toBeCloseTo(
                244 * 50 * 1.631 * 1.08,
                6
            );
        } finally {
            vi.useRealTimers();
        }
    });

    test('a build that throws while a tile draws keeps the figure the sim gave', async () => {
        const first = await ctx.computeCombatClear('/monsters/pyre_hunter', 244);
        ctx.buildLabyrinthPlayerDTO = () => {
            throw new Error('half-loaded character');
        };
        const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const read = ctx.getCachedCombatResult('/monsters/pyre_hunter', 244);
            expect(read.xpPerRoom).toBeCloseTo(first.xpPerRoom, 6);
            expect(quiet).toHaveBeenCalled();
        } finally {
            quiet.mockRestore();
        }
    });

    test('a charm for a skill the weapon does not train adds nothing, and no charm splits evenly', () => {
        expect(ctx.combatRoomXpMultiplier(build('/items/magic_charm'))).toBeCloseTo(1.681, 10);
        expect(ctx.combatRoomXpMultiplier(build(null))).toBeCloseTo(1.681, 10);
    });

    test('combat scrolls do not count, and a build that cannot be read leaves the run bonus alone', () => {
        const scrolled = build('/items/melee_charm', { scrollBuffs: ['/buff_types/wisdom'] });
        expect(ctx.combatRoomXpMultiplier(scrolled)).toBeCloseTo(1.81548, 10);
        expect(ctx.combatRoomXpMultiplier(null)).toBeCloseTo(1.565, 10);
    });

    test('Find Max quotes the build it searched with', () => {
        const without = ctx.estimateCombatXpPerHour(244, 60, 0.9, [], 20);
        const withBuild = ctx.estimateCombatXpPerHour(244, 60, 0.9, [], 20, builds[1]);
        expect(withBuild / without).toBeCloseTo(1.81548 / 1.565, 6);
    });
});
