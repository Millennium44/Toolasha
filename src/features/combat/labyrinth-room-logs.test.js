/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { afterPatchData, stampFor } from '../../__fixtures__/labyrinth-rules.js';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_k, d) => d, Z_FLOATING_PANEL: 1100 },
}));
const tick = vi.hoisted(() => ({
    status: { capturing: false, ticks: 0, seconds: 0, duplicatesDiscarded: 0, savedAt: null },
    calls: [],
}));
vi.mock('./labyrinth-tick-capture.js', () => ({
    default: {
        captureStatus: () => ({ ...tick.status }),
        isCapturing: () => tick.status.capturing,
        heldTickCount: () => tick.status.ticks,
        startCapture: (...args) => tick.calls.push(['start', ...args]),
        stopCapture: () => tick.calls.push(['stop']),
        forgetForCharacterSwitch: () => tick.calls.push(['forget']),
        loadAutosave: async () => {
            tick.calls.push(['loadAutosave']);
            return false;
        },
        downloadCapture: () => {
            tick.calls.push(['download']);
            tick.status.savedAt = 123;
            return true;
        },
        clearCapture: () => {
            tick.calls.push(['clear']);
            tick.status = { capturing: false, ticks: 0, seconds: 0, duplicatesDiscarded: 0, savedAt: null };
        },
        captureFile: () => ({ ticks: [] }),
    },
}));
const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        unavailable: false,
        reset() {
            stores.clear();
            storageMock.unavailable = false;
        },
        get: async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        },
        getJSON: async () => null,
        setJSON: async () => {},
        tryGet: async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, store = 'settings') => {
            if (storageMock.unavailable) return false;
            storeFor(store).set(key, structuredClone(value));
            return true;
        },
        delete: async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        },
        getAllKeys: async (store = 'settings') => Array.from(storeFor(store).keys()),
    };
});
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => null,
        getInitClientData: () => afterPatchData(),
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));

const { groupByFloor, floorSummary, labyrinthRoomLogs, ROOM_TRAVEL_SECONDS, sessionIdentity } =
    await import('./labyrinth-room-logs.js');
const { default: labFightRecorder } = await import('./labyrinth-fight-recorder.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { mergeForKey, announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const { FINGERPRINT_VERSION } = await import('./labyrinth-fingerprint.js');

const room = (over = {}) => ({
    runKey: 'run|15',
    floor: 15,
    startedAt: 1_000_000,
    endedAt: 1_060_000,
    xp: 30_000,
    completed: true,
    ...over,
});

describe('groupByFloor', () => {
    test('splits a newest-first list into floors', () => {
        const groups = groupByFloor([
            room(),
            room(),
            room({ runKey: 'run|14', floor: 14 }),
            room({ runKey: 'run|13', floor: 13 }),
        ]);
        expect(groups.map((g) => g.floor)).toEqual([15, 14, 13]);
        expect(groups[0].sessions).toHaveLength(2);
    });

    test('a floor revisited on a later run is its own group', () => {
        // Merging every session sharing a floor number would blend two separate
        // visits into one throughput figure
        const groups = groupByFloor([room({ runKey: 'runB|3', floor: 3 }), room({ runKey: 'runA|3', floor: 3 })]);
        expect(groups).toHaveLength(2);
        expect(groups.every((g) => g.floor === 3)).toBe(true);
    });

    test('survives rooms logged before floors were recorded', () => {
        const groups = groupByFloor([{ startedAt: 1 }, { startedAt: 2 }]);
        expect(groups).toHaveLength(1);
        expect(groups[0].floor).toBe(0);
    });

    test('handles nothing at all', () => {
        expect(groupByFloor(null)).toEqual([]);
    });
});

describe('floorSummary', () => {
    test('adds up time, experience and clears', () => {
        const summary = floorSummary([room(), room({ endedAt: 1_120_000, xp: 30_000, completed: false })]);
        expect(summary).toMatchObject({ rooms: 2, cleared: 1, seconds: 180, xp: 60_000 });
        // 180s in the rooms plus the walk to each of the two
        expect(summary.chargedSeconds).toBe(180 + 2 * ROOM_TRAVEL_SECONDS);
        expect(summary.xpPerHour).toBeCloseTo((60_000 / 182) * 3600, 6);
    });

    test('the rate charges the walk to each room, as the forecast does', () => {
        // Same denominator both sides, or the measured rate cannot be set
        // against the predicted one — which is the only reason it is shown
        const summary = floorSummary([room()]);
        expect(summary.seconds).toBe(60);
        expect(summary.chargedSeconds).toBe(60 + ROOM_TRAVEL_SECONDS);
        expect(summary.xpPerHour).toBeCloseTo((30_000 / 61) * 3600, 6);
    });

    test('a room still running contributes no time, and no walk either', () => {
        // An unfinished room has no duration yet, and guessing one would make
        // the floor's rate lurch about while you are standing in it
        const summary = floorSummary([room({ endedAt: 0, xp: 0 })]);
        expect(summary.seconds).toBe(0);
        expect(summary.chargedSeconds).toBe(0);
        expect(summary.xpPerHour).toBeNull();
    });

    test('no experience measured means no rate, not a rate of zero', () => {
        expect(floorSummary([room({ xp: 0 })]).xpPerHour).toBeNull();
    });

    test('handles an empty floor', () => {
        expect(floorSummary([])).toMatchObject({ rooms: 0, cleared: 0, xpPerHour: null });
    });
});

describe('combatMeta reconciles the watched tally against the server count', () => {
    const session = (over = {}) => ({
        predicted: 0.458,
        actions: [],
        entryCount: 0,
        startedAt: 1_000,
        endedAt: 2_000,
        xp: 0,
        ...over,
    });

    test('shows the server total when it counted more attempts than were watched', () => {
        const meta = labyrinthRoomLogs.combatMeta(
            session({ actions: [{ outcome: 'death' }, { outcome: 'death' }, { outcome: 'timeout' }], entryCount: 26 })
        );
        expect(meta).toContain('Won 0/3');
        expect(meta).toContain('· 26 total');
    });

    test('says none were watched when the server counted attempts but no battle data arrived', () => {
        expect(labyrinthRoomLogs.combatMeta(session({ actions: [], entryCount: 26 }))).toContain(
            '26 attempts, none watched'
        );
    });

    test('adds no server clause when the watched count already matches the server', () => {
        const meta = labyrinthRoomLogs.combatMeta(session({ actions: [{ outcome: 'clear' }], entryCount: 1 }));
        expect(meta).toContain('Won 1/1');
        expect(meta).not.toContain('total');
    });

    test('falls back to "No result yet" when nothing is known from either side', () => {
        expect(labyrinthRoomLogs.combatMeta(session({ actions: [], entryCount: 0 }))).toContain('No result yet');
    });
});

/**
 * The cohort picker, which decides where a Replay press spends its three
 * simulations. Its whole point is the cohort the default cannot reach — the
 * newest build, fewest fights, sorted last — so what is pinned here is that
 * nothing ticked still reads as the old default, and that a tick past the cap
 * is refused where the player can see it rather than trimmed later.
 */
describe('the replay cohort picker', () => {
    const cohorts = [
        {
            key: 'aaaaaaaa|/monsters/fly|10',
            buildLabel: 'Build aaaaaaaa · Steel Sword +7',
            monsterHrid: '/monsters/fly',
            monsterName: 'Fly',
            roomLevel: 10,
            levelLow: 10,
            levelHigh: 10,
            fights: 9,
            exploratory: false,
        },
        {
            key: 'bbbbbbbb|/monsters/fly|10',
            buildLabel: 'Build bbbbbbbb · Steel Sword +9',
            monsterHrid: '/monsters/fly',
            monsterName: 'Fly',
            roomLevel: 10,
            levelLow: 10,
            levelHigh: 10,
            fights: 3,
            exploratory: true,
        },
    ];

    const text = () => document.querySelector('.mwi-lab-logs-list').textContent;
    let stored;

    beforeEach(async () => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        labyrinthRoomLogs.view = 'accuracy';
        labyrinthRoomLogs.replayResult = null;
        labyrinthRoomLogs.cohortPickerOpen = false;
        labyrinthRoomLogs.cohortChoices = null;
        labyrinthRoomLogs.cohortNotice = '';
        stored = [];
        labFightRecorder.clearRecording();
        labyrinthRoomLogs.simSource = {
            accuracy: async () => ({ rows: [], summary: {}, bySubject: [] }),
            replayCohorts: async () => ({ cohorts, selected: [...stored], max: 3 }),
            setReplayCohorts: async (keys) => {
                stored = [...keys];
                return true;
            },
        };
    });

    afterEach(() => {
        labyrinthRoomLogs.simSource = null;
        labyrinthRoomLogs.cohortPickerOpen = false;
        labyrinthRoomLogs.cohortChoices = null;
        labyrinthRoomLogs.cohortNotice = '';
    });

    const open = async () => {
        await labyrinthRoomLogs.onCohortsClicked();
        await labyrinthRoomLogs.renderAccuracy();
    };

    const ticks = () => [...document.querySelectorAll('.mwi-lab-logs-list input[type="checkbox"]')];

    test('lists each cohort by build and fight count, and says nothing ticked is the default', async () => {
        await open();

        expect(text()).toContain('Replay cohorts');
        expect(text()).toContain('Build aaaaaaaa · Steel Sword +7');
        expect(text()).toContain('Build bbbbbbbb · Steel Sword +9');
        expect(text()).toContain('Fly · lvl 10 · 9 fights');
        expect(text()).toContain('Fly · lvl 10 · 3 fights');
        // A cohort between the bars says so here too, before it is picked
        expect(text()).toContain('exploratory only');
        expect(text()).toContain('the 3 best-sampled cohorts are replayed, as usual');
        expect(ticks().every((tick) => !tick.checked)).toBe(true);
    });

    test('ticking a cohort stores it and says that choice is what will run', async () => {
        await open();
        ticks()[1].checked = true;
        ticks()[1].dispatchEvent(new Event('change'));
        await labyrinthRoomLogs.renderAccuracy();

        expect(stored).toEqual(['bbbbbbbb|/monsters/fly|10']);
        expect(text()).toContain('Replaying the 1 cohort ticked below');
        expect(ticks()[1].checked).toBe(true);
    });

    test('a tick past the cap is refused out loud, not stored and trimmed later', async () => {
        const many = Array.from({ length: 4 }, (_, index) => ({ ...cohorts[0], key: `k${index}`, fights: 9 - index }));
        labyrinthRoomLogs.simSource.replayCohorts = async () => ({ cohorts: many, selected: [...stored], max: 3 });
        await open();

        for (const index of [0, 1, 2]) {
            ticks()[index].checked = true;
            ticks()[index].dispatchEvent(new Event('change'));
            await labyrinthRoomLogs.renderAccuracy();
        }
        expect(stored).toEqual(['k0', 'k1', 'k2']);

        ticks()[3].checked = true;
        ticks()[3].dispatchEvent(new Event('change'));
        await labyrinthRoomLogs.renderAccuracy();

        expect(stored).toEqual(['k0', 'k1', 'k2']);
        expect(text()).toContain('A replay runs at most 3 cohorts');
        // The refused box is drawn back off rather than left ticked
        expect(ticks()[3].checked).toBe(false);
    });

    test('a skilling or experience update does not redraw the Accuracy view; a recorded fight does', async () => {
        await labyrinthRoomLogs.renderAccuracy();
        let reads = 0;
        labyrinthRoomLogs.simSource.accuracy = async () => {
            reads += 1;
            return { rows: [], summary: {}, bySubject: [] };
        };
        labyrinthRoomLogs.panel.style.display = '';

        labyrinthRoomLogs.renderIfOpen();
        await Promise.resolve();
        expect(reads).toBe(0);

        labyrinthRoomLogs.renderIfOpen({ fightRecord: true });
        await vi.waitFor(() => expect(reads).toBe(1));
    });

    test('the Accuracy view keeps what it shows until a new reading replaces it', async () => {
        await labyrinthRoomLogs.renderAccuracy();
        const before = text();
        expect(before).not.toBe('');
        let finish;
        labyrinthRoomLogs.simSource.accuracy = () =>
            new Promise((resolve) => {
                finish = () => resolve({ rows: [], summary: {}, bySubject: [] });
            });

        const drawing = labyrinthRoomLogs.renderAccuracy();
        // Mid-read: still the old content, not a blank list
        expect(text()).toBe(before);
        finish();
        await drawing;
    });

    test('opens even when a fight redraws the panel while the cohorts are being read', async () => {
        // `renderIfOpen` runs on every battle tick and each redraw bumps
        // `renderToken`, so guarding the open on that token dropped the press
        // whenever the player was actually fighting — which is when they reach
        // for the picker. The guard is the character, not the redraw count.
        labyrinthRoomLogs.simSource.replayCohorts = async () => {
            await labyrinthRoomLogs.renderAccuracy();
            return { cohorts, selected: [...stored], max: 3 };
        };
        await open();

        expect(labyrinthRoomLogs.cohortPickerOpen).toBe(true);
        expect(text()).toContain('Replay cohorts');
    });

    test('a change the store refuses is put back rather than left looking chosen', async () => {
        await open();
        labyrinthRoomLogs.simSource.setReplayCohorts = async () => false;

        ticks()[1].checked = true;
        ticks()[1].dispatchEvent(new Event('change'));
        await labyrinthRoomLogs.renderAccuracy();

        expect(stored).toEqual([]);
        expect(ticks()[1].checked).toBe(false);
        expect(text()).toContain('could not be saved');
    });

    test('closing the picker puts it away', async () => {
        await open();
        await labyrinthRoomLogs.onCohortsClicked();
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).not.toContain('Replay cohorts');
    });

    test('a replay report says when a choice ran, and when a stale one was dropped', () => {
        const report = (selection) =>
            labyrinthRoomLogs.renderReplayResult({
                groups: [],
                pool: { attempts: 40, monsters: 2 },
                diagnostics: {
                    excluded: {},
                    failedGroups: 0,
                    deferredGroups: 3,
                    minFights: 3,
                    verdictMinFights: 5,
                    selection,
                },
            }).textContent;

        expect(report({ applied: true, requested: 1, reason: null })).toContain(
            '3 eligible groups were not run (you chose which cohorts to replay)'
        );
        // A dropped choice has to be said, or the report reads as the pick that ran
        const stale = report({ applied: false, requested: 1, reason: 'stale' });
        expect(stale).toContain('no longer matches the recorded fights');
        expect(stale).toContain('3 eligible groups were not run (three groups per replay)');
        expect(report({ applied: false, requested: 4, reason: 'overCap' })).toContain(
            'named 4 cohorts, more than a replay can run'
        );
        // The untouched default still words it the way it always did
        expect(report({ applied: false, requested: 0, reason: 'empty' })).toContain(
            '3 eligible groups were not run (three groups per replay)'
        );
        expect(report({ applied: false, requested: 0, reason: 'empty' })).not.toContain('cohort choice');
    });
});

