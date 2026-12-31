/**
 * The recorder, with the game faked around it.
 *
 * The load-bearing rule is which pairs get written at all. A prediction taken
 * *after* a run finished is measured against gear the run was never played
 * with, so the recorder must refuse it — and the one case where that refusal
 * would be wrong is the run that was already going when the script started,
 * whose forecast is still current. Both are asserted here, because either
 * mistake produces a full-looking history of numbers that mean nothing.
 */

import { describe, test, expect, beforeEach, vi, it } from 'vitest';

const game = vi.hoisted(() => ({
    characterId: 'char-1',
    actionType: '/action_types/milking',
    profitPerHour: 1000,
    /** Loot log handlers, by message type */
    handlers: {},
    /** data-manager event handlers, by message type — `action_completed` */
    dmHandlers: {},
    stored: {},
    unavailable: false,
    /** What the loot log's own arithmetic says a finished run paid */
    runProfit: { askProfit: 500, bidProfit: 400, askRevenue: 700, bidRevenue: 550, askCost: 200, bidCost: 150 },
    /** The profit pricing mode (the Buy/Sell dropdowns) */
    pricingMode: 'hybrid',
    /** The item flow recorder's own gathering totals, by run id — `getRunGathering`'s stand-in */
    itemFlowRuns: {},
    /** The artisan reduction the production forecast was computed under */
    artisanBonus: 0,
    /** The options each `calculateProfit` call was handed */
    profitCalls: [],
    /** The drink bill the forecast was computed under, per hour */
    drinkCostPerHour: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? game.pricingMode : fallback),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => game.stored[`${store}:${key}`] ?? fallback,
        tryGet: async (key, store) => {
            if (game.unavailable) return null;
            const value = game.stored[`${store}:${key}`];
            return value == null ? { found: false, value: null } : { found: true, value: structuredClone(value) };
        },
        set: async (key, value, store) => {
            if (game.unavailable) return false;
            game.stored[`${store}:${key}`] = structuredClone(value);
            return true;
        },
        delete: async (key, store) => {
            delete game.stored[`${store}:${key}`];
            return true;
        },
        getAllKeys: async (store) =>
            Object.keys(game.stored)
                .filter((k) => k.startsWith(`${store}:`))
                .map((k) => k.slice(store.length + 1)),
    },
}));
// Reached only through the pricing-mode sides table, which never asks it for a price
vi.mock('../../api/marketplace.js', () => ({ default: {} }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char-1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (type, handler) => {
            game.dmHandlers[type] = handler;
        },
        off: (type) => {
            delete game.dmHandlers[type];
        },
        getCurrentCharacterId: () => game.characterId,
        getActionDetails: () => ({ type: game.actionType, upgradeItemHrid: game.upgradeItemHrid }),
    },
}));
vi.mock('../networth/item-flow-recorder.js', () => ({
    default: {
        getRunGathering: async (id) => game.itemFlowRuns[id] ?? null,
    },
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
vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async () => {
        if (game.gate) await game.gate;
        return { profitPerHour: game.profitPerHour, hasMissingPrices: false, drinkCostPerHour: game.drinkCostPerHour };
    },
}));
vi.mock('../actions/production-profit.js', () => ({
    calculateProductionProfit: async () => ({
        profitPerHour: game.profitPerHour,
        hasMissingPrices: false,
        artisanBonus: game.artisanBonus,
        totalTeaCostPerHour: game.drinkCostPerHour,
    }),
}));
vi.mock('../actions/loot-log-stats.js', () => ({
    LootLogStats: class {
        calculateProfit(logEntry, options) {
            game.profitCalls.push(options);
            return game.runProfit;
        }
    },
}));
// The work is supposed to wait for a quiet moment; a test has none to wait for
vi.mock('../../utils/background-work.js', () => ({ runInBackground: async (name, work) => await work() }));

const { PredictionCalibration, actionTypeOf, mergeCalibrationRecords, LIVE_FALLBACK_GRACE_MS } =
    await import('./prediction-calibration.js');

/**
 * A loot log entry.
 * @param {number} id - characterActionId
 * @param {string} start - ISO start
 * @param {number} minutes - How long it ran
 * @returns {Object}
 */
