/**
 * @vitest-environment happy-dom
 *
 * Every reader of recorded labyrinth fights, across the patch the live server took on 2026-12-24.
 *
 * Each is reached the way the panel reaches it, on a pool that holds fights from before the patch, from after it and
 * from the minute of the restart: none may count the first or the last toward a reading of the simulator, and each
 * has to say how many it left out.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { afterPatchData, beforePatchData, savedBuild, stampFor } from '../../__fixtures__/labyrinth-rules.js';

const world = vi.hoisted(() => ({
    clientData: null,
    character: 'char1',
    records: new Map(),
    runs: [],
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 1100 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.character,
        getCurrentCharacterName: () => `Name ${world.character}`,
        getCurrentCharacterGameMode: () => 'standard',
        getSkills: () => null,
        getInitClientData: () => world.clientData,
        characterData: null,
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => world.records.get(key) ?? fallback,
        getJSON: async () => null,
        setJSON: async () => true,
        tryGet: async (key) => {
            const value = structuredClone(world.records.get(key));
            return value === undefined ? { found: false, value: null } : { found: true, value };
        },
        set: async (key, value) => {
            world.records.set(key, structuredClone(value));
            return true;
        },
        delete: async (key) => world.records.delete(key),
        getAllKeys: async () => [...world.records.keys()],
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: async () => null,
}));
vi.mock('./labyrinth-tick-capture.js', () => ({
    default: {
        captureStatus: () => ({ capturing: false, ticks: 0 }),
        isCapturing: () => false,
        heldTickCount: () => 0,
        stopCapture: () => {},
        forgetForCharacterSwitch: () => {},
    },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => ({}),
    buildPlayerDTO: () => ({ hrid: 'player1' }),
    getLabyrinthMonsters: () => [],
    getCommunityBuffs: () => ({}),
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    getMaxWorkers: vi.fn(() => 1),
    runLabyrinthSimulation: async (options) => {
        world.runs.push(options);
        return { simulatedTime: 20e9, labyAttemptCount: 1, encounters: 1 };
    },
    runBlindBuffProbe: async () => [],
    runPlayerStatProbe: async () => null,
    cancelSimulation: () => {},
}));

import storage from '../../core/storage.js';
import recorder, { mergeAttempts } from './labyrinth-fight-recorder.js';
import { labyrinthRoomLogs as logs } from './labyrinth-room-logs.js';
import { simCacheMethods } from './labyrinth-sim-cache.js';
import { FINGERPRINT_VERSION } from './labyrinth-fingerprint.js';
import { outcomeMethods } from './labyrinth-outcomes.js';
import { pastFightMethods } from './labyrinth-past-fights.js';
import { countingRules, labyrinthRulesNow, rulesStamp } from './labyrinth-rules.js';

const PATCH = Date.parse('2026-12-24T02:15:00Z');
const NOW = PATCH + 7_200_000;
const KEY = 'labyrinthFightRecorder_char1';
const OLDER = (count) => `${count} fight${count === 1 ? '' : 's'} from before the patch not counted`;

const build = savedBuild();
/** Fights as the recorder stored them before it stamped the rules */
const fights = (count, startedAt, over = {}) =>
    Array.from({ length: count }, (_, index) => ({
        recordId: `${startedAt}-${index}`,
        monsterHrid: '/monsters/cyclops',
        monsterName: 'Cyclops',
        roomLevel: 200,
        seconds: 20,
        battleStartedAt: startedAt + index * 30_000,
        resolvedAt: startedAt + index * 30_000 + 20_000,
        outcome: 'clear',
        complete: true,
        cleared: true,
        monsterMaxHp: 1000,
        monsterHpEnd: 0,
        playerMaxHp: 100,
        playerHpStart: 100,
        playerHpEnd: 50,
        predicted: 0.8,
        model: { fullKit: true, version: '3.103.0' },
        fingerprintVersion: FINGERPRINT_VERSION,
        fingerprint: 'gear',
        replayInputs: build,
        ...over,
    }));