describe('the sim accuracy list opens a room type at a time', () => {
    const row = (level, over = {}) => ({
        subjectHrid: '/skills/milking',
        kind: 'skilling',
        monster: 'milking',
        level,
        attempts: 2,
        clears: 1,
        predicted: 0.5,
        cohort: { judged: 2, clears: 1, expected: 1, variance: 0.5 },
        observed: 0.5,
        low: 0.1,
        high: 0.9,
        likelihood: 0.5,
        verdict: 'consistent',
        measured: null,
        timing: null,
        rates: null,
        ...over,
    });

    const snapshot = {
        rows: [row(173), row(186), row(191)],
        summary: { buckets: 3, attempts: 6, clears: 3, judged: 6, judgedClears: 3, expected: 3, contested: 0 },
        bySubject: [
            {
                subjectHrid: '/skills/milking',
                kind: 'skilling',
                monster: 'milking',
                levels: 3,
                lowestLevel: 173,
                highestLevel: 191,
                attempts: 6,
                clears: 3,
                judged: 6,
                judgedClears: 3,
                expected: 3,
                predicted: 0.5,
                observed: 0.5,
                low: 0.2,
                high: 0.8,
                offBy: 0,
                verdict: 'consistent',
            },
        ],
    };

    const text = () => document.querySelector('.mwi-lab-logs-list').textContent;
    const cards = () => document.querySelectorAll('.mwi-lab-logs-list > div');

    beforeEach(async () => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        labyrinthRoomLogs.view = 'accuracy';
        labyrinthRoomLogs.expandedSubjects = new Set();
        labyrinthRoomLogs.replayResult = null;
        labyrinthRoomLogs.simSource = { accuracy: async () => snapshot };
        // The fight recorder's pool is a module-level singleton other tests in
        // this file fill. Any fight in it adds a reliability card above the room
        // list, which moves the cards these tests click by index — so start from
        // an empty pool rather than from whatever ran before.
        labFightRecorder.clearRecording();
        await labyrinthRoomLogs.renderAccuracy();
    });

    test('a room type starts closed, showing its pooled reading only', () => {
        // The record runs to a couple of hundred rooms; opening on all of them
        // is a wall rather than a list
        // Not a bare 'Lv.173' — the pooled row names the range it covers
        expect(text()).toContain('Milking — all levels');
        expect(text()).not.toContain('Milking Lv.173');
    });

    test('and says there is something behind it', () => {
        expect(text()).toContain('click to open');
    });

    test('a room type shows each band of odds, how many it is of, and a verdict only on one that has it', async () => {
        const band = (label, judged, judgedClears, predicted, verdict) => ({
            label,
            judged,
            judgedClears,
            predicted,
            expected: judged * predicted,
            observed: judgedClears / judged,
            verdict,
        });
        const [group] = snapshot.bySubject;
        const bands = [band('10–30%', 4, 1, 0.2, 'too few to call'), band('30–70%', 80, 20, 0.5, 'sim too high')];
        labyrinthRoomLogs.simSource = {
            accuracy: async () => ({ ...snapshot, bySubject: [{ ...group, attempts: 97, judged: 84, bands }] }),
        };
        await labyrinthRoomLogs.renderAccuracy();

        const lines = [...document.querySelectorAll('.mwi-lab-band')].map((line) => line.textContent);
        expect(lines).toEqual([
            '10–30%sim 20% → actual 25% · 4 fights',
            '30–70%sim 50% → actual 25% · 80 fightssim too high',
        ]);
        expect(text()).toContain('13 not judged');
    });

    test("a level is read by the odds at the time, with today's beside them", async () => {
        const mixed = row(173, { attempts: 9, clears: 8, now: 0.84 });
        const none = row(186, { predicted: null, cohort: { judged: 0, clears: 0 }, verdict: 'not judged', now: null });
        labyrinthRoomLogs.expandedSubjects = new Set(['/skills/milking']);
        labyrinthRoomLogs.simSource = { accuracy: async () => ({ ...snapshot, rows: [mixed, none] }) };
        await labyrinthRoomLogs.renderAccuracy();
        expect(text()).toContain('Milking Lv.1738/9Sim 50% → actual 50% (10%–90%)7 not judged · now 84%');
        expect(text()).toContain('Milking Lv.1861/22 not judged — you clear 50%');
    });

    test('clicking it shows its levels', async () => {
        [...cards()][1].click();
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).toContain('Milking Lv.173');
        expect(text()).toContain('Milking Lv.191');
    });

    test('and clicking it again puts them away', async () => {
        [...cards()][1].click();
        await labyrinthRoomLogs.renderAccuracy();
        [...cards()][1].click();
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).not.toContain('Milking Lv.173');
    });

    test('opening a room type redraws from the reading on screen instead of rescoring the record', async () => {
        // Scoring every room of an 11,000-fight record is what made each click lag
        const accuracy = vi.fn(async () => snapshot);
        labyrinthRoomLogs.simSource = { accuracy };
        [...cards()][1].click();
        await vi.waitFor(() => expect(text()).toContain('Milking Lv.173'));
        expect(accuracy).not.toHaveBeenCalled();

        // A redraw for any other reason still takes a fresh reading
        await labyrinthRoomLogs.renderAccuracy();
        expect(accuracy).toHaveBeenCalledTimes(1);
    });

    test('the reused reading is never one taken for the other view', async () => {
        const accuracy = vi.fn(async () => snapshot);
        labyrinthRoomLogs.simSource = { accuracy };
        labyrinthRoomLogs.sinceBaseline = true;
        try {
            [...cards()][1].click();
            await vi.waitFor(() => expect(accuracy).toHaveBeenCalledWith({ since: true, earlier: false }));
        } finally {
            labyrinthRoomLogs.sinceBaseline = false;
        }
    });

    test('replay explains exclusions and sim failures rather than claiming too few fights', () => {
        const card = labyrinthRoomLogs.renderReplayResult({
            groups: [],
            pool: { attempts: 40, monsters: 2 },
            diagnostics: {
                excluded: { build: 20, incomplete: 2, wounded: 3, tooFew: 4 },
                failedGroups: 1,
                deferredGroups: 0,
                minFights: 3,
                verdictMinFights: 5,
            },
        });
        expect(card.textContent).toContain('20 older fights without saved inputs');
        expect(card.textContent).toContain('2 fights were only partially recorded');
        expect(card.textContent).toContain('3 fights started below 90% health');
        expect(card.textContent).toContain('1 comparisons could not run');
        expect(card.textContent).toContain('4 fights are in rooms with fewer than 3 attempts');
        // A simulation failed: the fights ARE there, so naming "not enough
        // fights yet" as the cause is a false diagnosis
        expect(card.textContent).toContain('No comparison could be produced');
        expect(card.textContent).not.toContain('keep going and check back');
    });

    test('replay still says when too few fights really is the cause', () => {
        const card = labyrinthRoomLogs.renderReplayResult({
            groups: [],
            pool: { attempts: 40, monsters: 2 },
            diagnostics: {
                excluded: { tooFew: 40 },
                failedGroups: 0,
                deferredGroups: 0,
                minFights: 3,
                verdictMinFights: 5,
            },
        });
        // The exclusion note says which fights were set aside; the pool note is
        // what tells the reader the pool simply has not accumulated yet
        expect(card.textContent).toContain('40 fights are in rooms with fewer than 3 attempts');
        expect(card.textContent).toContain('keep going and check back');
        expect(card.textContent).not.toContain('No comparison could be produced');
    });

    test('a deferred group is not reported as too few fights either', () => {
        const card = labyrinthRoomLogs.renderReplayResult({
            groups: [],
            pool: { attempts: 40, monsters: 2 },
            diagnostics: { excluded: {}, failedGroups: 0, deferredGroups: 2, minFights: 3, verdictMinFights: 5 },
        });
        expect(card.textContent).toContain('2 eligible groups were not run');
        expect(card.textContent).not.toContain('keep going and check back');
    });

    test('replay marks a comparison under the verdict bar as exploratory only', () => {
        const group = {
            monsterHrid: '/monsters/fly',
            monsterName: 'Fly',
            roomLevel: 10,
            fights: 3,
            clears: 3,
            metrics: [],
            diagnosis: 'Not enough fights yet.',
        };
        const render = (exploratory) =>
            labyrinthRoomLogs.renderReplayResult({
                groups: [{ ...group, exploratory }],
                pool: { attempts: 3, monsters: 1 },
                diagnostics: { excluded: {}, failedGroups: 0, deferredGroups: 0, minFights: 3, verdictMinFights: 5 },
            }).textContent;
        expect(render(true)).toContain('Exploratory only: fewer than 5 clean fights');
        expect(render(false)).not.toContain('Exploratory only');
    });

    test('replay distinguishes historical builds for otherwise identical room groups', () => {
        const roomGroup = {
            monsterHrid: '/monsters/cyclops',
            monsterName: 'Cyclops',
            roomLevel: 200,
            fights: 5,
            clears: 3,
            metrics: [],
            inputSource: 'recorded',
            diagnosis: 'Observed and predicted line up within noise.',
        };
        const card = labyrinthRoomLogs.renderReplayResult({
            groups: [
                { ...roomGroup, build: { id: 'd5132a01', label: 'Build d5132a01 · Steel Sword +7' } },
                { ...roomGroup, build: { id: 'c6168b02', label: 'Build c6168b02 · Steel Sword +9' } },
            ],
        });
        expect(card.textContent).toContain('Build d5132a01 · Steel Sword +7');
        expect(card.textContent).toContain('Build c6168b02 · Steel Sword +9');
        expect(card.textContent.match(/Cyclops · lvl 200 · 5 fights, 3 cleared/g)).toHaveLength(2);
    });

    test('Replay remains available when stored fights no longer match the current build', () => {
        const button = document.createElement('button');
        labyrinthRoomLogs.replayButton = button;
        labyrinthRoomLogs.simSource = { fingerprint: () => 'changed-build', replay: () => {} };
        const status = vi
            .spyOn(labFightRecorder, 'recordingStatus')
            .mockImplementation((fp) => ({ attempts: fp ? 0 : 4 }));
        try {
            labyrinthRoomLogs.paintReplay();
            expect(button.disabled).toBe(false);
            expect(button.textContent).toBe('Replay (4)');
        } finally {
            status.mockRestore();
            labyrinthRoomLogs.replayButton = null;
            labyrinthRoomLogs.simSource = null;
        }
    });

    test('a replay result draws above the record with its diagnosis and rates', async () => {
        labyrinthRoomLogs.replayResult = {
            groups: [
                {
                    monsterHrid: '/monsters/cyclops',
                    monsterName: 'Cyclops',
                    roomLevel: 200,
                    fights: 6,
                    clears: 2,
                    metrics: [
                        {
                            key: 'dps',
                            label: 'Your damage / s',
                            observed: 8000,
                            predicted: 10000,
                            deviationPct: -20,
                            marginPct: 3,
                            verdict: 'below',
                        },
                        {
                            key: 'taken',
                            label: 'Monster damage / s',
                            observed: 500,
                            predicted: 500,
                            deviationPct: 0,
                            marginPct: 3,
                            verdict: 'consistent',
                        },
                    ],
                    diagnosis: 'Sim over-credits your damage: real fights kill the monster slower.',
                },
            ],
            recordedAt: 123,
        };
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).toContain('Calibration replay');
        expect(text()).toContain('Cyclops');
        expect(text()).toContain('over-credits your damage');
        expect(text()).toContain('Your damage / s');
        // The observed-vs-sim figure and its deviation both read out
        expect(text()).toContain('vs sim');
    });

    test("the per-source tally says what the sim's damage is made of", async () => {
        labyrinthRoomLogs.replayResult = {
            groups: [
                {
                    monsterHrid: '/monsters/pyre_hunter',
                    monsterName: 'Pyre Hunter',
                    roomLevel: 230,
                    fights: 6,
                    clears: 2,
                    metrics: [
                        {
                            key: 'dotPerSwing',
                            label: 'DoT ticks / swing',
                            observed: 0.26,
                            predicted: 0.1,
                            deviationPct: 160,
                            marginPct: 10,
                            verdict: 'above',
                        },
                    ],
                    simTally: {
                        sources: [
                            {
                                source: 'autoAttack',
                                landedHits: 100,
                                misses: 20,
                                totalDamage: 22000,
                                meanDamage: 220,
                                shareOfLandedHits: 0.8,
                            },
                            {
                                source: 'damageOverTime',
                                landedHits: 25,
                                misses: 0,
                                totalDamage: 2000,
                                meanDamage: 80,
                                shareOfLandedHits: 0.2,
                            },
                            // Nothing landed, so it has no mean and no row
                            {
                                source: '/abilities/maim',
                                landedHits: 0,
                                misses: 4,
                                totalDamage: 0,
                                meanDamage: null,
                                shareOfLandedHits: 0,
                            },
                        ],
                        swings: 100,
                        dotTicks: 25,
                        dotPerSwing: 0.25,
                    },
                    diagnosis: 'Sim over-credits your damage.',
                },
            ],
        };
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).toContain('Sim damage by source');
        expect(text()).toContain('Auto attack');
        expect(text()).toContain('Damage over time');
        // Share of landed hits and the mean each source lands for
        expect(text()).toContain('20.0%');
        // A ratio reads to two places, not as a percentage
        expect(text()).toContain('0.26 vs sim 0.10');
        // A source that never landed has no mean to print and is left out
        expect(text()).not.toContain('Maim');
    });

    test('a room type and a level with under 20 judged fights say so on screen', async () => {
        const thin = { judged: 7, verdict: 'too few to call' };
        labyrinthRoomLogs.simSource = {
            accuracy: async () => ({
                ...snapshot,
                rows: [row(200, { cohort: { judged: 7, clears: 1 }, likelihood: 0.001, verdict: 'too few to call' })],
                bySubject: [{ ...snapshot.bySubject[0], ...thin }],
            }),
        };
        labyrinthRoomLogs.expandedSubjects = new Set(['/skills/milking']);
        await labyrinthRoomLogs.renderAccuracy();
        expect(text().match(/too few to call \(7 of 20\)/g)).toHaveLength(2);
        // Nor is a chance of the record named, which would call it all the same
        expect(text()).not.toContain('p=');
    });

    test('one room type opening does not open the others', async () => {
        labyrinthRoomLogs.simSource = {
            accuracy: async () => ({
                ...snapshot,
                rows: [...snapshot.rows, row(200, { subjectHrid: '/skills/brewing', monster: 'brewing' })],
                bySubject: [
                    ...snapshot.bySubject,
                    { ...snapshot.bySubject[0], subjectHrid: '/skills/brewing', monster: 'brewing', levels: 1 },
                ],
            }),
        };
        labyrinthRoomLogs.expandedSubjects = new Set(['/skills/milking']);
        await labyrinthRoomLogs.renderAccuracy();

        expect(text()).toContain('Milking Lv.173');
        expect(text()).not.toContain('Brewing Lv.200');
    });
});

