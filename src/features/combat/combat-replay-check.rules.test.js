/**
 * @vitest-environment happy-dom
 *
 * Sim Accuracy and the game rules fights were recorded under: what is from other rules is left out of the figures,
 * said, shown on its own, and never deleted.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ clientData: null }));
const store = vi.hoisted(() => new Map());

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (store.has(key) ? store.get(key) : fallback),
        tryGet: async (key) =>
            store.has(key) && store.get(key) != null
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            store.set(key, value);
            return true;
        },
        delete: async (key) => store.delete(key),
        getAllKeys: async () => [...store.keys()],
        isQuotaExceeded: () => false,
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.clientData,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => ({}),
    buildPlayerDTO: () => ({ hrid: 'player1', attackLevel: 90 }),
    getCommunityBuffs: () => ({}),
    getCurrentCombatZone: () => ({ zoneHrid: '/actions/combat/fly', difficultyTier: 0 }),
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    runSimulation: async () => ({
        simulatedTime: 3600e9,
        encounters: 100,
        deaths: {},
        totalDamageDealt: { player1: 360_000 },
        attacks: { player1: { '/monsters/fly': { autoAttack: { 100: 100, miss: 10 } } } },
        experienceGained: {},
    }),
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    clampGeometry: (geometry) => geometry,
    allGeometry: async () => ({}),
    saveGeometry: async () => {},
    clearGeometry: async () => {},
    clearPosition: async () => {},
    restoreGeometry: async () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    markPanelInteracted: () => {},
}));

import replayCheck, {
    replayCheckPanel,
    OBSERVATION_VERSION,
    observationRules,
    historyRules,
} from './combat-replay-check.js';
import { labyrinthRulesNow, zoneRulesStamp } from './labyrinth-rules.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import recording from '../../utils/__fixtures__/combat-run.json';

const ZONE = '/actions/combat/fly';
const HISTORY_KEY = 'combatReplayCheck_history_char1';
const OBSERVATIONS_KEY = 'combatReplayCheck_observations_char1';
const PATCHED = '/actions/combat/constellation_temple';

/** Game data with one zone, a build's weapon and food, and whatever a test changes */
function clientData({
    hp = 100,
    xp = 40,
    stab = 0.05,
    restore = 50,
    built = '2026-11-28T00:00:00Z',
    patched = false,
} = {}) {
    return {
        gameVersion: 'v1',
        versionTimestamp: built,
        actionDetailMap: {
            [ZONE]: {
                buffs: null,
                combatZoneInfo: {
                    isDungeon: false,
                    fightInfo: { randomSpawnInfo: { spawns: [{ combatMonsterHrid: '/monsters/fly', rate: 1 }] } },
                },
            },
            ...(patched ? { [PATCHED]: {} } : {}),
        },
        combatMonsterDetailMap: {
            '/monsters/fly': { experience: xp, combatDetails: { maxHitpoints: hp }, abilities: [] },
        },
        abilityDetailMap: {},
        itemDetailMap: {
            '/items/sword': { equipmentDetail: { combatStats: { stabAccuracy: stab } } },
            '/items/donut': { consumableDetail: { hitpointRestore: restore } },
            '/items/unworn': { equipmentDetail: { combatStats: { stabAccuracy: stab * 9 } } },
        },
    };
}

const LOADOUT = {
    levels: { attackLevel: 90 },
    equipment: { '/equipment_types/main_hand': { hrid: '/items/sword', enhancementLevel: 5 } },
    food: [{ hrid: '/items/donut', triggers: [] }],
};

const stamp = (data = clientData()) => zoneRulesStamp(labyrinthRulesNow(data), { zoneHrid: ZONE, loadout: LOADOUT });

function observation({ recordingId, fights = 6, damageDealt = 1000, rules, at = Date.now() - 60_000 } = {}) {
    return {
        attributionVersion: OBSERVATION_VERSION,
        recordedAt: at,
        recordingId,
        segment: 0,
        zoneHrid: ZONE,
        difficultyTier: 0,
        partySize: 1,
        playerIndex: '0',
        loadout: LOADOUT,
        fights: Array.from({ length: fights }, () => ({
            seconds: 10,
            damageDealt,
            damageTaken: 10,
            hits: 4,
            misses: 1,
            deaths: 0,
            kills: 1,
            monsters: ['Fly'],
        })),
        ...(rules ? { rules } : {}),
    };
}

