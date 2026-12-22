/**
 * Attempts made while the page stays open, in all three alchemy histories.
 *
 * A message carries the action's running count, so attempts are a difference from the last count seen. A
 * session opened by a completed batch has no such count and reads the batch as one attempt. Two paths opened
 * one that way with the page open: a batch landing while the previous item's session was being saved, and the
 * first batch after the history was cleared mid-run.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ inventory: [], actions: [], socket: { open: true } }));
const store = vi.hoisted(() => ({ sessions: [], reading: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_id, fallback) => fallback },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ({
            name: hrid,
            sellPrice: 40,
            itemLevel: 1,
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteDropTable: [{ itemHrid: '/items/garnet', dropRate: 1, minCount: 1, maxCount: 1 }],
                decomposeItems: [{ itemHrid: '/items/dust', count: 1 }],
            },
        }),
        getCurrentCharacterId: () => 'char-1',
        getCurrentActions: () => game.actions,
        characterData: null,
        getOfflineHourCap: () => 20,
        isFromActiveSocket: (context) => context?.socket === game.socket,
        get characterItems() {
            return game.inventory;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 10,
    getItemPrices: () => null,
    getItemPriceInfo: () => ({ price: 10, source: 'book', estimated: false }),
}));
vi.mock('./alchemy-session-store.js', () => ({
    createAlchemySessionStore: () => ({
        load: async () => {
            if (store.reading) await store.reading;
            return structuredClone(store.sessions);
        },
        save: async (_scope, sessions) => {
            // Like the real store, a session missing from the list written is not a delete
            const byId = new Map([...store.sessions, ...sessions].map((s) => [s.id, structuredClone(s)]));
            store.sessions = [...byId.values()];
        },
        clear: async () => {
            store.sessions = [];
            return true;
        },
        forget: () => {},
    }),
    mergeSessionCopies: (a) => a,
    NO_CHARACTER: 'none',
}));

const { transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { decomposeHistoryTracker } = await import('./decompose-history-tracker.js');

const INVENTORY = '/item_locations/inventory';
const GEM = '/items/amber';
const RUBY = '/items/ruby';

describe.each([
    ['transmute', transmuteHistoryTracker],
    ['coinify', coinifyHistoryTracker],
    ['decompose', decomposeHistoryTracker],
])('%s with the page open', (kind, tracker) => {
    const held = { [GEM]: 1000, [RUBY]: 1000 };
    const action = (id, hrid, currentCount) => ({
        id,
        actionHrid: `/actions/alchemy/${kind}`,
        primaryItemHash: `char-1::${INVENTORY}::${hrid}::0`,
        secondaryItemHash: '',
        currentCount,
        isDone: false,
        ordinal: 1,
    });
    const row = (hrid) => ({
        id: hrid === GEM ? 1 : 2,
        itemLocationHrid: INVENTORY,
        itemHrid: hrid,
        enhancementLevel: 0,
        count: held[hrid],
    });
    const refresh = () => (game.inventory = [row(GEM), row(RUBY)]);

    /** A batch of failed attempts bringing the action to `currentCount` */
    function batch(id, hrid, currentCount, size) {
        held[hrid] -= size;
        refresh();
        game.actions = [action(id, hrid, currentCount)];
        return tracker.handlers.actionCompleted(
            {
                type: 'action_completed',
                endCharacterAction: action(id, hrid, currentCount),
                endCharacterItems: [row(hrid)],
            },
            { socket: game.socket }
        );
    }

    const attempts = (hrid) =>
        store.sessions.filter((s) => s.inputItemHrid === hrid).reduce((sum, s) => sum + s.totalAttempts, 0);

    beforeEach(async () => {
        held[GEM] = 1000;
        held[RUBY] = 1000;
        refresh();
        store.sessions = [];
        store.reading = null;
        tracker.activeSession = null;
        tracker.isInitialized = false;
        game.actions = [action(1, GEM, 0)];
        tracker.initialize();
        await vi.waitFor(() => expect(tracker.activeSession).not.toBeNull());
        await batch(1, GEM, 5, 5);
    });

    test('a batch landing while the previous item is being saved counts in full', async () => {
        let finishRead;
        store.reading = new Promise((resolve) => (finishRead = resolve));
        game.actions = [action(2, RUBY, 0)];
        const switched = tracker.handlers.actionsUpdated({}, { socket: game.socket });
        const landed = batch(2, RUBY, 4, 4);
        await Promise.resolve();
        store.reading = null;
        finishRead();
        await Promise.all([switched, landed]);
        await batch(2, RUBY, 7, 3);

        expect(attempts(GEM)).toBe(5);
        expect(attempts(RUBY)).toBe(7);
        expect(store.sessions).toHaveLength(2);
    });

    test('the first batch after the history is cleared mid-run counts in full', async () => {
        expect(await tracker.clearHistory()).toBe(true);
        expect(store.sessions).toHaveLength(0);
        await batch(1, GEM, 11, 6);

        expect(attempts(GEM)).toBe(6);
    });
});
