/**
 * The live combat session joining the archived ones.
 *
 * The attribution math is tested in `gold-sources.test.js`; what this pins is
 * the wiring bug it cannot see — a character deep in one long, never-archived
 * fight had today's whole loot in no session at all, so the combat row read 0
 * while the residual carried the day.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    archived: [],
    live: null,
    /** What the collector holds but withholds from the overlay: a restored run that has ended */
    lastRun: undefined,
    /** The combat loot recorder's rows */
    liveDays: [],
    /** Item details by hrid, for the basis pricer's openable branch */
    details: {},
    /** Stored alchemy sessions by store key */
    alchemy: {},
    /** Expected-value answers by hrid */
    ev: {},
    /** Untradable capes: hrid -> level -> {value, partial} from the shared cape convention */
    capes: {},
    capeCalls: [],
    /** Production income days */
    production: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => null,
        getCurrentCharacterId: () => 'me',
        getItemDetails: (hrid) => game.details[hrid] ?? null,
    },
}));
vi.mock('../market/trade-ledger-store.js', () => ({
    default: { isReady: () => game.ledgerReady === true, getRecords: () => [], unreadText: () => game.unread ?? null },
}));
vi.mock('../combat-stats/combat-session-history.js', () => ({
    loadSessions: async () => game.archived,
    sessionKey: (data) =>
        data?.players?.length && data?.combatStartTime
            ? `${data.players.map((p) => p.name).join(',')}|${data.combatStartTime}`
            : null,
    MAX_SESSIONS: 50,
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: {
        getLatestData: () => game.live,
        getLastRun: () => (game.lastRun === undefined ? game.live : game.lastRun),
    },
}));
vi.mock('../enhancement/enhancement-storage.js', () => ({ loadSessions: async () => ({}) }));
vi.mock('../alchemy/alchemy-session-store.js', () => ({
    createAlchemySessionStore: (key) => ({ load: async () => game.alchemy[key] || [] }),
    mergeSessionCopies: (a) => a,
    NO_CHARACTER: 'none',
}));
vi.mock('../actions/loot-log-history.js', () => ({
    default: { getHistoricalEntries: async () => [] },
}));
vi.mock('./networth-history.js', () => ({
    default: { getHistory: () => [{ t: 1, total: 5 }], recordedHistory: () => [{ t: 1, total: 9 }] },
}));
vi.mock('./production-income-recorder.js', () => ({
    default: { load: async () => game.production },
    mergeProductionDays: (a) => a,
}));
vi.mock('./chest-opening-recorder.js', () => ({
    default: { load: async () => [] },
    mergeChestOpeningDays: (a) => a,
}));
vi.mock('./combat-loot-recorder.js', () => ({
    default: { load: async () => game.liveDays },
    mergeCombatLootDays: (a) => a,
}));
vi.mock('./item-flow-recorder.js', () => ({ default: { load: async () => [] } }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 0,
}));
vi.mock('./networth-calculator.js', () => ({
    GUILD_RATE_UNKNOWN_NOTE: 'no exchange rate yet — open the Guild Shop exchange to read it',
    calculateCraftingCost: (itemHrid) =>
        itemHrid === '/items/culinary_cape' ? 300_000 : itemHrid === '/items/partial_cape' ? 120_000 : 0,
    calculateCraftingCostDetailed: (itemHrid) => ({
        cost: itemHrid === '/items/culinary_cape' ? 300_000 : itemHrid === '/items/partial_cape' ? 120_000 : 0,
        partial: itemHrid === '/items/partial_cape',
    }),
    TOKEN_INCLUDE_SETTINGS: { labyrinth: 'networth_includeLabyrinthTokens', task: 'networth_includeTaskTokens' },
    tokenKind: (itemHrid) => ({ '/items/labyrinth_token': 'labyrinth', '/items/task_token': 'task' })[itemHrid] ?? null,
    networthCarriedValue: (itemHrid) => {
        if (itemHrid === '/items/broken_chest') throw new Error('unreadable');
        return itemHrid === '/items/partial_chest' ? { value: 7_000, partial: true } : null;
    },
    networthUnitValue: (itemHrid) => ({ '/items/task_token': 40_000, '/items/coin': 1 })[itemHrid] ?? 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { isInitialized: true, calculateExpectedValue: (hrid) => game.ev[hrid] ?? null },
}));