describe('the accuracy view keeps sim-model cohorts apart', () => {
    const snapshot = (summary) => ({
        rows: [
            {
                subjectHrid: '/monsters/mimic',
                kind: 'combat',
                monster: 'mimic',
                level: 252,
                attempts: 21,
                clears: 0,
                predicted: 0.244,
                cohort: { judged: 21, clears: 0, expected: 5.1, variance: 4 },
                observed: 0,
                low: 0,
                high: 0.15,
                likelihood: 0.003,
                verdict: 'sim too high',
                measured: null,
                timing: null,
                fightLength: null,
                rates: null,
            },
        ],
        summary: {
            buckets: 1,
            attempts: 21,
            clears: 0,
            judged: 21,
            judgedClears: 0,
            expected: 5.1,
            sd: 2,
            sigma: -2.5,
            contested: 1,
            contestedByChance: 0.3,
            ...summary,
        },
        bySubject: [],
        baselineAt: null,
        since: false,
    });

    const setup = async (snap) => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        labyrinthRoomLogs.view = 'accuracy';
        labyrinthRoomLogs.replayResult = null;
        labyrinthRoomLogs.expandedSubjects = new Set();
        labyrinthRoomLogs.simSource = { accuracy: async () => snap };
        await labyrinthRoomLogs.renderAccuracy();
    };

    const text = () => document.querySelector('.mwi-lab-logs-list').textContent;

    afterEach(() => {
        labFightRecorder.clearRecording();
    });

    test('with nothing judged the headline says so and claims nothing', async () => {
        await setup(snapshot({ judged: 0, judgedClears: 0, unjudged: 21, expected: null, sd: null, sigma: null }));
        expect(text()).toContain('21 not judged: no chance from the current sim');
        expect(text()).not.toContain('expected 5.1 clears');
    });

    test('the headline covers the judged fights and counts the others', async () => {
        await setup(snapshot({ judged: 10, judgedClears: 4, unjudged: 11, expected: 4.4, sd: 1.5, sigma: -0.3 }));
        expect(text()).toContain('Over the 10 it gave a chance at the time, the sim expected 4.4 clears');
        expect(text()).toContain('11 not judged');
    });

    test.each([
        ['all as expected', { judged: 8, judgedClears: 8, expected: 7.99 }, 'you got 8 — as expected.'],
        ['one sure room lost', { judged: 8, judgedClears: 7, expected: 7.99 }, 'you got 7 — 1.0 below.'],
    ])('rooms that were near certain are said to be, with no spread of 0.0: %s', async (_what, over, said) => {
        await setup(snapshot({ ...over, unjudged: 13, sd: 0.02, sigma: -0.5, nearCertain: true }));
        expect(text()).toContain(said);
        expect(text()).toContain('near certain of every one');
        expect(text()).not.toMatch(/0\.0 (sd|clears|above|below)/);
    });

    test('a fight length has no verdict on a few fights either', async () => {
        const few = snapshot(undefined);
        few.rows[0].fightLength = {
            predicted: 30,
            actual: 45,
            ratio: 1.5,
            fights: 2,
            low: 40,
            high: 50,
            verdict: 'too few to call',
        };
        await setup(few);
        expect(text()).toContain('ran 45s over 2 fightstoo few to call (2 of 20)');
    });

    const fight = (predicted, cleared) => ({
        monsterHrid: '/monsters/cyclops',
        roomLevel: 200,
        seconds: 40,
        outcome: cleared ? 'clear' : 'death',
        cleared,
        monsterMaxHp: 1000,
        monsterHpEnd: cleared ? 0 : 300,
        playerMaxHp: 500,
        playerHpStart: 500,
        playerHpEnd: cleared ? 200 : 0,
        predicted,
        rules: stampFor(afterPatchData()),
    });

    test('recorded fights with stored predictions draw the reliability bands', async () => {
        // Enough to be a reading rather than "too few to call"
        for (let i = 0; i < 10; i++) {
            labFightRecorder.noteAttempt(fight(0.8, true));
            labFightRecorder.noteAttempt(fight(0.8, false));
        }
        await setup(snapshot(undefined));

        expect(text()).toContain('Reliability — stored predictions vs outcomes');
        expect(text()).toContain('70–90%');
        expect(text()).toContain('expected 16.0');
        expect(text()).toContain('Brier');
    });

    test('a cohort too thin to judge says so instead of quoting a Brier score', () => {
        const current = (predicted, cleared) => ({
            ...fight(predicted, cleared),
            model: { fullKit: true },
            fingerprintVersion: FINGERPRINT_VERSION,
        });
        const card = labyrinthRoomLogs.renderReliability([current(0.8, true), current(0.8, false)]);

        expect(card.textContent).toContain('too few to call');
        expect(card.textContent).not.toContain('Brier');
    });

    test('a pool of pre-migration fights is not pooled to reach the bar', async () => {
        // Thirty fights of history, all from before the fingerprint learned
        // about combat levels, and two on the current one. The card reports
        // two — too few to call — and names what it set aside.
        const pool = [];
        for (let i = 0; i < 30; i++) {
            const stored = { ...fight(0.8, true), model: { fullKit: true, version: '3.0.0' }, complete: true };
            delete stored.fingerprintVersion;
            pool.push(stored);
        }
        const card = labyrinthRoomLogs.renderReliability([
            ...pool,
            { ...fight(0.8, true), model: { fullKit: true }, fingerprintVersion: FINGERPRINT_VERSION },
            { ...fight(0.8, false), model: { fullKit: true }, fingerprintVersion: FINGERPRINT_VERSION },
        ]);

        expect(card.textContent).toContain('2 monster fights with a stored prediction — too few to call');
        expect(card.textContent).toContain('30 older fights from a previous build fingerprint excluded');
        expect(card.textContent).not.toContain('Brier');
    });

    test('an unsimmed room filed as 0% by an older build is excluded and counted, not judged', () => {
        const preFix = (predicted, cleared) => ({
            ...fight(predicted, cleared),
            model: { fullKit: true, version: '3.61.2' },
            fingerprintVersion: FINGERPRINT_VERSION,
        });
        const pool = [];
        for (let i = 0; i < 25; i++) pool.push(preFix(0.95, true));
        for (let i = 0; i < 9; i++) pool.push(preFix(0, true));
        const card = labyrinthRoomLogs.renderReliability(pool);

        expect(card.textContent).toContain('25 monster fights with a stored prediction');
        expect(card.textContent).toContain(
            '9 older fights stored as 0% because their room had not been simmed excluded'
        );
    });

    test('the sanitized export is offered on the accuracy view, labelled for public bug reports', async () => {
        await setup(snapshot(undefined));
        expect(labyrinthRoomLogs.sanitizedButton.style.display).not.toBe('none');
        expect(labyrinthRoomLogs.sanitizedButton.title).toContain('public bug report');
    });
});

