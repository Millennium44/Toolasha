import { describe, test, expect } from 'vitest';
import {
    forecast,
    forecastAll,
    firstToRunOut,
    costPerDay,
    costPerDaySides,
    partyOutlook,
    drinkRatePerDay,
    buyStrategy,
    refillFor,
    refillAll,
    ownBuyOrders,
    withBuyOrders,
} from './consumable-forecast.js';

/** One drink an hour, 100 in the bag, worth 50 each */
const drink = {
    itemHrid: '/items/drink',
    itemName: 'Drink',
    inventoryAmount: 100,
    consumptionRate: 1 / 3600,
    pricePerItem: 50,
};

describe('forecast: which price a day of it costs', () => {
    test('the configured Buy-side price wins, and the raw ask stays on askPrice for the instant-buy check', () => {
        const instant = forecast({ ...drink, priceValue: 50 });
        const patient = forecast({ ...drink, priceValue: 40 });

        expect(instant.price).toBe(50);
        expect(patient.price).toBe(40);
        expect(patient.costPerDay).toBeCloseTo(24 * 40, 6);
        expect(patient.askPrice).toBe(50);
    });

    test('a configured side with no price is unpriced even when an ask is listed, never free', () => {
        const unpriced = forecast({ ...drink, priceValue: null });

        expect(unpriced.price).toBeNull();
        expect(unpriced.costPerDay).toBeNull();
        expect(refillFor(unpriced, 3600).cost).toBeNull();
        expect(unpriced.askPrice).toBe(50);
    });

    test('an entry without a configured price keeps pricing at its own price', () => {
        const key = forecast({ ...drink });

        expect(key.price).toBe(50);
        expect(key.askPrice).toBe(50);
    });
});

describe('an estimated configured price is carried to every figure built on it', () => {
    const priced = (extra) => forecast({ ...drink, priceValue: 40, ...extra });

    test('forecast flags a value-map price, and only when there is a price', () => {
        expect(priced({ priceEstimated: true }).priceEstimated).toBe(true);
        expect(priced({}).priceEstimated).toBe(false);
        expect(forecast({ ...drink, priceValue: null, priceEstimated: true }).priceEstimated).toBe(false);
        // an entry with no configured price (a key, a party member) ignores the entry flag...
        expect(forecast({ ...drink, priceEstimated: true }).priceEstimated).toBe(false);
    });

    test('an unconfigured entry priced at a value-map ask is flagged, and its refill too', () => {
        const member = forecast({ ...drink, inventoryAmount: 0 }, { ask: 50, bid: 45, askEstimated: true });
        expect(member.priceEstimated).toBe(true);
        expect(refillFor(member, 86400).estimated).toBe(true);
        // a listed ask is firm
        expect(forecast({ ...drink }, { ask: 50, bid: 45, askEstimated: false }).priceEstimated).toBe(false);
        // the bid side alone being estimated does not mark an ask-priced figure
        expect(forecast({ ...drink }, { ask: 50, bid: 45, bidEstimated: true }).priceEstimated).toBe(false);
    });

    test('refillFor and refillAll count the estimated purchase, not an unneeded or unpriced one', () => {
        const est = priced({ priceEstimated: true, inventoryAmount: 0 });
        const firm = priced({ inventoryAmount: 0 });
        expect(refillFor(est, 3600).estimated).toBe(true);
        expect(refillFor(firm, 3600).estimated).toBe(false);
        // nothing to buy: no estimate
        expect(refillFor(priced({ priceEstimated: true, inventoryAmount: 999 }), 3600).estimated).toBe(false);
        expect(refillAll([est, firm, est], 3600).estimated).toBe(2);
    });

    test('costPerDay counts the estimated items it priced', () => {
        const est = priced({ priceEstimated: true });
        const firm = priced({});
        expect(costPerDay([est, firm, forecast({ ...drink, priceValue: null })]).estimated).toBe(1);
    });

    test('costPerDaySides counts items whose side figure is a value-map stand-in', () => {
        const mk = (prices) => forecast({ ...drink, priceValue: 40 }, prices);
        const sides = costPerDaySides([
            mk({ ask: 50, bid: 45, askEstimated: true, bidEstimated: false }),
            mk({ ask: 50, bid: 45 }),
        ]);
        expect(sides.askEstimated).toBe(1);
        expect(sides.bidEstimated).toBe(0);
    });
});

