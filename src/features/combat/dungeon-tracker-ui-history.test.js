/** @vitest-environment happy-dom
 *
 * The run history's group headers, where a team is a list of names.
 *
 * A team-grouped header reads "Aster,Briar,cove", and each of those is a
 * player somebody might want to look up mid-argument about whose fault the
 * slow run was. So each name is its own clickable span that fills
 * "/profile <name>" into chat — without ever changing what the header says,
 * and without a name click toggling the group it sits on.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    character: { id: 'market123', name: 'Marketcow' },
    recordAttempts: false,
}));

vi.mock('./dungeon-run-attempt-setting.js', () => ({ recordingAttempts: () => world.recordAttempts }));

vi.mock('./dungeon-tracker-storage.js', () => ({
    default: {
        // The real store has both; this one answers the OrNull read from the same mock
        getAllRunsOrNull(...args) {
            return this.getAllRuns(...args);
        },
        getAllRuns: vi.fn(async () => []),
        getRunsForCharacterOrNull: vi.fn(async () => []),
        importRuns: vi.fn(async () => ({ added: 0, alreadyPresent: 0, ok: true })),
        deleteRun: vi.fn(async () => true),
        getTeamKey: (names) => [...names].sort().join(','),
    },
    filterRunsForCharacter: (runs) => runs,
    currentCharacter: () => world.character,
    runIdentity: (run) => `${run?.teamKey ?? ''}|${run?.timestamp ?? ''}|${run?.duration ?? ''}`,
    minMaxOf: (numbers) => {
        let min = Infinity;
        let max = -Infinity;
        for (const value of numbers) {
            if (value < min) min = value;
            if (value > max) max = value;
        }
        return { min, max };
    },
    runTime: (run) => {
        const time = new Date(run?.timestamp).getTime();
        return Number.isFinite(time) ? time : null;
    },
}));
vi.mock('./dungeon-tracker-chat-annotations.js', () => ({
    default: { refreshRunCounts: vi.fn(async () => {}) },
}));
vi.mock('../../utils/formatters.js', () => ({ formatDateTime: () => '04/08 10:00', timeReadable: (s) => String(s) }));
vi.mock('../../utils/csv-export.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, downloadFile: vi.fn() };
});

const {
    default: DungeonTrackerUIHistory,
    buildRunHistoryRows,
    DUNGEON_RUN_CSV_COLUMNS,
    MAX_RENDERED_RUNS_PER_GROUP,
} = await import('./dungeon-tracker-ui-history.js');
const { default: dungeonTrackerStorage } = await import('./dungeon-tracker-storage.js');
const { default: dungeonTrackerChatAnnotations } = await import('./dungeon-tracker-chat-annotations.js');
const { downloadFile } = await import('../../utils/csv-export.js');
const { DUNGEON_RUNS_BACKUP_FORMAT, DUNGEON_RUNS_BACKUP_VERSION, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_RUNS } =
    await import('./dungeon-tracker-run-import.js');

/** A fresh panel state, the shape dungeon-tracker-ui-state.js hands over. */
function freshState(groupBy = 'team') {
    return {
        groupBy,
        filterDungeon: 'all',
        filterTier: 'all',
        filterTeam: 'all',
        filterCharacter: 'all',
        isDungeonFilterManual: false,
        isTierFilterManual: false,
        isTeamFilterManual: false,
        hasActiveFilters: () => false,
        expandedGroups: new Set(),
    };
}

function run(teamKey, dungeonName = 'Chimerical Den') {
    return { teamKey, dungeonName, duration: 300_000, timestamp: '2026-08-04T10:00:00.000Z' };
}

/** Render one grouped list into a fresh run-list element and hand it back. */
function render(history, groups) {
    const runList = document.createElement('div');
    document.body.appendChild(runList);
    history.renderGroupedRuns(runList, groups);
    return runList;
}

/** Open every group by clicking its header; a closed group holds no rows. */
function openGroups(root) {
    for (const header of root.querySelectorAll('.mwi-dt-group-header')) header.click();
}

beforeEach(() => {
    document.body.innerHTML = '<div class="Chat_chatInputContainer__c"><input /></div>';
    world.character = { id: 'market123', name: 'Marketcow' };
    world.recordAttempts = false;
    dungeonTrackerStorage.getRunsForCharacterOrNull.mockReset().mockResolvedValue([]);
    dungeonTrackerStorage.importRuns.mockReset().mockResolvedValue({ added: 0, alreadyPresent: 0, ok: true });
    dungeonTrackerChatAnnotations.refreshRunCounts.mockReset().mockResolvedValue(undefined);
    downloadFile.mockReset();
    window.alert = vi.fn();
    window.confirm = vi.fn().mockReturnValue(true);
});

afterEach(() => {
    document.body.innerHTML = '';
});

/** A well-formed stored run, matching what `dungeon-tracker-storage.js` writes. */
function storedRun(overrides = {}) {
    return {
        recordedBy: 'market123',
        recordedByName: 'Marketcow',
        timestamp: '2026-08-04T10:00:00.000Z',
        dungeonName: 'Chimerical Den',
        dungeonHrid: '/actions/combat/chimerical_den',
        tier: 1,
        team: ['Aster', 'Briar'],
        teamKey: 'Aster,Briar',
        duration: 300_000,
        validated: true,
        startRecovered: false,
        source: 'chat',
        waveTimes: null,
        avgWaveTime: null,
        keyCountsMap: { Aster: 2, Briar: 3 },
        ...overrides,
    };
}

/** A well-formed backup envelope. */
function backupEnvelope(runs, overrides = {}) {
    return {
        format: DUNGEON_RUNS_BACKUP_FORMAT,
        version: DUNGEON_RUNS_BACKUP_VERSION,
        characterId: 'market123',
        exportedAt: 1_700_000_000_000,
        runs,
        ...overrides,
    };
}

