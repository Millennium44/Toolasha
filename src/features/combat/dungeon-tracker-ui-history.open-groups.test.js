/** @vitest-environment happy-dom
 *
 * A closed group holds no rows: they are built when its header is clicked, or
 * when a redraw finds it already open. Everything here presses the real buttons.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ runs: [] }));

vi.mock('./dungeon-run-attempt-setting.js', () => ({ recordingAttempts: () => true }));
vi.mock('./dungeon-tracker-storage.js', () => ({
    default: {
        getAllRunsOrNull: vi.fn(async () => [...world.runs]),
        deleteRun: vi.fn(async (identity) => {
            world.runs = world.runs.filter((r) => `${r.teamKey ?? ''}|${r.timestamp}|${r.duration}` !== identity);
            return true;
        }),
    },
    filterRunsForCharacter: (runs) => runs,
    currentCharacter: () => ({ id: 'me', name: 'Marketcow' }),
    runIdentity: (run) => `${run?.teamKey ?? ''}|${run?.timestamp ?? ''}|${run?.duration ?? ''}`,
    minMaxOf: (numbers) => ({ min: Math.min(...numbers), max: Math.max(...numbers) }),
    runTime: (run) => new Date(run.timestamp).getTime(),
}));
vi.mock('./dungeon-tracker-chat-annotations.js', () => ({ default: { refreshRunCounts: vi.fn(async () => {}) } }));
vi.mock('../../utils/formatters.js', () => ({ formatDateTime: () => '04/08 10:00', timeReadable: (s) => String(s) }));

const { default: DungeonTrackerUIHistory } = await import('./dungeon-tracker-ui-history.js');
const { default: storage } = await import('./dungeon-tracker-storage.js');

let minute = 0;
function makeRun(teamKey, dungeonName = 'Chimerical Den', overrides = {}) {
    minute += 1;
    return {
        teamKey,
        dungeonName,
        tier: 1,
        duration: 300_000 + (minute % 9) * 20_000,
        timestamp: new Date(Date.UTC(2026, 7, 4, 10, 0) - minute * 60_000).toISOString(),
        ...overrides,
    };
}
const many = (n, teamKey, dungeonName) => Array.from({ length: n }, () => makeRun(teamKey, dungeonName));

function panel(groupBy = 'team') {
    const state = {
        groupBy,
        filterDungeon: 'all',
        filterTier: 'all',
        filterTeam: 'all',
        filterCharacter: 'all',
        hasActiveFilters: () => false,
        expandedGroups: new Set(),
    };
    const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
    const container = document.createElement('div');
    container.innerHTML = '<div id="mwi-dt-run-list"></div>';
    document.body.appendChild(container);
    history.onDelete(() => history.update(container));
    return { state, history, container, redraw: () => history.update(container) };
}

const groupsOf = (container) => [...container.querySelectorAll('.mwi-dt-group')];
const header = (container, i) => groupsOf(container)[i].querySelector('.mwi-dt-group-header');
const rowsDiv = (container, i) => groupsOf(container)[i].querySelector('.mwi-dt-group-runs');
const rows = (container, i) => [...rowsDiv(container, i).querySelectorAll('[data-run-timestamp]')];

beforeEach(() => {
    minute = 0;
    world.runs = [];
    storage.deleteRun.mockClear();
});

afterEach(() => {
    document.body.innerHTML = '';
});

describe.each(['team', 'dungeon'])('grouped by %s', (groupBy) => {
    const fixture = () => [
        ...many(8, 'Aster,Briar', 'Chimerical Den'),
        ...many(3, 'Cove,Dell', 'Pirate Cove'),
        makeRun('Aster,Briar', 'Chimerical Den', { result: 'fail', wavesCompleted: 7 }),
        makeRun('Cove,Dell', 'Pirate Cove', { result: 'cancel' }),
    ];

    test('closed groups hold no rows and cost no row rendering', async () => {
        world.runs = fixture();
        const p = panel(groupBy);
        const spy = vi.spyOn(p.history, 'renderRunList');
        await p.redraw();

        expect(groupsOf(p.container)).toHaveLength(2);
        expect(p.container.querySelectorAll('[data-run-timestamp]')).toHaveLength(0);
        expect(p.container.querySelectorAll('.mwi-dt-delete-run, .mwi-dt-show-more')).toHaveLength(0);
        expect(spy).not.toHaveBeenCalled();

        header(p.container, 1).click();
        expect(spy).toHaveBeenCalledTimes(1);
        await p.redraw();
        expect(spy).toHaveBeenCalledTimes(2);
        expect(rows(p.container, 0)).toHaveLength(0);
    });

    test('rows filled by a click equal the rows a redraw gives an already-open group', async () => {
        world.runs = fixture();
        const p = panel(groupBy);
        await p.redraw();
        header(p.container, 0).click();
        header(p.container, 1).click();
        const clicked = [0, 1].map((i) => rowsDiv(p.container, i).innerHTML);
        await p.redraw();

        expect(p.state.expandedGroups.size).toBe(2);
        expect([0, 1].map((i) => rowsDiv(p.container, i).innerHTML)).toEqual(clicked);
        expect([0, 1].map((i) => rowsDiv(p.container, i).style.display)).toEqual(['block', 'block']);
        expect(rows(p.container, 0)).toHaveLength(9);
        expect(clicked[0]).toContain('mwi-dt-run-delta');
        expect(clicked[0]).toContain('FAILED w7');
        expect(clicked[1]).toContain('CANCELED');
    });

    test('closing empties the group, and a redraw while closed leaves it so', async () => {
        world.runs = fixture();
        const p = panel(groupBy);
        await p.redraw();
        header(p.container, 0).click();
        header(p.container, 0).click();

        expect(rowsDiv(p.container, 0).innerHTML).toBe('');
        expect(rowsDiv(p.container, 0).style.display).toBe('none');
        await p.redraw();
        expect(rowsDiv(p.container, 0).innerHTML).toBe('');
        expect(p.state.expandedGroups.size).toBe(0);
    });

    test('a run recorded between close and open is in the reopened rows', async () => {
        world.runs = fixture();
        const p = panel(groupBy);
        await p.redraw();
        header(p.container, 0).click();
        header(p.container, 0).click();
        const added = makeRun('Aster,Briar', 'Chimerical Den', { timestamp: '2026-08-05T00:00:00.000Z' });
        world.runs = [added, ...world.runs];
        await p.redraw();
        header(p.container, 0).click();

        expect(rows(p.container, 0)).toHaveLength(10);
        expect(rows(p.container, 0)[0].dataset.runTimestamp).toBe(added.timestamp);
        expect(rows(p.container, 0)[0].textContent).toContain('#10');
    });
});

test('Show more on a clicked-open group grows only it, and the count survives close and reopen', async () => {
    world.runs = [...many(450, 'Aster,Briar'), ...many(250, 'Cove,Dell')];
    const p = panel();
    await p.redraw();
    header(p.container, 0).click();
    header(p.container, 1).click();
    const bars = () => [...p.container.querySelector('#mwi-dt-run-list').children].slice(0, -1);
    const before = bars();

    rowsDiv(p.container, 0).querySelector('.mwi-dt-show-more').click();
    expect(rows(p.container, 0)).toHaveLength(400);
    expect(rows(p.container, 1)).toHaveLength(200);
    expect(bars()).toHaveLength(before.length);
    bars().forEach((bar, i) => expect(bar).toBe(before[i]));

    header(p.container, 0).click();
    expect(rows(p.container, 0)).toHaveLength(0);
    header(p.container, 0).click();
    expect(rows(p.container, 0)).toHaveLength(400);

    rowsDiv(p.container, 0).querySelector('.mwi-dt-show-more').click();
    expect(rows(p.container, 0)).toHaveLength(450);
    expect(rowsDiv(p.container, 0).querySelector('.mwi-dt-show-more')).toBeNull();

    header(p.container, 0).click();
    await p.redraw();
    header(p.container, 0).click();
    expect(rows(p.container, 0)).toHaveLength(450);
});

test('groups sharing a label fill and page their own runs', async () => {
    // The solo fallback and a team literally named after it
    world.runs = [...many(3, undefined), ...many(201, 'Solo Runs')];
    const p = panel();
    await p.redraw();

    header(p.container, 1).click();
    expect(rows(p.container, 0)).toHaveLength(0);
    expect(rows(p.container, 1)).toHaveLength(200);
    rowsDiv(p.container, 1).querySelector('.mwi-dt-show-more').click();
    expect(rows(p.container, 1)).toHaveLength(201);
    expect(rows(p.container, 0)).toHaveLength(0);
    header(p.container, 0).click();
    expect(rows(p.container, 0)).toHaveLength(3);
});

test('delete works on clicked-open rows, and deleting a group’s last run drops the group', async () => {
    world.runs = [...many(2, 'Aster,Briar'), ...many(2, 'Cove,Dell')];
    const [gone, kept] = [world.runs[0], world.runs[1]];
    const p = panel();
    await p.redraw();
    header(p.container, 0).click();

    rows(p.container, 0)[0].querySelector('.mwi-dt-delete-run').click();
    await vi.waitFor(() => expect(rows(p.container, 0)).toHaveLength(1));
    expect(storage.deleteRun).toHaveBeenCalledTimes(1);
    expect(rows(p.container, 0)[0].dataset.runTimestamp).toBe(kept.timestamp);
    expect(world.runs).not.toContain(gone);

    rows(p.container, 0)[0].querySelector('.mwi-dt-delete-run').click();
    await vi.waitFor(() => expect(groupsOf(p.container)).toHaveLength(1));
    expect(storage.deleteRun).toHaveBeenCalledTimes(2);
    expect(p.container.querySelectorAll('[data-run-timestamp]')).toHaveLength(0);
});

test('a player-name click on an open group neither closes it nor drops its rows', async () => {
    world.runs = many(2, 'Aster,Briar');
    const p = panel();
    await p.redraw();
    header(p.container, 0).click();
    p.container.querySelector('.mwi-dt-player-name').click();

    expect(rows(p.container, 0)).toHaveLength(2);
    expect(rowsDiv(p.container, 0).style.display).toBe('block');
});