describe('marking a point to measure from', () => {
    const ROW = {
        subjectHrid: '/skills/milking',
        kind: 'skilling',
        monster: 'milking',
        level: 200,
        attempts: 2,
        clears: 1,
        predicted: 0.5,
        observed: 0.5,
        cohort: { judged: 2, clears: 1, expected: 1, variance: 0.5 },
        low: 0.1,
        high: 0.9,
        likelihood: 0.5,
        verdict: 'consistent',
        measured: null,
        timing: null,
        fightLength: null,
        rates: null,
    };

    const snapshot = (over = {}) => ({
        rows: [ROW],
        summary: {
            buckets: 1,
            attempts: 2,
            clears: 1,
            judged: 2,
            judgedClears: 1,
            expected: 1,
            sd: null,
            sigma: null,
            contested: 0,
            contestedByChance: 0,
        },
        bySubject: [],
        baselineAt: null,
        since: false,
        ...over,
    });

    let marked;
    let cleared;
    let asked;

    const setup = async (snap) => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        labyrinthRoomLogs.view = 'accuracy';
        labyrinthRoomLogs.sinceBaseline = false;
        marked = 0;
        cleared = 0;
        asked = [];
        labyrinthRoomLogs.simSource = {
            accuracy: async (options) => {
                asked.push(options);
                return snap;
            },
            markBaseline: async () => {
                marked += 1;
            },
            clearBaseline: async () => {
                cleared += 1;
            },
        };
        await labyrinthRoomLogs.renderAccuracy();
    };

    const text = () => document.querySelector('.mwi-lab-logs-list').textContent;
    const click = (label) => {
        const found = [...document.querySelectorAll('.mwi-lab-logs-list span')].find(
            (span) => span.textContent === label
        );
        found.click();
        return found;
    };

    test('is offered before there is one', async () => {
        await setup(snapshot());
        expect(text()).toContain('mark a point to measure from');
    });

    test('and marking one switches to the period since', async () => {
        await setup(snapshot());
        click('mark a point to measure from');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(marked).toBe(1);
        expect(labyrinthRoomLogs.sinceBaseline).toBe(true);
    });

    test('the view asks for the period it is showing', async () => {
        await setup(snapshot({ baselineAt: Date.now() }));
        expect(asked.at(-1)).toEqual({ since: false, earlier: false });

        labyrinthRoomLogs.sinceBaseline = true;
        await labyrinthRoomLogs.renderAccuracy();
        expect(asked.at(-1)).toEqual({ since: true, earlier: false });
    });

    test('both views are reachable from either', async () => {
        await setup(snapshot({ baselineAt: Date.now() }));
        expect(text()).toContain('show only since then');

        await setup(snapshot({ baselineAt: Date.now(), since: true }));
        expect(text()).toContain('show everything');
    });

    test('forgetting the mark leaves the record alone and returns to everything', async () => {
        await setup(snapshot({ baselineAt: Date.now(), since: true }));
        labyrinthRoomLogs.sinceBaseline = true;
        click('forget the mark');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(cleared).toBe(1);
        expect(labyrinthRoomLogs.sinceBaseline).toBe(false);
    });

    test('a period with nothing in it still offers a way back', async () => {
        // Otherwise the only escape from an empty view is a page reload
        await setup(snapshot({ rows: [], baselineAt: Date.now(), since: true }));

        expect(text()).toContain('Nothing recorded since the mark');
        expect(text()).toContain('show everything');
    });

    test('and Reset is still there, because it answers a different question', async () => {
        // Its own setup, not a previous test's: the label is only 'Reset' while
        // the accuracy tab is the one on screen, and the panel that carries the
        // button has to have been drawn at all
        await setup(snapshot({ baselineAt: Date.now() }));

        expect(labyrinthRoomLogs.clearButton.textContent).toBe('Reset');
    });
});