describe('team group headers', () => {
    test('each name in the header is its own clickable span, and the label reads unchanged', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,Briar,cove')]));

        const names = [...runList.querySelectorAll('.mwi-dt-player-name')];
        expect(names.map((el) => el.textContent)).toEqual(['Aster', 'Briar', 'cove']);
        expect(names.every((el) => el.style.cursor === 'pointer')).toBe(true);

        const header = runList.querySelector('.mwi-dt-group-header');
        expect(header.textContent).toContain('Aster,Briar,cove');
    });

    test('clicking a name fills "/profile <name>" into chat', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,Briar')]));
        const input = document.querySelector('input');

        const mazo = [...runList.querySelectorAll('.mwi-dt-player-name')].find((el) => el.textContent === 'Briar');
        mazo.dispatchEvent(new Event('click', { bubbles: true }));

        expect(input.value).toBe('/profile Briar');
    });

    test('a name click does not also toggle the group open', () => {
        const state = freshState('team');
        const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,Briar')]));

        const runsDiv = runList.querySelector('.mwi-dt-group-runs');
        expect(runsDiv.style.display).toBe('none');

        runList.querySelector('.mwi-dt-player-name').dispatchEvent(new Event('click', { bubbles: true }));

        expect(runsDiv.style.display).toBe('none');
        expect(state.expandedGroups.size).toBe(0);
    });

    test('with no chat input on screen the click simply does nothing', () => {
        document.body.innerHTML = '';
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,Briar')]));

        expect(() => {
            runList.querySelector('.mwi-dt-player-name').dispatchEvent(new Event('click', { bubbles: true }));
        }).not.toThrow();
    });

    test('a malformed name in the key stays plain text while its teammates stay clickable', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,<b>Not A Name</b>')]));

        const names = [...runList.querySelectorAll('.mwi-dt-player-name')];
        expect(names.map((el) => el.textContent)).toEqual(['Aster']);
        // Escaped, not parsed: the label still reads as the key was written
        expect(runList.querySelector('.mwi-dt-group-header b')).toBeNull();
    });

    test('the Solo bucket is not a player name', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run(null)]));

        expect(runList.textContent).toContain('Solo Runs');
        expect(runList.querySelector('.mwi-dt-player-name')).toBeNull();
    });
});

describe('the run-timestamp attribute is escaped', () => {
    test('a run timestamp carrying quotes and markup cannot break out of the data attribute', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const malicious = run('Aster,Briar');
        // What a shared/hand-edited backup's run.timestamp could hold if
        // nothing canonicalized it on import (see dungeon-tracker-run-import.js) —
        // the render sink has to refuse this on its own regardless
        malicious.timestamp = '1970-01-01T00:00:00.000Z"><img src=x onerror=alert(1)>';

        const runList = render(history, history.groupByTeam([malicious]));
        openGroups(runList);

        // No stray element escaped into real markup
        expect(runList.querySelector('img')).toBeNull();
        // The attribute round-trips the exact original text — escaping, not truncation
        const row = runList.querySelector('[data-run-timestamp]');
        expect(row.dataset.runTimestamp).toBe(malicious.timestamp);
    });
});

describe('calculateStatsForRuns on a very large group', () => {
    test('does not throw (Math.min/max spread would RangeError around six figures)', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 150_000 }, (_, i) => ({ duration: 1000 + (i % 500) }));

        let stats;
        expect(() => {
            stats = history.calculateStatsForRuns(runs);
        }).not.toThrow();

        expect(stats.totalRuns).toBe(150_000);
        expect(stats.fastestTime).toBe(1000);
        expect(stats.slowestTime).toBe(1499);
    });
});

