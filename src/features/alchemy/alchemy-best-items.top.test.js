/** The best items handed to the Optimizer tab: the table's rows and rules, and the one picked by default. */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const ranking = vi.hoisted(() => ({ rows: {}, shopPrices: [] }));
vi.mock('./alchemy-rankings.js', async (importOriginal) => ({
    ...(await importOriginal()),
    rankAlchemyTypeSliced: async (type, { shopPrices }) => {
        ranking.shopPrices.push(shopPrices);
        return ranking.rows[type] || [];
    },
}));

const { default: bestItems } = await import('./alchemy-best-items.js');
const { default: dataManager } = await import('../../core/data-manager.js');

const row = (action, name, profitPerHour) => ({
    action,
    itemHrid: `/items/${name}`,
    name,
    profitPerHour,
    xpPerHour: 1,
    profitData: {},
});
/** What a volume check says of an item: the rate the market allows, and whether its volume is known */
let market;

beforeEach(() => {
    market = {};
    ranking.rows = {};
    ranking.shopPrices = [];
    vi.spyOn(bestItems, 'loadPrefs').mockResolvedValue(undefined);
    vi.spyOn(bestItems, 'volumeCapOn').mockReturnValue(true);
    vi.spyOn(bestItems, 'shopPricesOn').mockReturnValue(true);
    vi.spyOn(bestItems, 'gearOnlyOn').mockReturnValue(false);
    vi.spyOn(bestItems, 'isHidden').mockReturnValue(false);
    vi.spyOn(bestItems, 'withLiquidityCaps').mockImplementation(async (rows) =>
        rows.map((entry) => {
            const { cap = Infinity, unknown = false } = market[entry.name] || {};
            return {
                ...entry,
                profitPerHour: Math.min(cap, entry.profitPerHour),
                volumeCheck: { items: ['a'], unknown: unknown ? ['a'] : [], marked: unknown },
            };
        })
    );
});
afterEach(() => vi.restoreAllMocks());

const names = (answer) => answer.rows.map((entry) => entry.name);

describe('topSellingItems', () => {
    test('ranks across the types after the volume cap, without checking the whole table', async () => {
        ranking.rows = {
            coinify: [row('coinify', 'thin', 900), row('coinify', 'loss', -5)],
            decompose: Array.from({ length: 40 }, (_, i) => row('decompose', `d${i}`, 500 - i)),
        };
        market.thin = { cap: 3 };
        const answer = await bestItems.topSellingItems(3);
        expect(names(answer)).toEqual(['d0', 'd1', 'd2']);
        expect(answer.pick.name).toBe('d0');
        expect(ranking.shopPrices).toEqual([true, true, true]);
        const checked = bestItems.withLiquidityCaps.mock.calls.reduce((sum, [rows]) => sum + rows.length, 0);
        expect(checked).toBeLessThan(10);
    });

    test('lists an item nobody could check, but picks the best checked one, and offers it', async () => {
        ranking.rows = {
            transmute: [
                row('transmute', 'u1', 900),
                row('transmute', 'u2', 800),
                row('transmute', 'half', 700),
                row('transmute', 'u3', 600),
                row('transmute', 'known', 100),
            ],
        };
        market = { u1: { unknown: true }, u2: { unknown: true }, u3: { unknown: true }, half: { cap: 50 } };
        const answer = await bestItems.topSellingItems(2);
        expect(answer.pick.name).toBe('known');
        expect(names(answer)).toEqual(['u1', 'known']);
    });

    test('a volume source that answers nothing: the top item is picked, and the search stops', async () => {
        ranking.rows = { coinify: Array.from({ length: 50 }, (_, i) => row('coinify', `c${i}`, 500 - i)) };
        for (let i = 0; i < 50; i++) market[`c${i}`] = { unknown: true };
        const answer = await bestItems.topSellingItems(5);
        expect(answer.pick.name).toBe('c0');
        expect(bestItems.withLiquidityCaps).toHaveBeenCalledTimes(2);
    });

    test('hidden items and Gear only are the table’s', async () => {
        ranking.rows = {
            decompose: [row('decompose', 'hidden', 9), row('decompose', 'gem', 8), row('decompose', 'sword', 7)],
            coinify: [row('coinify', 'gem', 6)],
        };
        bestItems.isHidden.mockImplementation((_type, hrid) => hrid === '/items/hidden');
        bestItems.gearOnlyOn.mockReturnValue(true);
        vi.spyOn(dataManager, 'getItemDetails').mockImplementation((hrid) =>
            hrid === '/items/sword' ? { equipmentDetail: {} } : {}
        );
        const answer = await bestItems.topSellingItems(5);
        expect(answer.rows.map((entry) => `${entry.action} ${entry.name}`)).toEqual(['decompose sword', 'coinify gem']);
    });

    test('no profitable item, or a dropped call', async () => {
        ranking.rows = { coinify: [row('coinify', 'loss', -5)] };
        expect(await bestItems.topSellingItems(5)).toEqual({ rows: [], pick: null });
        expect(await bestItems.topSellingItems(5, { isCurrent: () => false })).toBeNull();
    });
});