describe('forecast', () => {
    test('turns a rate per second into a day and a countdown', () => {
        const result = forecast(drink);
        expect(result.perDay).toBeCloseTo(24, 6);
        expect(result.secondsLeft).toBeCloseTo(360000, 3);
        expect(result.costPerDay).toBeCloseTo(1200, 6);
    });

    test('something not being consumed lasts forever rather than zero seconds', () => {
        const result = forecast({ ...drink, consumptionRate: 0 });
        expect(result.rateKnown).toBe(true);
        expect(result.secondsLeft).toBe(Infinity);
    });

    test('a missing rate remains unknown instead of becoming unused', () => {
        const result = forecast({ ...drink, consumptionRate: null });
        expect(result.rateKnown).toBe(false);
        expect(result.perDay).toBeNull();
        expect(result.secondsLeft).toBeNull();
        expect(result.costPerDay).toBeNull();
    });

    test('an empty slot runs out now, not never', () => {
        expect(forecast({ ...drink, inventoryAmount: 0 }).secondsLeft).toBe(0);
    });

    test('no price is null rather than zero, so it is not counted as free', () => {
        const result = forecast({ ...drink, pricePerItem: 0 });
        expect(result.price).toBeNull();
        expect(result.costPerDay).toBeNull();
    });

    test('falls back to the current count when there is no inventory figure', () => {
        expect(forecast({ ...drink, inventoryAmount: undefined, currentCount: 7 }).held).toBe(7);
    });

    test('survives an empty entry', () => {
        expect(forecast(null).held).toBe(0);
    });
});

describe('forecastAll', () => {
    test('puts the soonest first', () => {
        const list = forecastAll([
            { ...drink, itemName: 'Slow', consumptionRate: 1 / 7200 },
            { ...drink, itemName: 'Fast', consumptionRate: 1 / 60 },
        ]);
        expect(list.map((entry) => entry.name)).toEqual(['Fast', 'Slow']);
    });

    test('something unused sorts last rather than being dropped', () => {
        // A slot filled with something it is not drinking is still worth seeing
        const list = forecastAll([
            { ...drink, itemName: 'Unused', consumptionRate: 0 },
            { ...drink, itemName: 'Used' },
        ]);
        expect(list.map((entry) => entry.name)).toEqual(['Used', 'Unused']);
    });

    test('unknown rates sort after measured use and measured zero', () => {
        const list = forecastAll([
            { ...drink, itemName: 'Unknown', consumptionRate: null },
            { ...drink, itemName: 'Unused', consumptionRate: 0 },
            { ...drink, itemName: 'Used', consumptionRate: 1 / 3600 },
        ]);
        expect(list.map((entry) => entry.name)).toEqual(['Used', 'Unused', 'Unknown']);
    });

    test('survives nothing at all', () => {
        expect(forecastAll(null)).toEqual([]);
    });
});

describe('firstToRunOut', () => {
    test('is the minimum, because a run ends when its first consumable does', () => {
        const list = forecastAll([
            { ...drink, itemName: 'Slow', consumptionRate: 1 / 7200 },
            { ...drink, itemName: 'Fast', consumptionRate: 1 / 60 },
        ]);
        expect(firstToRunOut(list).name).toBe('Fast');
    });

    test('never is not a candidate for soonest', () => {
        // Infinity loses a numeric comparison, but only if it is compared at all
        const list = forecastAll([{ ...drink, itemName: 'Unused', consumptionRate: 0 }]);
        expect(firstToRunOut(list)).toBeNull();
    });

    test('unknown rates are not a candidate for soonest', () => {
        expect(firstToRunOut(forecastAll([{ ...drink, consumptionRate: null }]))).toBeNull();
    });

    test('nothing in use is nobody', () => {
        expect(firstToRunOut([])).toBeNull();
    });
});

