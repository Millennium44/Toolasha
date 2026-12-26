import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ held: {}, volumes: {}, items: {}, shop: {}, share: 25 }));

vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (_key, fallback) => fallback,
        getSettingValue: (key, fallback) => (key === 'profitCalc_liquidityShare' ? state.share : fallback),
        onSettingChange: () => () => {},
    },
}));
vi.mock('../core/data-manager.js', () => ({
    default: { getItemDetails: (hrid) => state.items[hrid] || null, getCurrentCharacterData: () => null },
}));
vi.mock('./ironcow-valuation.js', () => ({ isIronCowCharacter: () => false }));
vi.mock('./inventory-reservations.js', () => ({
    effectiveInventory: (hrid, level = 0) => state.held[`${hrid}:${level}`] || 0,
}));
vi.mock('./game-lookups.js', () => ({
    getShopCoinOnlyCost: (hrid) => ({ coins: state.shop[hrid] || 0, units: 1 }),
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketLiquidity: () => null,
}));
vi.mock('../features/planner/market-liquidity.js', async (importOriginal) => {
    const actual = await importOriginal();
    const volume = (hrid, level = 0) => {
        const unitsPerDay = state.volumes[`${hrid}:${level}`];
        return unitsPerDay === undefined ? null : { itemHrid: hrid, unitsPerDay, days: 30, known: true };
    };
    const unknown = (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false });
    const dailyVolume = async (hrid, level) => volume(hrid, level) || unknown(hrid);
    const absorbablePerHour = (v) => (v?.known ? (state.share / 100) * (v.unitsPerDay / 24) : Infinity);
    // The throttle over the fake volumes, the arithmetic itself the real one's
    const sellThrottle = async (sells, gold, maxPace = 1) => {
        const shares = sells
            .filter((sold) => sold.itemHrid !== '/items/coin')
            .map((sold) => {
                const v = volume(sold.itemHrid, sold.enhancementLevel) || unknown(sold.itemHrid);
                return { sold, volume: v, share: Math.min(1, absorbablePerHour(v) / sold.unitsPerHour) };
            });
        return actual.boundPace(gold, shares, maxPace);
    };
    return {
        default: {
            ...actual.default,
            dailyVolume,
            cachedDailyVolume: volume,
            absorbablePerHour,
            sellThrottle,
        },
    };
});

import { capProfitRate, capProfitRateCached, sellsFromProfitData } from './liquidity-cap.js';
import { buysFromProfitData } from './alchemy-buys.js';

const ORB = '/items/orb';
const COIN = '/items/coin';

/** Coinify: 100 orbs an hour, coins out, a prime catalyst per success */
function coinify({ level = 0 } = {}) {
    return {
        actionsPerHour: 100,
        profitPerHour: 1000,
        requirementCosts: [{ itemHrid: ORB, count: 1, enhancementLevel: level }],
        dropRevenues: [{ itemHrid: COIN, dropsPerHour: 5000, revenuePerHour: 5000 }],
        catalystCost: { itemHrid: '/items/prime_catalyst', price: 10, costPerHour: 500 },
        consumableCosts: [{ itemHrid: '/items/tea', drinksPerHour: 12 }],
    };
}

const cap = (data) =>
    capProfitRate({
        goldPerHour: data.profitPerHour,
        sells: sellsFromProfitData(data),
        buys: buysFromProfitData(data),
    });

beforeEach(() => {
    state.held = {};
    state.shop = {};
    state.items = {};
    // Plenty of catalyst and tea, so the orb is the only thing that can bind
    state.volumes = { '/items/prime_catalyst:0': 1e6, '/items/tea:0': 1e6 };
});
afterEach(() => vi.clearAllMocks());

