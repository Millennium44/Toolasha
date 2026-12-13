import { describe, expect, test, vi } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/pirate_essence': { name: 'Pirate Essence' },
                '/items/kraken_fang': { name: 'Kraken Fang' },
                '/items/mixed_a': { name: 'Mixed A' },
                '/items/mixed_b': { name: 'Mixed B' },
            },
            shopItemDetailMap: {
                a: {
                    itemHrid: '/items/pirate_essence',
                    outputCount: 10,
                    costs: [{ itemHrid: '/items/pirate_token', count: 1 }],
                },
                b: { itemHrid: '/items/kraken_fang', costs: [{ itemHrid: '/items/pirate_token', count: 3000 }] },
                // Token first, then another currency
                c: {
                    itemHrid: '/items/mixed_a',
                    costs: [
                        { itemHrid: '/items/pirate_token', count: 100 },
                        { itemHrid: '/items/coin', count: 1000 },
                    ],
                },
                // Token after another currency
                d: {
                    itemHrid: '/items/mixed_b',
                    costs: [
                        { itemHrid: '/items/coin', count: 1000 },
                        { itemHrid: '/items/pirate_token', count: 100 },
                    ],
                },
            },
        }),
    },
}));

const askOf = (hrid) => ({ '/items/pirate_essence': 5, '/items/kraken_fang': 9000 })[hrid] ?? null;

const { dungeonShopOffers } = await import('./dungeon-shop-offers.js');

describe('dungeonShopOffers', () => {
    test('leaves out a line that also costs another currency, wherever the token sits', () => {
        const names = dungeonShopOffers('/items/pirate_token', askOf).map((offer) => offer.name);

        expect(names).toEqual(['Pirate Essence', 'Kraken Fang']);
    });

    test('carries a line that yields several units, valuing a purchase as all of them', () => {
        const essence = dungeonShopOffers('/items/pirate_token', askOf).find(
            (offer) => offer.name === 'Pirate Essence'
        );

        expect(essence.outputCount).toBe(10);
        expect(essence.askPrice).toBe(5);
        expect(essence.goldPerToken).toBe(50);
    });
});

describe('dungeonShopOffers pricing', () => {
    const fang = (offers) => offers.find((offer) => offer.name === 'Kraken Fang');

    test('quotes the pricer it is given', () => {
        const offer = fang(dungeonShopOffers('/items/pirate_token', () => 8000));
        expect(offer.askPrice).toBe(8000);
        expect(offer.goldPerToken).toBeCloseTo(8000 / 3000);
    });

    test.each([[null], [0]])('a price of %s leaves the line unpriced', (price) => {
        const offer = fang(dungeonShopOffers('/items/pirate_token', () => price));
        expect(offer.askPrice).toBeNull();
        expect(offer.goldPerToken).toBe(0);
    });
});

describe('dungeonShopOffers for the Constellation Temple', () => {
    test('lists the Temple shop lines from the game data, priced per token', async () => {
        vi.resetModules();
        vi.doMock('../../core/data-manager.js', () => ({
            default: {
                getInitClientData: () => ({
                    itemDetailMap: {
                        '/items/constellation_essence': { name: 'Constellation Essence' },
                        '/items/taurus_horn': { name: 'Taurus Horn' },
                    },
                    shopItemDetailMap: {
                        e: {
                            itemHrid: '/items/constellation_essence',
                            costs: [{ itemHrid: '/items/constellation_token', count: 1 }],
                        },
                        t: {
                            itemHrid: '/items/taurus_horn',
                            costs: [{ itemHrid: '/items/constellation_token', count: 3000 }],
                        },
                    },
                }),
            },
        }));
        const mod = await import('./dungeon-shop-offers.js');
        expect(mod.DUNGEON_TOKEN_HRIDS).toContain('/items/constellation_token');
        const offers = mod.dungeonShopOffers('/items/constellation_token', (hrid) =>
            hrid === '/items/taurus_horn' ? 9000 : null
        );
        expect(offers.map((o) => [o.name, o.cost, o.goldPerToken])).toEqual([
            ['Constellation Essence', 1, 0],
            ['Taurus Horn', 3000, 3],
        ]);
        vi.doUnmock('../../core/data-manager.js');
    });
});