function entry(id, start, minutes = 60) {
    const startTime = new Date(start);
    return {
        characterActionId: id,
        actionHrid: '/actions/milking/cow',
        startTime: startTime.toISOString(),
        endTime: new Date(startTime.getTime() + minutes * 60_000).toISOString(),
        actionCount: 100,
        drops: { '/items/milk': 100 },
    };
}

let calibration;

beforeEach(async () => {
    game.stored = {};
    game.handlers = {};
    game.dmHandlers = {};
    game.itemFlowRuns = {};
    // Readable storage is the neutral state. Several tests below make storage
    // unreadable and only some of them put it back, so it has to be reset here
    // rather than in the one describe that plays with it — otherwise a test
    // that merely runs after one of those silently gets its saves skipped.
    game.unavailable = false;
    game.characterId = 'char-1';
    game.profitPerHour = 1000;
    game.runProfit = { askProfit: 500, bidProfit: 400, askRevenue: 700, bidRevenue: 550, askCost: 200, bidCost: 150 };
    game.pricingMode = 'hybrid';
    game.gate = null;
    game.actionType = '/action_types/milking';
    game.upgradeItemHrid = undefined;
    game.artisanBonus = 0;
    game.profitCalls = [];
    game.drinkCostPerHour = 0;
    calibration = new PredictionCalibration();
    await calibration.initialize();
});

/** Deliver a loot log message and wait for the queued pass. */
async function send(lootLog) {
    game.handlers.loot_log_updated({ lootLog });
    await calibration.queue;
}

/**
 * The stored ledger's entries, unwrapping the `{clearedAt, entries}` shape a
 * save now writes (cleared-record.js). A bare array, if a test wrote one
 * directly, reads as itself.
 */
function storedEntries(key) {
    const value = game.stored[key];
    return Array.isArray(value) ? value : value?.entries || [];
}

/** Simulate another tab's write: the entries change, the clear epoch carries. */
function writeStoredEntries(key, entries) {
    game.stored[key] = { clearedAt: game.stored[key]?.clearedAt || 0, entries };
}

describe('actionTypeOf', () => {
    test('names the skill an action belongs to', () => {
        expect(actionTypeOf('/actions/milking/cow')).toBe('milking');
        expect(actionTypeOf('')).toBe('unknown');
    });
});