const row = (at, extra = {}) => ({
    at,
    zoneHrid: ZONE,
    difficultyTier: 0,
    fights: 30,
    deviationPct: -3,
    marginPct: 2,
    verdict: 'beyond-noise',
    ...extra,
});

const text = () => replayCheckPanel.panel?.textContent ?? '';
const press = (label) =>
    [...replayCheckPanel.panel.querySelectorAll('button')].find((button) => button.textContent === label).click();

beforeEach(() => {
    store.clear();
    replayCheckPanel.hide({ remember: false });
    replayCheck.disable();
    replayCheck.loaded = true;
    game.clientData = clientData();
});

describe('the figures', () => {
    test('leave out unmarked fights and fights from other rules, and keep every one of them', () => {
        const older = observation({ recordingId: 'a', damageDealt: 9000, rules: stamp() });
        const unmarked = observation({ recordingId: 'b', damageDealt: 9000 });
        game.clientData = clientData({ patched: true, built: '2026-12-24T03:00:00Z' });
        const current = observation({ recordingId: 'c', rules: stamp(game.clientData), at: Date.now() });
        replayCheck.observations = [older, unmarked, current];

        expect(replayCheck.observed().damageDealt).toBe(6000);
        expect(replayCheck.byRules().counts).toMatchObject({ older: 6, unmarked: 6 });
        expect(replayCheck.observations).toHaveLength(3);
    });

    test('a rebuild of the data that changes nothing the fights drew on keeps them', () => {
        const rules = stamp();
        game.clientData = clientData({ built: '2026-12-01T00:00:00Z' });
        game.clientData.itemDetailMap['/items/unworn'].equipmentDetail = {};

        expect(observationRules(observation({ rules }), labyrinthRulesNow(game.clientData))).toBe('current');
    });

    test.each([
        ['a monster of the zone', { hp: 200 }],
        ['the experience a monster of the zone pays', { xp: 80 }],
        ['an item of the build', { stab: 0.5 }],
        ['food of the build', { restore: 80 }],
    ])('a change to %s leaves them out', (_name, change) => {
        const rules = stamp();
        const now = labyrinthRulesNow(clientData({ ...change, built: '2026-12-01T00:00:00Z' }));

        expect(observationRules(observation({ rules }), now)).toBe('earlierVersion');
        const check = row(Date.now(), { rules, loadout: LOADOUT });
        expect(historyRules(check, now)).toBe('earlierVersion');
    });

    test('the test server’s patch time applies to fights marked there', () => {
        const rules = { ...stamp(), server: 'test' };
        const now = labyrinthRulesNow(clientData(), { hostname: 'test.milkywayidle.com' });
        const at = Date.parse('2026-12-23T12:00:00Z');

        expect(observationRules(observation({ rules, at }), now)).toBe('unknown');
    });

    test('a recording is marked when it is derived, and keeps that mark when derived again after a change', () => {
        const first = observation({ recordingId: 'a', fights: 3, rules: stamp() });
        replayCheck.observations = [first];
        game.clientData = clientData({ hp: 200, built: '2026-12-01T00:00:00Z' });
        replayCheck.remember(observation({ recordingId: 'a', fights: 6, rules: stamp(game.clientData) }));

        expect(replayCheck.observations[0].rules).toEqual(first.rules);
    });
});