describe('run rendering is capped per group', () => {
    function bigRun(i, overrides = {}) {
        return {
            teamKey: 'Aster,Briar',
            dungeonName: 'Chimerical Den',
            duration: 300_000,
            // Newest first (index 0 = "now"), matching what `getAllRuns()`
            // itself hands the panel — grouping preserves this order rather
            // than re-sorting it.
            timestamp: new Date(Date.now() - i * 1000).toISOString(),
            ...overrides,
        };
    }

    test('a 50k-run group renders only the capped number of rows, with a note, and does not throw', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 50_000 }, (_, i) => bigRun(i));

        let runList;
        expect(() => {
            runList = render(history, history.groupByTeam(runs));
            openGroups(runList);
        }).not.toThrow();

        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(MAX_RENDERED_RUNS_PER_GROUP);
        expect(runList.textContent).toContain(`Showing latest ${MAX_RENDERED_RUNS_PER_GROUP} of 50000`);
        // The stats line still reflects every run, not just the rendered slice
        expect(runList.textContent).toContain('Runs: 50000');
    });

    test('rendered run numbers count down from the group’s true size, not the rendered slice', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 300 }, (_, i) => bigRun(i));

        const runList = render(history, history.groupByTeam(runs));
        openGroups(runList);

        // The newest run (index 0) is #300; the last row actually rendered
        // (the 200th, i.e. index 199) is #101 — never #200, which is what a
        // slice-relative numbering would have printed instead
        expect(runList.textContent).toContain('#300');
        expect(runList.textContent).toContain('#101');
        expect(runList.textContent).not.toContain('#100');
    });

    test('a group at or under the cap carries no truncation note', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([run('Aster,Briar')]));
        openGroups(runList);

        expect(runList.textContent).not.toContain('Showing latest');
    });

    test('a group exactly at the cap still carries no truncation note', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: MAX_RENDERED_RUNS_PER_GROUP }, (_, i) => bigRun(i));

        const runList = render(history, history.groupByTeam(runs));
        openGroups(runList);

        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(MAX_RENDERED_RUNS_PER_GROUP);
        expect(runList.textContent).not.toContain('Showing latest');
    });

    test('clicking "Show N more" reveals the next page instead of the cap staying final', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 450 }, (_, i) => bigRun(i));
        const runList = render(history, history.groupByTeam(runs));
        openGroups(runList);

        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(200);
        const firstButton = runList.querySelector('.mwi-dt-show-more');
        expect(firstButton.textContent).toBe('Show 200 more');

        firstButton.dispatchEvent(new Event('click', { bubbles: true }));

        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(400);
        expect(runList.textContent).toContain('Showing latest 400 of 450');

        // The last page is smaller than a full batch — the button says so
        const secondButton = runList.querySelector('.mwi-dt-show-more');
        expect(secondButton.textContent).toBe('Show 50 more');
        secondButton.dispatchEvent(new Event('click', { bubbles: true }));

        // Every run is reachable now, and the control is gone — there is
        // nothing left to show
        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(450);
        expect(runList.querySelector('.mwi-dt-show-more')).toBeNull();
        expect(runList.textContent).not.toContain('Showing latest');
    });

    test('a run only reachable after "Show more" is still deletable — the whole point of paging instead of capping', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 250 }, (_, i) => bigRun(i));
        const runList = render(history, history.groupByTeam(runs));
        openGroups(runList);

        // Run #1 (the oldest, last in the array) is past the initial 200-row
        // cap and unreachable until "Show more" is clicked
        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(200);
        runList.querySelector('.mwi-dt-show-more').dispatchEvent(new Event('click', { bubbles: true }));

        const rows = runList.querySelectorAll('[data-run-timestamp]');
        expect(rows).toHaveLength(250);
        const oldestRow = rows[rows.length - 1];
        const deleteButton = oldestRow.querySelector('.mwi-dt-delete-run');
        expect(deleteButton).not.toBeNull();

        deleteButton.dispatchEvent(new Event('click', { bubbles: true }));
        await Promise.resolve();

        expect(dungeonTrackerStorage.deleteRun).toHaveBeenCalledWith(
            `${runs[249].teamKey}|${runs[249].timestamp}|${runs[249].duration}`
        );
    });

    test('"Show more" keeps the backup, CSV and trends bars in the list', async () => {
        const runs = Array.from({ length: 250 }, (_, i) => bigRun(i));
        dungeonTrackerStorage.getAllRuns.mockResolvedValue(runs);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const container = document.createElement('div');
        container.innerHTML = '<div id="mwi-dt-run-list"></div>';
        document.body.appendChild(container);
        await history.update(container);
        const runList = container.querySelector('#mwi-dt-run-list');
        openGroups(runList);
        expect(runList.querySelector('[data-csv-export]')).not.toBeNull();
        expect(runList.querySelector('[data-json-backup]')).not.toBeNull();
        const barsBefore = [...runList.children].map((el) => el.className || el.dataset.csvExport || el.tagName);

        runList.querySelector('.mwi-dt-show-more').dispatchEvent(new Event('click', { bubbles: true }));

        expect(runList.querySelectorAll('[data-run-timestamp]')).toHaveLength(250);
        expect(runList.querySelector('[data-csv-export]')).not.toBeNull();
        expect(runList.querySelector('[data-json-backup]')).not.toBeNull();
        expect([...runList.children].map((el) => el.className || el.dataset.csvExport || el.tagName)).toEqual(
            barsBefore
        );
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([]);
    });

    test('delete reseeds the chat run numbers, then redraws the panel', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onDelete = vi.fn();
        history.onDelete(onDelete);
        const runList = render(history, history.groupByTeam([run('Aster,Briar'), run('Aster,Briar')]));
        openGroups(runList);
        dungeonTrackerChatAnnotations.refreshRunCounts.mockClear();

        runList.querySelector('.mwi-dt-delete-run').click();

        await vi.waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
        expect(dungeonTrackerChatAnnotations.refreshRunCounts).toHaveBeenCalledTimes(1);
    });

    test('delete passes the full run identity, so a same-timestamp run is not caught with it', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const first = run('Aster,Briar');
        const second = { ...run('Aster,Briar'), duration: 301_000 };
        const runList = render(history, history.groupByTeam([first, second]));
        openGroups(runList);
        dungeonTrackerStorage.deleteRun.mockClear();

        const row = [...runList.querySelectorAll('[data-run-identity]')].find((r) =>
            r.dataset.runIdentity.includes('|301000')
        );
        row.querySelector('.mwi-dt-delete-run').dispatchEvent(new Event('click', { bubbles: true }));
        await Promise.resolve();

        expect(dungeonTrackerStorage.deleteRun).toHaveBeenCalledWith(`Aster,Briar|${second.timestamp}|301000`);
    });

    test('a team key the HTML parser would rewrite still deletes its own run', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const odd = { ...run('Aster\rBriar\u0000Cove'), timestamp: '2026-08-05T10:00:00.000Z' };
        const runList = render(history, history.groupByTeam([odd]));
        openGroups(runList);
        // What the real HTML parser would rewrite (CR to LF, NUL to U+FFFD) must never be in the attribute
        const attribute = runList.querySelector('[data-run-identity]').getAttribute('data-run-identity');
        expect(attribute).not.toMatch(/[\r\u0000]/);
        expect(attribute).not.toContain(String.fromCharCode(10));
        dungeonTrackerStorage.deleteRun.mockClear();

        runList.querySelector('.mwi-dt-delete-run').dispatchEvent(new Event('click', { bubbles: true }));
        await Promise.resolve();

        expect(dungeonTrackerStorage.deleteRun).toHaveBeenCalledWith(`${odd.teamKey}|${odd.timestamp}|${odd.duration}`);
    });

    test('a team literally named "Solo Runs" pages on its own, apart from the solo fallback group', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const solo = Array.from({ length: 3 }, (_, i) => bigRun(i, { teamKey: undefined }));
        const named = Array.from({ length: 450 }, (_, i) => bigRun(1000 + i, { teamKey: 'Solo Runs' }));
        const groups = history.groupByTeam([...solo, ...named]);
        expect(groups.map((g) => g.label)).toEqual(['Solo Runs', 'Solo Runs']);
        const runList = render(history, groups);
        openGroups(runList);

        runList.querySelectorAll('.mwi-dt-show-more')[0].dispatchEvent(new Event('click', { bubbles: true }));

        const groupEls = runList.querySelectorAll('.mwi-dt-group');
        expect(groupEls[0].querySelectorAll('[data-run-timestamp]')).toHaveLength(3);
        expect(groupEls[1].querySelectorAll('[data-run-timestamp]')).toHaveLength(400);
    });

    test('a page count from one Group By mode does not carry onto a same-named group of the other', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = Array.from({ length: 450 }, (_, i) => bigRun(i, { teamKey: 'Chimerical Den' }));
        const teamList = render(history, history.groupByTeam(runs));
        openGroups(teamList);
        teamList.querySelector('.mwi-dt-show-more').dispatchEvent(new Event('click', { bubbles: true }));
        expect(teamList.querySelectorAll('[data-run-timestamp]')).toHaveLength(400);

        history.state.groupBy = 'dungeon';
        const dungeonList = render(
            history,
            history.groupByDungeon(runs.map((r) => ({ ...r, dungeonName: 'Chimerical Den' })))
        );
        openGroups(dungeonList);

        expect(dungeonList.querySelectorAll('[data-run-timestamp]')).toHaveLength(200);
    });

    test('"Show more" state for one group does not affect a different group', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const grownRuns = Array.from({ length: 450 }, (_, i) => bigRun(i));
        const smallRuns = [run('Solo,Team')];

        const runList = render(history, history.groupByTeam([...grownRuns, ...smallRuns]));
        openGroups(runList);
        runList.querySelector('.mwi-dt-show-more').dispatchEvent(new Event('click', { bubbles: true }));

        // The small group never had a cap to begin with, and growing the
        // other one must not have touched it
        expect(runList.querySelectorAll('.mwi-dt-show-more')).toHaveLength(1);
    });
});

