/**
 * The combat pair recorder, with the game faked around it.
 *
 * The load-bearing rules are honesty rules. The forecast context — zone, tier,
 * gear signature, snapshot row — must be captured while the session is running,
 * because the archive keeps none of it; a session never seen live is skipped
 * rather than paired against whatever the character looks like later. And a
 * pair only exists when the snapshot actually had a row for the zone and tier
 * that was fought.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    calibrationOn: true,
    /** websocket handlers by type */
    handlers: {},
    /** The character's live action queue */
    actions: [],
    /** The archived session history the collector writes */
    archived: [],
    /** The sim's saved all-zones snapshot */
    snapshot: null,
    /** What the character's gear signs as right now */
    wornFingerprint: 'gear-a',
    /** What calculatePlayerStats reports for the archived player */
    stats: { dailyIncome: { ask: 2400, bid: 1200 }, dailyConsumableCosts: 0, expPerHour: 5000 },
    /** Pairs handed to the shared ledger */
    recorded: [],
    /** What sessionsRevision() reports; the collector's writes move it */
    revision: 'char1:0:0',
    /** How many times the archive was actually read */
    reads: 0,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => game.calibrationOn } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentActions: () => game.actions },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.handlers[type] = handler;
        },
        off: (type) => {
            delete game.handlers[type];
        },
    },
}));
vi.mock('../combat-sim/combat-sim-ui.js', () => ({
    default: { currentGearFingerprint: async () => game.wornFingerprint },
}));
vi.mock('../combat-stats/combat-session-history.js', () => ({
    // The real key is roster + start time; the fake keeps the same shape
    sessionKey: (data) =>
        data?.players?.length && data?.combatStartTime
            ? `${data.players.map((p) => p?.name || p?.character?.name || '?').join(',')}|${data.combatStartTime}`
            : null,
    loadSessionsWithStatus: async () => {
        game.reads += 1;
        return { sessions: game.archived, ok: game.readOk !== false };
    },
    sessionsRevision: () => game.revision,
}));
vi.mock('../combat-stats/combat-stats-calculator.js', () => ({
    valueOfLoot: () => ({ ask: 0, bid: 0, value: 0 }),
    calculatePlayerStats: () => game.stats,
}));
vi.mock('./prediction-calibration.js', () => ({
    MIN_DURATION_SEC: 60,
    predictionCalibration: {
        addRecord: async (record) => {
            game.recorded.push(record);
            return true;
        },
    },
}));
vi.mock('../../utils/all-zones-snapshot.js', () => ({
    loadAllZonesSnapshot: async () => game.snapshot,
}));

const { CombatCalibration } = await import('./combat-calibration.js');

const ZONE = '/actions/combat/rat_cave';

/** A saved all-zones snapshot with one row for the rat cave at tier 1. */
function snapshot(overrides = {}) {
    return {
        savedAt: Date.parse('2026-08-04T00:00:00Z'),
        fingerprint: 'gear-a',
        zones: [{ zoneHrid: ZONE, zoneName: 'Rat Cave', difficultyTier: 1, profitPerHour: 1000, xpPerHour: 4000 }],
        ...overrides,
    };
}

/** A new_battle payload for a session that started at `start`. */
function battle(start, names = ['Millennium44']) {
    return { combatStartTime: start, players: names.map((name) => ({ character: { name } })) };
}

/** The archived entry the collector would write for that session. */
function archivedSession(start, overrides = {}) {
    return {
        key: `Millennium44|${start}`,
        combatStartTime: start,
        actionHrid: ZONE,
        battleId: 42,
        durationSeconds: 3600,
        players: [{ name: 'Millennium44', isCurrentPlayer: true }],
        ...overrides,
    };
}

let calibration;

/** The archive was written: the revision moves, as the real one does. */
let writes = 0;
function bump() {
    writes += 1;
    game.revision = `char1:${writes}:0`;
}

/** Deliver a new_battle and wait for the queued pass. */
async function send(data) {
    game.handlers.new_battle(data);
    await calibration.queue;
}

beforeEach(async () => {
    game.calibrationOn = true;
    game.handlers = {};
    game.actions = [{ actionHrid: ZONE, difficultyTier: 1, isDone: false }];
    game.archived = [];
    bump();
    game.snapshot = snapshot();
    game.wornFingerprint = 'gear-a';
    game.stats = { dailyIncome: { ask: 24000, bid: 12000 }, dailyConsumableCosts: 2400, expPerHour: 5000 };
    game.recorded = [];
    game.reads = 0;
    game.readOk = true;
    bump();
    calibration = new CombatCalibration();
    await calibration.initialize();
});