describe('through the real derivation', () => {
    const file = () => ({ ...recording, combatZone: { zoneHrid: ZONE, difficultyTier: 0 }, loadout: LOADOUT });

    test('an ingested recording is marked and counted, and left out once the patch is in', async () => {
        await replayCheck.ingest(file());

        const [kept] = store.get(OBSERVATIONS_KEY).entries;
        expect(kept.rules?.room).toBeTruthy();
        expect(kept.rules.build).toBeTruthy();
        const fought = replayCheck.observed().fights;

        game.clientData = clientData({ patched: true, built: '2026-12-24T03:00:00Z' });

        expect(replayCheck.observed()).toBe(null);
        expect(replayCheck.byRules().counts.older).toBe(fought);
        expect(replayCheck.observations).toHaveLength(1);
    });

    test('a checkpoint recovered later keeps the mark it was written with', async () => {
        await replayCheck.checkpoint(file());
        const written = store.get('combatReplayCheck_recordingCheckpoint_char1').rules;
        expect(written?.room).toBeTruthy();
        game.clientData = clientData({ hp: 200, built: '2026-12-01T00:00:00Z' });
        vi.spyOn(console, 'log').mockImplementation(() => {});

        await replayCheck.recover();

        expect(replayCheck.observations[0].rules).toEqual(written);
        expect(replayCheck.byRules().counts.earlierVersion).toBeGreaterThan(0);
        vi.restoreAllMocks();
    });
});

describe('sync', () => {
    test('a marked copy is not replaced by an unmarked one of the same segment, either way round', () => {
        const { merge } = mergeForKey('settings', OBSERVATIONS_KEY);
        const marked = observation({ recordingId: 'a', rules: stamp() });
        const bare = observation({ recordingId: 'a', at: marked.recordedAt });
        const list = (entry) => ({ clearedAt: 0, entries: [entry] });

        expect(merge(list(marked), list(bare)).entries[0].rules).toEqual(marked.rules);
        expect(merge(list(bare), list(marked)).entries[0].rules).toEqual(marked.rules);
    });

    test('a history row keeps its mark through the merge', () => {
        const { merge } = mergeForKey('settings', HISTORY_KEY);
        const at = Date.now();
        const merged = merge(
            { clearedAt: 0, entries: [row(at, { rules: stamp(), loadout: LOADOUT })] },
            { clearedAt: 0, entries: [row(at - 1000)] }
        );

        expect(merged.entries.map((entry) => entry.rules?.era)).toEqual([undefined, 'before']);
    });
});

describe('the check and the panel', () => {
    test('a check is remembered with the mark and the build it simulated', async () => {
        replayCheck.observations = [observation({ recordingId: 'a', rules: stamp() })];

        await replayCheck.check();

        expect(replayCheck.history[0].rules).toEqual(stamp());
        expect(replayCheck.history[0].loadout).toEqual(LOADOUT);
        expect(historyRules(replayCheck.history[0], labyrinthRulesNow(game.clientData))).toBe('current');
    });

    test('with only left-out fights it says so, and shows them on request', async () => {
        replayCheck.observations = [observation({ recordingId: 'a' })];
        replayCheck.history = [row(Date.now() - 1000)];

        expect(await replayCheck.check()).toBe(null);
        expect(replayCheck.error).toContain('6 fights from before the marking of game rules not counted');

        replayCheckPanel.show({ remember: false });
        expect(text()).toContain('Nothing recorded under the current game rules.');
        expect(text()).toContain('1 past check from before the marking of game rules not counted.');
        expect(text()).not.toContain('Recordings not counted');

        press('Show those fights');
        press('Show those checks');
        expect(text()).toContain('Recordings not counted');
        expect(text()).toContain('Past checks not counted');
        expect(text()).toContain('before the marking');
        press('Hide those fights');
        press('Hide those checks');
    });

    test('left-out past checks are not in the table of current ones', () => {
        const at = Date.now();
        replayCheck.observations = [observation({ recordingId: 'a', rules: stamp() })];
        replayCheck.history = [
            row(at - 2000, { deviationPct: -44 }),
            row(at - 1000, { rules: stamp(), loadout: LOADOUT }),
        ];
        replayCheckPanel.show({ remember: false });

        expect(text()).toContain('Past checks');
        expect(text()).not.toContain('-44.0%');
    });

    test('a tab with out-of-date data counts nothing and says to reload', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-12-24T12:00:00Z'));
        const location = window.location.href;
        window.happyDOM.setURL('https://www.milkywayidle.com/game');
        try {
            replayCheck.observations = [observation({ recordingId: 'a', rules: stamp() })];
            replayCheckPanel.show({ remember: false });

            expect(text()).toContain('reload it');
            expect(replayCheck.observations).toHaveLength(1);
        } finally {
            window.happyDOM.setURL(location);
            vi.useRealTimers();
        }
    });
});