describe('the fight recorder path measures whole fights', () => {
    const context = () => ({
        runKey: 'run|10',
        roomKey: '2,3',
        floor: 10,
        room: { monsterHrid: '/monsters/cyclops', recommendedLevel: 200, entryCount: 1 },
    });

    // The full start snapshot, `new_battle` spelling: long field names,
    // players/monsters as arrays
    const newBattle = (monsterHp, over = {}) => ({
        players: [
            {
                currentHitpoints: 500,
                maxHitpoints: 500,
                atkCounter: 0,
                currentManapoints: 100,
                isPreparingAutoAttack: true,
            },
        ],
        monsters: [{ currentHitpoints: monsterHp, maxHitpoints: 14320, dmgCounter: 0, critCounter: 0 }],
        ...over,
    });

    // A battle_updated delta — sparse: either unit may be absent
    const tick = ({ player, monster, battleId = 1 }) => ({
        battleId,
        pMap: player ? { 0: player } : {},
        mMap: monster ? { 0: monster } : {},
    });
    const p = (cHP, atk = 1) => ({ cHP, mHP: 500, atkCounter: atk, cMP: 90 });
    const m = (cHP, dmg = 0, crit = 0) => ({ cHP, mHP: 14320, dmgCounter: dmg, critCounter: crit });

    let noted;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        labyrinthRoomLogs.labContext = context();
        labyrinthRoomLogs.inLabyrinthFight = () => true;
        labyrinthRoomLogs.simSource = null;
        labyrinthRoomLogs.roomData = null;
        labyrinthRoomLogs.activeSession = null;
        labyrinthRoomLogs.fight = null;
        labyrinthRoomLogs.sessions = [];
        noted = vi.spyOn(labFightRecorder, 'noteAttempt');
    });

    afterEach(() => {
        // The singleton remembers its fight between tests, which is right for
        // a recorder and wrong for a test
        labyrinthRoomLogs.fight = null;
        if (labyrinthRoomLogs.fightTimer) {
            clearTimeout(labyrinthRoomLogs.fightTimer);
            labyrinthRoomLogs.fightTimer = null;
        }
        labyrinthRoomLogs.flushReport();
        labyrinthRoomLogs.activeSession = null;
        labyrinthRoomLogs.sessions = [];
        labyrinthRoomLogs.labContext = null;
        labyrinthRoomLogs.simSource = null;
        delete labyrinthRoomLogs.inLabyrinthFight;
        noted.mockRestore();
        labFightRecorder.clearRecording();
        vi.useRealTimers();
    });

    test('the build is captured at fight opening rather than read after combat', () => {
        const replayInputs = vi.fn(() => ({ version: 1 }));
        labyrinthRoomLogs.simSource = { fingerprint: () => 'start-build', replayInputs };
        labyrinthRoomLogs.openFight(
            { roomKey: 'a', monsterHrid: '/monsters/fly' },
            {
                caughtStart: true,
                playerMaxHp: 100,
                playerHp: 100,
                monsterMaxHp: 100,
                monsterHp: 100,
            }
        );
        labyrinthRoomLogs.simSource.fingerprint = () => 'changed';
        expect(labyrinthRoomLogs.fight.fingerprint).toBe('start-build');
        expect(replayInputs).toHaveBeenCalledWith();
        expect(labyrinthRoomLogs.fight.replayInputs).toEqual({ version: 1 });
    });

    test('the opening hit between the snapshot and the first retained tick is counted', () => {
        // The reviewer's capture: monster spawns at 14320, the first retained
        // battle_updated already shows 14024 — a 296 opening hit the recorder
        // used to silently baseline away
        labyrinthRoomLogs.onNewBattle(newBattle(14_320));
        expect(labyrinthRoomLogs.fight.caughtStart).toBe(true);

        vi.setSystemTime(1_001_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(500, 1), monster: m(14_024, 1) }));
        vi.setSystemTime(1_040_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 2), monster: m(8_943, 2) }));
        labyrinthRoomLogs.resolveFight('stale');

        const attempt = noted.mock.calls.at(-1)[0];
        expect(attempt.monsterDamage).toBe(5_377); // 14320 − 8943, not 14024 − 8943
        expect(attempt.monsterHpStart).toBe(14_320);
        // Every point of endpoint damage was carried by the ticks
        expect(attempt.unattributedDealt).toBe(0);
        // The opening hit is attributed too, not only totalled
        expect(attempt.playerHits).toBe(2);
        expect(attempt.outcome).toBe('death');
        expect(attempt.complete).toBe(true);
        expect(attempt.resolveReason).toBe('stale');
    });

    describe('what the opening statement and the ability being cast decide', () => {
        const player = (over) => ({
            currentHitpoints: 1000,
            maxHitpoints: 1000,
            currentManapoints: 100,
            attackAttemptCounter: 1,
            combatDetails: { combatStats: { echo: 0.2 } },
            ...over,
        });
        const monsters = [{ currentHitpoints: 14_320, maxHitpoints: 14_320, attackAttemptCounter: 1 }];
        const you = (cHP, atkCounter, over) => ({ cHP, mHP: 1000, cMP: 90, atkCounter, dmgCounter: 0, ...over });
        const boss = (cHP, dmgCounter) => ({ ...m(cHP, dmgCounter), atkCounter: 1 });

        afterEach(() => {
            dataManager.getInitClientData = () => afterPatchData();
        });

        test('an Echo counts as a hit of the cast that landed, whatever is cast next', () => {
            labyrinthRoomLogs.onNewBattle({
                players: [player({ preparingAbilityHrid: '/abilities/puncture' })],
                monsters,
            });
            // One rise of the attack counter, two splats, and an auto-attack already on its way
            labyrinthRoomLogs.onBattleUpdated(
                tick({ player: you(1000, 2, { isAutoAtk: true }), monster: boss(13_320, 2) })
            );
            labyrinthRoomLogs.resolveFight('stale');

            expect(noted.mock.calls.at(-1)[0]).toMatchObject({ playerHits: 2, playerDotTicks: 0, playerDotDamage: 0 });
        });

        test('health spent on an opening Insanity is not damage taken', () => {
            dataManager.getInitClientData = () => ({
                abilityDetailMap: { '/abilities/insanity': { abilityEffects: [{ spendHpRatio: 0.3 }] } },
            });
            labyrinthRoomLogs.onNewBattle({
                players: [player({ preparingAbilityHrid: '/abilities/insanity' })],
                monsters,
            });
            labyrinthRoomLogs.onBattleUpdated(
                tick({ player: you(700, 2, { dmgCounter: 1 }), monster: boss(14_320, 0) })
            );
            labyrinthRoomLogs.resolveFight('stale');

            expect(noted.mock.calls.at(-1)[0].playerDamageTaken).toBe(0);
        });
    });

    test('consecutive new_battle snapshots split attempts even with an identical battleId', () => {
        // The labyrinth reuses battleId 1 for every retry, so the snapshot is
        // the only trustworthy boundary
        labyrinthRoomLogs.onNewBattle({ ...newBattle(14_320), battleId: 1 });
        vi.setSystemTime(1_005_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(400), monster: m(10_000, 1) }));

        vi.setSystemTime(1_010_000);
        labyrinthRoomLogs.onNewBattle({ ...newBattle(14_320), battleId: 1 });
        expect(noted).toHaveBeenCalledTimes(1);
        expect(noted.mock.calls[0][0].resolveReason).toBe('new_battle');

        // The second fight is seeded from its own snapshot, and the reset back
        // to full was not read as the first fight's healing
        expect(labyrinthRoomLogs.fight.caughtStart).toBe(true);
        expect(labyrinthRoomLogs.fight.prevMonsterHp).toBe(14_320);
        expect(labyrinthRoomLogs.fight.monsterHealed).toBe(0);

        vi.setSystemTime(1_015_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 1), monster: m(9_000, 1) }));
        labyrinthRoomLogs.resolveFight('stale');
        expect(noted).toHaveBeenCalledTimes(2);
        expect(noted.mock.calls[1][0].monsterDamage).toBe(5_320);
    });

    test('single-unit ticks advance the fight instead of being dropped', () => {
        labyrinthRoomLogs.onNewBattle(newBattle(14_320));

        vi.setSystemTime(1_001_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ monster: m(14_000, 1) })); // monster only
        expect(labyrinthRoomLogs.fight.grossDealt).toBe(320);

        vi.setSystemTime(1_002_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(450) })); // player only
        expect(labyrinthRoomLogs.fight.grossTaken).toBe(50);

        vi.setSystemTime(1_005_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 2), monster: m(9_000, 2) }));
        labyrinthRoomLogs.resolveFight('stale');

        const attempt = noted.mock.calls.at(-1)[0];
        expect(attempt.monsterDamage).toBe(5_320);
        expect(attempt.playerDamageTaken).toBe(500);
        // The monster-only tick's hit was attributed, not only totalled
        expect(attempt.playerHits).toBe(2);
        expect(attempt.unattributedDealt).toBe(0);
    });

    test('a fight joined mid-stream without a snapshot is marked incomplete', () => {
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(400), monster: m(9_000, 1) }));
        expect(labyrinthRoomLogs.fight.caughtStart).toBe(false);

        vi.setSystemTime(1_030_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 2), monster: m(5_000, 2) }));
        labyrinthRoomLogs.resolveFight('room_switch');

        const attempt = noted.mock.calls.at(-1)[0];
        expect(attempt.outcome).toBe('death'); // known ending
        expect(attempt.complete).toBe(false); // but not measured whole
        expect(attempt.monsterHpStart).toBe(9_000); // where it was first seen, not full
        expect(attempt.resolveReason).toBe('room_switch');
    });

    test('a page loaded mid-fight learns its room from the init payload, so the fight is watched', async () => {
        // No labyrinth_updated has arrived: only the init character data says
        // which room the character is standing in
        const { default: dataManager } = await import('../../core/data-manager.js');
        labyrinthRoomLogs.labContext = null;
        dataManager.characterData = {
            labyrinth: {
                isActive: true,
                currentFloor: 10,
                startedAt: 'run',
                pathData: JSON.stringify([{ x: 2, y: 3 }]),
                roomData: { 3: { 2: { monsterHrid: '/monsters/cyclops', recommendedLevel: 200, entryCount: 3 } } },
            },
        };
        try {
            labyrinthRoomLogs.seedFromCharacterData();
            expect(labyrinthRoomLogs.labContext).toMatchObject({ runKey: 'run|10', roomKey: '2,3' });
            expect(labyrinthRoomLogs.labContext.room.monsterHrid).toBe('/monsters/cyclops');

            // The tick heuristic opens the fight — late, and honest about it
            labyrinthRoomLogs.onBattleUpdated(tick({ player: p(400), monster: m(9_000, 1) }));
            expect(labyrinthRoomLogs.fight.caughtStart).toBe(false);
            vi.setSystemTime(1_030_000);
            labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 2), monster: m(5_000, 2) }));
            labyrinthRoomLogs.onNewBattle(newBattle(14_320)); // the retry files it
            expect(noted.mock.calls.at(-1)[0]).toMatchObject({ complete: false, resolveReason: 'new_battle' });

            // Seeding never overrides a context an update message has set
            dataManager.characterData.labyrinth.pathData = JSON.stringify([{ x: 0, y: 0 }]);
            labyrinthRoomLogs.seedFromCharacterData();
            expect(labyrinthRoomLogs.labContext.roomKey).toBe('2,3');
        } finally {
            delete dataManager.characterData;
        }
    });

    test('a fight cannot be opened from half a tick', () => {
        labyrinthRoomLogs.onBattleUpdated(tick({ monster: m(9_000, 1) }));
        expect(labyrinthRoomLogs.fight).toBeNull();
    });

    test('the retry gap after the last tick is not billed to the fight', () => {
        labyrinthRoomLogs.onNewBattle(newBattle(14_320));
        vi.setSystemTime(1_020_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 1), monster: m(9_000, 1) }));

        // Ticks stop; the stale timer files the fight 4 seconds later
        vi.advanceTimersByTime(4_000);

        const attempt = noted.mock.calls.at(-1)[0];
        expect(attempt.seconds).toBe(20); // last tick − snapshot, not +4s of silence
        expect(attempt.resolveReason).toBe('stale');
    });

    test('monster self-healing is recorded and reconciles the endpoints', () => {
        labyrinthRoomLogs.onNewBattle(newBattle(14_320));
        vi.setSystemTime(1_001_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(500, 1), monster: m(14_000, 1) }));
        vi.setSystemTime(1_002_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(500, 1), monster: m(14_100, 1) })); // heals 100
        vi.setSystemTime(1_010_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 2), monster: m(9_000, 2) }));
        labyrinthRoomLogs.resolveFight('stale');

        const attempt = noted.mock.calls.at(-1)[0];
        expect(attempt.monsterHealed).toBe(100);
        // Drops: 320 + 5100; endpoints: 14320 − 9000 + 100 healed — the same
        expect(attempt.monsterDamage).toBe(5_420);
        expect(attempt.unattributedDealt).toBe(0);
    });

    test('a prediction landing mid-fight is still captured on ordinary ticks', () => {
        labyrinthRoomLogs.onNewBattle(newBattle(14_320));
        labyrinthRoomLogs.simSource = { forecast: () => ({ clearChance: 0.42 }) };
        vi.setSystemTime(1_010_000);
        labyrinthRoomLogs.onBattleUpdated(tick({ player: p(0, 1), monster: m(9_000, 1) }));
        labyrinthRoomLogs.resolveFight('stale');

        expect(noted.mock.calls.at(-1)[0].predicted).toBe(0.42);
    });

    test('the captured forecast keeps the average fight length', () => {
        labyrinthRoomLogs.simSource = { forecast: () => ({ clearChance: 0.5, avgFightSeconds: 30 }) };
        expect(labyrinthRoomLogs.forecastFor('/monsters/cyclops', 200, 'combat').avgFightSeconds).toBe(30);
        labyrinthRoomLogs.simSource = { forecast: () => ({ clearChance: 0.5 }) };
        expect(labyrinthRoomLogs.forecastFor('/monsters/cyclops', 200, 'combat').avgFightSeconds).toBeNull();
    });

    test('unknown-outcome attempts stay out of the fight-length aggregate', () => {
        const recorded = [];
        labyrinthRoomLogs.simSource = { record: (entry) => recorded.push(entry) };
        labyrinthRoomLogs.reportRoomResult({
            subjectHrid: '/monsters/cyclops',
            roomLevel: 200,
            mode: 'combat',
            completed: false,
            startedAt: 0,
            endedAt: 60_000,
            xp: 0,
            actions: [
                { outcome: 'death', seconds: 40 },
                // Filed by a room switch mid-fight: its clock stopped early
                { outcome: 'unknown', seconds: 7, complete: false },
            ],
        });

        expect(recorded[0].fights).toBe(1);
        expect(recorded[0].fightSeconds).toBe(40);
        expect(recorded[0].fightSquares).toBe(1_600);
    });
});

