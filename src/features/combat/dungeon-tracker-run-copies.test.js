/** @vitest-environment happy-dom
 *
 * One dungeon run, recorded by the three routes that can record it: watched live from its "Key counts" messages,
 * watched live without its opening message, and rebuilt from the rendered chat log. The real tracker and the
 * real run store are used, so every shape here is one the code itself wrote.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    saved: {},
    settings: new Map(),
    ws: {},
    characterId: 'me',
    characterName: 'Alice',
    roster: [],
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        tryGetMany: async (keys, storeName) =>
            new Map(
                keys.map((key) => {
                    const raw = game.saved[storeName]?.[key];
                    return [
                        key,
                        raw == null ? { found: false, value: null } : { found: true, value: structuredClone(raw) },
                    ];
                })
            ),
        updateMany: async (storeName, keys, mutate) => {
            const stored = structuredClone(game.saved[storeName] || {});
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, stored[key]])));
            game.saved[storeName] = { ...stored, ...structuredClone(entries) };
            return { values: game.saved[storeName], written: Object.keys(entries || {}) };
        },
        getMany: async () => new Map(),
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        delete: async () => true,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (event, handler) => (game.ws[event] = handler), off: (event) => delete game.ws[event] },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [
            { id: 7, ordinal: 1, actionHrid: '/actions/combat/chimerical_den', difficultyTier: 1, isDone: false },
        ],
        getActionDetails: (hrid) =>
            hrid === '/actions/combat/chimerical_den'
                ? { name: 'Chimerical Den', combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 50 } } }
                : null,
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => game.characterName,
        getInitClientData: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        // Toolasha's chat timestamps on: a line is redrawn as "[08-04 10:00:05]"
        getSetting: (key) => key === 'chat_24hrTimestamps',
        getSettingValue: (_key, fallback) => fallback,
        getKnownCharacters: async () => game.roster,
    },
}));
vi.mock('./dungeon-run-attempt-setting.js', () => ({ recordingAttempts: () => false }));

const { default: store, isSameRunRecordedTwice, runIdentity } = await import('./dungeon-tracker-storage.js');
const { default: tracker } = await import('./dungeon-tracker.js');
const { planDungeonRunImport } = await import('./dungeon-tracker-run-import.js');
const { learnServerClock, resetServerClock } = await import('../../core/server-clock.js');
const { buildPartyBattleStarted, buildPartyKeyCount } = await import('../../__fixtures__/wire/party-chat.js');

const DEN = '/actions/combat/chimerical_den';
const COUNTS = '[Bob - 8] [Alice - 12] ';
/** Key counts at every run start, on the server's clock to the nanosecond, as the game sends them */
const STARTS = ['2026-08-04T10:00:05.996056892Z', '2026-08-04T10:12:40.104000000Z', '2026-08-04T10:25:11.500000000Z'];

const pad = (value) => String(value).padStart(2, '0');
/** The stamp the game renders for a message: the browser's local time, cut to the second */
function stamp(iso) {
    const at = new Date(iso);
    const hour = at.getHours();
    return (
        `[${at.getMonth() + 1}/${at.getDate()} ${hour % 12 || 12}:${pad(at.getMinutes())}:${pad(at.getSeconds())} ` +
        `${hour < 12 ? 'AM' : 'PM'}]`
    );
}

function chatLog(lines) {
    document.body.innerHTML = '';
    for (const text of lines) {
        const node = document.createElement('div');
        node.className = 'ChatMessage_chatMessage__abc';
        node.textContent = text;
        document.body.appendChild(node);
    }
}

/** The whole session as the chat panel shows it */
const sessionLog = () => [
    `${stamp(STARTS[0])} Battle started: Chimerical Den`,
    ...STARTS.map((at) => `${stamp(at)} Key counts: ${COUNTS}`),
];

/** Start over as another device: nothing saved, nothing tracked */
async function freshDevice(characterId = 'me', characterName = 'Alice') {
    await tracker.cleanup();
    resetServerClock();
    store._resetCache();
    game.saved = {};
    game.characterId = characterId;
    game.characterName = characterName;
    game.roster = [{ id: 'me', name: 'Alice' }];
    document.body.innerHTML = '';
}

/** What this device would export, read back the way an import reads a file */
async function exported() {
    return planDungeonRunImport(JSON.parse(JSON.stringify(await store.getRunsForCharacterOrNull('mine')))).valid;
}

async function timedFromChat() {
    chatLog(sessionLog());
    await tracker.backfillFromChatHistory();
    return exported();
}

/**
 * Watch both runs of the session live.
 * @param {{firstKeyCountSeen?: boolean, clockOffMs?: number, clockLearned?: boolean}} [options] - `clockOffMs` is how far this device's
 *   clock is from the server's; `clockLearned` is whether it has found that out by the time the run ends
 */