describe('costPerDay', () => {
    test('adds up what a day costs', () => {
        expect(costPerDay(forecastAll([drink, drink])).total).toBeCloseTo(2400, 6);
    });

    test('counts the unpriced separately rather than as free', () => {
        // Rolled into the total as zero, an unpriced consumable makes the figure
        // look smaller than it is with nothing to say so
        const result = costPerDay(forecastAll([drink, { ...drink, pricePerItem: 0 }]));
        expect(result.total).toBeCloseTo(1200, 6);
        expect(result.unpriced).toBe(1);
    });
});

describe('refillFor', () => {
    const entry = forecast(drink);

    test('asks for the shortfall, not the whole requirement', () => {
        // Two days at 24/day is 48; 100 are already held
        expect(refillFor(entry, 2 * 86400).count).toBe(0);
    });

    test('rounds up, because half a drink is not a drink', () => {
        const slow = forecast({ ...drink, inventoryAmount: 0, consumptionRate: 1 / 86400 });
        expect(refillFor(slow, 43200).count).toBe(1);
    });

    test('prices the shortfall', () => {
        const empty = forecast({ ...drink, inventoryAmount: 0 });
        const need = refillFor(empty, 86400);
        expect(need.count).toBe(24);
        expect(need.cost).toBe(1200);
    });

    test('an unpriced item still says how many, and nothing about cost', () => {
        const free = forecast({ ...drink, inventoryAmount: 0, pricePerItem: 0 });
        expect(refillFor(free, 86400)).toEqual({ count: 24, cost: null, estimated: false });
    });

    test('something not being consumed needs nothing, however long the target', () => {
        expect(refillFor(forecast({ ...drink, consumptionRate: 0 }), 86400 * 30).count).toBe(0);
    });

    test('an unknown rate does not recommend zero purchases', () => {
        expect(refillFor(forecast({ ...drink, consumptionRate: null }), 86400)).toEqual({
            count: null,
            cost: null,
            rateUnknown: true,
        });
    });
});

describe('refillAll', () => {
    test('adds up the shortfall across everything', () => {
        const list = forecastAll([
            { ...drink, inventoryAmount: 0 },
            { ...drink, inventoryAmount: 0, itemName: 'Other' },
        ]);
        const need = refillAll(list, 86400);
        expect(need.items).toBe(48);
        expect(need.cost).toBe(2400);
    });

    test('reports how many it could not price', () => {
        const list = forecastAll([
            { ...drink, inventoryAmount: 0 },
            { ...drink, inventoryAmount: 0, pricePerItem: 0 },
        ]);
        expect(refillAll(list, 86400).unpriced).toBe(1);
    });

    test('nothing needed costs nothing', () => {
        expect(refillAll(forecastAll([drink]), 3600)).toEqual({
            items: 0,
            cost: 0,
            unpriced: 0,
            unrated: 0,
            estimated: 0,
        });
    });

    test('unknown-rate items are excluded from the purchase total and counted separately', () => {
        const list = forecastAll([{ ...drink, consumptionRate: null }]);
        expect(refillAll(list, 86400)).toEqual({ items: 0, cost: 0, unpriced: 0, unrated: 1, estimated: 0 });
    });
});

