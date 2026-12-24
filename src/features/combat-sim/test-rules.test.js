/**
 * "Simulate with test-server rules": when the Combat Sim sees the overlay, what it is, and what the engine is told.
 * Worst failure: anything outside the sim seeing patched data, or a patch applied to live data it was not built
 * against. The live data object is checked untouched after every overlay.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ clientData: null, testServer: false, setting: false }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => mocks.clientData },
}));
vi.mock('../../core/storage.js', () => ({ default: { getJSON: async () => [] } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'combatSim_testServerRules' ? mocks.setting : null),
        getSettingValue: (_key, fallback) => fallback,
    },
}));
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
vi.mock('../../utils/server-gate.js', () => ({ isTestServer: () => mocks.testServer }));

const rules = await import('./test-rules.js');
const { buildTestRulesPatch } = await import('./test-rules-patch.js');
const { buildGameDataPayload, getCombatZones } = await import('./combat-sim-adapter.js');
const { setGameData } = await import('./engine/game-data.js');
const { dragonPlanetRules } = await import('./engine/patch-rules.js');
const { TEST_RULES_PATCH_JSON, TEST_RULES_ONLY_HRIDS } = await import('./test-rules-patch.data.js');
const { settingsGroups } = await import('../../core/settings-schema.js');

const settingsRow = () =>
    Object.values(settingsGroups)
        .map((group) => group.settings.combatSim_testServerRules)
        .find(Boolean);

const TEMPLE = '/actions/combat/constellation_temple';

function liveData() {
    return {
        versionTimestamp: '2026-11-28T19:47:26Z',
        gameVersion: 'v1',
        itemDetailMap: { '/items/sword': { hrid: '/items/sword', name: 'Sword' } },
        abilityDetailMap: { '/abilities/poke': { hrid: '/abilities/poke', cooldown: 10 } },
        actionDetailMap: { '/actions/combat/fly': { type: '/action_types/combat', name: 'Fly', sortIndex: 1 } },
    };
}
function testData() {
    const data = liveData();
    data.versionTimestamp = '2026-12-13T08:29:09Z';
    data.itemDetailMap['/items/talisman_belt'] = { hrid: '/items/talisman_belt', name: 'Talisman Belt' };
    data.abilityDetailMap['/abilities/poke'] = { hrid: '/abilities/poke', cooldown: 8 };
    data.abilityDetailMap['/abilities/dragonbreath'] = { hrid: '/abilities/dragonbreath', cooldown: 20 };
    data.actionDetailMap[TEMPLE] = { type: '/action_types/combat', name: 'Constellation Temple', sortIndex: 2 };
    data.talismanModifierDetailMap = { '/talisman_modifiers/armor': { hrid: '/talisman_modifiers/armor' } };
    return data;
}
const MAPS = ['itemDetailMap', 'abilityDetailMap', 'actionDetailMap', 'talismanModifierDetailMap'];

function publish(patch) {
    window.Toolasha = { Testrules: { patchJson: JSON.stringify(patch) } };
}

beforeEach(() => {
    // The libraries publish on the page's window; node has none
    vi.stubGlobal('window', globalThis);
    mocks.testServer = false;
    mocks.setting = false;
    mocks.clientData = liveData();
    publish(buildTestRulesPatch(liveData(), testData(), MAPS));
});

afterEach(() => {
    rules.setTestRulesDebugBase(null);
    delete window.Toolasha;
    vi.unstubAllGlobals();
});

describe('when the Combat Sim sees test-server rules', () => {
    test('setting off: live rules, the live object itself', () => {
        expect(rules.testRulesState()).toEqual({ on: false });
        expect(rules.simClientData()).toBe(mocks.clientData);
    });

    test('setting on over the data it was built from: the overlay, and the live object untouched', () => {
        mocks.setting = true;
        const before = structuredClone(mocks.clientData);
        const state = rules.testRulesState();
        expect(state.on && state.ok).toBe(true);
        expect(state.clientData).not.toBe(mocks.clientData);
        expect(state.clientData.actionDetailMap[TEMPLE]).toBeDefined();
        expect(state.clientData.abilityDetailMap['/abilities/poke'].cooldown).toBe(8);
        expect(rules.isTestRulesData(state.clientData)).toBe(true);
        expect(rules.testRulesStamp(state.clientData)).toBe('test-rules:2026-12-13T08:29:09Z@2026-11-28T19:47:26Z');
        expect(mocks.clientData).toEqual(before);
        expect(rules.isTestRulesData(mocks.clientData)).toBe(false);
        expect(rules.testRulesStamp(mocks.clientData)).toBeNull();
        // One overlay per base: the worker pool keys on map identity
        expect(rules.testRulesState().clientData).toBe(state.clientData);
    });

    test('the library did not load: not offered; asking for it outright says why', () => {
        mocks.setting = true;
        delete window.Toolasha;
        expect(rules.testRulesState()).toEqual({ on: false });
        const state = rules.testRulesState({ requested: true });
        expect(state).toMatchObject({ on: true, ok: false, code: 'no-patch' });
        expect(state.message).toContain('did not load');
        expect(rules.simClientData(state)).toBeNull();
    });

    test.each([
        ['the shipped module', () => ({ patchJson: TEST_RULES_PATCH_JSON, onlyHrids: TEST_RULES_ONLY_HRIDS })],
        ['a patch with no changes', () => ({ patchJson: JSON.stringify(buildTestRulesPatch(liveData(), liveData())) })],
    ])('%s: nothing offered, and a stored "on" does nothing', (_name, library) => {
        mocks.setting = true;
        window.Toolasha = { Testrules: library() };
        expect(rules.testRulesOffered()).toBe(false);
        expect(rules.testRulesState()).toEqual({ on: false });
        expect(rules.simClientData()).toBe(mocks.clientData);
        rules.setTestRulesDebugBase(liveData());
        expect(rules.testRulesOffered()).toBe(false);
    });

    test('live data that moved since the patch was built: not offered, a stored "on" is ignored', () => {
        mocks.setting = true;
        mocks.clientData = { ...liveData(), versionTimestamp: '2026-12-20T00:00:00Z' };
        expect(rules.testRulesOffered()).toBe(false);
        expect(rules.testRulesState()).toEqual({ on: false });
        expect(rules.testRulesState({ requested: true })).toMatchObject({ ok: false, code: 'base-changed' });
        const moved = liveData();
        moved.itemDetailMap['/items/sword'].name = 'Longsword';
        mocks.clientData = moved;
        expect(rules.testRulesOffered()).toBe(false);
        expect(rules.testRulesState({ requested: true })).toMatchObject({
            code: 'base-changed',
            maps: ['itemDetailMap'],
        });
        // Live as it was is offered again
        mocks.clientData = liveData();
        expect(rules.testRulesRequested()).toBe(true);
    });

    test('live data that already has talismans is patched when it is the base (the next test patch)', () => {
        const base = { ...liveData(), talismanModifierDetailMap: { '/talisman_modifiers/armor': {} } };
        publish(buildTestRulesPatch(base, testData(), MAPS));
        mocks.clientData = base;
        mocks.setting = true;
        expect(rules.testRulesState()).toMatchObject({ on: true, ok: true });
    });

    test('on the test server the setting is not offered, whatever it holds; a debug base offers it', () => {
        mocks.testServer = true;
        mocks.setting = true;
        // The test server's own data is not the base the patch was built from
        mocks.clientData = testData();
        expect(rules.testRulesOffered()).toBe(false);
        expect(rules.testRulesState()).toEqual({ on: false });
        // The debug base stands in for live data in a test-server tab
        rules.setTestRulesDebugBase(liveData());
        expect(rules.testRulesOffered()).toBe(true);
        const state = rules.testRulesState();
        expect(state.ok).toBe(true);
        expect(state.clientData.actionDetailMap[TEMPLE]).toBeDefined();
    });

    test('the settings row shows exactly when the setting is offered', () => {
        // Before the sim library has attached its answer, the row stays hidden
        expect(settingsRow().hidden).toBe(true);
        expect(rules.exposeTestRulesDebug()).toBe(true);
        expect(rules.testRulesOffered()).toBe(true);
        expect(settingsRow().hidden).toBe(false);
        mocks.clientData = testData();
        expect(rules.testRulesOffered()).toBe(false);
        expect(settingsRow().hidden).toBe(true);
    });

    test('the debug hook hangs off Toolasha.debug and sets and clears the base', () => {
        mocks.testServer = true;
        mocks.clientData = testData();
        expect(rules.exposeTestRulesDebug()).toBe(true);
        expect(window.Toolasha.debug.testRulesBase(JSON.stringify(liveData()))).toMatchObject({ ok: true });
        expect(rules.testRulesOffered()).toBe(true);
        window.Toolasha.debug.testRulesBase(null);
        expect(rules.testRulesOffered()).toBe(false);
    });

    test('a debug base change tells its listeners, until they unsubscribe', () => {
        const seen = [];
        const off = rules.onTestRulesDebugBaseChange(() => seen.push(rules.testRulesOffered()));
        mocks.testServer = true;
        mocks.clientData = testData();
        rules.setTestRulesDebugBase(liveData());
        rules.setTestRulesDebugBase(null);
        off();
        rules.setTestRulesDebugBase(liveData());
        expect(seen).toEqual([true, false]);
    });

    test('the hash read-out names the maps where the page has moved from the patch base', () => {
        expect(rules.exposeTestRulesDebug()).toBe(true);
        expect(window.Toolasha.debug.testRulesHashes()).toMatchObject({
            versionTimestamp: '2026-11-28T19:47:26Z',
            patchBase: '2026-11-28T19:47:26Z',
            moved: [],
        });
        mocks.clientData.itemDetailMap['/items/sword'].name = 'Blade';
        expect(window.Toolasha.debug.testRulesHashes().moved).toEqual(['itemDetailMap']);
    });
});

describe('what the engine is told', () => {
    test('the overlay payload carries talismans, the patch rules and its marker; the live payload none of them', () => {
        mocks.setting = true;
        const overlay = rules.testRulesState().clientData;
        const preview = buildGameDataPayload(overlay);
        expect(preview.talismansEnabled).toBe(true);
        expect(preview.dragonPlanetRules).toBe(true);
        expect(preview.testRulesPreview).toEqual(overlay.testRulesPreview);
        expect(preview.abilityDetailMap).toBe(overlay.abilityDetailMap);

        const live = buildGameDataPayload();
        expect(live.talismansEnabled).toBe(false);
        expect(live.dragonPlanetRules).toBe(false);
        expect('testRulesPreview' in live).toBe(false);
        expect(live.abilityDetailMap).toBe(mocks.clientData.abilityDetailMap);
    });

    test('a worker reads the flag it is handed, never the host: test rules on a live client, live rules with the toggle off', () => {
        mocks.setting = true;
        setGameData(buildGameDataPayload(rules.testRulesState().clientData));
        expect(dragonPlanetRules()).toBe(true);
        setGameData(buildGameDataPayload());
        expect(dragonPlanetRules()).toBe(false);
        // Even in a test-server tab, a payload built from live data says live
        mocks.testServer = false;
        setGameData({ ...buildGameDataPayload(), dragonPlanetRules: false });
        mocks.testServer = true;
        expect(dragonPlanetRules()).toBe(false);
    });

    test('every map the payload reads is one the patch covers (a map added to the payload must join the patch)', async () => {
        const { TEST_RULES_MAPS } = await import('./test-rules-patch.js');
        const read = new Set();
        const spy = new Proxy(liveData(), {
            get(target, key) {
                if (typeof key === 'string') read.add(key);
                return target[key];
            },
        });
        buildGameDataPayload(spy);
        const uncovered = [...read].filter((key) => !TEST_RULES_MAPS.includes(key) && key !== 'testRulesPreview');
        expect(uncovered).toEqual([]);
    });

    test('the zone list follows the data it is handed', () => {
        mocks.setting = true;
        expect(getCombatZones().map((zone) => zone.hrid)).toEqual(['/actions/combat/fly']);
        expect(getCombatZones(rules.testRulesState().clientData).map((zone) => zone.hrid)).toEqual([
            '/actions/combat/fly',
            TEMPLE,
        ]);
    });
});

describe('a run naming what its data lacks', () => {
    const dto = (extra = {}) => ({
        hrid: 'player1',
        equipment: { '/equipment_types/belt': { hrid: '/items/talisman_belt' } },
        abilities: [null, { hrid: '/abilities/dragonbreath' }],
        food: [null],
        drinks: [],
        ...extra,
    });

    test('test-server items, abilities and zones are named against live data, and pass against the overlay', () => {
        mocks.setting = true;
        const live = buildGameDataPayload();
        expect(rules.unknownSimHrids([dto()], live, { zones: [TEMPLE] }).sort()).toEqual([
            '/abilities/dragonbreath',
            TEMPLE,
            '/items/talisman_belt',
        ]);
        const overlay = buildGameDataPayload(rules.testRulesState().clientData);
        expect(rules.unknownSimHrids([dto()], overlay, { zones: [TEMPLE] })).toEqual([]);
    });

    test('anything the patch does not add is the live data’s own business; no patch, nothing is checked', () => {
        const live = buildGameDataPayload();
        const odd = dto({ equipment: { '/equipment_types/head': { hrid: '/items/never_heard_of' } }, abilities: [] });
        expect(rules.unknownSimHrids([odd], live)).toEqual([]);
        delete window.Toolasha;
        expect(rules.unknownSimHrids([dto()], live, { testOnly: rules.testOnlyHrids(null) })).toEqual([]);
    });
});
