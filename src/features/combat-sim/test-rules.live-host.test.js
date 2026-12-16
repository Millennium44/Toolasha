/**
 * Test-server rules as a live player meets them: dataManager, the host and the market are all live, and only the
 * sim's payload is the overlay. A test tab cannot show this (there dataManager and isTestServer() are the test
 * server's), so it is pinned here through the real drop and revenue callers: a new zone's drops are modelled at the
 * test server's tier rate, and an item live has never seen comes out unpriced and named, never a silent 0.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const { mocks, TART } = vi.hoisted(() => ({ mocks: { clientData: null }, TART: '/items/star_tart' }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.clientData,
        getItemDetails: (hrid) => mocks.clientData?.itemDetailMap?.[hrid] || null,
    },
}));
vi.mock('../../core/storage.js', () => ({ default: { getJSON: async () => [] } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'combatSim_testServerRules',
        getSettingValue: (_key, fallback) => fallback,
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: { getAllSnapshots: () => [] } }));
vi.mock('../../api/marketplace.js', () => ({ default: {} }));
// Live's container table has no test-server chest, so nothing values one
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { resolveContainerValue: () => null, calculateFirmContainerValue: () => 0 },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => null,
}));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
// The live market: it quotes the sword, and has never heard of a test-server item
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid === '/items/sword' || hrid === TART ? 100 : null),
    getItemPriceInfo: (hrid) => (hrid === '/items/sword' || hrid === TART ? { price: 100 } : null),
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
vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => false }));
vi.mock('../../utils/server-gate.js', () => ({ isTestServer: () => false }));

const rules = await import('./test-rules.js');
const { buildTestRulesPatch } = await import('./test-rules-patch.js');
const { buildGameDataPayload, buildShykaiExportPlayer, calculateExpectedDrops, calculateSimRevenue } =
    await import('./combat-sim-adapter.js');

const TEMPLE = '/actions/combat/constellation_temple';
const DRAGON = '/monsters/star_dragon';
const STAR = '/items/orions_star';
const drop = (itemHrid) => ({
    itemHrid,
    dropRate: 0.2,
    dropRatePerDifficultyTier: 0.05,
    minCount: 1,
    maxCount: 1,
    minDifficultyTier: 0,
});

function liveData() {
    return {
        versionTimestamp: '2026-11-28T19:47:26Z',
        gameVersion: 'v1',
        itemDetailMap: { '/items/sword': { hrid: '/items/sword', name: 'Sword' } },
        abilityDetailMap: {},
        actionDetailMap: { '/actions/combat/fly': { type: '/action_types/combat', name: 'Fly' } },
        combatMonsterDetailMap: {},
    };
}
function testData() {
    const data = liveData();
    data.versionTimestamp = '2026-12-13T08:29:09Z';
    data.itemDetailMap[STAR] = { hrid: STAR, name: "Orion's Star" };
    data.itemDetailMap[TART] = { hrid: TART, name: 'Star Tart' };
    data.actionDetailMap[TEMPLE] = { type: '/action_types/combat', name: 'Constellation Temple' };
    data.combatMonsterDetailMap[DRAGON] = { hrid: DRAGON, dropTable: [drop('/items/sword'), drop(STAR)] };
    data.talismanModifierDetailMap = {
        '/talisman_modifiers/armor': { hrid: '/talisman_modifiers/armor', talismanTypeHrid: '/talisman_types/combat' },
    };
    return data;
}
const MAPS = [
    'itemDetailMap',
    'abilityDetailMap',
    'actionDetailMap',
    'combatMonsterDetailMap',
    'talismanModifierDetailMap',
];

const simResult = () => ({
    deaths: { [DRAGON]: 100, player1: 0 },
    dropRateMultiplier: { player1: 1 },
    rareFindMultiplier: { player1: 1 },
    consumablesUsed: { player1: {} },
    difficultyTier: 2,
    numberOfPlayers: 1,
    isDungeon: false,
});

beforeEach(() => {
    mocks.clientData = liveData();
    vi.stubGlobal('window', {
        Toolasha: { Testrules: { patchJson: JSON.stringify(buildTestRulesPatch(liveData(), testData(), MAPS)) } },
    });
});
afterEach(() => vi.unstubAllGlobals());

describe('test-server rules on a live client', () => {
    test('the payload is the overlay, with the test-server rules flags, while the live data stays live', () => {
        const state = rules.testRulesState();
        expect(state.ok).toBe(true);
        const payload = buildGameDataPayload(state.clientData);
        expect(payload.combatMonsterDetailMap[DRAGON]).toBeDefined();
        expect(payload.dragonPlanetRules).toBe(true);
        expect(payload.talismansEnabled).toBe(true);
        const live = buildGameDataPayload();
        expect(live.combatMonsterDetailMap[DRAGON]).toBeUndefined();
        expect(live.dragonPlanetRules).toBe(false);
        expect(live.testRulesPreview).toBeUndefined();
    });

    test("a new zone's drops use the test server's tier rate, though the host is live", () => {
        const payload = buildGameDataPayload(rules.testRulesState().clientData);
        const drops = calculateExpectedDrops(simResult(), payload);
        // Tier 2 under the Dragon Planet rule: (1 + 0.2 x 2) x (0.2 + 0.05 x 2)
        expect(drops.get('/items/sword')).toBeCloseTo(100 * 1.4 * 0.3, 9);
        expect(drops.get(STAR)).toBeCloseTo(100 * 1.4 * 0.3, 9);
    });

    test('a drop live has never seen is unpriced and named, not counted as a silent 0', () => {
        const payload = buildGameDataPayload(rules.testRulesState().clientData);
        let revenue;
        expect(() => {
            revenue = calculateSimRevenue(simResult(), payload, 'player1', 1);
        }).not.toThrow();
        expect(revenue.unpricedDrops).toEqual([STAR]);
        expect(revenue.dropEntries.map((e) => e.itemHrid)).toEqual(['/items/sword']);
        expect(revenue.revenuePerHour).toBeGreaterThan(0);
    });

    test('Export keeps a preview talisman when handed the overlay; the page alone (live) has no lines to read', () => {
        const overlay = rules.testRulesState().clientData;
        const dto = {
            hrid: 'player1',
            equipment: {},
            talismans: [{ slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/armor', grade: 3 }] }],
        };
        expect(buildShykaiExportPlayer(dto, 'Me', overlay).player.slottedTalismans).toEqual([
            {
                talismanTypeHrid: '/talisman_types/combat',
                slotIndex: 1,
                modifiers: [{ hrid: '/talisman_modifiers/armor', grade: 3 }],
            },
        ]);
        expect(buildShykaiExportPlayer(dto, 'Me').player.slottedTalismans).toBeUndefined();
    });

    test('an item only the overlay has is named from it, not from its hrid', () => {
        const payload = buildGameDataPayload(rules.testRulesState().clientData);
        const result = { ...simResult(), consumablesUsed: { player1: { [TART]: 5 } } };
        const revenue = calculateSimRevenue(result, payload, 'player1', 1);
        expect(revenue.consumableEntries.map((e) => e.name)).toEqual(['Star Tart']);
        // And the sim's name lookup reads the overlay, then the page, then the patch's added entries
        expect(rules.simName(TART, payload)).toBe('Star Tart');
        expect(rules.simName('/items/sword')).toBe('Sword');
        expect(rules.simName(TART)).toBe('Star Tart');
        expect(rules.simName(DRAGON, payload)).toBeNull();
        expect(rules.simName('/nothing/x')).toBeNull();
    });
});
