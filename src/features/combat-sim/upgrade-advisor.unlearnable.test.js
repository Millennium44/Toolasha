/**
 * An ability whose book the character cannot learn yet is not offered, and every analysis says which ones.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: null }));
vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    buildGameDataPayload: () => game.data,
    seedSimPriceCache: (cache) => cache,
    calculateSimRevenue: () => ({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 }),
}));
vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: async () => ({
        simulatedTime: 3600e9,
        encounters: 100,
        deaths: {},
        experienceGained: { player1: { attack: 1000 } },
        attacks: {},
        consumablesUsed: {},
        dropRateMultiplier: {},
        rareFindMultiplier: {},
    }),
    runLabyrinthSimulation: async () => ({ labyAttemptCount: 100, encounters: 50, deaths: {} }),
}));

import { runLabyrinthAllFightsAnalysis, runLabyrinthUpgradeAnalysis, runUpgradeAnalysis } from './upgrade-advisor.js';

const ability = (name, isSpecialAbility = false) => ({
    name,
    isSpecialAbility,
    abilityEffects: [{ combatStyleHrid: '/combat_styles/magic' }],
});
const book = (level) => ({
    abilityBookDetail: { levelRequirements: [{ skillHrid: '/skills/intelligence', level }], experienceGain: 500 },
});

// A nature build (Blooming Trident) with two abilities its guide does not ask for. Book levels are the game's own
const build = (intelligenceLevel) => ({
    hrid: 'player1',
    intelligenceLevel,
    staminaLevel: 60,
    equipment: { '/equipment_types/two_hand': { hrid: '/items/blooming_trident', enhancementLevel: 0 } },
    food: [],
    drinks: [],
    houseRooms: {},
    abilities: [
        { hrid: '/abilities/mystic_aura', level: 5 },
        { hrid: '/abilities/fireball', level: 5 },
        { hrid: '/abilities/water_strike', level: 5 },
        null,
        null,
    ],
});

beforeEach(() => {
    game.data = {
        itemDetailMap: {
            '/items/blooming_trident': {
                name: 'Blooming Trident',
                equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { magicDamage: 1 } },
            },
            '/items/critical_aura': book(40),
            '/items/elemental_affinity': book(40),
            '/items/precision': book(40),
            '/items/ice_spear': book(20),
            '/items/entangle': book(1),
        },
        abilityDetailMap: {
            '/abilities/mystic_aura': ability('Mystic Aura', true),
            '/abilities/critical_aura': ability('Critical Aura', true),
            '/abilities/elemental_affinity': ability('Elemental Affinity'),
            '/abilities/precision': ability('Precision'),
            '/abilities/ice_spear': ability('Ice Spear'),
            '/abilities/entangle': ability('Entangle'),
            '/abilities/fireball': ability('Fireball'),
            '/abilities/water_strike': ability('Water Strike'),
        },
        actionDetailMap: { '/actions/combat/fly': {} },
        houseRoomDetailMap: {},
    };
});

const common = { crates: [], hours: 1, communityBuffs: {}, labyrinthCombatBuffs: [] };
const run = {
    'the Combat Sim': (dto) =>
        runUpgradeAnalysis({
            ...common,
            playerDTOs: [dto],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            upgradeMode: 'ability_swap',
        }),
    'the Lab, one fight': (dto) =>
        runLabyrinthUpgradeAnalysis({
            ...common,
            playerDTOs: [dto],
            playerIndex: 0,
            monsterHrid: '/monsters/fly',
            roomLevel: 100,
            upgradeMode: 'ability_swap',
        }),
    'the Lab, all fights': (dto) =>
        runLabyrinthAllFightsAnalysis({
            ...common,
            fights: ['a', 'b'].map((name) => ({
                monsterHrid: `/monsters/${name}`,
                monsterName: name,
                roomLevel: 100,
                loadoutName: name,
                dto,
            })),
            modes: ['ability_swap'],
        }),
};
const offered = (analysis) => new Set(analysis.results.map((row) => row.candidate.upgradeHrid.split('/').pop()));

describe.each(Object.entries(run))('%s', (_name, analyze) => {
    test('offers what can be learned and names the rest once each', async () => {
        const analysis = await analyze(build(20));
        expect([...offered(analysis)].sort()).toEqual(['entangle', 'ice_spear']);
        expect(analysis.unlearnableNote).toBe(
            'Not offered, the book needs a higher level to learn: Critical Aura (Intelligence 40), ' +
                'Elemental Affinity (Intelligence 40), Precision (Intelligence 40).'
        );
    });

    test('says nothing when every book can be learned', async () => {
        const analysis = await analyze(build(40));
        expect(offered(analysis).size).toBe(5);
        expect(analysis.unlearnableNote).toBeNull();
    });
});