describe('the CSV export', () => {
    test('no runs is no rows, not a header-only file pretending otherwise', () => {
        expect(buildRunHistoryRows([])).toEqual([]);
        expect(buildRunHistoryRows(null)).toEqual([]);
    });

    test('one row per run, timestamps ISO, duration in seconds, key counts flattened', () => {
        const runs = [
            {
                timestamp: '2026-08-04T10:00:00.000Z',
                dungeonName: 'Chimerical Den',
                tier: 1,
                duration: 300_000,
                team: ['Aster', 'Briar'],
                teamKey: 'Aster,Briar',
                keyCountsMap: { Briar: 3, Aster: 2 },
            },
            // A legacy websocket-recorded run: totalTime instead of duration,
            // no team array, no tier, no key counts
            { timestamp: '2026-08-03T09:30:00.000Z', dungeonName: 'Pirate Cove', totalTime: 240_000 },
        ];

        expect(buildRunHistoryRows(runs)).toEqual([
            {
                timestamp: '2026-08-04T10:00:00.000Z',
                dungeon: 'Chimerical Den',
                tier: 1,
                durationSeconds: 300,
                team: 'Aster, Briar',
                teamSize: 2,
                keyCounts: 'Aster: 2; Briar: 3',
                validated: true,
                result: 'clear',
            },
            {
                timestamp: '2026-08-03T09:30:00.000Z',
                dungeon: 'Pirate Cove',
                tier: null,
                durationSeconds: 240,
                team: 'Solo',
                teamSize: 1,
                keyCounts: '',
                // Only an explicit `validated: false` is unvalidated; a legacy run
                // carrying no such field is left as the trusted kind it always was
                validated: true,
                // No result is a clear: every record from before attempts existed
                result: 'clear',
            },
        ]);
    });

    test('every column names a field the rows carry', () => {
        const [row] = buildRunHistoryRows([run('Aster,Briar')]);
        for (const column of DUNGEON_RUN_CSV_COLUMNS) {
            expect(row).toHaveProperty(column.key);
        }
    });

    test('the export bar carries a button wired to the runs it was built over', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const bar = history.csvExportBar([run('Aster,Briar')]);

        expect(bar.dataset.csvExport).toBe('dungeon-runs');
        expect(bar.querySelector('button').textContent).toBe('Export CSV');
    });

    test('an empty history renders no export button at all', async () => {
        // getAllRuns is mocked to [], which is the empty-history case
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const container = document.createElement('div');
        container.innerHTML = '<div id="mwi-dt-run-list"></div>';
        document.body.appendChild(container);

        await history.update(container);

        expect(container.textContent).toContain('No runs yet');
        expect(container.querySelector('[data-csv-export]')).toBeNull();
        // Import has to be reachable with nothing recorded yet — that is
        // exactly when restoring a backup is the point
        expect(container.querySelector('[data-json-backup]')).not.toBeNull();
    });
});

describe('the JSON backup export/import bar', () => {
    test('carries an Export button and an Import button', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const bar = history.historyBackupBar();
        const labels = [...bar.querySelectorAll('button')].map((b) => b.textContent);

        expect(bar.dataset.jsonBackup).toBe('dungeon-runs');
        expect(labels).toEqual(['Export', 'Import']);
    });

    test('the Export button is honest about its scope — this character, not the whole account', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const bar = history.historyBackupBar();
        const [exportButton] = bar.querySelectorAll('button');

        expect(exportButton.title).toMatch(/THIS CHARACTER/);
        expect(exportButton.title).not.toMatch(/ENTIRE/i);
        // It points at the one place a whole-account export actually lives
        expect(exportButton.title).toMatch(/Back Up Everything/);
    });
});

describe('exportRunHistoryBackup', () => {
    test('downloads every run this character recorded, unfiltered, in an envelope', async () => {
        const runs = [storedRun(), storedRun({ timestamp: '2026-08-03T09:00:00.000Z' })];
        dungeonTrackerStorage.getRunsForCharacterOrNull.mockResolvedValue(runs);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.exportRunHistoryBackup();

        expect(dungeonTrackerStorage.getRunsForCharacterOrNull).toHaveBeenCalledWith('mine');
        expect(downloadFile).toHaveBeenCalledTimes(1);
        const [filename, text, mime] = downloadFile.mock.calls[0];
        expect(filename).toMatch(/^toolasha-dungeon-runs-backup-\d{8}-\d{4}\.json$/);
        expect(mime).toBe('application/json;charset=utf-8;');
        expect(JSON.parse(text)).toEqual({
            format: DUNGEON_RUNS_BACKUP_FORMAT,
            // No attempts among them, so the version older copies still read
            version: 1,
            characterId: 'market123',
            exportedAt: expect.any(Number),
            runs,
        });
    });

    test('over the import cap, exports the newest runs and tells the player what was left out', async () => {
        const runs = Array.from({ length: MAX_IMPORT_RUNS + 3 }, (_, i) => ({
            timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
        }));
        dungeonTrackerStorage.getRunsForCharacterOrNull.mockResolvedValue(runs);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.exportRunHistoryBackup();

        const exported = JSON.parse(downloadFile.mock.calls[0][1]).runs;
        expect(exported).toHaveLength(MAX_IMPORT_RUNS);
        expect(exported[0].timestamp).toBe(runs[runs.length - 1].timestamp);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('older 3 were left out'));
    });

    test('realistic-size runs over the byte ceiling are trimmed to fit, oldest first, and reported', async () => {
        const count = 35_000;
        const runs = Array.from({ length: count }, (_, i) =>
            storedRun({
                timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
                team: ['Aster', 'Briar', 'Cove', 'Dale', 'Elm'],
                teamKey: 'Aster,Briar,Cove,Dale,Elm',
                waveTimes: Array.from({ length: 50 }, (_, w) => 6000 + w * 13),
                avgWaveTime: 6300,
                keyCountsMap: { Aster: 2, Briar: 3, Cove: 1, Dale: 2, Elm: 4 },
            })
        );
        dungeonTrackerStorage.getRunsForCharacterOrNull.mockResolvedValue(runs);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.exportRunHistoryBackup();

        const text = downloadFile.mock.calls[0][1];
        expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_IMPORT_FILE_BYTES);
        const exported = JSON.parse(text).runs;
        expect(exported.length).toBeLessThan(count);
        expect(exported[0].timestamp).toBe(runs[count - 1].timestamp);
        expect(window.alert).toHaveBeenCalledWith(
            expect.stringContaining(`older ${(count - exported.length).toLocaleString()} were left out`)
        );
    });

    test('refuses to export, downloading nothing, when the store could not be read', async () => {
        dungeonTrackerStorage.getRunsForCharacterOrNull.mockResolvedValue(null);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.exportRunHistoryBackup();

        expect(downloadFile).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Export refused'));
    });
});

describe('importBackupFile — the size cap', () => {
    test('a file over the cap is refused before it is ever read', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const text = vi.fn(async () => '{}');
        const file = { size: MAX_IMPORT_FILE_BYTES + 1, text };

        await history.importBackupFile(file);

        expect(text).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('too large'));
        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
    });

    test('a file at or under the cap is read normally', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const text = vi.fn(async () => JSON.stringify(backupEnvelope([storedRun()])));
        const file = { size: MAX_IMPORT_FILE_BYTES, text };
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });

        await history.importBackupFile(file);

        expect(text).toHaveBeenCalledTimes(1);
        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalled();
    });
});