vi.mock('../../utils/untradable-cape.js', () => ({
    isUntradableCape: (hrid) => hrid in game.capes,
    // No cape recipe is priced in this suite, so no base is ever plainly free
    baseCapeIsPlainZero: () => false,
}));
vi.mock('../enhancement/untradable-cape-value.js', () => ({
    getUntradableCapeValue: (hrid, level, options) => {
        game.capeCalls.push([hrid, level, options]);
        return game.capes[hrid]?.[level] ?? { value: null, partial: true };
    },
}));

const { collectGoldSourceInputs, createBasisPricer } = await import('./gold-sources-collect.js');

const session = (start, names = ['Me']) => ({
    key: `${names.join(',')}|${start}`,
    combatStartTime: start,
    players: names.map((name) => ({ name, isCurrentPlayer: true, loot: {} })),
});

beforeEach(() => {
    game.details = {};
    game.alchemy = {};
    game.ev = {};
    game.capes = {};
    game.capeCalls = [];
    game.archived = [];
    game.live = null;
    game.lastRun = undefined;
    game.liveDays = [];
    game.production = [];
});

describe('alchemy sessions', () => {
    test('a self-return count an older build lowered by mistake is read as it was recorded', async () => {
        const selfReturn = { count: 5, totalValue: 0, priceEach: 0, isSelfReturn: true, unpriced: false };
        const recorded = {
            id: 'transmute_1',
            trackerVersion: 6,
            totalAttempts: 10,
            results: { '/items/mirror_of_protection': selfReturn },
        };
        const lowered = {
            ...recorded,
            results: {
                '/items/mirror_of_protection': { ...selfReturn, count: 2, recordedCount: 5, countBasis: 'derived' },
            },
            repair: {
                id: 'transmute-self-return-batching',
                at: 9,
                outcome: 'repaired',
                itemHrid: '/items/mirror_of_protection',
                from: 5,
                to: 2,
            },
        };
        game.alchemy = { transmuteSessions: [lowered] };
        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.alchemySessions).toEqual([{ ...recorded, kind: 'transmute' }]);
    });
});

describe('the alchemy row', () => {
    const value = async (sessions) => {
        const { attributeGoldSources } = await import('./gold-sources.js');
        const startTime = new Date(2026, 7, 28, 9).getTime();
        game.alchemy = Object.fromEntries(
            Object.entries(sessions).map(([key, session]) => [key, [{ startTime, ...session }]])
        );
        const inputs = await collectGoldSourceInputs({ price: (hrid) => (hrid === '/items/coin' ? null : 100) });
        return attributeGoldSources({ ...inputs, from: startTime, to: startTime }).totals.sources.alchemy;
    };

    test('pays the coin fee on every attempt, at the bulk the session ran', async () => {
        game.details['/items/holy_cheese'] = {
            itemLevel: 80,
            sellPrice: 1600,
            alchemyDetail: { bulkMultiplier: 1 },
        };
        const run = {
            inputItemHrid: '/items/holy_cheese',
            totalAttempts: 10,
            bulkMultiplier: 3,
            results: { '/items/out': { count: 50 } },
        };
        // Items: 50 × 100 made less 30 × 100 used. Fees are per item: 1600 / 5 to transmute, (10 + 80) × 5 to
        // decompose, nothing to coinify
        expect(await value({ transmuteSessions: run })).toBe(2000 - 30 * 320);
        expect(await value({ decomposeSessions: run })).toBe(2000 - 30 * 450);
        expect(await value({ coinifySessions: run })).toBe(2000);
    });

    test('counts the coins and unlisted currency an item breaks down into', async () => {
        // A Small Pouch gives back 5,000 coins among its materials
        const run = {
            inputItemHrid: '/items/small_pouch',
            totalAttempts: 3,
            results: {
                '/items/coin': { count: 15_000, totalValue: 0 },
                '/items/rough_leather': { count: 6, totalValue: 0 },
            },
        };
        expect(await value({ decomposeSessions: run })).toBe(15_000 + 600 - 300);
    });

    test('tells an input’s own outputs from what any alchemy action can drop', async () => {
        game.details['/items/log'] = {
            alchemyDetail: {
                transmuteDropTable: [{ itemHrid: '/items/alchemy_essence' }],
                decomposeItems: [{ itemHrid: '/items/woodcutting_essence', count: 1 }],
            },
        };
        const { alchemyOutputsOf } = await collectGoldSourceInputs({ price: () => 0 });
        expect(alchemyOutputsOf('/items/log', 'transmute')).toEqual(['/items/alchemy_essence']);
        expect(alchemyOutputsOf('/items/log', 'decompose')).toEqual(['/items/woodcutting_essence']);
        expect(alchemyOutputsOf('/items/unknown', 'decompose')).toBeNull();
    });
});

