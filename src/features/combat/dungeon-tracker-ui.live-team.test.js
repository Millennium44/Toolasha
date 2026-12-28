/**
 * @vitest-environment happy-dom
 *
 * The team filter against the real tracker: a page opened during a dungeon
 * action has no key counts for run after run, only each battle's roster.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const DUNGEON = '/actions/combat/constellation_temple';
const world = vi.hoisted(() => ({ saved: {}, uiRecords: new Map() }));

vi.mock('./dungeon-tracker-chat-annotations.js', () => ({
    default: { annotateAllMessages: vi.fn(), refreshRunCounts: async () => {} },
}));
const stubModule = vi.hoisted(() => () => ({
    default: class {
        render = vi.fn(async () => {});
        dispose = vi.fn();
    },
}));
vi.mock('./dungeon-tracker-ui-chart.js', stubModule);
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        tryGetMany: async (keys) => new Map(keys.map((key) => [key, { found: false, value: null }])),
        updateMany: async () => ({ values: {}, written: [] }),
        get: async (_, __, fallback) => fallback,
        getMany: async () => new Map(),
        getJSON: async (_, __, fallback) => fallback,
        set: async () => true,
        setJSON: async () => true,
        delete: async () => true,
    },
}));
vi.mock('./dungeon-roi-board-ui.js', stubModule);
vi.mock('../../utils/character-key.js', async (importOriginal) => ({
    ...(await importOriginal()),
    readScopedChecked: async (base) => ({ ok: true, value: structuredClone(world.uiRecords.get(base) ?? null) }),
    writeScoped: async (base, value) => {
        world.uiRecords.set(base, structuredClone(value));
        return true;
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: vi.fn(async () => {}),
    clearSize: vi.fn(async () => {}),
    savedSize: vi.fn(async () => null),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { character: { name: 'Marketcow' } },
        getCurrentActions: () => [{ id: 1, actionHrid: DUNGEON, difficultyTier: 2, ordinal: 0, isDone: false }],
        getCurrentCharacterId: () => '603281',
        getCurrentCharacterName: () => 'Marketcow',
        getActionDetails: () => undefined,
        on: vi.fn(),
        off: vi.fn(),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'dungeonTrackerUI',
        getSettingValue: (_, fallback) => fallback,
        onSettingChange: vi.fn(() => () => {}),
    },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: vi.fn(),
    unregisterFloatingPanel: vi.fn(),
    bringPanelToFront: vi.fn(),
    PANEL_Z_CAP: 100,
}));
vi.mock('../../utils/command-registry.js', () => ({ registerCommand: vi.fn(), unregisterCommand: vi.fn() }));

const tracker = (await import('./dungeon-tracker.js')).default;
const storage = (await import('./dungeon-tracker-storage.js')).default;
const ui = (await import('./dungeon-tracker-ui.js')).default;

const TEAM = 'Alice,Marketcow';
const players = TEAM.split(',').map((name) => ({ character: { name } }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const select = (name) => ui.container.querySelector(`#mwi-dt-filter-${name}`);
const shown = () => ['dungeon', 'tier', 'team'].map((name) => select(name).value);

async function battle(battleId, wave) {
    await tracker.onNewBattle({ battleId, wave, players });
    await settle();
}

function partyMessage(m, systemMetadata) {
    tracker.onChatMessage({
        message: {
            chan: '/chat_channel_types/party',
            isSystemMessage: true,
            m: `systemChatMessage.${m}`,
            t: new Date().toISOString(),
            systemMetadata: JSON.stringify(systemMetadata),
        },
    });
}

describe('a page opened during a dungeon action', () => {
    beforeEach(async () => {
        vi.spyOn(tracker, 'isDungeonAction').mockImplementation((hrid) => hrid === DUNGEON);
        vi.spyOn(tracker, 'saveInProgressRun').mockResolvedValue(true);
        vi.spyOn(tracker, 'clearInProgressRun').mockResolvedValue(true);
        vi.spyOn(tracker, 'restoreInProgressRun').mockResolvedValue(false);
        vi.spyOn(storage, 'getDungeonInfo').mockReturnValue({ name: 'Constellation Temple', maxWaves: 50 });
        vi.spyOn(storage, 'getAllRunsOrNull').mockResolvedValue([
            {
                dungeonName: 'Pirate Cove',
                tier: 2,
                teamKey: 'Marketcow,Old',
                duration: 600_000,
                timestamp: '2026-10-01T10:00:00.000Z',
                recordedBy: '603281',
            },
        ]);
        // Already following this dungeon and tier, with an earlier party
        world.uiRecords.set('dungeonTracker_uiState', {
            filterDungeon: 'Constellation Temple',
            filterTier: '2',
            filterTeam: 'Marketcow,Old',
            isDungeonFilterManual: false,
            isTierFilterManual: false,
            isTeamFilterManual: false,
            scopedRun: { dungeon: 'Constellation Temple', tier: '2', team: 'Marketcow,Old' },
        });
        await ui.initialize();

        await battle(1, 44);
    });

    afterEach(async () => {
        ui.cleanup();
        await tracker.resetTracking();
        vi.restoreAllMocks();
    });

    test('scopes to the roster at once, before any key counts', () => {
        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
    });

    test('keeps a hand pick from run 2 when the key counts name the same party', async () => {
        let battleId = 1;
        for (const run of [2, 3]) {
            tracker.currentRun.wavesCompleted = 50;
            await battle(++battleId, 1);
            await battle(battleId, 2);
            if (run !== 2) continue;
            select('dungeon').value = 'Pirate Cove';
            select('dungeon').dispatchEvent(new Event('change'));
            await settle();
        }
        expect(shown()).toEqual(['Pirate Cove', '2', 'all']);

        // The next queued action: its Battle started and Key counts name the same party
        partyMessage('partyBattleStarted', { actionHrid: DUNGEON });
        tracker.currentRun.wavesCompleted = 50;
        await battle(++battleId, 1);
        await battle(battleId, 2);
        partyMessage('partyKeyCount', { keyCountString: '[Alice - 5] [Marketcow - 6] ' });
        await settle();

        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 5, Marketcow: 6 });
        expect(shown()).toEqual(['Pirate Cove', '2', 'all']);
    });
});