describe('buysFromProfitData', () => {
    it('lists the input, the catalyst and the teas, never coins', () => {
        const data = coinify();
        data.requirementCosts.push({ itemHrid: COIN, count: 500 });
        expect(buysFromProfitData(data).map((b) => [b.itemHrid, b.unitsPerHour])).toEqual([
            [ORB, 100],
            ['/items/prime_catalyst', 50],
            ['/items/tea', 12],
        ]);
    });

    it('takes returned copies off the input and adds up an item in two roles', () => {
        const data = coinify();
        data.dropRevenues.push({ itemHrid: ORB, isSelfReturn: true, dropsPerHour: 30 });
        data.consumableCosts.push({ itemHrid: ORB, drinksPerHour: 5 });
        expect(buysFromProfitData(data)[0]).toMatchObject({ itemHrid: ORB, unitsPerHour: 75 });
    });

    it('leaves out a shop item at +0, an untradable one, but not an enhanced copy of a shop item', () => {
        state.shop[ORB] = 50;
        state.items['/items/tea'] = { isTradable: false };
        const atShop = coinify();
        atShop.requirementCosts[0].price = 50;
        expect(buysFromProfitData(atShop).map((b) => b.itemHrid)).toEqual(['/items/prime_catalyst']);
        expect(buysFromProfitData(coinify({ level: 3 }))[0]).toMatchObject({ itemHrid: ORB, enhancementLevel: 3 });
    });
});

describe('a retransmute plan', () => {
    it('spreads only the input over the longer hour: teas run by the clock, extra attempts use catalyst', () => {
        const plan = {
            extraHours: 1,
            extraCatalysts: [{ itemHrid: '/items/prime_catalyst', units: 30 }],
        };
        expect(buysFromProfitData(coinify(), plan).map((b) => [b.itemHrid, b.unitsPerHour])).toEqual([
            [ORB, 50],
            ['/items/prime_catalyst', 40],
            ['/items/tea', 12],
        ]);
    });

    it('takes no returns off the input when they go round as books instead', () => {
        const data = coinify();
        data.dropRevenues.push({ itemHrid: ORB, isSelfReturn: true, dropsPerHour: 30 });
        expect(buysFromProfitData(data, { extraHours: 0, returnsRetransmuted: true })[0].unitsPerHour).toBe(100);
    });
});

describe('an item the shop sells', () => {
    it('is limited when the price used is the cheaper market one, and not when it is the shop one', () => {
        state.shop[ORB] = 50;
        const at = (price) => {
            const data = coinify();
            data.requirementCosts[0].price = price;
            return buysFromProfitData(data).some((b) => b.itemHrid === ORB);
        };
        expect(at(50)).toBe(false);
        expect(at(40)).toBe(true);
        // Above the shop's: priced from the market all the same (shop prices off, or the running action)
        expect(at(60)).toBe(true);
    });
});

describe('a shop item the market is too thin for', () => {
    /** 100 orbs an hour at 40 on the market, 50 at the shop, the market good for 10 */
    const thin = (profitPerHour) => {
        state.shop[ORB] = 50;
        state.volumes[`${ORB}:0`] = 960;
        const data = { ...coinify(), profitPerHour };
        data.requirementCosts[0].price = 40;
        return data;
    };

    it('has the rest bought at the shop where that beats slowing down', async () => {
        const data = thin(5000);
        const answer = await cap(data);
        expect(answer.goldPerHour).toBeCloseTo(4000);
        expect(answer.limit).toMatchObject({ note: 'rest from the shop', shopItems: [ORB] });
        const cached = capProfitRateCached({ goldPerHour: 5000, sells: [], buys: buysFromProfitData(data) });
        expect(cached.goldPerHour).toBeCloseTo(4000);
    });

    it('keeps the limited figure where the shop costs more than it saves', async () => {
        const answer = await cap(thin(1050));
        expect(answer.goldPerHour).toBeCloseTo(105);
        expect(answer.limit.kind).toBe('buying');
    });
});