describe('dungeon keys', () => {
    test('are charged on the actual side, as the forecast charges them', async () => {
        game.stats = {
            dailyIncome: { ask: 24000, bid: 12000 },
            dailyConsumableCosts: 2400,
            dailyKeyCosts: 4800,
            expPerHour: 5000,
        };
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));
        expect(game.recorded[0]).toMatchObject({ actual: 700, actualBid: 200 });
    });
});

describe('an item only one half of the pair could price', () => {
    /** Loot, food and keys as calculatePlayerStats reports them */
    const stats = (over) => ({
        dailyIncome: { ask: 24000, bid: 12000 },
        dailyConsumableCosts: 2400,
        expPerHour: 5000,
        incomeItems: [],
        consumableBreakdown: [],
        keyBreakdown: [],
        unpricedKeys: [],
        ...over,
    });
    const loot = (itemHrid, unpriced, over) => ({ itemHrid, count: 3, unpriced: { ask: unpriced }, ...over });

    const pairOf = async (gaps, runStats) => {
        game.snapshot = snapshot();
        Object.assign(game.snapshot.zones[0], gaps);
        game.stats = runStats;
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));
        return game.recorded[0];
    };

    test('is named on the pair, whichever half it was, food and keys included', async () => {
        const pair = await pairOf(
            {
                unpricedDrops: ['/items/quiver', '/items/both'],
                unpricedCosts: ['/items/coffee', '/items/chest_key'],
            },
            stats({
                incomeItems: [
                    loot('/items/quiver', false),
                    loot('/items/both', true),
                    loot('/items/cape', true),
                    loot('/items/gem', false),
                    loot('/items/coin', false),
                    loot('/items/den_chest', true, { isOpenable: true }),
                    loot('/items/none_dropped', true, { count: 0 }),
                ],
                consumableBreakdown: [
                    { itemHrid: '/items/coffee', count: 5, pricePerItem: 10 },
                    { itemHrid: '/items/donut', count: 5, pricePerItem: null },
                    { itemHrid: '/items/tea', count: 5, pricePerItem: 7 },
                ],
                keyBreakdown: [{ itemHrid: '/items/chest_key' }],
                unpricedKeys: ['/items/entry_key'],
            })
        );
        expect(pair.pricedOnOneSide).toEqual([
            '/items/quiver',
            '/items/cape',
            '/items/coffee',
            '/items/donut',
            '/items/chest_key',
            '/items/entry_key',
        ]);
        // The figures themselves are as they were
        expect(pair).toMatchObject({ predicted: 1000, actual: 900 });
    });

    test('is not claimed when both halves agree', async () => {
        const pair = await pairOf(
            { unpricedDrops: ['/items/quiver'], unpricedCosts: [] },
            stats({ incomeItems: [loot('/items/quiver', true), loot('/items/gem', false)] })
        );
        expect('pricedOnOneSide' in pair).toBe(false);
    });

    test('is not claimed against a forecast saved before it recorded what it left out', async () => {
        const pair = await pairOf({}, stats({ incomeItems: [loot('/items/quiver', true)] }));
        expect('pricedOnOneSide' in pair).toBe(false);
    });
});

describe('party fights', () => {
    test('a session with more than one player is not paired against the solo forecast', async () => {
        const party = ['Millennium44', 'Mate'];
        await send(battle('2026-08-04T10:00:00Z', party));
        game.archived = [
            archivedSession('2026-08-04T10:00:00Z', {
                key: `${party.join(',')}|2026-08-04T10:00:00Z`,
                players: [
                    { name: 'Millennium44', isCurrentPlayer: true },
                    { name: 'Mate', isCurrentPlayer: false },
                ],
            }),
        ];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));
        expect(game.recorded).toHaveLength(0);
    });

    test('a solo session beside it is still paired', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z', ['Millennium44', 'Mate']));
        expect(game.recorded.map((record) => record.id)).toEqual(['combat|Millennium44|2026-08-04T10:00:00Z']);
    });
});

