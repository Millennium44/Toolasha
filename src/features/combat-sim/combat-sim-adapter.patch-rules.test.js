/**
 * Which first-cast rule a run gets: the payload's dragonPlanetRules flag follows the game data (the Constellation
 * Temple marks the patched data), the test server always has the new rules, and the engine opens a monster's
 * abilities from it. Old data: Labyrinth and guild trials at exactly 50%, zones at 50-100%. New data: 30-70% everywhere.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ clientData: null, testServer: false }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => mocks.clientData },
}));
vi.mock('../../core/storage.js', () => ({ default: { getJSON: async () => [] } }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => null, getSettingValue: (_k, d) => d } }));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: { getAllSnapshots: () => [] } }));
vi.mock('../../api/marketplace.js', () => ({ default: {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 0,
    getItemPrices: () => ({}),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));
vi.mock('../../utils/view-loadout.js', () => ({
    VIEW_LOADOUT_CONTEXT: { Party: 'party', GuildTrial: 'guild_trial' },
    getLoadout: () => null,
}));
vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => mocks.testServer }));

const { buildGameDataPayload } = await import('./combat-sim-adapter.js');
const { setGameData } = await import('./engine/game-data.js');
const { default: Monster } = await import('./engine/monster.js');
const { GuildTrialMonster } = await import('./engine/guild-combat-simulator.js');

const TEMPLE = '/actions/combat/constellation_temple';

beforeEach(() => {
    mocks.testServer = false;
    mocks.clientData = { actionDetailMap: {} };
});

describe('talismans follow their own game data', () => {
    test('live without the line table: off; with it: on', () => {
        expect(buildGameDataPayload().talismansEnabled).toBe(false);
        mocks.clientData = { actionDetailMap: {}, talismanModifierDetailMap: { '/talisman_modifiers/armor': {} } };
        expect(buildGameDataPayload().talismansEnabled).toBe(true);
    });
});

describe('the patch flag follows the game data', () => {
    test('pre-patch data on live: old rules', () => {
        expect(buildGameDataPayload().dragonPlanetRules).toBe(false);
    });
    test('data carrying the Constellation Temple on live: new rules', () => {
        mocks.clientData = { actionDetailMap: { [TEMPLE]: {} } };
        expect(buildGameDataPayload().dragonPlanetRules).toBe(true);
    });
    test('the test server is always on the new rules', () => {
        mocks.testServer = true;
        expect(buildGameDataPayload().dragonPlanetRules).toBe(true);
    });
});

const HRID = '/monsters/test_golem';
const ABILITY = '/abilities/smack';
const COOLDOWN = 10e9;

/** Fraction of its cooldown at which the monster's first ability opens, for a given random draw */
function opensAt(make, patched, draw) {
    mocks.clientData = { actionDetailMap: patched ? { [TEMPLE]: {} } : {} };
    setGameData({
        ...buildGameDataPayload(),
        abilityDetailMap: {
            [ABILITY]: { name: 'Smack', hrid: ABILITY, defaultCombatTriggers: [], abilityEffects: [] },
        },
        combatMonsterDetailMap: {
            [HRID]: {
                name: 'Golem',
                combatDetails: {
                    combatLevel: 10,
                    attackLevel: 10,
                    defenseLevel: 10,
                    staminaLevel: 10,
                    intelligenceLevel: 10,
                    magicLevel: 10,
                    rangedLevel: 10,
                    meleeLevel: 10,
                    combatStats: {},
                },
                abilities: [{ abilityHrid: ABILITY, level: 1, minDifficultyTier: 0 }],
            },
        },
    });
    vi.spyOn(Math, 'random').mockReturnValue(draw);
    const monster = make();
    const ability = monster.abilities.find((a) => a);
    ability.cooldownDuration = COOLDOWN;
    monster.resetCooldowns(0);
    return (COOLDOWN + ability.lastUsed) / COOLDOWN;
}

describe.each([
    ['labyrinth', () => new Monster(HRID, 0, 150)],
    ['guild trial', () => new GuildTrialMonster(HRID, 5, 3)],
])('%s monster', (_name, make) => {
    test('old data: exactly 50%, whatever the draw', () => {
        for (const draw of [0, 0.5, 0.99]) {
            expect(opensAt(make, false, draw)).toBeCloseTo(0.5, 2);
        }
    });
    test('patched data: 30-70% by the draw', () => {
        expect(opensAt(make, true, 0)).toBeCloseTo(0.3, 2);
        expect(opensAt(make, true, 0.99)).toBeCloseTo(0.696, 2);
    });
});

describe('zone monster', () => {
    const make = () => new Monster(HRID, 0, 0);
    test('old data: 50-100% (unchanged)', () => {
        expect(opensAt(make, false, 0)).toBeCloseTo(0.5, 2);
        expect(opensAt(make, false, 0.99)).toBeCloseTo(0.995, 2);
    });
    test('patched data: 30-70%', () => {
        expect(opensAt(make, true, 0)).toBeCloseTo(0.3, 2);
        expect(opensAt(make, true, 0.99)).toBeCloseTo(0.696, 2);
    });
});
