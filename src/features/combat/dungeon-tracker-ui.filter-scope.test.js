/**
 * @vitest-environment happy-dom
 *
 * The Dungeon, Tier and Team filters following the run in progress: they switch
 * when the dungeon, tier or team changes, and a hand pick holds until then.
 *
 * Drives the real panel, state, run list, dropdown listeners and store; only the
 * tracker, chart, ROI board and the storage underneath are stubs.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    currentRun: null,
    pending: null,
    characterId: '603281',
    saved: {},
    uiRecords: new Map(),
    settings: { dungeonTrackerUI: true, dungeonTrackerAverageWindow: 0 },
}));

vi.mock('./dungeon-tracker.js', () => ({
    default: {
        getCurrentRun: () => world.currentRun,
        getPendingDungeon: () => world.pending,
        onUpdate: vi.fn(),
        offUpdate: vi.fn(),
    },
}));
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
vi.mock('./dungeon-roi-board-ui.js', stubModule);
vi.mock('../../utils/character-key.js', async (importOriginal) => ({
    ...(await importOriginal()),
    readScopedChecked: async (base) => ({
        ok: true,
        value: structuredClone(world.uiRecords.get(`${base}_${world.characterId}`) ?? null),
    }),
    writeScoped: async (base, value) => {
        world.uiRecords.set(`${base}_${world.characterId}`, structuredClone(value));
        return true;
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: vi.fn(async () => {}),
    clearSize: vi.fn(async () => {}),
    savedSize: vi.fn(async () => null),
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key, storeName) => {
            const raw = world.saved[storeName]?.[key];
            return raw == null ? { found: false, value: null } : { found: true, value: structuredClone(raw) };
        },
        tryGetMany: async (keys, storeName) =>
            new Map(
                keys.map((key) => {
                    const raw = world.saved[storeName]?.[key];
                    return [
                        key,
                        raw == null ? { found: false, value: null } : { found: true, value: structuredClone(raw) },
                    ];
                })
            ),
        updateMany: async (storeName, keys, mutate) => {
            const stored = structuredClone(world.saved[storeName] || {});
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, stored[key]])));
            world.saved[storeName] = { ...stored, ...structuredClone(entries) };
            return { values: world.saved[storeName], written: Object.keys(entries || {}) };
        },
        getJSON: async (key, storeName, defaultValue) => world.saved[storeName]?.[key] ?? defaultValue,
        setJSON: async () => true,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { character: { name: 'Marketcow' } },
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterName: () => 'Marketcow',
        getActionDetails: () => undefined,
        on: vi.fn(),
        off: vi.fn(),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        getSettingValue: (key, fallback) => world.settings[key] ?? fallback,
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

const { default: dungeonTrackerStorage, RUNS_STORE, RUNS_KEY } = await import('./dungeon-tracker-storage.js');
const state = (await import('./dungeon-tracker-ui-state.js')).default;
const ui = (await import('./dungeon-tracker-ui.js')).default;

const OLD_TEAM = 'Mafia,MillenniumTest,MonsterFCHD';
const TEAM = 'MillenniumTest,RING,stone1992,xixihaha12138,zcf1';
const SWAPPED = 'MillenniumTest,RING,stone1992,xixihaha12138,zed';
const RECORD = 'dungeonTracker_uiState_603281';

/** A record as the build before this one wrote it, with picks from another day */
const staleRecord = () => ({
    filterDungeon: 'Pirate Cove',
    filterTier: '2',
    filterTeam: OLD_TEAM,
    isDungeonFilterManual: true,
    isTierFilterManual: true,
    filterCharacter: 'mine',
});

function storedRun(overrides = {}) {
    return {
        dungeonName: 'Pirate Cove',
        tier: 2,
        teamKey: OLD_TEAM,
        team: (overrides.teamKey ?? OLD_TEAM).split(','),
        duration: 600_000,
        timestamp: '2026-10-01T10:00:00.000Z',
        recordedBy: '603281',
        ...overrides,
    };
}

function liveRun(overrides = {}) {
    return {
        dungeonName: 'Constellation Temple',
        tier: 2,
        teamKey: TEAM,
        keyCountsMap: {},
        currentWave: 1,
        maxWaves: 50,
        totalElapsed: 1000,
        ...overrides,
    };
}

const find = (selector) => ui.container.querySelector(selector);
const select = (name) => find(`#mwi-dt-filter-${name}`);
const shown = () => ['dungeon', 'tier', 'team'].map((name) => select(name).value);
const runList = () => find('#mwi-dt-run-list').textContent;
const chip = () => find('#mwi-dt-filter-indicator').style.display;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function tick(overrides) {
    world.currentRun = liveRun(overrides);
    world.pending = null;
    await ui.update(world.currentRun);
}