describe('importBackupText', () => {
    test('an export → import round trip into empty storage adds every run', async () => {
        const runs = [storedRun()];
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });

        await history.importBackupText(JSON.stringify(backupEnvelope(runs)));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith(runs);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Imported 1 run(s)'));
    });

    test('a re-import is a no-op — the summary says so and storage reports nothing new', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 0, alreadyPresent: 1, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Imported 0 run(s), 1 already present'));
    });

    test('a merge with overlapping runs reports the overlap, exactly as storage folded it', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 2, alreadyPresent: 3, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun(), storedRun(), storedRun()])));

        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Imported 2 run(s), 3 already present'));
    });

    test('a file that only gave details to runs already here still redraws the panel, and says so', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 0, alreadyPresent: 2, ok: true, filled: 1 });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const redraw = vi.fn();
        history.onImport(redraw);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun(), storedRun()])));

        expect(redraw).toHaveBeenCalledTimes(1);
        expect(dungeonTrackerChatAnnotations.refreshRunCounts).toHaveBeenCalledTimes(1);
        expect(window.alert).toHaveBeenCalledWith(
            expect.stringContaining('1 of the runs already present gained details from the file.')
        );
    });

    test('a bad format is refused with no write', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()], { format: 'not-this' })));

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Import refused'));
    });

    test('a version this copy of Toolasha does not read is refused with no write', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(
            JSON.stringify(backupEnvelope([storedRun()], { version: DUNGEON_RUNS_BACKUP_VERSION + 1 }))
        );

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Import refused'));
    });

    test('invalid JSON is refused with no write', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText('{not json');

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Import refused'));
    });

    test('an absurd 1608-minute run is rejected, not written, and the rest of the file still imports', async () => {
        const good = storedRun();
        const absurd = storedRun({ timestamp: '2026-08-05T10:00:00.000Z', duration: 1608 * 60 * 1000 });
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([good, absurd])));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith([good]);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('1 rejected'));
    });

    test('a non-positive duration and a missing dungeon are rejected the same way', async () => {
        const nonPositive = storedRun({ timestamp: '2026-08-05T10:00:00.000Z', duration: 0 });
        const noDungeon = storedRun({ timestamp: '2026-08-06T10:00:00.000Z', dungeonName: '' });
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 0, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([nonPositive, noDungeon])));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith([]);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('2 rejected'));
    });

    test('a different characterId is imported only after confirmation', async () => {
        window.confirm.mockReturnValue(false);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()], { characterId: 'someone-else' })));

        expect(window.confirm).toHaveBeenCalled();
        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
    });

    test('the character-mismatch dialog says ownership stays put — "All characters", not "CURRENT character"', async () => {
        window.confirm.mockReturnValue(false);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()], { characterId: 'someone-else' })));

        const [message] = window.confirm.mock.calls[0];
        expect(message).toMatch(/All characters/);
        expect(message).toMatch(/keep their original owner/);
        expect(message).not.toMatch(/CURRENT character's history/);
    });

    test('a file naming the current character as a string is not a different character', async () => {
        // The game hands out numeric ids; a file written elsewhere can carry the same id as text
        world.character = { id: 603281, name: 'Marketcow' };
        window.confirm.mockReturnValue(true);
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()], { characterId: '603281' })));

        expect(window.confirm).not.toHaveBeenCalledWith(expect.stringContaining('different character'));
        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalled();
    });

    test('a different characterId proceeds once confirmed', async () => {
        window.confirm.mockReturnValue(true);
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()], { characterId: 'someone-else' })));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalled();
    });

    test('a character switch during import writes nothing to the new character', async () => {
        // The switch lands while the confirmation dialog is "open" — the
        // moment `importBackupText` cannot see coming, and exactly the window
        // the character-swap guard exists for.
        window.confirm.mockImplementation(() => {
            world.character = { id: 'someone-new', name: 'NewCow' };
            return true;
        });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('active character changed'));
    });

    test('a failed write is reported as a failure, not a success with zero runs', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 0, alreadyPresent: 0, ok: false });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Import failed'));
        expect(dungeonTrackerChatAnnotations.refreshRunCounts).not.toHaveBeenCalled();
    });

    test('a write that failed after merging still redraws — the merge already happened in memory', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: false });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onImport = vi.fn();
        history.onImport(onImport);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        // Not the generic "nothing was written" message — the merge did
        // happen, only the write to storage did not land
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('did not land'));
        expect(window.alert).not.toHaveBeenCalledWith(expect.stringContaining('Nothing was written'));
        expect(dungeonTrackerChatAnnotations.refreshRunCounts).toHaveBeenCalledTimes(1);
        expect(onImport).toHaveBeenCalledTimes(1);
    });

    test('a successful import redraws the panel through the onImport callback', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onImport = vi.fn();
        history.onImport(onImport);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(onImport).toHaveBeenCalledTimes(1);
    });

    test('a run timestamped even slightly in the future is rejected — no tolerance', async () => {
        const future = new Date(Date.now() + 60_000).toISOString();
        const good = storedRun();
        const tooFarAhead = storedRun({ timestamp: future });
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([good, tooFarAhead])));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith([good]);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('1 rejected'));
    });

    test('a legacy run with only totalTime is imported with duration normalized to match', async () => {
        const legacy = { ...storedRun(), totalTime: 240_000 };
        delete legacy.duration;
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([legacy])));

        // Normalized before it ever reaches storage, so runIdentity (which only
        // reads `duration`) sees the same value validation just checked
        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith([{ ...legacy, duration: 240_000 }]);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Imported 1 run(s)'));
    });

    test('a successful import refreshes chat annotation run counts, same as Backfill and Delete-all', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(dungeonTrackerChatAnnotations.refreshRunCounts).toHaveBeenCalledTimes(1);
    });

    test('a refused import never touches chat annotation run counts', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText('{not json');

        expect(dungeonTrackerChatAnnotations.refreshRunCounts).not.toHaveBeenCalled();
    });

    test('a failed write does not refresh chat annotation run counts either', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 0, alreadyPresent: 0, ok: false });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));

        expect(dungeonTrackerChatAnnotations.refreshRunCounts).not.toHaveBeenCalled();
    });

    test('disposed while importRuns() is in flight — nothing fires afterward', async () => {
        let resolveImport;
        dungeonTrackerStorage.importRuns.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveImport = resolve;
                })
        );
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onImport = vi.fn();
        history.onImport(onImport);

        const importing = history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));
        // A character switch tearing the panel down while the write is
        // still in flight — the same window `saveTeamRun`'s own
        // character-swap guard exists for, just on the import side
        history.dispose();
        resolveImport({ added: 1, alreadyPresent: 0, ok: true });
        await importing;

        expect(dungeonTrackerChatAnnotations.refreshRunCounts).not.toHaveBeenCalled();
        expect(onImport).not.toHaveBeenCalled();
        expect(window.alert).not.toHaveBeenCalledWith(expect.stringContaining('Imported'));
    });

    test('disposed while refreshRunCounts() is in flight — the callback never fires', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        let resolveRefresh;
        dungeonTrackerChatAnnotations.refreshRunCounts.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveRefresh = resolve;
                })
        );
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onImport = vi.fn();
        history.onImport(onImport);

        const importing = history.importBackupText(JSON.stringify(backupEnvelope([storedRun()])));
        // Let importRuns settle and refreshRunCounts actually start (a real
        // timer flushes every pending microtask first) before disposing —
        // otherwise this would just be the previous test again
        await new Promise((resolve) => setTimeout(resolve, 0));
        history.dispose();
        resolveRefresh();
        await importing;

        expect(onImport).not.toHaveBeenCalled();
        expect(window.alert).not.toHaveBeenCalledWith(expect.stringContaining('Imported'));
    });

    test('dispose() nulls onImportCallback directly, belt and suspenders alongside the disposed checks', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onImport = vi.fn();
        history.onImport(onImport);
        expect(history.onImportCallback).toBe(onImport);

        history.dispose();

        expect(history.onImportCallback).toBeNull();
    });
});