describe('the buying side of the volume cap', () => {
    it('holds a coinify, whose coins are not sold, to the input', async () => {
        state.volumes[`${ORB}:0`] = 960; // a quarter of it over a day is 10 an hour
        const answer = await cap(coinify());
        expect(answer.goldPerHour).toBeCloseTo(100);
        expect(answer.limit).toMatchObject({ kind: 'buying', note: 'limited by buying (~960/day)' });
    });

    it('counts a small held stack in full, over a day, and a huge one lifts the limit', async () => {
        state.volumes[`${ORB}:0`] = 960;
        state.held[`${ORB}:0`] = 240; // another 10 an hour
        expect((await cap(coinify())).goldPerHour).toBeCloseTo(200);
        state.held[`${ORB}:0`] = 1e9;
        expect(await cap(coinify())).toMatchObject({ goldPerHour: 1000, capped: false });
    });

    it('bounds nothing on unknown volume, and says so unless the stock covers the day', async () => {
        const answer = await cap(coinify());
        expect(answer.capped).toBe(false);
        expect(answer.unmeasured).toEqual([expect.objectContaining({ itemHrid: ORB, bought: true })]);
        state.held[`${ORB}:0`] = 2400;
        expect((await cap(coinify())).unmeasured).toBeUndefined();
    });

    it('reads the volume of the enhanced copy, not the +0 one', async () => {
        state.volumes[`${ORB}:0`] = 1e6;
        state.volumes[`${ORB}:3`] = 96;
        const answer = await cap(coinify({ level: 3 }));
        expect(answer.goldPerHour).toBeCloseTo(10);
        expect(answer.limit.detail).toContain('+3 trades');
    });

    it('can be limited by the catalyst', async () => {
        state.volumes[`${ORB}:0`] = 1e6;
        state.volumes['/items/prime_catalyst:0'] = 480; // 5 an hour of the 50 used
        expect((await cap(coinify())).limit.itemHrid).toBe('/items/prime_catalyst');
    });

    it('gives the same figure from the cache', () => {
        state.volumes[`${ORB}:0`] = 960;
        const data = coinify();
        const answer = capProfitRateCached({
            goldPerHour: 1000,
            sells: sellsFromProfitData(data),
            buys: buysFromProfitData(data),
        });
        expect(answer.goldPerHour).toBeCloseTo(100);
        expect(answer.limit.kind).toBe('buying');
    });
});

describe('both limits at once, with several outputs', () => {
    function transmute() {
        return {
            actionsPerHour: 100,
            profitPerHour: 1000,
            requirementCosts: [{ itemHrid: ORB, count: 1 }],
            dropRevenues: [
                { itemHrid: '/items/a', dropsPerHour: 50, revenuePerHour: 1000 },
                { itemHrid: '/items/b', dropsPerHour: 10, revenuePerHour: 1000 },
            ],
        };
    }

    it('names whichever is tighter and keeps both in the figure', async () => {
        // Buying: half. Selling b: a fifth of its copies
        state.volumes[`${ORB}:0`] = 4800;
        state.volumes['/items/a:0'] = 1e6;
        state.volumes['/items/b:0'] = 192;
        const sellTighter = await cap(transmute());
        expect(sellTighter.limit.kind).toBe('volume');
        expect(sellTighter.goldPerHour).toBeLessThanOrEqual(500);

        // Buying a tenth is now the tighter
        state.volumes[`${ORB}:0`] = 960;
        state.volumes['/items/b:0'] = 768;
        const buyTighter = await cap(transmute());
        expect(buyTighter.limit.kind).toBe('buying');
        expect(buyTighter.goldPerHour).toBeCloseTo(100);
    });
});

describe('the hover where buying holds the figure', () => {
    it('names only the outputs slower than the buying pace, and no slower pace of their own', async () => {
        // Buying a tenth; b could take 80% of its copies, which a tenth of the pace never reaches
        state.volumes[`${ORB}:0`] = 960;
        state.volumes['/items/a:0'] = 1e6;
        state.volumes['/items/b:0'] = 768;
        const answer = await cap({
            actionsPerHour: 100,
            profitPerHour: 1000,
            requirementCosts: [{ itemHrid: ORB, count: 1 }],
            dropRevenues: [
                { itemHrid: '/items/a', dropsPerHour: 50, revenuePerHour: 1000 },
                { itemHrid: '/items/b', dropsPerHour: 10, revenuePerHour: 1000 },
            ],
        });
        expect(answer.limit.kind).toBe('buying');
        expect(answer.limit.detail).toContain('this uses about 100 an hour.');
        expect(answer.limit.detail).not.toContain('B trades');
        expect(answer.limit.detail).not.toContain('slower pace');
    });
});