async function pick(name, value) {
    const element = select(name);
    expect([...element.options].map((option) => option.value)).toContain(value);
    element.value = value;
    element.dispatchEvent(new Event('change'));
    await settle();
}

async function openPanel() {
    if (ui.updateInterval) clearInterval(ui.updateInterval);
    document.body.innerHTML = '';
    ui.isInitialized = false;
    ui.container = null;
    await ui.initialize();
}

async function start(record) {
    world.uiRecords.clear();
    if (record) world.uiRecords.set(RECORD, record);
    await openPanel();
}

beforeEach(async () => {
    world.currentRun = null;
    world.pending = null;
    world.characterId = '603281';
    world.saved[RUNS_STORE] = {
        [RUNS_KEY]: [
            storedRun(),
            storedRun({ dungeonName: 'Constellation Temple', teamKey: OLD_TEAM, timestamp: '2026-10-02T10:00:00Z' }),
        ],
    };
    dungeonTrackerStorage._resetCache();
    await start();
});

describe('a run unlike the one last followed', () => {
    test('releases stale picks saved by an older build', async () => {
        await start(staleRecord());
        await tick();

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
        expect(runList()).toContain('No finished runs with this team yet');
        expect(chip()).toBe('none');
        expect(world.uiRecords.get(RECORD)).toMatchObject({
            filterTeam: TEAM,
            isTeamFilterManual: false,
            scopedRun: { dungeon: 'Constellation Temple', tier: '2', team: TEAM },
        });
    });

    test('keeps the auto team as an option when the list is rebuilt with none of its runs', async () => {
        await tick();
        await ui.history.update(ui.container);
        await ui.history.update(ui.container);

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
        expect(state.filterTeam).toBe(TEAM);
    });

    test('a teammate swapped drops every hand pick', async () => {
        await tick();
        await pick('dungeon', 'Pirate Cove');
        await pick('team', OLD_TEAM);
        expect(chip()).toBe('inline-flex');

        await tick({ teamKey: SWAPPED });

        expect(shown()).toEqual(['Constellation Temple', '2', SWAPPED]);
        expect(chip()).toBe('none');
    });

    test('a tier change alone switches', async () => {
        await tick();
        await pick('team', 'all');

        await tick({ tier: 1 });

        expect(shown()).toEqual(['Constellation Temple', '1', TEAM]);
    });

    test('a solo run scopes to the character alone', async () => {
        await tick({ teamKey: 'Marketcow' });
        expect(shown()).toEqual(['Constellation Temple', '2', 'Marketcow']);
        expect(chip()).toBe('none');
    });

    test('a team known late replaces All Teams', async () => {
        await start(staleRecord());
        await tick({ teamKey: null });
        expect(shown()).toEqual(['Constellation Temple', '2', 'all']);
        expect(runList()).not.toContain('No finished runs');

        await tick();

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
    });

    test('a team picked by hand before it is known stays', async () => {
        await start(staleRecord());
        await tick({ teamKey: null });
        expect(shown()).toEqual(['Constellation Temple', '2', 'all']);
        await pick('team', OLD_TEAM);

        await tick();

        expect(shown()).toEqual(['Constellation Temple', '2', OLD_TEAM]);
        expect(chip()).toBe('inline-flex');
    });

    test('a team never known leaves All Teams, from the waiting card too', async () => {
        await start(staleRecord());
        world.pending = { dungeonName: 'Constellation Temple', tier: 2, pending: true };
        await ui.showPending(world.pending);
        await tick({ teamKey: null });
        await tick({ teamKey: null });

        expect(shown()).toEqual(['Constellation Temple', '2', 'all']);
        expect(runList()).not.toContain('No finished runs');
    });
});