describe('the capture button knows its three states', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        tick.status = { capturing: false, ticks: 0, seconds: 0, duplicatesDiscarded: 0, savedAt: null };
        tick.calls = [];
        labyrinthRoomLogs.ensurePanel();
    });

    test('idle: plain Capture, no discard on offer', () => {
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Capture');
        expect(labyrinthRoomLogs.captureDiscardButton.style.display).toBe('none');
    });

    test('recording: the tick count is live, not painted once and left', () => {
        tick.status = { ...tick.status, capturing: true, ticks: 12 };
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Stop & save (12)');

        // More ticks arrive; the next paint (the 1s refresh) must show them
        tick.status.ticks = 40;
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Stop & save (40)');
    });

    test('stopped holding an unsaved capture: Save is offered, and Discard appears', () => {
        // The auto-stop case — the monster changed or the time limit hit
        tick.status = { ...tick.status, capturing: false, ticks: 300 };
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Save capture (300)');
        expect(labyrinthRoomLogs.captureDiscardButton.style.display).not.toBe('none');
    });

    test('clicking Save downloads the held capture, which stays held — a Save click is not consent to start fresh over it', () => {
        tick.status = { ...tick.status, capturing: false, ticks: 300 };
        labyrinthRoomLogs.paintCapture();

        labyrinthRoomLogs.onCaptureClicked();

        expect(tick.calls).toContainEqual(['download']);
        expect(tick.calls.some(([what]) => what === 'start')).toBe(false);
        // Saved but still held: the button now offers the explicit discard,
        // not a plain Capture — a Save click alone never authorizes a fresh
        // start (see labTickCapture.heldTickCount).
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Discard & start new (300)');
    });

    test('Discard throws the held capture away deliberately', () => {
        tick.status = { ...tick.status, capturing: false, ticks: 300 };
        labyrinthRoomLogs.paintCapture();

        labyrinthRoomLogs.captureDiscardButton.click();

        expect(tick.calls).toContainEqual(['clear']);
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Capture');
    });

    test('an already-saved capture offers "Discard & start new", which discards it before arming a fresh one', () => {
        tick.status = { ...tick.status, capturing: false, ticks: 300, savedAt: 99 };
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.textContent).toBe('Discard & start new (300)');
        expect(labyrinthRoomLogs.captureDiscardButton.style.display).not.toBe('none');

        labyrinthRoomLogs.onCaptureClicked();
        // Discarded before the fresh one is armed — never both held at once
        expect(tick.calls).toContainEqual(['clear']);
        expect(tick.calls.some(([what]) => what === 'start')).toBe(true);
        expect(tick.calls.findIndex(([what]) => what === 'clear')).toBeLessThan(
            tick.calls.findIndex(([what]) => what === 'start')
        );
    });

    test('discarded repeats are reported where there is room — the title', () => {
        tick.status = { ...tick.status, capturing: true, ticks: 50, duplicatesDiscarded: 7 };
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.title).toContain('7 repeated ticks discarded');
    });

    test('another tab’s recovered-but-unrestored captures are named, not silently dropped', () => {
        tick.status = { ...tick.status, capturing: false, ticks: 300, otherRecoverableCount: 2 };
        labyrinthRoomLogs.paintCapture();
        expect(labyrinthRoomLogs.captureButton.title).toContain('+2 more recovered captures from another tab');
    });
});

describe('the pool tab browses what the recorder holds', () => {
    beforeEach(async () => {
        document.body.innerHTML = '';
        labyrinthRoomLogs.panel = null;
        labyrinthRoomLogs.expandedPoolGroups = new Set();
        labyrinthRoomLogs.poolAllGear = false;
        labyrinthRoomLogs.simSource = { fingerprint: () => 'fp-now' };
        labFightRecorder.clearRecording();
        await new Promise((resolve) => setTimeout(resolve, 0));
        storageMock.reset();
        labFightRecorder.forget();
        const base = {
            monsterName: 'Cyclops',
            roomLevel: 200,
            seconds: 50,
            outcome: 'death',
            cleared: false,
            monsterMaxHp: 10_000,
            monsterHpEnd: 6_000,
            playerMaxHp: 500,
            playerHpStart: 500,
            playerHpEnd: 0,
            monsterDamage: 4_000,
            playerDamageTaken: 500,
            complete: true,
            fingerprint: 'fp-now',
            rules: stampFor(afterPatchData()),
        };
        for (let i = 0; i < 4; i++) labFightRecorder.noteAttempt({ ...base, monsterHrid: '/monsters/cyclops' });
        labFightRecorder.noteAttempt({
            ...base,
            monsterHrid: '/monsters/dryad',
            monsterName: 'Dryad',
            fingerprint: 'fp-old',
        });
        labyrinthRoomLogs.ensurePanel();
        labyrinthRoomLogs.view = 'pool';
    });

    afterEach(() => {
        labFightRecorder.clearRecording();
        labyrinthRoomLogs.simSource = null;
        labyrinthRoomLogs.view = 'rooms';
        labyrinthRoomLogs.panel = null;
    });

    const listText = () => labyrinthRoomLogs.panel.querySelector('.mwi-lab-logs-list').textContent;

    test('this gear by default, with the group summary drawn', () => {
        labyrinthRoomLogs.render(false);
        const text = listText();
        expect(text).toContain('4 fights over 1 monster/level group');
        expect(text).toContain('Cyclops');
        expect(text).not.toContain('Dryad'); // other gear
        expect(text).toContain('win 0%');
        expect(text).toContain('complete 100%');
    });

    test('four losses is under the gate, so no near-miss line is drawn at all', () => {
        labyrinthRoomLogs.render(false);
        expect(listText()).not.toContain('losses end with the monster');
    });

    test('the fifth loss earns the near-miss line, normalised against the monster maximum', () => {
        labFightRecorder.noteAttempt({
            monsterHrid: '/monsters/cyclops',
            monsterName: 'Cyclops',
            roomLevel: 200,
            seconds: 50,
            outcome: 'death',
            cleared: false,
            monsterMaxHp: 10_000,
            monsterHpEnd: 6_000,
            playerMaxHp: 500,
            playerHpStart: 500,
            playerHpEnd: 0,
            complete: true,
            fingerprint: 'fp-now',
            rules: stampFor(afterPatchData()),
        });

        labyrinthRoomLogs.render(false);
        // 6000 of 10000 left, five times over
        expect(listText()).toContain('losses end with the monster at 60% median (n=5)');
    });

    test('the header says how much of the pool was measured whole, and what closed the rest', () => {
        labFightRecorder.noteAttempt({
            monsterHrid: '/monsters/cyclops',
            monsterName: 'Cyclops',
            roomLevel: 200,
            seconds: 50,
            outcome: 'death',
            cleared: false,
            monsterMaxHp: 10_000,
            monsterHpEnd: 6_000,
            playerMaxHp: 500,
            playerHpStart: 500,
            playerHpEnd: 0,
            monsterDamage: 4_000,
            playerDamageTaken: 500,
            complete: false,
            resolveReason: 'stale',
            fingerprint: 'fp-now',
        });

        labyrinthRoomLogs.render(false);
        const text = listText();

        expect(text).toContain('4 of 5 complete');
        expect(text).toContain('1 stale');
        // The four fixture fights carry no resolveReason at all, and are filed as
        // unknown rather than being attributed to whatever closed the fifth
        expect(text).toContain('4 unknown');
    });

    test('the gear toggle widens the scope to everything recorded', () => {
        labyrinthRoomLogs.poolAllGear = true;
        labyrinthRoomLogs.render(false);
        const text = listText();
        expect(text).toContain('5 fights over 2 monster/level groups');
        expect(text).toContain('Dryad');
    });

    test('expanding a group lists its recent attempts', () => {
        labyrinthRoomLogs.expandedPoolGroups.add('/monsters/cyclops:200:current');
        labyrinthRoomLogs.render(false);
        expect(listText()).toContain('lvl 200 · 50s');
    });

    test('the clear button hides on the pool view — its reset lives on Accuracy', () => {
        labyrinthRoomLogs.render(false);
        labyrinthRoomLogs.paintChrome();
        expect(labyrinthRoomLogs.clearButton.style.display).toBe('none');
    });

    test('Save pool hands the recorder the summary to embed', async () => {
        const spy = vi.spyOn(labFightRecorder, 'downloadRecording').mockReturnValue(true);
        labyrinthRoomLogs.render(false);
        const save = [...labyrinthRoomLogs.panel.querySelectorAll('button')].find((b) => b.textContent === 'Save pool');
        save.click();
        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        expect(spy.mock.calls[0][0].poolSummary.length).toBeGreaterThan(0);
        spy.mockRestore();
    });

    test('nothing recorded on this gear says so rather than drawing a blank', () => {
        labFightRecorder.clearRecording();
        labyrinthRoomLogs.render(false);
        expect(listText()).toContain('No fights recorded on this gear yet');
    });
});