describe('two-sided pricing', () => {
    const prices = { '/items/drink': { ask: 60, bid: 40 } };
    const pricesFor = (hrid) => prices[hrid];

    test('a day costs ask to buy and returns bid to sell', () => {
        const [entry] = forecastAll([drink], pricesFor);
        expect(entry.costPerDaySides.ask).toBeCloseTo(24 * 60, 6);
        expect(entry.costPerDaySides.bid).toBeCloseTo(24 * 40, 6);
    });

    test('no book gives no sides rather than zero ones', () => {
        // Zero would read as free; null says the market had no answer
        const [entry] = forecastAll([drink]);
        expect(entry.costPerDaySides).toEqual({ ask: null, bid: null });
    });

    test('the total carries both sides', () => {
        const totals = costPerDaySides(forecastAll([drink, drink], pricesFor));
        expect(totals.ask).toBeCloseTo(2880, 6);
        expect(totals.bid).toBeCloseTo(1920, 6);
        expect(totals.askUnpriced).toBe(0);
        expect(totals.bidUnpriced).toBe(0);
    });

    test('a missing quote stays unknown for a used item instead of making the total free', () => {
        // This is the calculator's output shape for a positive-use item with no market entry.
        const unpricedFood = forecast({
            itemHrid: '/items/blackberry_cake',
            itemName: 'Blackberry Cake',
            inventoryAmount: 100,
            consumptionRate: 240 / 86400,
            pricePerItem: null,
        });

        expect(costPerDaySides([unpricedFood])).toEqual({
            ask: null,
            bid: null,
            askUnpriced: 1,
            bidUnpriced: 1,
            askUnknown: 0,
            bidUnknown: 0,
            askEstimated: 0,
            bidEstimated: 0,
        });
    });

    test('partial totals retain priced costs and count missing quotes', () => {
        const pricedFood = forecast(
            {
                itemHrid: '/items/spaceberry_cake',
                inventoryAmount: 100,
                consumptionRate: 24 / 86400,
                pricePerItem: 100,
            },
            { ask: 100, bid: 90 }
        );
        const unpricedFood = forecast({
            itemHrid: '/items/blackberry_cake',
            inventoryAmount: 100,
            consumptionRate: 240 / 86400,
            pricePerItem: null,
        });

        expect(costPerDaySides([pricedFood, unpricedFood])).toEqual({
            ask: 2400,
            bid: 2160,
            askUnpriced: 1,
            bidUnpriced: 1,
            askUnknown: 0,
            bidUnknown: 0,
            askEstimated: 0,
            bidEstimated: 0,
        });
    });

    test('an unused item with no quote does not make a zero-use total look unknown', () => {
        const unused = forecast({ ...drink, consumptionRate: 0, pricePerItem: null });
        expect(costPerDaySides([unused])).toEqual({
            ask: 0,
            bid: 0,
            askUnpriced: 0,
            bidUnpriced: 0,
            askUnknown: 0,
            bidUnknown: 0,
            askEstimated: 0,
            bidEstimated: 0,
        });
    });

    test('unknown-rate items are excluded from amounts and counted separately', () => {
        const unknown = forecast({ ...drink, consumptionRate: null });
        expect(costPerDaySides([unknown])).toEqual({
            ask: null,
            bid: null,
            askUnpriced: 0,
            bidUnpriced: 0,
            askUnknown: 1,
            bidUnknown: 1,
            askEstimated: 0,
            bidEstimated: 0,
        });
    });

    test('partial market totals expose unknown rates beside the known sum', () => {
        const known = forecast({ ...drink, consumptionRate: 1 / 3600 }, { ask: 60, bid: 40 });
        const unknown = forecast({ ...drink, itemHrid: '/items/blackberry_cake', consumptionRate: null });

        expect(costPerDaySides([known, unknown])).toEqual({
            ask: 1440,
            bid: 960,
            askUnpriced: 0,
            bidUnpriced: 0,
            askUnknown: 1,
            bidUnknown: 1,
            askEstimated: 0,
            bidEstimated: 0,
        });
    });
});

describe('partyOutlook', () => {
    const player = (name, isCurrent, seconds) => ({
        name,
        isCurrent,
        forecasts: forecastAll([{ ...drink, inventoryAmount: seconds / 3600 }]),
    });

    test('answers for you and for everyone else separately', () => {
        const outlook = partyOutlook([player('You', true, 7200), player('Them', false, 3600)]);
        expect(Math.round(outlook.you.secondsLeft)).toBe(7200);
        expect(Math.round(outlook.party.secondsLeft)).toBe(3600);
        expect(outlook.partyName).toBe('Them');
    });

    test('the party figure excludes you', () => {
        // It answers "how is everyone else doing" — the part you cannot already
        // see — so your own stock must not win it
        const outlook = partyOutlook([player('You', true, 60), player('Them', false, 7200)]);
        expect(Math.round(outlook.party.secondsLeft)).toBe(7200);
    });

    test('the party is the soonest of them, not the last one listed', () => {
        const outlook = partyOutlook([player('A', false, 7200), player('B', false, 1800)]);
        expect(outlook.partyName).toBe('B');
    });

    test('solo has no party answer rather than a copy of yours', () => {
        const outlook = partyOutlook([player('You', true, 3600)]);
        expect(outlook.party).toBeNull();
        expect(outlook.partyName).toBeNull();
    });

    test('a player consuming nothing is not the party answer', () => {
        const idle = { name: 'Idle', isCurrent: false, forecasts: forecastAll([{ ...drink, consumptionRate: 0 }]) };
        expect(partyOutlook([player('You', true, 3600), idle]).party).toBeNull();
    });

    test('survives no players', () => {
        expect(partyOutlook([])).toEqual({ you: null, party: null, partyName: null });
    });
});