describe('the same run again', () => {
    beforeEach(async () => {
        await start(staleRecord());
        await tick();
        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
    });

    test('a hand pick survives the gap between solo repeats', async () => {
        await tick({ teamKey: 'Marketcow' });
        await pick('dungeon', 'Pirate Cove');
        await pick('team', OLD_TEAM);

        world.currentRun = null;
        world.pending = { dungeonName: 'Constellation Temple', tier: 2, pending: true, betweenRuns: true };
        await ui.showPending(world.pending);
        await tick({ teamKey: 'Marketcow' });

        expect(shown()).toEqual(['Pirate Cove', '2', OLD_TEAM]);
        expect(chip()).toBe('inline-flex');
    });

    test('a hand pick survives the hidden panel between party repeats', async () => {
        await pick('dungeon', 'Pirate Cove');
        await pick('team', OLD_TEAM);

        world.currentRun = null;
        ui.dungeonUpdateHandler(null, null);
        await tick();

        expect(shown()).toEqual(['Pirate Cove', '2', OLD_TEAM]);
    });

    test('a hand pick survives a reload', async () => {
        await pick('dungeon', 'Pirate Cove');
        await pick('team', OLD_TEAM);

        await openPanel();
        await tick({ teamKey: null });
        await tick();

        expect(shown()).toEqual(['Pirate Cove', '2', OLD_TEAM]);
        expect(chip()).toBe('inline-flex');
    });

    test('All Teams picked by hand stays', async () => {
        await pick('team', 'all');
        await tick();

        expect(shown()).toEqual(['Constellation Temple', '2', 'all']);
    });

    test.each([
        ['following the run', null],
        ['holding a hand-picked team', OLD_TEAM],
    ])('the 1 Hz tick neither saves nor redraws the chart again while %s', async (_, team) => {
        if (team) await pick('team', team);
        const save = vi.spyOn(state, 'save');
        const chart = vi.spyOn(ui, 'updateChart');

        await ui.update(world.currentRun, false);
        await ui.update(world.currentRun, false);

        expect(save).not.toHaveBeenCalled();
        expect(chart).not.toHaveBeenCalled();
        save.mockRestore();
        chart.mockRestore();
    });

    test('the chip hands all three back to the run at once', async () => {
        await pick('dungeon', 'Pirate Cove');
        await pick('team', OLD_TEAM);

        find('#mwi-dt-filter-indicator').click();
        await settle();

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
        expect(chip()).toBe('none');
    });
});

describe('a hand-picked team', () => {
    test('from an older build still reads as filtered before any run', async () => {
        await start(staleRecord());
        expect(state.isTeamFilterManual).toBe(true);
        expect(chip()).toBe('inline-flex');
    });

    test('whose runs are gone is released, and the run followed takes over', async () => {
        await tick();
        await pick('team', OLD_TEAM);
        world.saved[RUNS_STORE] = { [RUNS_KEY]: [] };
        dungeonTrackerStorage._resetCache();

        await tick();
        await settle();

        expect(state.isTeamFilterManual).toBe(false);
        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
        expect(chip()).toBe('none');
    });
});

describe('a dungeon or tier picked by hand beside an auto team', () => {
    beforeEach(async () => {
        await tick();
    });

    test('another dungeon shows all teams, and the tick does not put the team back', async () => {
        await pick('dungeon', 'Pirate Cove');

        expect(shown()).toEqual(['Pirate Cove', '2', 'all']);
        expect(runList()).not.toContain('No runs match filters');
        await ui.update(world.currentRun, false);
        await tick();
        expect(shown()).toEqual(['Pirate Cove', '2', 'all']);
        expect(chip()).toBe('inline-flex');
    });

    test('another tier shows all teams', async () => {
        world.saved[RUNS_STORE][RUNS_KEY].push(storedRun({ dungeonName: 'Constellation Temple', tier: 1 }));
        dungeonTrackerStorage._resetCache();
        await tick();

        await pick('tier', '1');

        expect(shown()).toEqual(['Constellation Temple', '1', 'all']);
        expect(runList()).not.toContain('No runs match filters');
    });

    test('picking the run’s dungeon again brings its team back', async () => {
        await pick('dungeon', 'Pirate Cove');
        expect(select('team').value).toBe('all');

        await pick('dungeon', 'Constellation Temple');

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
    });

    test('a team then picked by hand is not touched by the dungeon', async () => {
        await pick('dungeon', 'Pirate Cove');
        expect(select('team').value).toBe('all');
        await pick('team', OLD_TEAM);

        await pick('dungeon', 'Constellation Temple');
        await pick('dungeon', 'Pirate Cove');

        expect(shown()).toEqual(['Pirate Cove', '2', OLD_TEAM]);
    });
});

describe('a pick made before the run’s team is known', () => {
    test('survives the team turning out to be another than the last run’s', async () => {
        await tick();
        await tick({ teamKey: null });
        await pick('dungeon', 'Pirate Cove');

        await tick({ teamKey: SWAPPED });

        expect(shown()).toEqual(['Pirate Cove', '2', 'all']);
        expect(chip()).toBe('inline-flex');

        // A pick made with no run on screen is still dropped by another known team
        await tick({ teamKey: null });
        world.currentRun = null;
        await ui.showIdle();
        await pick('dungeon', 'Pirate Cove');
        await tick();

        expect(shown()).toEqual(['Constellation Temple', '2', TEAM]);
    });
});

