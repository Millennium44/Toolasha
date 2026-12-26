/**
 * @vitest-environment happy-dom
 *
 * The recording checkpoint and the saved observations at a page close.
 *
 * Saving observations reads before it writes, so a closing page drops it, while a plain write of the
 * checkpoint survives. The checkpoint must therefore hold the fights until the observations are on disk.
 * Driven through the real recorder, storage and replay check.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const game = vi.hoisted(() => ({ handlers: new Map(), zone: null, characterId: 'char1' }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ actionDetailMap: {}, abilityDetailMap: {} }),
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => game.handlers.set(type, handler),
        off: (type) => game.handlers.delete(type),
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    buildGameDataPayload: () => ({}),
    buildPlayerDTO: () => null,
    getCommunityBuffs: () => ({}),
    getCurrentCombatZone: () => game.zone,
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({ runSimulation: async () => ({}) }));

const { default: fixture } = await import('../../utils/__fixtures__/combat-run.json');

/** A write dropped by a closed page never settles, so every test is a new page */
let storage;
let replayCheck;
let combatRecorder;
async function loadPage() {
    vi.resetModules();
    ({ default: storage } = await import('../../core/storage.js'));
    ({ default: replayCheck } = await import('./combat-replay-check.js'));
    ({ default: combatRecorder } = await import('./combat-recorder.js'));
}

const OBSERVATIONS = 'combatReplayCheck_observations_char1';
const CHECKPOINT = 'combatReplayCheck_recordingCheckpoint_char1';

let fake;
/** How far into the recording the fake socket has played */
let played;

beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    game.zone = { zoneHrid: '/actions/combat/fly', difficultyTier: 0 };
    game.characterId = 'char1';
    game.handlers.clear();
    await loadPage();
    open(createFakeDb({}));
});