describe('drinkRatePerDay', () => {
    test('is the day divided by how long one lasts', () => {
        // A 300-second drink with no concentration: 288 a day
        expect(drinkRatePerDay(300 * 1e9, 0)).toBeCloseTo(288, 6);
    });

    test('concentration shortens the buff, so more are drunk', () => {
        // 300s at 20% is a 250s buff — the 345.6 the old hardcoded cap assumed
        expect(drinkRatePerDay(300 * 1e9, 0.2)).toBeCloseTo(345.6, 4);
    });

    test('less concentration than the cap means fewer drinks, not the cap', () => {
        // The measured rate was capped at 345.6 for everyone, telling anyone
        // below maximum concentration they drink faster than they do
        expect(drinkRatePerDay(300 * 1e9, 0.05)).toBeLessThan(345.6);
    });

    test('an unknown duration has no answer rather than a zero rate', () => {
        expect(drinkRatePerDay(0)).toBeNull();
        expect(drinkRatePerDay(undefined)).toBeNull();
    });
});

describe('buyStrategy', () => {
    const base = { count: 100, ask: 110, bid: 100, secondsLeft: 30 * 86400 };

    test('a worthwhile spread with time to spare is an order', () => {
        const result = buyStrategy(base);
        expect(result.mode).toBe('order');
        expect(result.saving).toBe(1000);
    });

    test('running out first beats the saving', () => {
        // A fill that arrives after you have stopped has saved you nothing
        expect(buyStrategy({ ...base, secondsLeft: 3600 }).mode).toBe('instant');
    });

    test('a spread too thin to wait for is taken at ask', () => {
        expect(buyStrategy({ ...base, bid: 109 }).mode).toBe('instant');
    });

    test('nothing bid leaves an order nothing to sit at', () => {
        expect(buyStrategy({ ...base, bid: 0 }).mode).toBe('instant');
    });

    test('a bid-only book is bought by order, however soon it runs out', () => {
        const result = buyStrategy({ ...base, ask: null, secondsLeft: 60 });
        expect(result.mode).toBe('order');
        expect(result.noAsk).toBe(true);
        expect(buyStrategy({ ...base, ask: 0, bid: 5080, count: 1950 }).mode).toBe('order');
    });

    test('no book at all stays instant', () => {
        const result = buyStrategy({ ...base, ask: null, bid: null });
        expect(result.mode).toBe('instant');
        expect(result.noAsk).toBeUndefined();
    });

    test('nothing to buy needs no strategy', () => {
        expect(buyStrategy({ ...base, count: 0 }).mode).toBe('instant');
    });

    test('the spread rule is configurable, and 0 turns it off', () => {
        // 9.1% spread: refused at a 10% threshold, allowed with the rule off
        expect(buyStrategy({ ...base, maxSpreadPct: 10 }).mode).toBe('instant');
        expect(buyStrategy({ ...base, bid: 109, maxSpreadPct: 0 }).mode).toBe('order');
    });

    test('a saving under the coin floor is taken at ask (the premium rule, mirrored)', () => {
        // Saves 1,000 — worth an order at a 500-coin floor, not at 5,000
        expect(buyStrategy({ ...base, minSavingCoins: 500 }).mode).toBe('order');
        const refused = buyStrategy({ ...base, minSavingCoins: 5000 });
        expect(refused.mode).toBe('instant');
        expect(refused.reason).toMatch(/saves only/i);
    });

    test('an order too small for a slot is taken at ask (the stack-value rule, mirrored)', () => {
        // bid x count = 10,000: under a 50,000 floor, fine under 5,000
        const refused = buyStrategy({ ...base, minOrderValue: 50000 });
        expect(refused.mode).toBe('instant');
        expect(refused.reason).toMatch(/order slot/);
        expect(buyStrategy({ ...base, minOrderValue: 5000 }).mode).toBe('order');
    });

    test('what an hour of patience pays rides along for ranking', () => {
        // Saving 1,000 over a measured 2-hour fill: 500/hour
        const result = buyStrategy({ ...base, fillSeconds: 2 * 3600 });
        expect(result.mode).toBe('order');
        expect(result.savingPerHour).toBe(500);
        expect(result.reason).toMatch(/hour of waiting/);
    });
});