const before = (count, over) => fights(count, PATCH - 86_400_000, over);
const spanning = () => fights(1, PATCH - 10_000);
const after = (count, over) => fights(count, PATCH + 60_000, over);

const snapshot = (over = {}) => ({
    rows: [
        {
            subjectHrid: '/monsters/cyclops',
            kind: 'combat',
            monster: 'cyclops',
            level: 200,
            attempts: 4,
            clears: 1,
            predicted: 0.5,
            cohort: { judged: 4, clears: 2, expected: 2, variance: 1 },
            observed: 0.25,
            low: 0,
            high: 0.6,
            likelihood: 0.3,
            verdict: 'consistent',
        },
    ],
    summary: { buckets: 1, attempts: 4, clears: 1, judged: 4, judgedClears: 1, expected: 2, sd: 1, sigma: -1 },
    bySubject: [],
    baselineAt: null,
    since: false,
    earlier: false,
    leftOut: { older: 212, unknown: 0, text: OLDER(212) },
    ...over,
});

let context;
let accuracy;
let downloads;

const load = async (entries) => {
    world.records.set(KEY, { clearedAt: 0, entries });
    recorder.forget();
    await recorder.load();
};
const listText = () => logs.panel.querySelector('.mwi-lab-logs-list').textContent;

beforeEach(async () => {
    window.happyDOM.setURL('https://www.milkywayidle.com/game');
    vi.setSystemTime(NOW);
    world.clientData = afterPatchData();
    world.records.clear();
    world.runs = [];
    downloads = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
        downloads.push(blob);
        return 'blob:test';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    context = {
        ...simCacheMethods,
        _snapshotContentFingerprint: () => 'gear',
        getSimHours: () => 1,
        getSimStopRule: () => ({ maxTrials: 10 }),
    };
    accuracy = vi.fn(async (options = {}) => snapshot({ earlier: !!options.earlier }));
    logs.useSimSource({
        fingerprint: () => 'gear',
        accuracy,
        replay: () => context.replayRecordedFights(),
        replayCohorts: () => context.replayCohortOptions(),
    });
    logs.poolAllGear = false;
    logs.ensurePanel();
});
afterEach(async () => {
    await logs.disable();
    for (const timer of logs._buttonFlashes?.values() || []) clearTimeout(timer);
    logs._buttonFlashes?.clear();
    document.body.textContent = '';
    window.happyDOM.setURL('about:blank');
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('a fight is stamped as it opens', () => {
    const open = () =>
        logs.openFight(
            {
                roomKey: 'a',
                monsterHrid: '/monsters/cyclops',
                monsterName: 'Cyclops',
                roomLevel: 200,
                startedAt: NOW,
                actions: [],
            },
            { caughtStart: true, playerMaxHp: 100, playerHp: 100, monsterMaxHp: 100, monsterHp: 100 }
        );

    test('with the rules loaded then, though the data is swapped before it ends', async () => {
        await load([]);
        world.clientData = beforePatchData();
        open();
        world.clientData = afterPatchData();
        logs.fight.playerHpFraction = 0;
        logs.fight.lastTickAt = logs.fight.battleStartedAt + 20_000;
        logs.resolveFight('stale');

        const [recorded] = recorder.recordedAttempts();
        expect(recorded.rules).toMatchObject({
            server: 'live',
            era: 'before',
            gameVersion: 'v1.20260927.0',
            dataVersion: '2026-11-28T19:47:26Z',
        });
        expect(recorded.rules.room).toMatch(/^1:/);
    });

    test('with nothing while no game data is loaded, so its time has to place it', async () => {
        await load([]);
        world.clientData = null;
        open();
        logs.fight.playerHpFraction = 0;
        logs.fight.lastTickAt = logs.fight.battleStartedAt + 20_000;
        logs.resolveFight('stale');
        expect(recorder.recordedAttempts()[0]).not.toHaveProperty('rules');
    });
});

describe('the replay check', () => {
    test('simulates only the fights under the current rules, and says how many it left out', async () => {
        await load([...before(9), ...spanning(), ...after(3)]);
        const result = await context.replayRecordedFights();

        expect(result.groups.map((group) => group.fights)).toEqual([3]);
        expect(result.diagnostics.excluded).toMatchObject({ rules: { older: 9, earlierVersion: 0, unknown: 1 } });
        const text = logs.renderReplayResult(result).textContent;
        expect(text).toContain(OLDER(9));
        expect(text).toContain('1 fight not counted');
    });

    test('with too few since the patch it says so and offers the old results under their own name', async () => {
        await load([...before(9), ...after(1)]);
        const result = await context.replayRecordedFights();

        expect(world.runs).toHaveLength(0);
        const text = logs.renderReplayResult(result).textContent;
        expect(text).toContain('Too few fights under the current game rules');
        expect(text).toContain('Before the patch (old rules, not compared with the sim)');
        expect(text).toContain('Cyclops lvl 200: cleared 9 of 9, 20.0s a fight');
    });

    test('the cohort picker offers none of the old fights', async () => {
        await load([...before(9), ...after(3)]);
        logs.cohortChoices = await context.replayCohortOptions();

        expect(logs.cohortChoices.cohorts.map((cohort) => cohort.fights)).toEqual([3]);
        expect(logs.renderCohortPicker().textContent).toContain(OLDER(9));

        await load(before(9));
        logs.cohortChoices = await context.replayCohortOptions();
        expect(logs.cohortChoices.cohorts).toEqual([]);
        expect(logs.renderCohortPicker().textContent).toContain(OLDER(9));
    });

    test('a tab still on the old game data compares nothing and says to reload', async () => {
        world.clientData = beforePatchData();
        await load([...before(9), ...after(3)]);
        const result = await context.replayRecordedFights();
        expect(world.runs).toHaveLength(0);
        expect(logs.renderReplayResult(result).textContent).toContain('reload it');
    });
});

describe('the accuracy view', () => {
    const draw = async () => {
        logs.view = 'accuracy';
        await logs.renderAccuracy();
        return listText();
    };

    test('the reliability card measures the current rules and offers the old figure apart from them', async () => {
        await load([...before(25), ...after(3, { cleared: false, outcome: 'death' })]);
        const text = await draw();
        expect(text).toContain('3 monster fights with a stored prediction — too few to call');
        expect(text).toContain(
            'Before the patch (old rules, not the sim now): 25 fights, expected 20.0 clears, got 25'
        );
        expect(text).toContain(OLDER(25));
    });

    test('with enough since the patch the old figure is gone and the count of them stays', async () => {
        await load([...before(25), ...after(20)]);
        const text = await draw();
        expect(text).toContain(OLDER(25));
        expect(text).not.toContain('Before the patch (old rules');
    });

    test('a thin reading says it is one, and the old fights are a press away and labeled', async () => {
        const text = await draw();
        expect(text).toContain('Too few to call yet: 4 judged under the current game rules, of the 20');
        expect(text).toContain(OLDER(212));

        const show = [...logs.panel.querySelectorAll('span')].find((el) => el.textContent === 'show them on their own');
        show.click();
        await vi.waitFor(() => expect(listText()).toContain('Older fights: 4 fights'));
        expect(accuracy).toHaveBeenLastCalledWith({ since: false, earlier: true });
        expect(listText()).toContain('Old game rules, judged by what was predicted at the time');
        expect(listText()).toContain('show the current rules');
    });

    test('nothing counted since the patch says so, with the way to the old fights', async () => {
        accuracy.mockImplementation(async () => snapshot({ rows: [] }));
        const text = await draw();
        expect(text).toContain('No fights counted under the current game rules yet');
        expect(text).toContain(OLDER(212));
        expect(text).toContain('show them on their own');
    });

    test('the exported file separates them and names the rules it was read under', async () => {
        await load([...before(9), ...spanning(), ...after(3)]);
        await logs.exportSanitized();
        const file = JSON.parse(await downloads.at(-1).text());
        expect(file.attempts).toHaveLength(13);
        expect(file.reliability).toMatchObject({ olderRulesExcluded: 9, unknownRulesExcluded: 1, count: 3 });
        expect(file.rules).toMatchObject({ server: 'live', era: 'constellation', gameVersion: 'v1.20261223.0' });
        expect(file.leftOut.older).toBe(212);
    });

    test('the copied report says which rules it covers', async () => {
        let copied = '';
        vi.stubGlobal('navigator', { clipboard: { writeText: async (text) => (copied = text) } });
        await logs.exportAccuracy();
        expect(copied).toContain(`Current game rules only: ${OLDER(212)}`);

        logs.lastAccuracy = snapshot({ earlier: true });
        await logs.exportAccuracy();
        expect(copied).toContain('EARLIER RULES');
        vi.unstubAllGlobals();
    });
});

test('the pool keeps every fight on show, the old ones in rows of their own', async () => {
    await load([...before(9), ...spanning(), ...after(3)]);
    logs.view = 'pool';
    logs.render(false);
    const text = listText();
    expect(text).toContain('13 fights');
    expect(text).toContain('Cyclops · lvl 200 · before the patch9/9');
    expect(text).toContain('Cyclops · lvl 200 · rules not known1/1');
    expect(text).toContain('Cyclops · lvl 2003/3');
    expect(text).toContain(OLDER(9));
});

test('a stamped fight is read by its stamp and not by its time', async () => {
    const rules = stampFor(afterPatchData(), { monsterHrid: '/monsters/cyclops', replayInputs: build });
    await load([...before(3, { rules }), ...after(3)]);
    const result = await context.replayRecordedFights();
    expect(result.groups.map((group) => group.fights)).toEqual([6]);
});

describe('fights from after the patch that carry no stamp', () => {
    const stored = () => world.records.get(KEY).entries;
    const NEXT = '2026-12-30T10:00:00.123456789Z';

    test('are stamped as the pool is read, and still count once the game data is rebuilt', async () => {
        await load([...before(9), ...spanning(), ...after(3)]);
        await vi.waitFor(() => expect(stored().filter((entry) => entry.rules)).toHaveLength(3));
        expect(stored()).toHaveLength(13);
        // Told apart from one taken as a fight opened, and still so after a merge with a copy that has none
        const { entries } = mergeAttempts(after(3), stored());
        expect(entries.filter((entry) => entry.rules?.inferred)).toHaveLength(3);

        world.clientData = afterPatchData({ versionTimestamp: NEXT });
        await load(structuredClone(stored()));
        const result = await context.replayRecordedFights();
        expect(result.groups.map((group) => group.fights)).toEqual([3]);
        expect(result.diagnostics.excluded.rules).toEqual({ older: 9, earlierVersion: 0, unknown: 1 });
    });

    test('are stamped later when the game data was not there at the time', async () => {
        world.clientData = null;
        await load(after(3));
        expect(recorder.recordedAttempts().some((entry) => entry.rules)).toBe(false);
        world.clientData = afterPatchData();
        await recorder.load();
        expect(recorder.recordedAttempts().every((entry) => entry.rules)).toBe(true);
    });

    test('cost one write, and none when every fight has its stamp', async () => {
        const update = vi.spyOn(storage, storage.update ? 'update' : 'set');
        await load(after(3));
        await vi.waitFor(() => expect(stored().every((entry) => entry.rules)).toBe(true));
        expect(update).toHaveBeenCalledTimes(1);
        await load(structuredClone(stored()));
        await recorder.load();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(update).toHaveBeenCalledTimes(1);
    });

    test('are left alone when the character changed while the pool was read', async () => {
        world.records.set(KEY, { clearedAt: 0, entries: after(3) });
        recorder.forget();
        const loading = recorder.load();
        world.character = 'char2';
        await loading;
        await new Promise((resolve) => setTimeout(resolve, 0));
        world.character = 'char1';
        expect(world.records.has('labyrinthFightRecorder_char2')).toBe(false);
        expect(stored().some((entry) => entry.rules)).toBe(false);
    });
});

test('fights from another release since the patch are not called older than the patch', async () => {
    const rules = { ...stampFor(afterPatchData(), { monsterHrid: '/monsters/cyclops' }), gameVersion: 'v1.20261230.0' };
    world.clientData = afterPatchData({ versionTimestamp: '2026-12-30T10:00:00.123456789Z' });
    await load(after(9, { rules }));
    const result = await context.replayRecordedFights();
    const text = logs.renderReplayResult(result).textContent;
    expect(text).toContain('9 fights from an earlier game version not counted');
    expect(text).toContain('From an earlier game version (old rules, not compared with the sim)');
    expect(text).not.toContain('efore the patch');
});

test('Export says what the panel says when every fight is left out', async () => {
    accuracy.mockImplementation(async () => snapshot({ rows: [] }));
    logs.view = 'accuracy';
    await logs.renderAccuracy();
    await logs.exportAccuracy();
    expect(logs.exportButton.textContent).toBe('No fights counted under the current game rules yet');
    expect(listText()).toContain(logs.exportButton.textContent);

    accuracy.mockImplementation(async () =>
        snapshot({ rows: [], leftOut: { older: 0, earlierVersion: 0, unknown: 0 } })
    );
    await logs.exportAccuracy();
    expect(logs.exportButton.textContent).toBe('Nothing recorded yet');
});

test('a press sims the fights without odds, and the card, the tooltip, Copy and Export count them as worked out later', async () => {
    const now = labyrinthRulesNow(world.clientData);
    const ruled = (one) => ({ ...one, rules: rulesStamp(now, one) });
    const hrid = '/monsters/cyclops';
    // Three with odds, two without that share a build, and one that nothing was saved with
    await load([
        ...after(3).map(ruled),
        ...fights(2, PATCH + 600_000, { predicted: null, recordJudged: false }).map(ruled),
        ...fights(1, PATCH + 900_000, { predicted: null, monsterHrid: '/monsters/other', replayInputs: null }).map(
            ruled
        ),
    ]);
    const counts = { monsterHrid: hrid, roomLevel: 200, attempts: 5, clears: 5 };
    Object.assign(counts, { cohortFingerprintVersion: FINGERPRINT_VERSION, fullKitJudged: 3, fullKitJudgedClears: 3 });
    Object.assign(counts, { fullKitExpected: 2.4, fullKitVariance: 0.48 });
    const record = { [`${hrid}@200`]: { ...counts, byRules: { [countingRules(now).keyFor(hrid)]: counts } } };
    const host = {
        ...outcomeMethods,
        ...pastFightMethods,
        _outcomes: record,
        _outcomesLoaded: true,
        loadOutcomes: async () => {},
        predictedClearChance: () => null,
        subjectSortIndex: () => 0,
        simEpoch: () => 0,
        _hiddenSimsWait: () => false,
    };
    const stored = structuredClone(record);
    logs.useSimSource({
        accuracy: (options) => host.accuracySnapshot(options),
        pastFights: () => host.pastFights(),
        simPastFights: () => host.simPastFights(),
        stopPastFights: () => host.stopPastFights(),
        watchPastFights: (listener) => host.watchPastFights(listener),
    });
    logs.view = 'accuracy';
    logs.panel.style.display = 'flex';
    await logs.renderAccuracy();
    const button = () => logs.panel.querySelector('.mwi-lab-past-fights span:last-of-type');
    expect(button().textContent).toBe('Sim past fights (2)');
    expect(button().title).toContain('1 simulation, roughly 1 minute');
    expect(button().title).toContain('1 more without one');
    expect(world.runs).toHaveLength(0);

    const line = logs.panel.querySelector('.mwi-lab-past-fights');
    button().click();
    await vi.waitFor(() => expect(line.textContent).toContain('Simming past fights 2 / 2'));
    await vi.waitFor(() => expect(listText()).toContain('5 with a chance, 2 worked out later from the saved gear'));
    expect(world.runs).toHaveLength(1);
    expect(logs.panel.querySelector('.mwi-lab-past-fights')).toBeNull();
    expect(host.observedOutcome(hrid, 200).then).toMatchObject({ judged: 5, clears: 5, later: 2, expected: 4.4 });
    expect(host._outcomes).toEqual(stored);

    let copied = '';
    vi.stubGlobal('navigator', { clipboard: { writeText: async (text) => (copied = text) } });
    await logs.exportAccuracy();
    vi.unstubAllGlobals();
    expect(copied).toContain('Judged: 5 fights, 3 by the odds at the time and 2 by odds worked out later');
    await logs.exportSanitized();
    const file = JSON.parse(await downloads.at(-1).text());
    expect(file.summary).toMatchObject({ judged: 5, later: 2 });
    expect(file.attempts.filter((one) => one.predictedLater)).toHaveLength(2);
});

describe('odds worked out later are for fights the record holds, and did not judge', () => {
    const RESET = PATCH + 3_600_000;
    const room = `/monsters/cyclops@200`;
    const later = { chance: 0.9, trials: 100, by: 'b', at: 1 };
    /** One fight before the Reset time and one after it, both without odds */
    const early = { at: PATCH + 600_000, predicted: null, recordJudged: false };
    const late = { at: RESET + 600_000, predicted: null, recordJudged: false };

    test.each([
        // [what, fights, the record's attempts, judged, whether a Reset stands, fights to offer, judged once simmed]
        ['two without odds', [early, late], [2, 0], false, 2, 2],
        ['the one from before a Reset is not in the record', [early, late], [1, 0], true, 1, 1],
        ['nor does it take the place of one the pool lacks', [early, late], [2, 0], true, 1, 1],
        [
            'one has odds the record did not judge by, the other was judged by odds it lacks',
            [
                { ...early, predicted: 0.8 },
                { ...late, recordJudged: true },
            ],
            [2, 1],
            false,
            0,
            1,
        ],
        [
            'the same two, from before the fights said so',
            [
                { ...early, predicted: 0.8, recordJudged: undefined },
                { ...late, recordJudged: undefined },
            ],
            [2, 1],
            false,
            0,
            1,
        ],
    ])('%s', async (_what, shapes, [attempts, judged], reset, offered, after) => {
        world.clientData = afterPatchData();
        const now = labyrinthRulesNow(world.clientData);
        const pool = (extra) =>
            shapes.flatMap(({ at, ...over }) =>
                fights(1, at, { ...over, ...(over.predicted ? {} : extra) }).map((one) => ({
                    ...one,
                    rules: rulesStamp(now, one),
                }))
            );
        const counts = { monsterHrid: '/monsters/cyclops', roomLevel: 200, attempts, clears: attempts };
        Object.assign(counts, { cohortFingerprintVersion: FINGERPRINT_VERSION, fullKitJudged: judged });
        Object.assign(counts, { fullKitJudgedClears: judged, fullKitExpected: 0.8 * judged, fullKitVariance: 0 });
        const host = {
            ...outcomeMethods,
            ...pastFightMethods,
            _outcomesLoaded: true,
            loadOutcomes: async () => {},
            saveOutcomes: async () => true,
            predictedClearChance: () => null,
            subjectSortIndex: () => 0,
        };
        if (reset) {
            vi.setSystemTime(RESET);
            await host.resetOutcomes();
            vi.setSystemTime(NOW);
        }
        host._outcomes = {
            [room]: { ...counts, byRules: { [countingRules(now).keyFor('/monsters/cyclops')]: counts } },
        };

        await load(pool({}));
        expect(host.pastFights()).toMatchObject({ open: offered });
        await load(pool({ predictedLater: later }));
        expect((await host.accuracySnapshot()).summary).toMatchObject({ judged: after, later: after - judged });
        expect(host.observedOutcome('/monsters/cyclops', 200).then).toMatchObject({ judged: after });
    });
});