describe('dispose', () => {
    test('removes the hidden file input from the document', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        history.triggerImportBackup();
        expect(document.querySelector('input[type="file"]')).not.toBeNull();

        history.dispose();

        expect(document.querySelector('input[type="file"]')).toBeNull();
        expect(history.importInput).toBeNull();
    });

    test('disposing before Import was ever clicked is a no-op, not a throw', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        expect(() => history.dispose()).not.toThrow();
    });

    test('a file picked through a stale input after teardown does not import', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        history.triggerImportBackup();
        // Captured before dispose — a picker dialog left open across a
        // character switch resolves against exactly this detached element
        const input = document.querySelector('input[type="file"]');

        history.dispose();

        const file = { text: async () => JSON.stringify(backupEnvelope([storedRun()])) };
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        input.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
    });

    test('a change on a live (non-disposed) input still imports, for contrast', async () => {
        dungeonTrackerStorage.importRuns.mockResolvedValue({ added: 1, alreadyPresent: 0, ok: true });
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        history.triggerImportBackup();
        const input = document.querySelector('input[type="file"]');

        const file = { text: async () => JSON.stringify(backupEnvelope([storedRun()])) };
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        input.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dungeonTrackerStorage.importRuns).toHaveBeenCalledWith([storedRun()]);
    });

    test('a change on the input after it was disposed while the file was still being read does not import', async () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        history.triggerImportBackup();
        const input = document.querySelector('input[type="file"]');

        // The `change` handler's own guard passes (not disposed yet); dispose
        // lands while `file.text()` is still resolving, the way a character
        // switch mid-read would
        let resolveText;
        const file = {
            text: () =>
                new Promise((resolve) => {
                    resolveText = resolve;
                }),
        };
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        input.dispatchEvent(new Event('change'));
        await Promise.resolve();

        history.dispose();
        resolveText(JSON.stringify(backupEnvelope([storedRun()])));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dungeonTrackerStorage.importRuns).not.toHaveBeenCalled();
    });

    test('dispose() nulls onDeleteCallback directly, belt and suspenders alongside the disposed check', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onDelete = vi.fn();
        history.onDelete(onDelete);

        history.dispose();

        expect(history.onDeleteCallback).toBeNull();
    });

    test('a delete that resolves after dispose() does not fire onDeleteCallback', async () => {
        // Mirrors the character-switch race the other disposed checks guard:
        // the click handler's own deleteRun() await is in flight when cleanup
        // tears this section down mid-flight.
        let resolveDelete;
        dungeonTrackerStorage.deleteRun.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveDelete = resolve;
                })
        );
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const onDelete = vi.fn();
        history.onDelete(onDelete);
        const runList = render(history, history.groupByTeam([run('Aster,Briar')]));
        openGroups(runList);

        runList.querySelector('.mwi-dt-delete-run').dispatchEvent(new Event('click', { bubbles: true }));
        await Promise.resolve();

        history.dispose();
        resolveDelete();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(onDelete).not.toHaveBeenCalled();
    });
});

describe('dungeon group headers', () => {
    test('a dungeon name is never wrapped, one-word or not', () => {
        const history = new DungeonTrackerUIHistory(freshState('dungeon'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByDungeon([run('Aster', 'Pirate Cove')]));

        expect(runList.textContent).toContain('Pirate Cove');
        expect(runList.querySelector('.mwi-dt-player-name')).toBeNull();
    });
});

describe('groupByTeam and groupByDungeon are safe against __proto__-shaped keys', () => {
    test('a run whose teamKey is "__proto__" gets its own group, not Object.prototype', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        expect(() => history.groupByTeam([run('__proto__')])).not.toThrow();
        const groups = history.groupByTeam([run('__proto__')]);

        expect(groups).toHaveLength(1);
        expect(groups[0].key).toBe('__proto__');
        expect(groups[0].runs).toHaveLength(1);
        // Nothing leaked onto the shared prototype for the next group built
        expect(Object.prototype.runs).toBeUndefined();
    });

    test('a run whose dungeonName is "__proto__" gets its own group, not Object.prototype', () => {
        const history = new DungeonTrackerUIHistory(freshState('dungeon'), (ms) => `${ms}ms`);

        expect(() => history.groupByDungeon([run('Aster', '__proto__')])).not.toThrow();
        const groups = history.groupByDungeon([run('Aster', '__proto__')]);

        expect(groups).toHaveLength(1);
        expect(groups[0].key).toBe('__proto__');
        expect(Object.prototype.runs).toBeUndefined();
    });

    test('"constructor" and "toString" teamKeys are also ordinary groups', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runs = [run('constructor'), run('toString'), run('Aster,Briar')];

        const groups = history.groupByTeam(runs);

        expect(groups.map((g) => g.key).sort()).toEqual(['Aster,Briar', 'constructor', 'toString']);
        expect(groups.every((g) => g.runs.length === 1)).toBe(true);
    });
});