describe('buyStrategy and a measured fill time', () => {
    const base = { count: 100, ask: 110, bid: 100, secondsLeft: 30 * 86400 };

    test('says whether the wait was measured or assumed', () => {
        // A guess presented as an estimate is worse than a guess labelled as one
        expect(buyStrategy(base).measured).toBe(false);
        expect(buyStrategy({ ...base, fillSeconds: 900 }).measured).toBe(true);
    });

    test('a book saying it fills quickly rescues an order the assumption would refuse', () => {
        const urgent = { ...base, secondsLeft: 2 * 3600 };
        expect(buyStrategy(urgent).mode).toBe('instant');
        expect(buyStrategy({ ...urgent, fillSeconds: 600 }).mode).toBe('order');
    });

    test('a book saying it fills slowly refuses an order the assumption would allow', () => {
        expect(buyStrategy({ ...base, secondsLeft: 12 * 3600 }).mode).toBe('order');
        expect(buyStrategy({ ...base, secondsLeft: 12 * 3600, fillSeconds: 5 * 86400 }).mode).toBe('instant');
    });
});

describe('buyStrategy: buy instantly when it runs out soon', () => {
    const base = { count: 100, ask: 110, bid: 100, secondsLeft: 30 * 86400 };

    test('off at 0: out of stock with time on the book still follows the other rules', () => {
        // A 1-minute fill is measured, so running out "before it fills" does not apply to 10 hours
        const result = buyStrategy({ ...base, secondsLeft: 10 * 3600, fillSeconds: 60, instantWithinHours: 0 });
        expect(result.mode).toBe('order');
    });

    test('out of stock is instant, with the reason said', () => {
        const result = buyStrategy({ ...base, secondsLeft: 0, fillSeconds: 0, instantWithinHours: 24 });
        expect(result.mode).toBe('instant');
        expect(result.reason).toMatch(/^Out of stock — buying now/);
    });

    test('inside the window is instant and names the time', () => {
        const result = buyStrategy({ ...base, secondsLeft: 5 * 3600, fillSeconds: 60, instantWithinHours: 24 });
        expect(result.mode).toBe('instant');
        expect(result.reason).toBe('Runs out in 5h — buying now rather than waiting on an order.');
    });

    test('outside the window the order stays', () => {
        const result = buyStrategy({ ...base, secondsLeft: 25 * 3600, fillSeconds: 60, instantWithinHours: 24 });
        expect(result.mode).toBe('order');
    });

    test('an unknown time left is not "out"', () => {
        expect(buyStrategy({ ...base, secondsLeft: null, instantWithinHours: 24 }).reason).not.toMatch(/buying now/);
    });

    test('nothing for sale still orders: instant is not on offer', () => {
        const result = buyStrategy({ ...base, ask: null, secondsLeft: 0, instantWithinHours: 24 });
        expect(result.mode).toBe('order');
        expect(result.noAsk).toBe(true);
    });
});