describe('the room log survives a failed read and a second tab', () => {
    const LOG_KEY = 'labyrinthRoomLogs_char1';
    const stored = () => storageMock.storeFor('settings').get(LOG_KEY)?.sessions;
    const roomAt = (startedAt, over = {}) => room({ startedAt, endedAt: startedAt + 60_000, ...over });

    beforeEach(() => {
        storageMock.reset();
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
    });

    afterEach(() => {
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
        storageMock.reset();
    });

    test('a room is told apart by its run and the moment it began', () => {
        expect(sessionIdentity(roomAt(5))).toBe('run|15|5');
        expect(sessionIdentity({ runKey: 'x' })).toBeNull();
    });

    test('a load that cannot read storage keeps the rooms already in memory', async () => {
        labyrinthRoomLogs.sessions = [roomAt(1)];
        labyrinthRoomLogs.record.set({ sessions: labyrinthRoomLogs.sessions });
        storageMock.unavailable = true;

        await labyrinthRoomLogs.record.load();
        labyrinthRoomLogs.adoptMerged();

        expect(labyrinthRoomLogs.sessions).toHaveLength(1);
    });

    test('a save while storage is unreadable is skipped and what is stored stays', async () => {
        labyrinthRoomLogs.sessions = [roomAt(1)];
        await labyrinthRoomLogs.persist();
        expect(stored()).toHaveLength(1);

        storageMock.unavailable = true;
        labyrinthRoomLogs.sessions = [roomAt(2), ...labyrinthRoomLogs.sessions];
        expect(await labyrinthRoomLogs.persist()).toBe(false);

        storageMock.unavailable = false;
        expect(stored()).toHaveLength(1);
        expect(labyrinthRoomLogs.sessions).toHaveLength(2);
    });

    test('a save folds in rooms another tab stored meanwhile, newest first', async () => {
        labyrinthRoomLogs.sessions = [roomAt(1)];
        await labyrinthRoomLogs.persist();
        storageMock.storeFor('settings').set(LOG_KEY, { sessions: [roomAt(3), roomAt(1)] });

        labyrinthRoomLogs.sessions = [roomAt(2), roomAt(1)];
        await labyrinthRoomLogs.persist();

        expect(stored().map((s) => s.startedAt)).toEqual([3, 2, 1]);
        expect(labyrinthRoomLogs.sessions.map((s) => s.startedAt)).toEqual([3, 2, 1]);
    });

    test('once storage reads again the next save lands everything', async () => {
        storageMock.unavailable = true;
        labyrinthRoomLogs.sessions = [roomAt(1)];
        await labyrinthRoomLogs.persist();
        labyrinthRoomLogs.sessions = [roomAt(2), ...labyrinthRoomLogs.sessions];
        await labyrinthRoomLogs.persist();
        expect(stored()).toBeUndefined();

        storageMock.unavailable = false;
        labyrinthRoomLogs.sessions = [roomAt(3), ...labyrinthRoomLogs.sessions];
        await labyrinthRoomLogs.persist();

        expect(stored().map((s) => s.startedAt)).toEqual([3, 2, 1]);
    });

    test('a sync pull brings the other device rooms in, keeping the held room objects', async () => {
        const mine = roomAt(1);
        labyrinthRoomLogs.sessions = [mine];
        await labyrinthRoomLogs.persist();
        await labyrinthRoomLogs.record.load();
        const render = vi.spyOn(labyrinthRoomLogs, 'renderIfOpen').mockImplementation(() => {});
        storageMock.storeFor('settings').set(LOG_KEY, { sessions: [roomAt(3), roomAt(1)] });

        announceSyncPullApplied({ settings: [LOG_KEY] });
        await vi.waitFor(() => expect(labyrinthRoomLogs.sessions.map((s) => s.startedAt)).toEqual([3, 1]));

        expect(labyrinthRoomLogs.sessions[1]).toBe(mine);
        expect(render).toHaveBeenCalledTimes(1);
        // Nothing new, nothing redrawn
        announceSyncPullApplied({ settings: [LOG_KEY] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(render).toHaveBeenCalledTimes(1);
        render.mockRestore();
    });

    test('a sync pull merges a room attempts into the object the tab keeps', async () => {
        const attemptAt = (startedAt) => ({ startedAt, endedAt: startedAt + 5, actions: 3, successes: 2 });
        const mine = roomAt(1, { attempts: [attemptAt(10)] });
        labyrinthRoomLogs.sessions = [mine];
        await labyrinthRoomLogs.persist();
        await labyrinthRoomLogs.record.load();
        const render = vi.spyOn(labyrinthRoomLogs, 'renderIfOpen').mockImplementation(() => {});
        storageMock
            .storeFor('settings')
            .set(LOG_KEY, { sessions: [roomAt(1, { attempts: [attemptAt(10), attemptAt(20)] })] });

        announceSyncPullApplied({ settings: [LOG_KEY] });
        await vi.waitFor(() => expect(mine.attempts.map((a) => a.startedAt)).toEqual([10, 20]));

        expect(labyrinthRoomLogs.sessions[0]).toBe(mine);
        expect(render).toHaveBeenCalledTimes(1);
        render.mockRestore();
    });

    test('a sync pull brings late XP and a later end into a settled room, but not into the live one', async () => {
        const settled = roomAt(1, { xp: 100 });
        const live = roomAt(5, { xp: 10 });
        labyrinthRoomLogs.sessions = [live, settled];
        labyrinthRoomLogs.activeSession = live;
        await labyrinthRoomLogs.persist();
        await labyrinthRoomLogs.record.load();
        storageMock.storeFor('settings').set(LOG_KEY, {
            sessions: [roomAt(5, { xp: 999 }), roomAt(1, { xp: 700, endedAt: settled.endedAt + 1000 })],
        });

        announceSyncPullApplied({ settings: [LOG_KEY] });
        await vi.waitFor(() => expect(settled.xp).toBe(700));

        expect(settled.endedAt).toBe(1 + 60_000 + 1000);
        expect(live.xp).toBe(10);
        expect(labyrinthRoomLogs.sessions[1]).toBe(settled);
        labyrinthRoomLogs.activeSession = null;
    });

    test('a pull whose room-log read fails once still brings late XP into a settled room', async () => {
        const settled = roomAt(1, { xp: 100 });
        labyrinthRoomLogs.sessions = [settled];
        await labyrinthRoomLogs.persist();
        await labyrinthRoomLogs.record.load();
        storageMock.storeFor('settings').set(LOG_KEY, {
            sessions: [roomAt(1, { xp: 700, endedAt: settled.endedAt + 1000 })],
        });
        const realTryGet = storageMock.tryGet;
        let calls = 0;
        // The record's own load reads first; the refresh's probe then fails once
        storageMock.tryGet = async (...args) => (++calls === 2 ? null : realTryGet(...args));
        try {
            announceSyncPullApplied({ settings: [LOG_KEY] });
            await vi.waitFor(() => expect(settled.xp).toBe(700));
        } finally {
            storageMock.tryGet = realTryGet;
        }
        expect(labyrinthRoomLogs.sessions[0]).toBe(settled);
    });

    test('a pull that rolls a room at the attempt cap forward redraws the open panel', async () => {
        const attemptAt = (startedAt) => ({ startedAt, endedAt: startedAt + 1, actions: 1, successes: 1 });
        const full = Array.from({ length: 100 }, (_, i) => attemptAt(i + 1));
        const mine = roomAt(1, { attempts: full });
        labyrinthRoomLogs.sessions = [mine];
        await labyrinthRoomLogs.persist();
        await labyrinthRoomLogs.record.load();
        const render = vi.spyOn(labyrinthRoomLogs, 'renderIfOpen').mockImplementation(() => {});
        storageMock.storeFor('settings').set(LOG_KEY, {
            sessions: [roomAt(1, { attempts: [...full.slice(1), attemptAt(101)] })],
        });

        announceSyncPullApplied({ settings: [LOG_KEY] });
        await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));

        expect(mine.attempts).toHaveLength(100);
        expect(mine.attempts[99].startedAt).toBe(101);
        render.mockRestore();
    });

    test('the tab keeps its own room objects through a merge', async () => {
        const mine = roomAt(1);
        labyrinthRoomLogs.sessions = [mine];
        await labyrinthRoomLogs.persist();

        expect(labyrinthRoomLogs.sessions[0]).toBe(mine);
    });
});