describe('re-reading the archive', () => {
    test('a failed read is not remembered: the next battle reads again', async () => {
        game.readOk = false;
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        expect(game.reads).toBe(2);
    });

    test('a key still pending does not re-read the archive on every battle while nothing was written', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        // The finished run's archive entry is slow to arrive
        await send(battle('2026-08-04T11:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.reads).toBe(1);
        expect(game.recorded).toHaveLength(0);
    });

    test('a write to the archive triggers the next read, which pairs the run', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        expect(game.reads).toBe(1);

        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.reads).toBe(2);
        expect(game.recorded).toHaveLength(1);
    });

    test('a run that finishes into an archive already read is still paired, from the cached read', async () => {
        // The archive held run B before B was pending (revision unchanged since)
        game.archived = [archivedSession('2026-08-04T11:00:00Z')];
        bump();
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        await send(battle('2026-08-04T12:00:00Z'));

        expect(game.recorded.map((record) => record.id)).toEqual(['combat|Millennium44|2026-08-04T11:00:00Z']);
        expect(game.reads).toBe(1);
    });

    test('a character switch (a new revision) reads again', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        game.revision = 'char2:0:0';
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.reads).toBe(2);
    });

    test('disabling forgets the remembered read', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));
        calibration.disable();
        await calibration.initialize();
        await send(battle('2026-08-04T10:00:00Z'));
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.reads).toBe(2);
    });
});

describe('pairing a forecast with an archived session', () => {
    test('writes nothing while the session is still running', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        expect(game.recorded).toHaveLength(0);
    });

    test('writes the pair once the finished session reaches the archive', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(1);
        expect(game.recorded[0]).toMatchObject({
            id: 'combat|Millennium44|2026-08-04T10:00:00Z',
            actionType: 'combat',
            actionHrid: ZONE,
            difficultyTier: 1,
            predicted: 1000,
            // Income minus consumables per hour: (24000 − 2400) / 24
            actual: 900,
            actualBid: 400,
            predictedXpPerHour: 4000,
            actualXpPerHour: 5000,
            fingerprintMatch: true,
        });
        expect(game.recorded[0].snapshotAgeMs).toBeGreaterThan(0);
    });

    test('keeps the forecast captured while the run was live, not a later one', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        // A new sim run lands mid-session with a different figure
        game.snapshot = snapshot({ zones: [{ ...snapshot().zones[0], profitPerHour: 9999 }] });
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded[0].predicted).toBe(1000);
    });

    test('skips a session that was never seen live', async () => {
        // The archive already holds a finished run, but no battle of it was
        // ever observed — there is no honestly-captured context to pair with
        game.archived = [archivedSession('2026-08-04T09:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(0);
    });

    test('takes no forecast when the snapshot has no row for that zone and tier', async () => {
        game.actions = [{ actionHrid: ZONE, difficultyTier: 2, isDone: false }];
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(0);
    });

    test('flags gear that no longer matches the sim run, and unknowns as unknown', async () => {
        game.wornFingerprint = 'gear-b';
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z')];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));
        expect(game.recorded[0].fingerprintMatch).toBe(false);

        // An unsigned snapshot is not evidence of change
        game.snapshot = snapshot({ fingerprint: null });
        await send(battle('2026-08-04T12:00:00Z'));
        game.archived.push(archivedSession('2026-08-04T12:00:00Z'));
        bump();
        await send(battle('2026-08-04T13:00:00Z'));
        expect(game.recorded[1].fingerprintMatch).toBeNull();
    });

    test('skips sessions too short for their rate to mean anything', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z', { durationSeconds: 30 })];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(0);
    });

    test('refuses a pair when the archive remembers a different zone', async () => {
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z', { actionHrid: '/actions/combat/other_zone' })];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(0);
    });

    test.each([
        ['another tier', 3],
        ['two tiers', null],
    ])('refuses a pair when the run records %s', async (_name, difficultyTier) => {
        await send(battle('2026-08-04T10:00:00Z'));
        game.archived = [archivedSession('2026-08-04T10:00:00Z', { difficultyTier })];
        bump();
        await send(battle('2026-08-04T11:00:00Z'));

        expect(game.recorded).toHaveLength(0);
    });

    test('does not initialize when the feature is off', async () => {
        game.calibrationOn = false;
        const off = new CombatCalibration();
        expect(await off.initialize()).toBe(false);
    });
});