describe('own buy orders netted off the restock', () => {
    const ACTIVE = '/market_listing_status/active';
    const FILLED = '/market_listing_status/filled';
    const CANCELLED = '/market_listing_status/cancelled';
    const DRINK = '/items/drink';
    const listing = (over) => ({
        id: 1,
        isSell: false,
        itemHrid: DRINK,
        enhancementLevel: 0,
        status: ACTIVE,
        orderQuantity: 100,
        filledQuantity: 0,
        unclaimedItemCount: 0,
        ...over,
    });
    // 24 a day, none held: two days need 48
    const empty = forecast({ ...drink, inventoryAmount: 0 });

    test('two active listings on the same item add up', () => {
        const listings = [
            listing({ id: 1, orderQuantity: 30, filledQuantity: 10, unclaimedItemCount: 10 }),
            listing({ id: 2, orderQuantity: 5 }),
        ];
        expect(ownBuyOrders(listings, DRINK)).toEqual({ unclaimed: 10, open: 25 });
        const mine = withBuyOrders(empty, listings);
        expect(mine.held).toBe(0);
        expect(mine.unclaimedBought).toBe(10);
        expect(refillFor(mine, 2 * 86400).count).toBe(13);
    });

    test('a sell listing, an emptied cancelled or expired one, another item and a +1 are ignored', () => {
        const listings = [
            listing({ id: 1, isSell: true }),
            listing({ id: 2, status: CANCELLED }),
            listing({ id: 3, status: '/market_listing_status/expired' }),
            listing({ id: 4, itemHrid: '/items/other' }),
            listing({ id: 5, enhancementLevel: 1 }),
        ];
        expect(ownBuyOrders(listings, DRINK)).toEqual({ unclaimed: 0, open: 0 });
        expect(refillFor(withBuyOrders(empty, listings), 2 * 86400).count).toBe(48);
    });

    test('a fully filled and claimed listing counts for nothing; a filled unclaimed one is stock in hand', () => {
        const claimed = listing({ status: FILLED, orderQuantity: 50, filledQuantity: 50, unclaimedItemCount: 0 });
        expect(ownBuyOrders([claimed], DRINK)).toEqual({ unclaimed: 0, open: 0 });
        const waiting = listing({ status: FILLED, orderQuantity: 50, filledQuantity: 50, unclaimedItemCount: 20 });
        expect(ownBuyOrders([waiting], DRINK)).toEqual({ unclaimed: 20, open: 0 });
    });

    test('a cancelled or expired listing still holds what it bought, and never an open remainder', () => {
        const listings = [
            listing({ id: 1, status: CANCELLED, orderQuantity: 100, filledQuantity: 40, unclaimedItemCount: 40 }),
            listing({ id: 2, status: '/market_listing_status/expired', orderQuantity: 50, unclaimedItemCount: 7 }),
        ];
        expect(ownBuyOrders(listings, DRINK)).toEqual({ unclaimed: 47, open: 0 });
    });

    test('held stays real inventory, so a bill built from held + count is not inflated by uncollected units', () => {
        // Need 1,000, none in the bag, 400 bought and waiting: the panel says 600 and the bill asks for 1,000
        const bag = forecast({ ...drink, inventoryAmount: 0 });
        const mine = withBuyOrders(bag, [
            listing({ status: FILLED, orderQuantity: 400, filledQuantity: 400, unclaimedItemCount: 400 }),
        ]);
        const need = refillFor(mine, (1000 / 24) * 86400);
        expect(need.count).toBe(600);
        expect(mine.held + need.count).toBe(600);
        expect(mine.held).toBe(0);
    });

    test('more on order than needed clamps to zero, never negative', () => {
        const mine = withBuyOrders(empty, [listing({ orderQuantity: 5000 })]);
        expect(refillFor(mine, 2 * 86400).count).toBe(0);
    });

    test('unclaimed items push the runout out; open orders do not', () => {
        const open = withBuyOrders(empty, [listing({ orderQuantity: 100 })]);
        expect(open.secondsLeft).toBe(0);
        const waiting = withBuyOrders(empty, [listing({ status: FILLED, unclaimedItemCount: 10 })]);
        expect(waiting.secondsLeft).toBeCloseTo(10 * 3600, 6);
    });

    test('nothing on order returns the very same entry', () => {
        expect(withBuyOrders(empty, [])).toBe(empty);
        expect(withBuyOrders(empty, null)).toBe(empty);
    });
});

describe('buyStrategy wait wording', () => {
    test('one of a unit reads in the singular', () => {
        const why = (fillSeconds) =>
            buyStrategy({ count: 100, ask: 100, bid: 50, secondsLeft: Infinity, fillSeconds }).reason;
        expect(why(60)).toContain('about 1 minute.');
        expect(why(3600)).toContain('about 1 hour.');
        expect(why(86400)).toContain('about 1 day.');
        expect(why(7200)).toContain('about 2 hours.');
    });
});
