/**
 * A page that closes between a new run's first battle and the save of the one it ended.
 *
 * Archiving the ended run reads the list before it writes, so a closing page drops it. The write that
 * replaces `latestCombatRun` has to drop with it, or the ended run is stored nowhere.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'me',
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => [{ actionHrid: '/actions/combat/fly', difficultyTier: 0, isDone: false }],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 'ask' } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 1, bid: 1 }) } }));

const { default: storage } = await import('../../core/storage.js');
const { default: collector, _resetReadProbe } = await import('./combat-stats-data-collector.js');

const LATEST = 'latestCombatRun_me';
const OLD = '2026-08-03T01:00:00Z';
const NEW = '2026-08-03T02:00:00Z';
const SOCKET = { id: 'socket' };

let fake;

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake = createFakeDb({
        [LATEST]: {
            combatStartTime: OLD,
            timestamp: Date.parse(OLD),
            actionHrid: '/actions/combat/fly',
            players: [{ name: 'Me', isCurrentPlayer: true, loot: {} }],
        },
    });
    storage.db = fake.db;
    storage.available = true;
    storage.ready = Promise.resolve(true);
    storage.cleanupPendingWrites();
    storage._closingForTeardown = false;
    _resetReadProbe();
    collector.onCharacterSwitching();
});

afterEach(() => {
    storage.cleanupPendingWrites();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** The first battle of a new run, up to the point where both of its records are queued */
async function newRunQueued() {
    await collector.loadLatestData();
    collector.onNewBattle(
        { battleId: 1, combatStartTime: NEW, players: [{ character: { id: 'me', name: 'Me' }, consumables: [] }] },
        { socket: SOCKET }
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(storage.pendingWrites.has(`combatStats:${LATEST}`)).toBe(true);
    expect([...storage.pendingWrites.keys()].some((key) => key.includes('combatSessionHistory'))).toBe(true);
}

/** Close the page, then load what a fresh one finds */
async function closeAndReload() {
    fake.holds.closed = true;
    storage.closeForTeardown();
    await vi.advanceTimersByTimeAsync(10);
    fake.holds.closed = false;
    storage.cleanupPendingWrites();
    storage.db = fake.db;
    storage.available = true;
    storage._closingForTeardown = false;
    collector.onCharacterSwitching();
}

/** The history as stored: read off the disk, not from the archive's memory, which a reload would not have */
const storedHistory = () => fake.data.get('combatSessionHistory_me') ?? [];

/** Where the ended run is stored: the latest-run record, the history, or both */
async function placesOfOldRun() {
    const latest = await collector.loadLatestData();
    return [
        ...(latest?.combatStartTime === OLD ? ['latest'] : []),
        ...storedHistory()
            .filter((run) => run.combatStartTime === OLD)
            .map(() => 'history'),
    ];
}

describe('the ended run at a page close', () => {
    test('stays stored when the close drops its archive', async () => {
        await newRunQueued();

        await closeAndReload();

        expect(await placesOfOldRun()).toEqual(['latest']);
    });

    test('stays stored when the interrupted mark is saved over the new run first', async () => {
        await newRunQueued();
        collector.onSocketClosed(SOCKET);
        await vi.advanceTimersByTimeAsync(10);

        await closeAndReload();

        expect(await placesOfOldRun()).toEqual(['latest']);
    });

    test('a page that stays open stores both runs', async () => {
        await newRunQueued();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get(LATEST).combatStartTime).toBe(NEW);
        expect(storedHistory().map((run) => run.combatStartTime)).toEqual([OLD]);
    });
});