describe('the tier filter is built with DOM properties, not innerHTML', () => {
    test('a malicious tier value cannot inject an attribute or element', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([
            run('Aster,Briar', 'Chimerical Den'),
            { ...run('Aster,Briar', 'Chimerical Den'), tier: '"><img src=x onerror=alert(1)>' },
        ]);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const container = buildFilterContainer();

        await history.update(container);

        const tierFilter = container.querySelector('#mwi-dt-filter-tier');
        expect(tierFilter.querySelector('img')).toBeNull();
        // The malicious value still becomes one ordinary option, whose text
        // and value carry it verbatim rather than losing it to escaping
        const injected = [...tierFilter.options].find((o) => o.value.includes('img'));
        expect(injected).toBeDefined();
        expect(injected.textContent).toBe('T"><img src=x onerror=alert(1)>');
    });

    test('an ordinary set of numeric tiers still renders the same options as before', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([
            { ...run('Aster,Briar', 'Chimerical Den'), tier: 0 },
            { ...run('Aster,Briar', 'Chimerical Den'), tier: 2 },
        ]);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const container = buildFilterContainer();

        await history.update(container);

        const tierFilter = container.querySelector('#mwi-dt-filter-tier');
        const labels = [...tierFilter.options].map((o) => o.textContent);
        expect(labels).toEqual(['All Tiers', 'T0', 'T2']);
    });
});

/** A container with the run list plus the three filter dropdowns update() rebuilds. */
function buildFilterContainer() {
    const container = document.createElement('div');
    container.innerHTML = `
        <div id="mwi-dt-run-list"></div>
        <select id="mwi-dt-filter-dungeon"><option value="all">All Dungeons</option></select>
        <select id="mwi-dt-filter-tier"><option value="all">All Tiers</option></select>
        <select id="mwi-dt-filter-team"><option value="all">All Teams</option></select>
    `;
    document.body.appendChild(container);
    return container;
}

describe('filter dropdowns and an auto-scoped run with no history yet', () => {
    afterEach(() => {
        dungeonTrackerStorage.getAllRuns.mockReset().mockResolvedValue([]);
    });

    test('an auto-scoped dungeon/tier absent from history keeps its value and gets its own option', async () => {
        // Only Chimerical Den has ever been run — Pirate Cove T2 is what the
        // panel just auto-scoped to for a run in progress, its first ever
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([run('Aster', 'Chimerical Den')]);
        const state = freshState('team');
        state.filterDungeon = 'Pirate Cove';
        state.filterTier = '2';
        // isDungeonFilterManual / isTierFilterManual stay false — this is what
        // autoScopeToRun leaves behind, not a dropdown pick
        const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
        const container = buildFilterContainer();

        await history.update(container);

        expect(state.filterDungeon).toBe('Pirate Cove');
        expect(state.filterTier).toBe('2');
        expect(container.querySelector('#mwi-dt-filter-dungeon').value).toBe('Pirate Cove');
        expect(container.querySelector('#mwi-dt-filter-tier').value).toBe('2');
        expect(
            [...container.querySelector('#mwi-dt-filter-dungeon').options].some((o) => o.value === 'Pirate Cove')
        ).toBe(true);
        expect([...container.querySelector('#mwi-dt-filter-tier').options].some((o) => o.value === '2')).toBe(true);
        // No runs match yet — the empty state, not a silent fall-back to 'all'
        expect(container.querySelector('#mwi-dt-run-list').textContent).toContain(
            'No finished runs of this dungeon yet'
        );
    });

    test('a saved team filter survives the first render after a reload', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([run('Aster'), run('Aster,Briar')]);
        const state = freshState('team');
        state.filterTeam = 'Aster';
        const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
        // A freshly built panel: the select still reads "all"
        const container = buildFilterContainer();

        await history.update(container);

        expect(state.filterTeam).toBe('Aster');
        expect(container.querySelector('#mwi-dt-filter-team').value).toBe('Aster');
    });

    test('a manually-chosen dungeon/tier absent from history resets to all, as before', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([run('Aster', 'Chimerical Den')]);
        const state = freshState('team');
        state.filterDungeon = 'Pirate Cove';
        state.filterTier = '2';
        state.isDungeonFilterManual = true;
        state.isTierFilterManual = true;
        const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
        const container = buildFilterContainer();

        await history.update(container);

        expect(state.filterDungeon).toBe('all');
        expect(state.filterTier).toBe('all');
        expect(container.querySelector('#mwi-dt-filter-dungeon').value).toBe('all');
        expect(container.querySelector('#mwi-dt-filter-tier').value).toBe('all');
    });

    test('resetting a stale manual dungeon/tier to all also clears the manual flag, so auto-scope resumes', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([run('Aster', 'Chimerical Den')]);
        const state = freshState('team');
        state.filterDungeon = 'Pirate Cove';
        state.filterTier = '2';
        state.isDungeonFilterManual = true;
        state.isTierFilterManual = true;
        const history = new DungeonTrackerUIHistory(state, (ms) => `${ms}ms`);
        const container = buildFilterContainer();

        await history.update(container);

        expect(state.isDungeonFilterManual).toBe(false);
        expect(state.isTierFilterManual).toBe(false);
        // The caller is told, once, so it can redraw and save what read the old filter
        expect(history.consumeFilterReset()).toBe(true);
        expect(history.consumeFilterReset()).toBe(false);
    });

    test('an update that resets nothing reports no reset', async () => {
        dungeonTrackerStorage.getAllRuns.mockResolvedValue([run('Aster', 'Chimerical Den')]);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        await history.update(buildFilterContainer());

        expect(history.consumeFilterReset()).toBe(false);
    });
});