describe('the net worth series', () => {
    test('is the recorded one, which the price records beside it add up with', async () => {
        expect((await collectGoldSourceInputs()).series).toEqual([{ t: 1, total: 9 }]);
    });
});

describe('the labyrinth runs', () => {
    test('come from this character’s own ledger, and a token its setting leaves out is told apart', async () => {
        const { default: storage } = await import('../../core/storage.js');
        const { default: config } = await import('../../core/config.js');
        const runs = [{ key: '2026-08-28T01:00:00Z' }];
        const get = vi
            .spyOn(storage, 'get')
            .mockImplementation(async (key, store, fallback) =>
                key === 'labyrinthRunLedger_me' && store === 'labyrinth' ? runs : fallback
            );
        const setting = vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key) => key !== 'networth_includeLabyrinthTokens');

        const { labyrinthRuns, leftOut } = await collectGoldSourceInputs({ price: () => 0 });
        expect(labyrinthRuns).toEqual(runs);
        const out = ['/items/labyrinth_token', '/items/task_token', '/items/purdoras_box_combat'].filter(leftOut);
        expect(out).toEqual(['/items/labyrinth_token']);
        get.mockRestore();
        setting.mockRestore();
    });
});

describe('the live combat record', () => {
    test('reaches the attribution alongside the archive', async () => {
        game.liveDays = [{ d: '2026-08-28', runs: {} }];
        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatLootDays).toEqual(game.liveDays);
    });

    test('an offline window is left to the offline row only when that row holds its income', async () => {
        const at = (hour) => `2026-08-28T0${hour}:00:00.123456Z`;
        const window = (from, to) => [Date.parse(at(from)), Date.parse(at(to))];
        const day = (d, offline) => ({ d, runs: {}, offline });
        game.liveDays = [
            day('2026-08-28', [window(1, 2), window(3, 5), window(6, 7)]),
            day('2026-08-20', [[1, 2]]),
            day('2026-08-19', [[3, 4]]),
        ];
        game.production = [
            // Two of the day's three logins reached the row, one at a loss
            {
                d: '2026-08-28',
                offlineProfit: -200,
                offlineBase: 0,
                offlineSessions: { [`${at(1)}|${at(2)}`]: 300, [`${at(6)}|${at(7)}`]: -500 },
            },
            // From before sessions were kept apart: which windows it holds is not known
            { d: '2026-08-20', offlineProfit: 900 },
            // Production alone, no offline income
            { d: '2026-08-19', outputValue: 50, offlineProfit: 0 },
        ];
        const { combatLootDays } = await collectGoldSourceInputs({ price: () => 0 });
        expect(combatLootDays.map((row) => row.offline)).toEqual([[window(1, 2), window(6, 7)], [[1, 2]], []]);
        // The recorder's own rows are not touched
        expect(game.liveDays[0].offline).toHaveLength(3);
    });
});