async function timedLive({ firstKeyCountSeen = true, clockOffMs = 0, clockLearned = true } = {}) {
    const say = (message) => game.ws.chat_message_received({ message });
    const at = (iso, plusMs = 0) => vi.setSystemTime(Date.parse(iso) + plusMs + clockOffMs);
    const players = [{ character: { name: 'Alice' } }, { character: { name: 'Bob' } }];
    await tracker.initialize();
    at(STARTS[0]);
    if (firstKeyCountSeen) {
        say(buildPartyBattleStarted(DEN, STARTS[0], 1));
        say(buildPartyKeyCount(COUNTS, STARTS[0], 2));
    }
    for (let run = 0; run < 2; run++) {
        // Wave 1 arrives a few seconds after the key count that opened the run
        at(STARTS[run], 4000);
        await game.ws.new_battle({ wave: 1, battleId: run + 1, players });
        if (firstKeyCountSeen) tracker.scanExistingChatMessages();
        at(STARTS[run], 20_000);
        // The first completion is what tells the client the server's time (`updatedAt`)
        if (clockLearned) learnServerClock(Date.parse(STARTS[run]) + 20_000, Date.now());
        game.ws.action_completed({ endCharacterAction: { actionHrid: DEN, wave: 1, isDone: false } });
        at(STARTS[run + 1]);
        say(buildPartyKeyCount(COUNTS, STARTS[run + 1], 3 + run));
        for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    return exported();
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-08-04T10:30:00.000Z'));
    await freshDevice();
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('importing a file that holds the same runs, timed another way', () => {
    test('live runs already here, a file rebuilt from chat: nothing is added', async () => {
        const fromChat = await timedFromChat();
        await freshDevice();
        const live = await timedLive();
        // The two routes really disagree, by under a second
        expect(live).toHaveLength(2);
        expect(fromChat).toHaveLength(2);
        expect(live.map(runIdentity)).not.toEqual(fromChat.map(runIdentity));

        expect(await store.importRuns(fromChat)).toEqual({ added: 0, alreadyPresent: 2, ok: true });
        expect(await store.getAllRuns()).toEqual(live);
    });

    test('chat runs already here, a file watched live: nothing is added, the tier and wave times are taken', async () => {
        await freshDevice('friend', 'Bob');
        const live = await timedLive();
        await freshDevice();
        const fromChat = await timedFromChat();
        expect(fromChat.map((run) => run.tier)).toEqual([null, null]);

        expect(await store.importRuns(live)).toEqual({ added: 0, alreadyPresent: 2, ok: true, filled: 2 });
        const runs = await store.getAllRuns();
        // The stored copy keeps its own identity and owner: a deletion made elsewhere still finds it
        expect(runs.map(runIdentity)).toEqual(fromChat.map(runIdentity));
        expect(runs.map((run) => run.recordedBy)).toEqual(['me', 'me']);
        expect(runs.map((run) => run.tier)).toEqual([1, 1]);
        expect(runs.every((run) => run.waveTimes?.length === 1)).toBe(true);
        // And they are saved, not only held in memory
        expect(game.saved.unifiedRuns.allRuns.map((run) => run.tier)).toEqual([1, 1]);
    });

    test('a file from a device whose clock is minutes off: its party runs still match once it knows the server’s time', async () => {
        await freshDevice('friend', 'Bob');
        const live = await timedLive({ clockOffMs: -7 * 60_000 });
        await freshDevice();
        await timedFromChat();

        vi.setSystemTime(Date.parse('2026-08-04T10:30:00.000Z'));
        expect(await store.importRuns(live)).toMatchObject({ added: 0, alreadyPresent: 2 });
    });
});

describe('a file from a device that never learned its clock was minutes off', () => {
    test('a run whose start came from that clock is added beside the stored one, never taken for another', async () => {
        await freshDevice('friend', 'Bob');
        const live = await timedLive({ clockOffMs: -7 * 60_000, clockLearned: false });
        await freshDevice();
        await timedFromChat();

        vi.setSystemTime(Date.parse('2026-08-04T10:30:00.000Z'));
        expect(await store.importRuns(live)).toMatchObject({ added: 1, alreadyPresent: 1 });
        expect(await store.getAllRuns()).toHaveLength(3);
    });
});

describe('the Backfill button after a live run whose opening message was missed', () => {
    test('the run is not recorded a second time', async () => {
        const live = await timedLive({ firstKeyCountSeen: false });
        // Timed from wave 1, four seconds after the key count that opened the run
        const first = live.at(-1);
        expect(Date.parse(first.timestamp) - Date.parse(STARTS[0])).toBeGreaterThan(2000);

        chatLog(sessionLog());
        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
        expect(await store.getAllRuns()).toHaveLength(2);
    });
});

describe('Backfill over a chat log that shows a line twice', () => {
    // A restored line whose stamp was saved in another date format does not read like the live copy, so the
    // chat history keeps both
    test('one run is one run, and none is zero seconds long', async () => {
        const twice = (iso) => {
            const at = new Date(iso);
            return `[${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}]`;
        };
        chatLog([
            `${stamp(STARTS[0])} Battle started: Chimerical Den`,
            `${stamp(STARTS[0])} Key counts: ${COUNTS}`,
            `${stamp(STARTS[1])} Key counts: ${COUNTS}`,
            `${twice(STARTS[1])} Key counts: ${COUNTS}`,
            `${twice(STARTS[2])} Key counts: ${COUNTS}`,
        ]);

        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(2);
        expect((await store.getAllRuns()).map((run) => run.duration)).toEqual([751_000, 755_000]);
    });
});

describe('a run of no length an older version saved', () => {
    const phantom = {
        teamKey: 'Alice,Bob',
        team: ['Alice', 'Bob'],
        dungeonName: 'Chimerical Den',
        dungeonHrid: null,
        tier: null,
        timestamp: new Date(Math.floor(Date.parse(STARTS[0]) / 1000) * 1000).toISOString(),
        duration: 0,
        validated: true,
        source: 'chat',
        recordedBy: 'me',
    };

    test('does not block the real run that started that second, and is left where it is', async () => {
        game.saved = { unifiedRuns: { allRuns: [phantom] } };
        chatLog(sessionLog());
        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(2);
        expect((await store.getAllRuns()).map((run) => run.duration).sort((a, b) => a - b)).toEqual([
            0, 751_000, 755_000,
        ]);
        // Backfill again adds nothing
        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
    });

    test('sets no fastest or average time', async () => {
        game.saved = { unifiedRuns: { allRuns: [phantom, { ...phantom, timestamp: STARTS[1], duration: 600_000 }] } };
        expect(await store.getAllTeamStats()).toEqual([
            { teamKey: 'Alice,Bob', runCount: 2, avgTime: 600_000, bestTime: 600_000, worstTime: 600_000 },
        ]);
        expect(await store.getStatsByName('Chimerical Den')).toMatchObject({
            totalRuns: 2,
            avgTime: 600_000,
            fastestTime: 600_000,
        });
    });
});

describe('Backfill across New Year', () => {
    test('a run that ends after midnight on January 1 keeps its length and its year', async () => {
        vi.setSystemTime(new Date(2027, 0, 1, 9, 0, 0));
        chatLog([
            '[12/31 11:50:00 PM] Battle started: Chimerical Den',
            '[12/31 11:50:00 PM] Key counts: [Alice - 12] [Bob - 8]',
            '[1/1 12:02:30 AM] Key counts: [Alice - 11] [Bob - 7]',
        ]);
        await tracker.backfillFromChatHistory();
        const [run] = await store.getAllRuns();
        expect(run.duration).toBe(750_000);
        expect(new Date(run.timestamp).getFullYear()).toBe(2026);
    });
});

describe('what is never taken for the same run', () => {
    const run = (overrides = {}) => ({
        teamKey: 'Alice,Bob',
        dungeonName: 'Chimerical Den',
        dungeonHrid: DEN,
        tier: 1,
        timestamp: '2026-08-04T10:00:05.996Z',
        duration: 754_000,
        validated: true,
        source: 'chat',
        ...overrides,
    });
    const chat = (overrides = {}) =>
        run({ dungeonHrid: null, tier: null, timestamp: '2026-08-04T10:00:05.000Z', duration: 755_000, ...overrides });

    test('the pair these cases start from is one run, either way round', () => {
        expect(isSameRunRecordedTwice(run(), chat())).toBe(true);
        expect(isSameRunRecordedTwice(chat(), run())).toBe(true);
    });

    test('the names of a team are not read for runs whose times already differ: a save compares every stored run', () => {
        const stored = run();
        const readTeam = vi.fn(() => 'Alice,Bob');
        Object.defineProperty(stored, 'teamKey', { get: readTeam });

        expect(isSameRunRecordedTwice(stored, chat({ timestamp: '2026-08-04T11:00:00.000Z' }))).toBe(false);
        expect(readTeam).not.toHaveBeenCalled();
        expect(isSameRunRecordedTwice(stored, chat())).toBe(true);
    });

    test('the same team written in another order is the same team', () => {
        expect(isSameRunRecordedTwice(run(), chat({ teamKey: 'Bob,Alice' }))).toBe(true);
    });

    test.each([
        ['another team', { teamKey: 'Alice,Carol' }],
        ['a name spelled another way', { teamKey: 'alice,Bob' }],
        ['no team', { teamKey: null }],
        ['another dungeon', { dungeonName: 'Sinister Circus' }],
        ['another dungeon by hrid', { dungeonHrid: '/actions/combat/sinister_circus' }],
        ['another tier', { tier: 2 }],
        ['a failed run', { result: 'fail' }],
        ['a run timed by a device clock', { validated: false, source: 'tracker' }],
        ['a run that does not say how it was timed', { validated: undefined }],
        ['a run that ended three seconds later', { duration: 758_000 }],
        ['a run that started eleven seconds later', { timestamp: '2026-08-04T10:00:17.000Z', duration: 743_000 }],
        ['two runs merged into one', { duration: 1_505_000 }],
        ['a clock minutes off', { timestamp: '2026-08-04T10:04:05.000Z' }],
        ['a run with no usable time', { timestamp: 'soon' }],
        ['a run with no length', { duration: 0 }],
    ])('%s', (_what, overrides) => {
        expect(isSameRunRecordedTwice(run(), chat(overrides))).toBe(false);
        expect(isSameRunRecordedTwice(chat(overrides), run())).toBe(false);
    });

    test('a stored run with no dungeon name is not taken for one that has it, but the other way round it is', () => {
        const unnamed = chat({ dungeonName: 'Unknown' });
        expect(isSameRunRecordedTwice(unnamed, run())).toBe(false);
        expect(isSameRunRecordedTwice(run(), unnamed)).toBe(true);
    });

    test('short runs back to back stay apart, down to lengths no real run has', () => {
        for (const duration of [500, 1000, 2000, 10_000, 30_000]) {
            const first = chat({ duration });
            const second = chat({
                timestamp: new Date(Date.parse(first.timestamp) + duration).toISOString(),
                duration,
            });
            expect(isSameRunRecordedTwice(first, second)).toBe(false);
        }
    });

    test('an import keeps runs back to back, and a different tier at the same time', async () => {
        const first = chat();
        const next = chat({ timestamp: '2026-08-04T10:12:40.000Z', duration: 751_000 });
        await store.importRuns([first]);
        expect(await store.importRuns([next, run({ tier: 2 }), run({ tier: 3 })])).toMatchObject({ added: 2 });
        // The tiered copy filled the untiered one, and the other tier was kept beside it
        expect((await store.getAllRuns()).map((r) => r.tier).sort()).toEqual([2, 3, null]);
    });

    test('my own run is added beside a friend’s copy, or it would be missing from "This character"', async () => {
        await store.importRuns([chat({ recordedBy: 'friend' })]);
        expect(await store.importRuns([run({ recordedBy: 'me' })])).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await store.getRunsForCharacter('mine')).toHaveLength(1);
    });

    describe('a run another character of this account recorded', () => {
        const mine = () => chat({ recordedBy: 'me', recordedByName: 'Alice' });
        const alts = () => run({ recordedBy: '77', recordedByName: 'Bob' });

        test('is added, or that character’s own history would not show it', async () => {
            game.roster = [
                { id: 'me', name: 'Alice' },
                { id: '77', name: 'Bob' },
            ];
            await store.importRuns([mine()]);
            expect(await store.importRuns([alts()])).toEqual({ added: 1, alreadyPresent: 0, ok: true });
            // Once, however often the file is imported
            expect(await store.importRuns([alts()])).toMatchObject({ added: 0, alreadyPresent: 1 });
            Object.assign(game, { characterId: 77, characterName: 'Bob' });
            expect(await store.getRunsForCharacter('mine')).toHaveLength(1);
        });

        test('is added when it says who recorded it only by the names in its team', async () => {
            game.roster = [
                { id: 'me', name: 'Alice' },
                { id: '77', name: 'Bob' },
            ];
            await store.importRuns([mine()]);
            expect(await store.importRuns([run()])).toMatchObject({ added: 1 });
        });

        test('is added while the account’s characters are unknown, and a second copy by one recorder is not', async () => {
            game.roster = [];
            await store.importRuns([mine()]);
            expect(await store.importRuns([alts()])).toMatchObject({ added: 1 });
            expect(await store.importRuns([run({ recordedBy: 'me' })])).toMatchObject({ added: 0, alreadyPresent: 1 });
        });

        test('a friend’s copy is still not added', async () => {
            await store.importRuns([mine()]);
            expect(await store.importRuns([alts()])).toMatchObject({ added: 0, alreadyPresent: 1 });
        });
    });

    test('a file’s own two copies of a run come back as the backup held them', async () => {
        expect(await store.importRuns([run(), chat()])).toEqual({ added: 2, alreadyPresent: 0, ok: true });
        expect(await store.importRuns([run(), chat()])).toMatchObject({ added: 0, alreadyPresent: 2 });
    });
});