describe('failed and canceled attempts in the history', () => {
    const at = (minute) => `2026-08-04T10:${String(minute).padStart(2, '0')}:00.000Z`;
    const clear = (duration, minute) => ({ ...run('Aster,Briar'), duration, timestamp: at(minute) });
    const attempt = (result, duration, minute, extra = {}) => ({ ...clear(duration, minute), result, ...extra });

    test('average, fastest and slowest are a clear’s; fails and cancels are counted beside them', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const stats = history.calculateStatsForRuns([
            clear(300_000, 1),
            clear(500_000, 2),
            attempt('fail', 100_000, 3),
            attempt('cancel', 60_000, 4),
        ]);

        expect(stats).toMatchObject({
            totalRuns: 2,
            avgTime: 400_000,
            fastestTime: 300_000,
            slowestTime: 500_000,
            failCount: 1,
            cancelCount: 1,
            // One fail in three outcomes: the cancel is no failure
            failRate: 1 / 3,
            // All 960 s spent, over the two clears it bought
            timePerClear: 480_000,
        });
    });

    test('a stored run of no length is counted, but is no fastest or average time', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const times = (runs) => {
            const { totalRuns, avgTime, fastestTime, slowestTime, timePerClear } = history.calculateStatsForRuns(runs);
            return { totalRuns, avgTime, fastestTime, slowestTime, timePerClear };
        };

        expect(times([clear(300_000, 1), clear(0, 2), clear(500_000, 3)])).toEqual({
            totalRuns: 3,
            avgTime: 400_000,
            fastestTime: 300_000,
            slowestTime: 500_000,
            timePerClear: 400_000,
        });
        expect(times([clear(0, 1)])).toEqual({
            totalRuns: 1,
            avgTime: 0,
            fastestTime: 0,
            slowestTime: 0,
            timePerClear: 0,
        });
    });

    test('a list of clears alone reads exactly as it always did', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(history, history.groupByTeam([clear(300_000, 1), clear(500_000, 2)]));
        openGroups(runList);

        expect(runList.textContent).not.toMatch(/Fails|Canceled|FAILED|CANCELED|Per clear/);
    });

    test('an attempt is marked in the list and its group summary counts it', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(
            history,
            history.groupByTeam([clear(300_000, 1), attempt('fail', 100_000, 2, { wavesCompleted: 7 })])
        );
        openGroups(runList);

        expect(runList.textContent).toContain('FAILED w7');
        expect(runList.textContent).toContain('Fails: 1 (50%)');
        expect(runList.textContent).toContain('Runs: 1 |');
    });

    test('a group of attempts alone says it has no clears, with no times averaged from nothing', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const runList = render(
            history,
            history.groupByTeam([attempt('fail', 100_000, 1), attempt('cancel', 60_000, 2)])
        );
        openGroups(runList);

        expect(runList.textContent).toContain('No clears | Fails: 1 (100%) | Canceled: 1');
        expect(runList.textContent).not.toMatch(/Runs: 0|Avg:|Best:|Worst:|Per clear/);
    });

    test('attempts are read from the store only while they are being recorded', async () => {
        const container = document.createElement('div');
        container.innerHTML = '<div id="mwi-dt-run-list"></div>';
        document.body.appendChild(container);
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);

        dungeonTrackerStorage.getAllRuns.mockClear();
        await history.update(container);
        expect(dungeonTrackerStorage.getAllRuns).toHaveBeenLastCalledWith({ includeAttempts: false });

        world.recordAttempts = true;
        await history.update(container);
        expect(dungeonTrackerStorage.getAllRuns).toHaveBeenLastCalledWith({ includeAttempts: true });
    });

    test('the CSV says how each run ended', () => {
        const rows = buildRunHistoryRows([clear(300_000, 1), attempt('fail', 1, 2), attempt('cancel', 1, 3)]);
        expect(rows.map((row) => row.result)).toEqual(['clear', 'fail', 'cancel']);
    });
});

describe('a group holding several tiers averages each tier on its own', () => {
    const tiered = (tier, duration, minute) => ({
        ...run('Aster,Briar'),
        tier,
        duration,
        timestamp: `2026-08-04T10:${String(minute).padStart(2, '0')}:00.000Z`,
    });

    test('T1, T3 and untiered runs of one team read as three summaries, none mixed', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const groups = history.groupByTeam([
            tiered(1, 100_000, 1),
            tiered(1, 300_000, 2),
            tiered(3, 900_000, 3),
            tiered(null, 5_000_000, 4),
            tiered(undefined, 7_000_000, 5),
        ]);
        expect(groups[0].tierStats.map((t) => [t.label, t.stats.totalRuns, t.stats.avgTime])).toEqual([
            ['T1', 2, 200_000],
            ['T3', 1, 900_000],
            ['No tier', 2, 6_000_000],
        ]);

        const text = render(history, groups).textContent;
        expect(text).toContain('T1 · Runs: 2 | Avg: 200000ms');
        expect(text).toContain('T3 · Runs: 1 | Avg: 900000ms');
        expect(text).toContain('No tier · Runs: 2 | Avg: 6000000ms');
        // The mixed figure over all five runs is never printed
        expect(text).not.toContain('Runs: 5');
    });

    test('tier 0 is a tier, and a group of one tier keeps its single plain line', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const groups = history.groupByTeam([tiered(0, 100_000, 1), tiered(0, 300_000, 2)]);
        expect(groups[0].tierStats.map((t) => t.label)).toEqual(['T0']);
        const text = render(history, groups).textContent;
        expect(text).toContain('Runs: 2 | Avg: 200000ms');
        expect(text).not.toContain('T0 ·');
    });

    test('grouping by dungeon splits the same way', () => {
        const history = new DungeonTrackerUIHistory(freshState('dungeon'), (ms) => `${ms}ms`);
        const groups = history.groupByDungeon([tiered(2, 100_000, 1), tiered(null, 500_000, 2)]);
        expect(groups[0].tierStats.map((t) => t.label)).toEqual(['T2', 'No tier']);
    });
});

describe('a team group holding several dungeons never averages one dungeon with another', () => {
    const at = (dungeonName, tier, duration, minute) => ({
        ...run('Aster,Briar', dungeonName),
        tier,
        duration,
        timestamp: `2026-12-13T10:${String(minute).padStart(2, '0')}:00.000Z`,
    });

    test('T1 of Pirate Cove and T1 of Constellation Temple read as two named lines', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const groups = history.groupByTeam([
            at('Pirate Cove', 1, 1_200_000, 1),
            at('Pirate Cove', 1, 1_400_000, 2),
            at('Constellation Temple', 1, 2_000_000, 3),
            at('Constellation Temple', 1, 2_200_000, 4),
            at('Constellation Temple', 1, 2_400_000, 5),
            at('Constellation Temple', null, 9_000_000, 6),
            at('Pirate Cove', 0, 600_000, 7),
        ]);
        expect(groups).toHaveLength(1);
        expect(groups[0].tierStats.map((t) => [t.label, t.stats.totalRuns, t.stats.avgTime])).toEqual([
            ['Constellation Temple T1', 3, 2_200_000],
            ['Constellation Temple No tier', 1, 9_000_000],
            ['Pirate Cove T0', 1, 600_000],
            ['Pirate Cove T1', 2, 1_300_000],
        ]);
        const text = render(history, groups).textContent;
        expect(text).toContain('Constellation Temple T1 · Runs: 3 | Avg: 2200000ms');
        expect(text).toContain('Pirate Cove T1 · Runs: 2 | Avg: 1300000ms');
        // The two dungeons' five T1 clears are never one figure
        expect(text).not.toContain('Runs: 5');
    });

    test('one dungeon at one tier in a team group keeps its single plain line', () => {
        const history = new DungeonTrackerUIHistory(freshState('team'), (ms) => `${ms}ms`);
        const groups = history.groupByTeam([at('Pirate Cove', 2, 100_000, 1), at('Pirate Cove', 2, 300_000, 2)]);
        expect(groups[0].tierStats.map((t) => t.label)).toEqual(['T2']);
        expect(render(history, groups).textContent).not.toContain('T2 ·');
    });
});