describe('the task reroll history', () => {
    test('is read from this character’s own key, and only read', async () => {
        const { default: storage } = await import('../../core/storage.js');
        const history = [{ taskId: 't1', retiredAt: 1, goldSpent: 30_000, cowbellsSpent: 0 }];
        const get = vi
            .spyOn(storage, 'get')
            .mockImplementation(async (key, store, fallback) =>
                key === 'taskRerollHistory_me' && store === 'rerollSpending' ? history : fallback
            );
        const set = vi.spyOn(storage, 'set');

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.taskRerolls).toEqual(history);
        // A reader never migrates or rewrites the tracker's record
        expect(set).not.toHaveBeenCalledWith(
            expect.stringContaining('taskReroll'),
            expect.anything(),
            'rerollSpending'
        );

        get.mockRestore();
        set.mockRestore();
    });
});

describe('the live combat session', () => {
    test('a run in progress counts even though nothing has archived it yet', async () => {
        game.live = {
            combatStartTime: '2026-08-28T01:00:00Z',
            players: [{ name: 'Me', isCurrentPlayer: true, loot: {} }],
        };

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatSessions).toHaveLength(1);
        expect(inputs.combatSessions[0].combatStartTime).toBe('2026-08-28T01:00:00Z');
    });

    test('the archive count leaves the run in progress out', async () => {
        game.archived = [session('2026-08-27T01:00:00Z')];
        game.live = {
            combatStartTime: '2026-08-28T01:00:00Z',
            players: [{ name: 'Me', isCurrentPlayer: true, loot: {} }],
        };

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatSessions).toHaveLength(2);
        expect(inputs.archivedSessionCount).toBe(1);
    });

    test('a live run the archive already holds is not counted twice', async () => {
        game.archived = [session('2026-08-28T01:00:00Z')];
        game.live = {
            combatStartTime: '2026-08-28T01:00:00Z',
            players: [{ name: 'Me', isCurrentPlayer: true, loot: {} }],
        };

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatSessions).toHaveLength(1);
    });

    test('a run that ended before a reload counts though the overlay withholds it', async () => {
        // Restored from storage, over, and not yet archived — the archive only
        // takes a run when the next one starts. The overlay is right to hide it;
        // the ledger is not, or its loot is gone until the character fights again
        game.live = null;
        game.lastRun = {
            combatStartTime: '2026-08-28T01:00:00Z',
            restored: true,
            players: [{ name: 'Me', isCurrentPlayer: true, loot: {} }],
        };

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatSessions).toHaveLength(1);
        expect(inputs.combatSessions[0].combatStartTime).toBe('2026-08-28T01:00:00Z');
    });

    test('no live run means the archive alone, and an empty one stays out', async () => {
        game.archived = [session('2026-08-27T01:00:00Z')];
        game.live = { combatStartTime: '2026-08-28T01:00:00Z', players: [] };

        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.combatSessions).toHaveLength(1);
        expect(inputs.combatSessions[0].combatStartTime).toBe('2026-08-27T01:00:00Z');
    });
});

describe('the cost-basis pricer', () => {
    test('a partial openable expected value is not a carrying value', () => {
        game.details['/items/chest'] = { isOpenable: true };
        game.ev['/items/chest'] = { expectedValue: 500, isPartial: true, missingCount: 1 };
        expect(createBasisPricer(() => null)('/items/chest', 0)).toBeNull();
        game.ev['/items/chest'] = { expectedValue: 500, isPartial: false, missingCount: 0 };
        expect(createBasisPricer(() => null)('/items/chest', 0)).toBe(500);
    });

    test('a partial expected value still lets a complete crafting bill answer', () => {
        game.details['/items/culinary_cape'] = { isOpenable: true };
        game.ev['/items/culinary_cape'] = { expectedValue: 5, isPartial: true };
        expect(createBasisPricer(() => null)('/items/culinary_cape', 0)).toBe(300_000);
    });

    test('falls back to material cost for a base item the market cannot price', () => {
        const basis = createBasisPricer(() => null);
        expect(basis('/items/culinary_cape', 0)).toBe(300_000);
    });

    test('a crafting bill with an unpriced input is unvalued, not a silent lower bound', () => {
        const basis = createBasisPricer(() => null);
        expect(basis('/items/partial_cape', 0)).toBeNull();
    });

    test('never answers an enhanced lookup with the base item’s cost', () => {
        // A decompose session records the enhancement level of what it ate,
        // and a +8 cape is worth far more than its +0 materials. Falling back
        // to the base figure silently mis-costed the session; null sends it
        // to the counted "could not be valued" path instead.
        const basis = createBasisPricer(() => null);
        expect(basis('/items/culinary_cape', 8)).toBeNull();
    });

    test('a real market price is used at any level before any fallback', () => {
        const basis = createBasisPricer((itemHrid, level) => (level === 8 ? 5_000_000 : null));
        expect(basis('/items/culinary_cape', 8)).toBe(5_000_000);
    });
});