describe('teardown is awaitable, so the switch waits for the log to land', () => {
    const LOG_KEY = 'labyrinthRoomLogs_char1';
    const stored = () => storageMock.storeFor('settings').get(LOG_KEY)?.sessions;

    beforeEach(() => {
        storageMock.reset();
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
    });

    afterEach(() => {
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
        storageMock.reset();
    });

    test('disable() does not resolve until the finalized session is written', async () => {
        // `disable()` finalizes the room in progress and persists it, but the
        // write goes through the record's save chain, so it lands a microtask
        // or two later. The registry's `disableAllFeatures()` only waits for a
        // teardown that hands back a promise; without one, a character switch
        // moves `currentCharacterId` while this save is still queued and
        // `characterKey()` files this character's labyrinth rooms under the
        // arriving character's key — rooms they never ran.
        labyrinthRoomLogs.sessions = [];
        labyrinthRoomLogs.activeSession = room({ startedAt: 1, endedAt: 0, cleared: true, mode: 'combat' });

        await labyrinthRoomLogs.disable();

        expect(stored()?.map((s) => s.startedAt)).toEqual([1]);
    });

    test('disable() leaves no experience-grace timer to fire into a torn-down feature', async () => {
        // `disable()` flushes the pending report early on, then finalizes the
        // room in progress — and finalizing schedules the XP grace timer that
        // holds a finished room back for a few seconds in case its experience
        // has not been credited yet. Scheduled during a teardown, that timer
        // outlives the feature: it fires into a disabled module, and on a
        // character switch it fires after `currentCharacterId` has moved, so
        // the departing character's room is recorded against the arriving
        // character's sim record. There is no grace left to wait for once the
        // feature is going away, so the room is reported now instead.
        vi.useFakeTimers();
        const recorded = [];
        labyrinthRoomLogs.simSource = { record: (entry) => recorded.push(entry) };
        labyrinthRoomLogs.activeSession = room({
            subjectHrid: '/monsters/cyclops',
            roomLevel: 200,
            mode: 'combat',
            startedAt: 1,
            endedAt: 0,
            cleared: true,
            actions: [],
        });

        await labyrinthRoomLogs.disable();

        // Reported by the teardown itself, while the departing character is
        // still the current one
        expect(recorded).toHaveLength(1);
        expect(labyrinthRoomLogs.reportTimer).toBeNull();
        expect(labyrinthRoomLogs.pendingReport).toBeNull();

        // ...and nothing is left to go off afterwards
        vi.advanceTimersByTime(10 * 1000);
        expect(recorded).toHaveLength(1);

        vi.useRealTimers();
        labyrinthRoomLogs.simSource = null;
    });

    test('a character switch reports the last room through the source, then drops it', async () => {
        // The registry disables the calculator before Room Logs. The calculator
        // retires the source rather than clearing it, so this disable() still
        // has something to record the departing character's final room with.
        const recorded = [];
        labyrinthRoomLogs.useSimSource({ record: (entry) => recorded.push(entry) });
        labyrinthRoomLogs.isInitialized = true;
        labyrinthRoomLogs.activeSession = room({
            subjectHrid: '/monsters/cyclops',
            roomLevel: 200,
            mode: 'combat',
            startedAt: 1,
            endedAt: 0,
            cleared: true,
            actions: [],
        });

        labyrinthRoomLogs.retireSimSource();
        expect(labyrinthRoomLogs.simSource).not.toBeNull();
        await labyrinthRoomLogs.disable();

        expect(recorded).toHaveLength(1);
        expect(labyrinthRoomLogs.simSource).toBeNull();
    });

    test('a character switch has the source forget its record only after the final report lands', async () => {
        const order = [];
        labyrinthRoomLogs.useSimSource({
            record: async () => {
                await Promise.resolve();
                order.push('record');
            },
            forget: () => order.push('forget'),
        });
        labyrinthRoomLogs.isInitialized = true;
        labyrinthRoomLogs.activeSession = room({
            subjectHrid: '/monsters/cyclops',
            roomLevel: 200,
            mode: 'combat',
            startedAt: 1,
            endedAt: 0,
            cleared: true,
            actions: [],
        });
        labyrinthRoomLogs.retireSimSource();
        await labyrinthRoomLogs.disable();
        expect(order).toEqual(['record', 'forget']);
    });

    test('disabling the log alone does not make a live source forget its record', async () => {
        const forget = vi.fn();
        labyrinthRoomLogs.useSimSource({ record: () => {}, forget });
        labyrinthRoomLogs.isInitialized = true;
        await labyrinthRoomLogs.disable();
        expect(forget).not.toHaveBeenCalled();
    });

    test('retiring a source while the log is already down drops it at once', () => {
        labyrinthRoomLogs.useSimSource({ record: () => {} });
        labyrinthRoomLogs.isInitialized = false;
        labyrinthRoomLogs.retireSimSource();
        expect(labyrinthRoomLogs.simSource).toBeNull();
    });

    test('disabling the log alone keeps the calculator source for the next enable', async () => {
        const source = { record: () => {} };
        labyrinthRoomLogs.useSimSource(source);
        await labyrinthRoomLogs.disable();
        expect(labyrinthRoomLogs.simSource).toBe(source);
        labyrinthRoomLogs.simSource = null;
    });

    test('disable() forgets the accuracy snapshot and the replay verdict', async () => {
        // Both are readings of one character's fight record. `exportAccuracy`
        // and `exportSanitized` fall back to `lastAccuracy` when no accuracy
        // view has been drawn, and the sanitized export stamps the *current*
        // character's identity onto whatever it exports — so a snapshot that
        // survives a character switch is filed as the arriving character's own
        // fights. The replay verdict is drawn at the top of the accuracy view
        // for the same reason.
        labyrinthRoomLogs.lastAccuracy = { rows: [{ subjectHrid: '/monsters/cyclops' }], summary: {} };
        labyrinthRoomLogs.replayResult = { rows: [], divergence: 0.4 };

        await labyrinthRoomLogs.disable();

        expect(labyrinthRoomLogs.lastAccuracy).toBeNull();
        expect(labyrinthRoomLogs.replayResult).toBeNull();
    });
});

describe('the sync merge keeps this device’s log size out of the upload', () => {
    const sessions = (from, count) =>
        Array.from({ length: count }, (_, index) => ({ runKey: 'run', startedAt: from + index }));

    test('a pull trims to this device’s setting; an upload keeps every session either side has', async () => {
        await import('./labyrinth-room-logs.js');
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const registration = mergeForKey('settings', 'labyrinthRoomLogs_c1');
        // This device keeps the default 120; the gist came from one keeping 500
        const local = { sessions: sessions(1, 20) };
        const gist = { sessions: sessions(1000, 480) };

        expect(registration.merge(local, gist).sessions).toHaveLength(120);
        expect(registration.merge(local, gist, { forUpload: true }).sessions).toHaveLength(500);
    });

    test('a Clear reaches a gist holding more than 500 pre-clear rooms', async () => {
        await import('./labyrinth-room-logs.js');
        const { mergeForUpload } = await import('../sync/sync-payload.js');
        const payloadOf = (log) =>
            JSON.stringify({
                formatVersion: 1,
                exportedAt: 'x',
                syncScope: 'everything',
                stores: { settings: { labyrinthRoomLogs_c1: log } },
            });
        // Two devices' unions left the gist past any one log's size
        const gist = { sessions: sessions(1000, 700) };
        const cleared = { sessions: [], clearedAt: 1_000_000 };
        // This device moved since the exchange; the gist did not
        const { wholeKeyHashes } = await import('../sync/sync-payload.js');
        const baseline = wholeKeyHashes(payloadOf(gist));

        const { text } = mergeForUpload(payloadOf(cleared), payloadOf(gist), baseline);

        const uploaded = JSON.parse(text).stores.settings.labyrinthRoomLogs_c1;
        expect(uploaded.sessions).toEqual([]);
        expect(uploaded.clearedAt).toBe(1_000_000);
    });

    test('a push over this device’s cap reports the log, and one with nothing extra on the gist does not', async () => {
        await import('./labyrinth-room-logs.js');
        const { trimmedRegisteredKeys } = await import('../sync/sync-payload.js');
        const payloadOf = (log) =>
            JSON.stringify({
                formatVersion: 1,
                exportedAt: 'x',
                syncScope: 'everything',
                stores: { settings: { labyrinthRoomLogs_c1: log } },
            });
        const local = payloadOf({ sessions: sessions(1, 20) });
        const gist = payloadOf({ sessions: sessions(1000, 480) });
        expect(trimmedRegisteredKeys(local, gist)).toEqual([
            { store: 'settings', key: 'labyrinthRoomLogs_c1', label: 'Labyrinth room logs' },
        ]);
        // Both sides hold the same 500 sessions: a push keeps them all, whatever the cap says
        const same = payloadOf({ sessions: sessions(1000, 500) });
        expect(trimmedRegisteredKeys(same, same)).toEqual([]);
    });
});

describe('Clear survives a sync pull', () => {
    const LOG_KEY = 'labyrinthRoomLogs_char1';
    const rm = (startedAt, endedAt = startedAt + 1000) => ({ runKey: 'r', startedAt, endedAt });
    const pull = (local, incoming) => mergeForKey('settings', LOG_KEY).merge(local, incoming);
    const starts = (record) => (record?.sessions || []).map((r) => r.startedAt);

    beforeEach(() => {
        storageMock.reset();
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
    });

    afterEach(() => {
        labyrinthRoomLogs.record.reset();
        labyrinthRoomLogs.sessions = [];
        storageMock.reset();
    });

    test('a pull of the pre-clear gist copy does not bring the rooms back', async () => {
        labyrinthRoomLogs.sessions = [rm(1000), rm(2000)];
        await labyrinthRoomLogs.persist();
        const gist = structuredClone(storageMock.storeFor('settings').get(LOG_KEY));
        expect(starts(gist).sort()).toEqual([1000, 2000]);

        labyrinthRoomLogs.clearLogs();
        await labyrinthRoomLogs.record.flushed();
        const local = storageMock.storeFor('settings').get(LOG_KEY);
        expect(local.sessions).toEqual([]);
        expect(local.clearedAt).toBeGreaterThan(0);

        const merged = pull(local, gist);
        expect(merged.sessions).toEqual([]);
        expect(merged.clearedAt).toBe(local.clearedAt);
        // The device that never cleared takes the clear too
        expect(pull(gist, local).sessions).toEqual([]);
    });

    test('a persist after the clear keeps the epoch and the next room is stored', async () => {
        labyrinthRoomLogs.sessions = [rm(1000)];
        await labyrinthRoomLogs.persist();
        labyrinthRoomLogs.clearLogs();
        await labyrinthRoomLogs.record.flushed();
        const clearedAt = storageMock.storeFor('settings').get(LOG_KEY).clearedAt;

        labyrinthRoomLogs.sessions = [rm(clearedAt + 5000)];
        await labyrinthRoomLogs.persist();

        const stored = storageMock.storeFor('settings').get(LOG_KEY);
        expect(stored.clearedAt).toBe(clearedAt);
        expect(starts(stored)).toEqual([clearedAt + 5000]);
    });

    test('a room finished after the clear syncs both ways', () => {
        const CLEAR = 5000;
        const cleared = { sessions: [], clearedAt: CLEAR };
        const peer = { sessions: [rm(1000), rm(6000)] };

        expect(starts(pull(cleared, peer))).toEqual([6000]);
        expect(starts(pull(peer, cleared))).toEqual([6000]);
        expect(starts(pull(peer, { sessions: [rm(7000)], clearedAt: CLEAR }))).toEqual([7000, 6000]);
        // A room begun before the clear but finished after it is a post-clear room
        expect(starts(pull(cleared, { sessions: [rm(4000, 5500)] }))).toEqual([4000]);
        // The upload fold (uncapped) carries the clear too
        const forUpload = mergeForKey('settings', LOG_KEY).merge(cleared, peer, { forUpload: true });
        expect(starts(forUpload)).toEqual([6000]);
        expect(forUpload.clearedAt).toBe(CLEAR);
    });

    test('an older-build record without the cleared marker merges as before', () => {
        const merged = pull({ sessions: [rm(1000)] }, { sessions: [rm(2000)] });
        expect(starts(merged)).toEqual([2000, 1000]);
        expect(merged.clearedAt).toBeUndefined();
    });
});

test('a room one device stamped with its rules and another did not is one room after a merge', () => {
    const { merge } = mergeForKey('settings', 'labyrinthRoomLogs_char1');
    const stamped = room({ rules: stampFor(afterPatchData()), rulesSighting: 'x' });
    for (const [mine, theirs] of [
        [stamped, room()],
        [room(), stamped],
    ]) {
        const merged = merge({ sessions: [mine] }, { sessions: [theirs] });
        expect(merged.sessions).toHaveLength(1);
    }
});

describe('the accuracy card heading', () => {
    test('one fight over one room reads in the singular', () => {
        const card = labyrinthRoomLogs.renderAccuracySummary({ attempts: 1, buckets: 1 });
        expect(card.firstChild.textContent).toBe('1 fight over 1 monster/level room');
    });
});