describe('pairing a forecast with a finished run', () => {
    test('writes nothing for the run that is still going', async () => {
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('writes the pair once a later run replaces it', async () => {
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        const records = await calibration.getRecords();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ id: 1, actionType: 'milking', predicted: 1000, actual: 500 });
        // The pair is persisted under this character's own key
        expect(storedEntries('lootLogHistory:calibration_char-1')).toHaveLength(1);
    });

    test('keeps the forecast taken while the run was going, not a later one', async () => {
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        // Gear changed, so the calculator now says something else entirely
        game.profitPerHour = 9999;
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect((await calibration.getRecords())[0].predicted).toBe(1000);
    });

    test('a production run is charged its inputs at the artisan reduction the forecast assumed', async () => {
        game.actionType = '/action_types/cooking';
        game.artisanBonus = 0.1;
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        // The tea ran out after the forecast; the run was still played under it
        game.artisanBonus = 0;
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect(await calibration.getRecords()).toHaveLength(1);
        expect(game.profitCalls).toEqual([{ artisanBonus: 0.1, fullChests: true }]);
    });

    test('the run is charged the drinks the forecast charged, so a tea bill is not read as drift', async () => {
        // A forecast of 1000/h net of a 300/h tea bill; the loot log's own
        // arithmetic (drops after tax, inputs) knows nothing of the teas
        game.drinkCostPerHour = 300;
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        // The tea price moved afterwards; the run was drunk at the forecast's
        game.drinkCostPerHour = 0;
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        const [record] = await calibration.getRecords();
        // 500 ask / 400 bid over the hour, less 300/h of drinks
        expect(record).toMatchObject({ predicted: 1000, actual: 200, actualBid: 100 });
    });

    test('a production run is charged its tea bill too', async () => {
        game.actionType = '/action_types/cooking';
        game.drinkCostPerHour = 150;
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect((await calibration.getRecords())[0]).toMatchObject({ actual: 350, actualBid: 250 });
    });

    test('the actual is priced on the sides the forecast was, and the raw ask/bid figures keep their meaning', async () => {
        // Buy at the ask, sell at the bid: revenue 550 at the bid, inputs 200 at the ask
        game.pricingMode = 'conservative';
        game.drinkCostPerHour = 50;
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        const [record] = await calibration.getRecords();
        expect(record).toMatchObject({
            predicted: 1000,
            actualOnSides: 300,
            pricingMode: 'conservative',
            // Ask on both sides and bid on both sides, as every pair has always stored them
            actual: 450,
            actualBid: 350,
        });
    });

    test('every pricing mode prices the run on its own Buy and Sell sides', async () => {
        const expected = { hybrid: 500, conservative: 350, optimistic: 550, patientBuy: 400 };
        for (const [index, [mode, onSides]] of Object.entries(expected).entries()) {
            const id = 1 + index * 2;
            game.pricingMode = mode;
            await send([entry(id, `2026-08-0${id}T10:00:00Z`)]);
            await send([entry(id + 1, `2026-08-0${id}T11:30:00Z`), entry(id, `2026-08-0${id}T10:00:00Z`)]);
            const record = (await calibration.getRecords()).find((r) => r.id === id);
            expect(record).toMatchObject({ actualOnSides: onSides, pricingMode: mode });
        }
    });

    test('the mode is the one the forecast was taken under, not the one in force when the run ends', async () => {
        game.pricingMode = 'optimistic';
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        game.pricingMode = 'conservative';
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect((await calibration.getRecords())[0]).toMatchObject({ actualOnSides: 550, pricingMode: 'optimistic' });
    });

    test('a forecast the mode changed under is not taken', async () => {
        let releaseGate;
        game.gate = new Promise((resolve) => {
            releaseGate = resolve;
        });
        game.handlers.loot_log_updated({ lootLog: [entry(1, '2026-08-04T10:00:00Z')] });
        // The calculator is in flight (gated) when the Buy/Sell dropdowns move
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        game.pricingMode = 'conservative';
        releaseGate();
        await calibration.queue;
        game.gate = null;
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect((await calibration.getRecords()).find((r) => r.id === 1)).toBeUndefined();
    });

    it.each([
        [0, 1],
        [10, 0],
    ])('a run off a +%i upgrade item leaves %i pairs', async (level, pairs) => {
        game.upgradeItemHrid = '/items/collectors_boots';
        const run = (id, start) => ({
            ...entry(id, start),
            primaryItemHash: `1::/item_locations/inventory::/items/collectors_boots::${level}`,
        });
        await send([run(1, '2026-08-04T10:00:00Z')]);
        await send([run(2, '2026-08-04T11:30:00Z'), run(1, '2026-08-04T10:00:00Z')]);

        expect(await calibration.getRecords()).toHaveLength(pairs);
    });

    test('a run whose inputs have no price on the Buy side is not paired against a cost of nothing', async () => {
        game.pricingMode = 'optimistic';
        game.runProfit = { ...game.runProfit, unpricedBid: true };
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);
        expect(await calibration.getRecords()).toHaveLength(0);
        // Left out, but counted for this character so the panel can say so; a repeat message is one run
        expect(calibration.unpricedBuySkips()).toBe(1);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);
        expect(calibration.unpricedBuySkips()).toBe(1);
        game.characterId = 'char-2';
        expect(calibration.unpricedBuySkips()).toBe(0);
        game.characterId = 'char-1';

        // The same gap on the side this mode does not buy on is no gap
        game.pricingMode = 'hybrid';
        await send([entry(3, '2026-08-04T12:00:00Z')]);
        await send([entry(4, '2026-08-04T13:30:00Z'), entry(3, '2026-08-04T12:00:00Z')]);
        expect(await calibration.getRecords()).toHaveLength(1);
        expect(calibration.unpricedBuySkips()).toBe(1);
    });

    test('refuses a run that was already over when the script started', async () => {
        // Both arrive at once: the older one never had a live forecast taken
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);
        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('does not write the same run twice', async () => {
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect(await calibration.getRecords()).toHaveLength(1);
    });

    test('skips runs too short for their rate to mean anything', async () => {
        await send([entry(1, '2026-08-04T10:00:00Z', 0.5)]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z', 0.5)]);

        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('turns the run total into a rate per hour', async () => {
        // Half an hour of running that paid 500 is 1000/h
        await send([entry(1, '2026-08-04T10:00:00Z', 30)]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z', 30)]);

        expect((await calibration.getRecords())[0].actual).toBe(1000);
    });

    test('records nothing for an action the calculators cannot forecast', async () => {
        game.actionType = '/action_types/combat';
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        expect(await calibration.getRecords()).toHaveLength(0);
        game.actionType = '/action_types/milking';
    });

    test('accepts a pair another recorder measured, into the same ledger', async () => {
        const written = await calibration.addRecord({
            id: 'combat|A|2026-08-04T10:00:00Z',
            actionType: 'combat',
            predicted: 1000,
            actual: 900,
            t: Date.now(),
        });

        expect(written).toBe(true);
        // Same store, same key: one history, whoever measured the pair
        expect(storedEntries('lootLogHistory:calibration_char-1')).toHaveLength(1);
    });

    test('every pair carries its script-version cohort marker', async () => {
        await calibration.addRecord({ id: 'combat|v|1', actionType: 'combat', predicted: 1, actual: 1, t: 0 });
        // Outside the userscript sandbox the version is null — but the field is
        // there, so a reader can split cohorts without guessing from timestamps
        const [stamped] = await calibration.getRecords();
        expect('v' in stamped).toBe(true);
        expect(stamped.v).toBeNull();

        // A caller that stamped its own version keeps it
        await calibration.addRecord({
            id: 'combat|v|2',
            actionType: 'combat',
            predicted: 1,
            actual: 1,
            t: 0,
            v: '9.9.9',
        });
        expect((await calibration.getRecords()).at(-1).v).toBe('9.9.9');
    });

    test('does not accept the same outside pair twice, nor one without a name', async () => {
        const record = { id: 'combat|A|t', actionType: 'combat', predicted: 1, actual: 1, t: 0 };
        expect(await calibration.addRecord(record)).toBe(true);
        expect(await calibration.addRecord(record)).toBe(false);
        expect(await calibration.addRecord({ actionType: 'combat', predicted: 1, actual: 1 })).toBe(false);
        expect(await calibration.getRecords()).toHaveLength(1);
    });

    test('a character switch mid-predict must not carry the departing forecast into the arriving ledger', async () => {
        let releaseGate;
        game.gate = new Promise((resolve) => {
            releaseGate = resolve;
        });

        // char-1's run starts; the forecast calculation is in flight (gated) when
        // the character-switch teardown fires.
        game.handlers.loot_log_updated({ lootLog: [entry(1, '2026-08-04T10:00:00Z')] });
        await Promise.resolve();
        await Promise.resolve();

        // feature-registry tears the module down before currentCharacterId moves,
        // then the id moves and the module is brought back up for char-2.
        calibration.disable();
        game.characterId = 'char-2';
        await calibration.initialize();
        await calibration.ready;

        // The gated forecast for char-1's run resolves only now, after the switch.
        releaseGate();
        await calibration.queue;

        // char-2's own loot log reuses a characterActionId — ids are only unique
        // within one character's history — so char-1's leftover pending forecast
        // must not be mistaken for a real char-2 pair.
        game.handlers.loot_log_updated({
            lootLog: [entry(3, '2026-08-04T12:00:00Z'), entry(1, '2026-08-04T10:00:00Z')],
        });
        await calibration.queue;

        const records = await calibration.getRecords();
        expect(records.find((r) => r.id === 1)).toBeUndefined();
        expect(storedEntries('lootLogHistory:calibration_char-2').find((r) => r.id === 1)).toBeUndefined();
    });

    test('drops the oldest pairs rather than growing without end', async () => {
        calibration.records = Array.from({ length: 1000 }, (_, i) => ({ id: `old-${i}`, t: i }));
        await send([entry(1, '2026-08-04T10:00:00Z')]);
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        const records = await calibration.getRecords();
        expect(records).toHaveLength(1000);
        expect(records[0].id).toBe('old-1');
        expect(records[records.length - 1].id).toBe(1);
    });
});

describe('measuring gathering runs the loot log panel never saw (the live-recorder fallback)', () => {
    /** One completion of the gathering run at `id`, as `action_completed` delivers it. */
    const gathering = (id, characterID = 'char-1') =>
        game.dmHandlers.action_completed({
            endCharacterAction: { id, characterID, actionHrid: '/actions/milking/cow' },
        });

    /**
     * Let the fire-and-forget forecast snapshot settle, without touching fake
     * timers: `_snapshotLive` awaits `_predict`, which awaits the mocked
     * `calculateGatheringProfit` — several microtask turns deep — so a couple of
     * ticks is not always enough.
     */
    const flush = async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    test('writes a pair from the recorder alone when the loot log panel is never opened', async () => {
        gathering(1);
        await flush();
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 30 * 60_000 };

        gathering(2); // a different run starting is how the watcher notices run 1 ended
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        const records = await calibration.getRecords();
        // Full chest values, as the forecast has
        expect(game.profitCalls).toEqual([{ fullChests: true }]);
        expect(records).toHaveLength(1);
        // Half an hour of running that paid 500 (the mocked loot-log arithmetic,
        // reused for the recorder's own drops) is 1000/h — same rate math as the
        // loot-log path, just fed from the recorder's own timestamps.
        expect(records[0]).toMatchObject({ id: 1, actionType: 'milking', predicted: 1000, actual: 1000 });
    });

    test('a pair from the recorder is charged the forecast drink bill as well', async () => {
        game.drinkCostPerHour = 250;
        gathering(1);
        await flush();
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 30 * 60_000 };

        gathering(2);
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        // 500 over half an hour is 1000/h, less 250/h of drinks; bid 800/h less the same
        expect((await calibration.getRecords())[0]).toMatchObject({ actual: 750, actualBid: 550 });
    });

    test('a pair from the recorder is priced on the forecast sides too', async () => {
        game.pricingMode = 'conservative';
        gathering(1);
        await flush();
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 30 * 60_000 };

        gathering(2);
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        // (550 bid revenue - 200 ask inputs) over half an hour
        expect((await calibration.getRecords())[0]).toMatchObject({
            actualOnSides: 700,
            pricingMode: 'conservative',
            actual: 1000,
            actualBid: 800,
        });
    });

    test('time the run went on unwatched is not part of the rate', async () => {
        gathering(1);
        await flush();
        // Half an hour watched, split by an hour and a half the tab was closed
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 120 * 60_000, unwatchedMs: 90 * 60_000 };

        gathering(2);
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        const records = await calibration.getRecords();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ id: 1, actual: 1000, durationSec: 30 * 60 });
    });

    test('an overlapping loot-log and recorder period is not counted twice', async () => {
        gathering(1);
        await flush();
        // The recorder's own duration (30 min) differs from the loot log entry's
        // (60 min, `entry()`'s default) on purpose — if the wrong side won, or
        // both wrote, the actual figure below would give it away.
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 30 * 60_000 };

        // The loot log panel happened to be open right as the run finished, and
        // claims it before the recorder fallback's grace period elapses
        await send([entry(2, '2026-08-04T11:30:00Z'), entry(1, '2026-08-04T10:00:00Z')]);

        gathering(2); // the watcher's own (later) notice that run 1 ended
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        const records = await calibration.getRecords();
        expect(records).toHaveLength(1);
        // The loot log's own figures (60 min, actual 500/h) — it claimed the run
        // first, and `recorded` refused the fallback's later write outright.
        expect(records[0]).toMatchObject({ id: 1, actual: 500 });
    });

    test('a run the recorder never captured (recording started after the run did, or is off) writes nothing', async () => {
        gathering(1);
        await flush();
        // game.itemFlowRuns[1] deliberately left unset

        gathering(2);
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('a run under the minimum duration is not written', async () => {
        gathering(1);
        await flush();
        game.itemFlowRuns[1] = { gained: { '/items/milk': 1 }, from: 0, to: 30_000 };

        gathering(2);
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('an action type the recorder does not watch never starts a live run', async () => {
        game.actionType = '/action_types/combat';
        game.dmHandlers.action_completed({
            endCharacterAction: { id: 1, characterID: 'char-1', actionHrid: '/actions/combat/rat' },
        });
        await flush();
        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        expect(await calibration.getRecords()).toHaveLength(0);
        game.actionType = '/action_types/milking';
    });

    test('disable() cancels a still-pending grace timer, so a switch before it fires writes nothing', async () => {
        gathering(1);
        await flush();
        game.itemFlowRuns[1] = { gained: { '/items/milk': 100 }, from: 0, to: 30 * 60_000 };
        gathering(2); // schedules the grace-period timer for run 1

        calibration.disable();
        game.characterId = 'char-2';
        await calibration.initialize();
        await calibration.ready;

        await vi.advanceTimersByTimeAsync(LIVE_FALLBACK_GRACE_MS);

        expect(await calibration.getRecords()).toHaveLength(0);
        game.characterId = 'char-1';
    });
});

describe('the ledger survives a failed read and a second tab', () => {
    const KEY = 'lootLogHistory:calibration_char-1';
    const pair = (id, t = 0) => ({ id, actionType: 'combat', predicted: 1, actual: 1, t });

    test('a load that cannot read storage keeps the pairs in memory', async () => {
        await calibration.addRecord(pair('a', 1));
        game.unavailable = true;
        calibration.store.reset();

        await calibration._load();

        expect((await calibration.getRecords()).map((r) => r.id)).toEqual(['a']);
    });

    test('a save while storage is unreadable is skipped and what is stored stays', async () => {
        await calibration.addRecord(pair('a', 1));
        game.unavailable = true;

        expect(await calibration.addRecord(pair('b', 2))).toBe(true);

        game.unavailable = false;
        expect(storedEntries(KEY).map((r) => r.id)).toEqual(['a']);
        expect((await calibration.getRecords()).map((r) => r.id)).toEqual(['a', 'b']);
    });

    test('a save folds in pairs another tab wrote meanwhile', async () => {
        await calibration.addRecord(pair('a', 1));
        writeStoredEntries(KEY, [...storedEntries(KEY), pair('c', 3)]);

        await calibration.addRecord(pair('b', 2));

        expect(storedEntries(KEY).map((r) => r.id)).toEqual(['a', 'b', 'c']);
        expect((await calibration.getRecords()).map((r) => r.id)).toEqual(['a', 'b', 'c']);
        // And the merged-in pair is known, so it is not accepted twice
        expect(await calibration.addRecord(pair('c', 3))).toBe(false);
    });

    test('once storage reads again the next save lands everything', async () => {
        game.unavailable = true;
        await calibration.addRecord(pair('a', 1));
        await calibration.addRecord(pair('b', 2));
        expect(game.stored[KEY]).toBeUndefined();

        game.unavailable = false;
        await calibration.addRecord(pair('c', 3));

        expect(storedEntries(KEY).map((r) => r.id)).toEqual(['a', 'b', 'c']);
    });

    test('a sync pull brings the other device pairs in, keeping the ones held', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.addRecord(pair('a', 1));
        await calibration.getRecords();
        writeStoredEntries(KEY, [...storedEntries(KEY), pair('c', 3)]);

        announceSyncPullApplied({ lootLogHistory: ['calibration_char-1'] });
        await vi.waitFor(() => expect(calibration.records.map((r) => r.id)).toEqual(['a', 'c']));
        // The pulled pair is known, so it is not accepted twice
        expect(await calibration.addRecord(pair('c', 3))).toBe(false);
    });

    test('a pull of another character changes nothing', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.getRecords();
        writeStoredEntries(KEY, [pair('c', 3)]);
        announceSyncPullApplied({ lootLogHistory: ['calibration_char-2'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calibration.records).toEqual([]);
    });

    test('a pull does not bring back what Clear removed, when the Clear write has not landed yet', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.addRecord(pair('a', 1));
        const before = structuredClone(game.stored[KEY]);
        await calibration.clear();
        await calibration.getRecords();
        game.stored[KEY] = before;

        announceSyncPullApplied({ lootLogHistory: ['calibration_char-1'] });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calibration.records).toEqual([]);
    });

    test('a pull after a character switch does not carry the departing pairs into the new one', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.addRecord(pair('a', 1));
        await calibration.getRecords();
        game.characterId = 'char-2';
        announceSyncPullApplied({ lootLogHistory: ['calibration_char-2'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calibration.store.get().entries).toEqual([]);
    });

    test('clearing is the one overwrite, and stamps what it writes', async () => {
        await calibration.addRecord(pair('a', 1));

        await calibration.clear();

        expect(storedEntries(KEY)).toEqual([]);
        // Stamped, so a peer's still-full copy cannot restore what was cleared
        // on the next sync pull (utils/cleared-record.js)
        expect(game.stored[KEY].clearedAt).toBeGreaterThan(0);
    });

    test('a character switch forgets the departing character’s pairs', async () => {
        await calibration.addRecord(pair('a', 1));
        game.characterId = 'char-2';

        await calibration.addRecord(pair('z', 9));

        expect(storedEntries('lootLogHistory:calibration_char-2').map((r) => r.id)).toEqual(['z']);
        expect(storedEntries(KEY).map((r) => r.id)).toEqual(['a']);
        game.characterId = 'char-1';
    });
});

describe('Clear survives a sync pull', () => {
    const pair = (id, t) => ({ id, actionType: 'combat', predicted: 1, actual: 1, t });
    const pool = (entries, clearedAt = 0) => ({ clearedAt, entries });

    test('a peer that still holds the cleared pairs does not bring them back', () => {
        // This device cleared and pushed; a peer that had not cleared pulls.
        // The plain union has no way to say a pair was thrown away, so without
        // the epoch the peer's still-full copy restores it — and restores it
        // back to this device on the next pull
        const full = [pair('old-1', 500), pair('old-2', 600)];
        const cleared = pool([], 1_000);

        const peerPulled = mergeCalibrationRecords(full, cleared);
        expect(peerPulled).toEqual(pool([], 1_000));
        expect(mergeCalibrationRecords(cleared, peerPulled)).toEqual(pool([], 1_000));
    });

    test('a pair recorded elsewhere after the clear still arrives', () => {
        const cleared = pool([], 1_000);
        const peer = pool([pair('before', 500), pair('after', 2_000)], 1_000);

        expect(mergeCalibrationRecords(cleared, peer).entries.map((r) => r.id)).toEqual(['after']);
    });

    test('the fold is order-independent', () => {
        const cleared = pool([], 1_000);
        const peer = pool([pair('before', 500), pair('after', 2_000)], 1_000);

        expect(mergeCalibrationRecords(cleared, peer).entries.map((r) => r.id)).toEqual(['after']);
        expect(mergeCalibrationRecords(peer, cleared).entries.map((r) => r.id)).toEqual(['after']);
    });

    test('a ledger no clear has touched folds exactly as it did', () => {
        const merged = mergeCalibrationRecords([pair('mine', 5_000)], [pair('theirs', 6_000)]);
        expect(merged.clearedAt).toBe(0);
        expect(merged.entries.map((r) => r.id)).toEqual(['mine', 'theirs']);
    });
});

describe('a pair added without a stamp is stamped once the ledger is read (#1432)', () => {
    const KEY = 'lootLogHistory:calibration_char-1';
    const SERVER = 1_900_000_000_000;

    test('a fast-clock Clear the stored ledger carries floors it, so the load does not drop it', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        const { resetOwnClear } = await import('../../utils/cleared-record.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            resetServerClock();
            resetOwnClear();
            // Cleared on a clock 3 minutes fast before a reload; the server's time is now behind that Clear
            const clear = SERVER + 180_000;
            game.stored[KEY] = { clearedAt: clear, entries: [] };
            vi.setSystemTime(SERVER + 185_000);
            learnServerClock(SERVER + 5_000, SERVER + 185_000);

            const fresh = new PredictionCalibration();
            expect(await fresh.addRecord({ id: 'combat|z|1', actionType: 'combat', predicted: 1, actual: 1 })).toBe(
                true
            );

            const [kept] = storedEntries(KEY);
            expect(kept?.id).toBe('combat|z|1');
            expect(kept.t).toBeGreaterThan(clear);
        } finally {
            vi.useRealTimers();
            resetServerClock();
            resetOwnClear();
        }
    });
});