describe('the cost-basis pricer: untradable capes', () => {
    test('an unrefined cape no recipe prices takes the shared cape value, in the networth context', () => {
        game.capes['/items/gatherer_cape'] = { 0: { value: 4_000_000, partial: false } };
        expect(createBasisPricer(() => null)('/items/gatherer_cape', 0)).toBe(4_000_000);
        expect(game.capeCalls[0]).toEqual(['/items/gatherer_cape', 0, { context: 'networth' }]);
    });

    test('a refined cape at a nonzero level takes the convention figure, not null', () => {
        game.capes['/items/gatherer_cape_refined'] = {
            0: { value: 90_000_000, partial: false },
            4: { value: 120_000_000, partial: false },
        };
        const basis = createBasisPricer(() => null);
        expect(basis('/items/gatherer_cape_refined', 4)).toBe(120_000_000);
        expect(basis('/items/gatherer_cape_refined', 0)).toBe(90_000_000);
    });

    test('two capes of one kind, a repeat lookup and a sibling, are each valued and remembered', () => {
        game.capes['/items/gatherer_cape'] = { 0: { value: 4_000_000, partial: false } };
        game.capes['/items/chance_cape'] = { 0: { value: 6_000_000, partial: false } };
        const basis = createBasisPricer(() => null);
        expect(basis('/items/gatherer_cape', 0)).toBe(4_000_000);
        expect(basis('/items/chance_cape', 0)).toBe(6_000_000);
        expect(basis('/items/gatherer_cape', 0)).toBe(4_000_000);
        expect(game.capeCalls).toHaveLength(2);
    });

    test('a cape the setting leaves unpriced (nothing or a floor) stays unvalued, never 0', () => {
        game.capes['/items/gatherer_cape'] = { 0: { value: null, partial: true } };
        game.capes['/items/chance_cape_refined'] = { 0: { value: 800, partial: true } };
        const basis = createBasisPricer(() => null);
        expect(basis('/items/gatherer_cape', 0)).toBeNull();
        expect(basis('/items/chance_cape_refined', 0)).toBeNull();
    });

    test('a real market price still wins over the cape value', () => {
        game.capes['/items/gatherer_cape'] = { 0: { value: 4_000_000, partial: false } };
        expect(createBasisPricer(() => 7)('/items/gatherer_cape', 0)).toBe(7);
    });
});

describe('a trade ledger still loading', () => {
    test('is reported, so the panel can ask again', async () => {
        const inputs = await collectGoldSourceInputs({ price: () => 0 });
        expect(inputs.tradesPending).toBe(true);
    });

    test('one read only in part is named', async () => {
        Object.assign(game, { ledgerReady: true, unread: 'Some recorded fills' });
        try {
            const inputs = await collectGoldSourceInputs({ price: () => 0 });
            expect(inputs.tradesPending).toBe(false);
            expect(inputs.tradesUnread).toBe('Some recorded fills');
        } finally {
            Object.assign(game, { ledgerReady: false, unread: null });
        }
    });
});

test('an opened chest is taken off at what net worth carries it at, minimum and all', async () => {
    const { carriedAt } = await collectGoldSourceInputs({ price: () => 0 });
    expect(carriedAt('/items/partial_chest')).toEqual({ value: 7_000, partial: true });
    expect(carriedAt('/items/mystery_chest')).toBeNull();
    expect(carriedAt('/items/broken_chest')).toBeNull();
});
