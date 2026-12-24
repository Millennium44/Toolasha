/**
 * Transmuting catalysts: the slotted catalyst can also be what comes out, or what goes in. Both runs are real
 * (test server, 2026-12-23). In each message the inputs come off in one step, then every catalyst spent and
 * every item made is a row of its own for its stack.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const PRIME = '/items/prime_catalyst';
const TRANSMUTATION = '/items/catalyst_of_transmutation';
const COINIFICATION = '/items/catalyst_of_coinification';
const DECOMPOSITION = '/items/catalyst_of_decomposition';
const STONE = '/items/crushed_philosophers_stone';

const game = vi.hoisted(() => ({ items: {} }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_id, fallback) => fallback },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => game.items[hrid] ?? null,
        getCurrentCharacterId: () => 'char-1',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getInventory: () => [],
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 1,
    getItemPrices: () => null,
    getItemPriceInfo: () => ({ price: 1, source: 'book', estimated: false }),
    getPricingMode: () => 'ask',
}));
vi.mock('./alchemy-session-store.js', () => ({
    createAlchemySessionStore: () => ({
        load: async () => [],
        save: async () => true,
        clear: async () => {},
        forget: () => {},
    }),
    mergeSessionCopies: (a) => a,
    NO_CHARACTER: 'none',
}));

const { transmuteHistoryTracker: tracker } = await import('./transmute-history-tracker.js');

const NAMES = { P: PRIME, T: TRANSMUTATION, C: COINIFICATION, D: DECOMPOSITION, S: STONE };
const rowsOf = (text) =>
    text
        .split(' ')
        .map((row) => ({ id: row.replace(/\d+$/, ''), itemHrid: NAMES[row[0]], count: Number(/\d+$/.exec(row)[0]) }));

/** Play `count: rows` messages against stacks held before the first @returns {Promise<Object>} The session */
async function play(input, catalyst, held, messages, seeded = []) {
    tracker.itemCounts.noteEach(rowsOf(held));
    tracker.seededHrids = new Set(seeded);
    tracker.lastCurrentCount = 0;
    tracker.activeSession = {
        inputItemHrid: input,
        totalAttempts: 0,
        totalSuccesses: 0,
        results: {},
        bulkMultiplier: 1,
        startTime: 1,
    };
    for (const [currentCount, rows] of messages) {
        await tracker.handleActionCompleted({
            endCharacterAction: {
                actionHrid: '/actions/alchemy/transmute',
                primaryItemHash: `char-1::/item_locations/inventory::${input}::0`,
                secondaryItemHash: `char-1::/item_locations/inventory::${catalyst}::0`,
                currentCount,
            },
            endCharacterItems: rowsOf(rows),
        });
    }
    return tracker.activeSession;
}
const made = (session) => Object.fromEntries(Object.entries(session.results).map(([hrid, row]) => [hrid, row.count]));

beforeEach(() => {
    const table = [COINIFICATION, DECOMPOSITION, TRANSMUTATION, PRIME, STONE].map((itemHrid) => ({ itemHrid }));
    game.items = Object.fromEntries(
        Object.values(NAMES).map((hrid) => [
            hrid,
            { name: hrid, itemLevel: 1, sellPrice: 1, alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: table } },
        ])
    );
    tracker.activeSession = null;
    tracker.characterId = 'char-1';
    tracker.trackedActionId = null;
    tracker.itemCounts.reset();
});

describe('transmuting catalysts', () => {
    test('a success that makes the slotted catalyst is a success, and one was spent', async () => {
        const session = await play(PRIME, TRANSMUTATION, 'P5671 T10000 C0 D0 S9350', [
            [2, 'T9999 T9998 T9999 P5669 P5670'],
            [4, 'P5668'],
            [6, 'D1 T9998 P5666'],
            [8, 'C1 T9997 P5664'],
            [10, 'C2 T9996 T9995 P5662 P5663'],
            [12, 'P5661'],
            [15, 'D2 T9994 T9993 P5658 P5659'],
            [18, 'T9992 T9993 P5656'],
        ]);
        expect(session.totalAttempts).toBe(18);
        expect(session.totalSuccesses).toBe(9);
        expect(made(session)).toEqual({ [TRANSMUTATION]: 2, [PRIME]: 3, [COINIFICATION]: 2, [DECOMPOSITION]: 2 });
        expect(session.catalystsUsed).toEqual({ [TRANSMUTATION]: 9 });
    });

    test('one kind as input, catalyst and output at once', async () => {
        const session = await play(PRIME, PRIME, 'P5637 T9979 C7 D6 S9352', [
            [2, 'D7 P5635 P5634'],
            [5, 'T9980 P5631 P5630 P5631 P5630'],
            [7, 'T9981 P5628 P5627'],
            [9, 'D8 P5625 P5624'],
            [11, 'P5622 P5621 P5622'],
            [14, 'C8 S9353 P5619 P5618 P5617'],
        ]);
        expect(session.totalAttempts).toBe(14);
        expect(session.totalSuccesses).toBe(8);
        expect(made(session)).toEqual({
            [DECOMPOSITION]: 2,
            [TRANSMUTATION]: 2,
            [PRIME]: 2,
            [COINIFICATION]: 1,
            [STONE]: 1,
        });
        expect(session.catalystsUsed).toEqual({ [PRIME]: 8 });
    });

    test('a failure of a catalyst with itself slotted spends no catalyst', async () => {
        const session = await play(PRIME, PRIME, 'P10 T0 C0 D0 S0', [[1, 'P9']]);
        expect(session.totalSuccesses).toBe(0);
        expect(session.catalystsUsed).toEqual({ [PRIME]: 0 });
    });

    // The game drops an empty stack, so the next copy arrives under a new id (`Tb` after `T`)
    test('the last slotted catalyst coming back as a new stack is a success', async () => {
        const rows = [
            [1, 'T0 Tb1 P9'],
            [2, 'P8'],
        ];
        const session = await play(PRIME, TRANSMUTATION, 'P10 T1 C0 D0 S0', rows, [PRIME, TRANSMUTATION]);
        expect(session.totalSuccesses).toBe(1);
        expect(made(session)).toEqual({ [TRANSMUTATION]: 1 });
    });

    test('the last catalyst returned beside a failure is one spent, not two', async () => {
        const rows = [[2, 'T0 Tb1 P8']];
        const session = await play(PRIME, TRANSMUTATION, 'P10 T1 C0 D0 S0', rows, [PRIME, TRANSMUTATION]);
        expect(session.totalSuccesses).toBe(1);
        expect(session.catalystsUsed).toEqual({ [TRANSMUTATION]: 1 });
    });

    test('a catalyst made after the slot ran dry is a success', async () => {
        const rows = [[1, 'Tb1 P9']];
        const session = await play(PRIME, TRANSMUTATION, 'P10 C0 D0 S0', rows, [PRIME, TRANSMUTATION]);
        expect(session.totalSuccesses).toBe(1);
        expect(made(session)).toEqual({ [TRANSMUTATION]: 1 });
        expect(session.catalystsUsed).toEqual({ [TRANSMUTATION]: 0 });
    });

    test('a catalyst stack never counted before is not read as made', async () => {
        const session = await play(PRIME, TRANSMUTATION, 'P10 C0 D0 S0', [[1, 'C1 T9999 P9']], [PRIME]);
        expect(made(session)).toEqual({ [COINIFICATION]: 1 });
    });
});
