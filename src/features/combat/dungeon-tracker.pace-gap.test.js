/** @vitest-environment happy-dom
 *
 * The pace chip after waves whose completion never arrived (a reload or a dropped connection mid-run): the real
 * tracker times the run and the real panel method draws the chip.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ ws: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        tryGetMany: async (keys) => new Map(keys.map((key) => [key, { found: false, value: null }])),
        updateMany: async () => ({ values: {}, written: [] }),
        update: async () => ({ written: true }),
        getMany: async () => new Map(),
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        setJSON: async () => true,
        getJSON: async (_key, _store, fallback = null) => fallback,
        delete: async () => true,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => (game.ws[event] = handler),
        off: (event) => delete game.ws[event],
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [
            { id: 7, ordinal: 1, actionHrid: '/actions/combat/chimerical_den', difficultyTier: 1, isDone: false },
        ],
        getActionDetails: () => ({
            name: 'Chimerical Den',
            combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 50 } },
        }),
        getCurrentCharacterId: () => 'me',
        getCurrentCharacterName: () => 'Alice',
        getInitClientData: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'dungeonPace',
        getSettingValue: (_key, fallback) => fallback,
        getKnownCharacters: async () => [],
        onSettingChange: () => () => {},
    },
}));
vi.mock('./dungeon-run-attempt-setting.js', () => ({ recordingAttempts: () => false }));

const { default: tracker } = await import('./dungeon-tracker.js');
const { default: panel } = await import('./dungeon-tracker-ui.js');

const DEN = '/actions/combat/chimerical_den';
const WAVE_MS = 10_000;

/** A stored run of 50 even waves, with or without its per-wave times */
const storedRun = (withWaves) => ({
    timestamp: '2026-08-01T10:00:00.000Z',
    dungeonName: 'Chimerical Den',
    tier: 1,
    teamKey: 'Alice,Bob',
    duration: 50 * WAVE_MS,
    ...(withWaves ? { waveTimes: Array(50).fill(WAVE_MS), avgWaveTime: WAVE_MS } : {}),
});

/** Run waves 1 to 3, miss 4 and 5, then complete 6, every wave at exactly the stored speed */
async function runWithAGap() {
    const players = [{ character: { name: 'Alice' } }, { character: { name: 'Bob' } }];
    await tracker.onNewBattle({ wave: 1, battleId: 1, players });
    for (const wave of [1, 2, 3, 6]) {
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z') + wave * WAVE_MS);
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave, isDone: false } });
    }
    return tracker.getCurrentRun();
}

function chipFor(run, stored) {
    panel.container = document.createElement('div');
    panel.container.innerHTML = '<span id="mwi-dt-pace"></span>';
    panel.updatePaceChip(run, stored, {}, { id: 'me', name: 'Alice' });
    return panel.container.querySelector('#mwi-dt-pace').textContent;
}

describe('the pace chip after missed wave completions', () => {
    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-08-04T10:00:00.000Z'));
        await tracker.cleanup();
        tracker.pendingDungeonInfo = { dungeonHrid: DEN, tier: 1 };
    });
    afterEach(async () => {
        await tracker.cleanup();
        panel.container = null;
        vi.useRealTimers();
    });

    test('compares the split at the wave reached, not at the number of times held', async () => {
        const run = await runWithAGap();
        expect(run.waveTimes).toHaveLength(4);
        expect(run.wavesCompleted).toBe(6);
        expect(chipFor(run, [storedRun(true)])).toBe('pace even with your avg');
    });

    test('the wave-average fallback divides by the waves cleared', async () => {
        const run = await runWithAGap();
        expect(chipFor(run, [storedRun(false)])).toBe('pace even with your avg');
    });

    test('a stored run with missed completions averages over all its waves', async () => {
        const run = await runWithAGap();
        // Banked after a reload ran 26 waves into one entry: 25 times that still sum to the run
        const gappy = {
            ...storedRun(false),
            waveTimes: [26 * WAVE_MS, ...Array(24).fill(WAVE_MS)],
            avgWaveTime: 2 * WAVE_MS,
        };
        expect(chipFor(run, [gappy])).toBe('pace even with your avg');
    });
});