describe('the empty list says what is true', () => {
    const add = (overrides) => {
        world.saved[RUNS_STORE][RUNS_KEY].push(storedRun(overrides));
        dungeonTrackerStorage._resetCache();
    };

    test('names the tier and the dungeon when the team and dungeon have other runs', async () => {
        add({ dungeonName: 'Constellation Temple', tier: 1, teamKey: TEAM, timestamp: '2026-10-03T10:00:00Z' });

        await tick();

        expect(runList()).toContain('No finished runs with this team in this dungeon at T2 yet');
    });

    test('says in this dungeon when the team has run elsewhere', async () => {
        add({ teamKey: TEAM, timestamp: '2026-10-03T10:00:00Z' });

        await tick();

        expect(runList()).toContain('No finished runs with this team in this dungeon yet');
    });

    test('names the tier with All Teams when the dungeon has runs at another', async () => {
        await tick({ tier: 4 });
        await pick('team', 'all');

        expect(runList()).toContain('No finished runs of this dungeon at T4 yet');
    });

    test('says filters when a hand pick is what empties it', async () => {
        add({ dungeonName: 'Sinister Circus', teamKey: 'Other', timestamp: '2026-10-03T10:00:00Z' });
        await tick();

        await pick('team', 'Other');

        expect(runList()).toContain('No runs match filters');
    });
});

describe('a filter moved by the 1 Hz tick', () => {
    test('redraws the run list once for a team that arrives late', async () => {
        await tick({ teamKey: null });
        expect(runList()).not.toContain('No finished runs');
        const list = vi.spyOn(ui.history, 'update');

        world.currentRun = liveRun();
        await ui.update(world.currentRun, false);
        await ui.update(world.currentRun, false);

        expect(list).toHaveBeenCalledTimes(1);
        expect(runList()).toContain('No finished runs with this team yet');
        list.mockRestore();
    });

    test('saves but redraws nothing when only the remembered run moved', async () => {
        await tick({ teamKey: null });
        await pick('team', OLD_TEAM);
        const save = vi.spyOn(state, 'save');
        const chart = vi.spyOn(ui, 'updateChart');
        const list = vi.spyOn(ui.history, 'update');

        world.currentRun = liveRun();
        await ui.update(world.currentRun, false);

        expect(save).toHaveBeenCalledTimes(1);
        expect(chart).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        save.mockRestore();
        chart.mockRestore();
        list.mockRestore();
    });
});

describe('the header figures with no run on', () => {
    async function idle() {
        world.currentRun = null;
        await ui.showIdle();
    }
    const runs = () => find('#mwi-dt-header-runs').textContent;

    test('cover all teams of the dungeon and tier while the list keeps the auto team', async () => {
        await tick();
        await idle();

        expect(select('team').value).toBe(TEAM);
        expect(runs()).toBe('1');
        expect(runList()).toContain('No finished runs with this team yet');
    });

    test('follow a team picked by hand', async () => {
        world.saved[RUNS_STORE][RUNS_KEY].push(
            storedRun({ dungeonName: 'Constellation Temple', teamKey: TEAM, timestamp: '2026-10-03T10:00:00Z' })
        );
        dungeonTrackerStorage._resetCache();
        await tick();
        await idle();
        expect(runs()).toBe('2');

        await pick('team', OLD_TEAM);
        await idle();

        expect(runs()).toBe('1');
    });

    test('move with each filter as it is picked, like the list', async () => {
        world.saved[RUNS_STORE][RUNS_KEY].push(
            storedRun({ dungeonName: 'Constellation Temple', teamKey: TEAM, timestamp: '2026-10-03T10:00:00Z' }),
            storedRun({ timestamp: '2026-10-04T10:00:00Z', recordedBy: '999', duration: 900_000 })
        );
        dungeonTrackerStorage._resetCache();
        await tick();
        await idle();
        expect(runs()).toBe('2');

        await pick('team', OLD_TEAM);
        expect(runs()).toBe('1');
        await pick('dungeon', 'Pirate Cove');
        expect(runs()).toBe('1');
        await pick('character', 'all');
        expect(runs()).toBe('2');
        expect(find('#mwi-dt-last-time').textContent).toContain('15:00');
        await pick('team', 'all');
        await pick('dungeon', 'all');
        expect(runs()).toBe('4');
    });
});

describe('another character', () => {
    test('does not inherit the followed run', async () => {
        await tick();
        world.characterId = '999';
        await state.load();

        expect(state.scopedRun).toBeNull();
        expect(state.isTeamFilterManual).toBe(false);
        expect(state.filterTeam).toBe('all');
    });
});