afterEach(() => {
    combatRecorder.stopRecording();
    replayCheck.disable();
    storage.cleanupPendingWrites();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** Point storage at a database, as a page that has just opened it */
function open(db) {
    fake = db;
    storage.cleanupPendingWrites();
    storage.db = fake.db;
    storage.available = true;
    storage.ready = Promise.resolve(true);
    storage._closingForTeardown = false;
}

const settle = () => vi.advanceTimersByTimeAsync(10);
const landAll = () => vi.advanceTimersByTimeAsync(10_000);

/** Watch and record */
async function start() {
    replayCheck.ensureWatching();
    await landAll();
    played = 0;
    combatRecorder.startRecording();
}

/** Play the recorded battle on until `fights` more fights have closed */
function play(fights) {
    let battles = 0;
    const tickAt = (index) => fixture.ticks[index % fixture.ticks.length];
    for (;;) {
        const tick = tickAt(played);
        if (tick.type === 'new_battle') {
            if (battles === fights) break;
            battles += 1;
        }
        game.handlers.get(tick.type)?.(tick.payload);
        played += 1;
    }
    // The boundary that closes the last of them
    game.handlers.get('new_battle')?.(tickAt(played).payload);
    played += 1;
}

/** Close the page before anything queued has run */
async function close() {
    fake.holds.closed = true;
    combatRecorder.stopRecording();
    replayCheck.disable();
    storage.closeForTeardown();
    await settle();
    fake.holds.closed = false;
}

const stored = () => fake.data.get(OBSERVATIONS)?.entries ?? [];
const checkpoint = () => fake.data.get(CHECKPOINT) ?? null;

/** The fights of one recorded segment the disk holds, in either record */
function heldFights(recordingId, segment) {
    const mine = (entry) => entry?.recordingId === recordingId && entry.segment === segment;
    return Math.max(0, ...[...stored(), checkpoint()].filter(mine).map((entry) => entry.fights.length));
}

/** A running segment with its checkpoint on disk */
async function recorded(fights = 2) {
    await start();
    play(fights);
    await landAll();
    const held = checkpoint();
    expect(held.fights.length).toBeGreaterThan(0);
    return held;
}

const queued = (key) => storage.pendingWrites.has(`settings:${key}`);

describe('a page closing while the observations are still queued', () => {
    test('after Stop, the fights are still stored', async () => {
        const held = await recorded();

        combatRecorder.stopRecording();
        await settle();
        expect(queued(OBSERVATIONS)).toBe(true);
        await close();

        expect(heldFights(held.recordingId, held.segment)).toBe(held.fights.length);
    });

    test('after a segment rotation, the banked fights are still stored', async () => {
        const held = await recorded();

        game.zone = { zoneHrid: '/actions/combat/swamp', difficultyTier: 0 };
        play(1);
        await settle();
        expect(queued(OBSERVATIONS)).toBe(true);
        await close();

        expect(heldFights(held.recordingId, held.segment)).toBe(held.fights.length);
    });

    test('the next segment does not take the checkpoint from a banked one not yet saved', async () => {
        const held = await recorded();

        game.zone = { zoneHrid: '/actions/combat/swamp', difficultyTier: 0 };
        play(1);
        // A fight of the new segment closes before the banked one has landed
        play(2);
        await settle();
        expect(queued(OBSERVATIONS)).toBe(true);
        await close();

        expect(heldFights(held.recordingId, held.segment)).toBe(held.fights.length);
    });

    test('while recovering a checkpoint, it is still stored', async () => {
        const held = await recorded();
        // The tab dies with the checkpoint on disk and nothing else
        fake.holds.closed = true;
        combatRecorder.stopRecording();
        replayCheck.disable();
        storage.cleanupPendingWrites();
        await loadPage();
        open(createFakeDb({ [CHECKPOINT]: held }));

        replayCheck.ensureWatching();
        await settle();
        expect(storage.pendingWrites.size).toBeGreaterThan(0);
        await close();

        expect(heldFights(held.recordingId, held.segment)).toBe(held.fights.length);
    });
});

describe('the checkpoint on a page that stays open', () => {
    test('Stop saves the observations and then clears it', async () => {
        const held = await recorded();

        combatRecorder.stopRecording();
        await landAll();

        expect(stored()).toHaveLength(1);
        expect(stored()[0].fights.length).toBe(held.fights.length);
        expect(checkpoint()).toBe(null);
    });

    test('a save that does not land keeps it', async () => {
        const held = await recorded();
        const real = storage.set.bind(storage);
        vi.spyOn(storage, 'set').mockImplementation((key, ...rest) =>
            key === OBSERVATIONS ? Promise.resolve(false) : real(key, ...rest)
        );

        combatRecorder.stopRecording();
        await landAll();

        expect(checkpoint()).toEqual(held);
    });

    test('a full disk keeps it', async () => {
        const held = await recorded();
        vi.spyOn(storage, 'isQuotaExceeded').mockReturnValue(true);

        combatRecorder.stopRecording();
        await landAll();

        expect(checkpoint()).toEqual(held);
    });

    test('a new recording keeps its own checkpoint when the old save lands', async () => {
        const held = await recorded();
        combatRecorder.stopRecording();
        await vi.advanceTimersByTimeAsync(2999);
        played = 0;
        combatRecorder.startRecording();
        play(1);
        await landAll();

        expect(stored()).toHaveLength(1);
        // The next boundary after the old save landed is free to take the slot
        play(1);
        await landAll();

        expect(checkpoint().recordingId).not.toBe(held.recordingId);
        expect(checkpoint().fights.length).toBeGreaterThan(0);
    });

    test('a checkpoint queued before the old save lands is not cleared with it', async () => {
        const held = await recorded();
        combatRecorder.stopRecording();
        await settle();
        const newer = { ...held, recordingId: 'newer' };
        storage.set(CHECKPOINT, newer, 'settings');
        await landAll();

        expect(checkpoint()).toEqual(newer);
    });

    test('a character switch before the save lands clears only the recording character', async () => {
        await recorded();
        const other = { recordingId: 'other', segment: 0, fights: [{}] };
        fake.data.set('combatReplayCheck_recordingCheckpoint_char2', other);

        combatRecorder.stopRecording();
        game.characterId = 'char2';
        replayCheck.disable();
        await landAll();

        expect(stored()).toHaveLength(1);
        expect(checkpoint()).toBe(null);
        expect(fake.data.get('combatReplayCheck_recordingCheckpoint_char2')).toEqual(other);
    });
});
