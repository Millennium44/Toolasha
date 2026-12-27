/**
 * The arithmetic of enhance-then-decompose: both steps' time, the choice between ways, the market's pace, the chance
 * of a loss, and that a missing price is a reason and never a figure.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: (_key, fallback) => fallback, getSetting: () => undefined, onSettingChange: () => {} },
}));

const {
    arrangeDecomposeRows,
    bestPaced,
    bestTickedLevel,
    costPerXp,
    isScarce,
    lossChance,
    paceVariant,
    rateDecomposeLevel,
    withShopCopies,
} = await import('./enhance-decompose-rank.js');

const BOOTS = '/items/cheese_boots';
const buy = (cost = 1000, over = {}) => ({ via: 'buy', cost, ...over });
const make = (cost, seconds, over = {}) => ({ via: 'make', cost, seconds, ...over });
const run = (over = {}) => ({
    cost: 500,
    seconds: 60,
    xp: 100,
    protectFrom: 0,
    costStdDev: 0,
    costMinimum: 0,
    ...over,
});
const decompose = (over = {}) => ({
    successRate: 1,
    onSuccess: 3000,
    bonus: 0,
    catalyst: 0,
    overhead: 0,
    seconds: 20,
    xp: 40,
    catalystHrid: null,
    usesTea: false,
    ...over,
});
const rate = (over = {}) =>
    rateDecomposeLevel({
        itemHrid: BOOTS,
        level: 5,
        pieces: [buy()],
        runs: [run()],
        decomposes: [decompose()],
        ...over,
    });

describe('one piece', () => {
    test('nets its worth less every cost, over the time of making, enhancing and decomposing it', () => {
        const { best } = rate({
            pieces: [make(400, 10, { otherNet: 7 })],
            runs: [run({ extraCraftSeconds: 10, extraCraftNet: 3 })],
            decomposes: [decompose({ successRate: 0.5, bonus: 20, catalyst: 30, overhead: 50 })],
        });
        // 1500 + 20 worth, less 80 to decompose, less 900, plus the 10 that crafting also yields
        expect(best.worth).toBe(1520);
        expect(best.cost).toBe(900);
        expect(best.netPerUnit).toBe(550);
        expect(best.secondsPerUnit).toBe(100);
        expect(best.netPerHour).toBeCloseTo(550 * 36);
        // Both XP figures are of that same shared hour, not of an hour of either skill alone
        expect(best.enhanceXpPerHour).toBeCloseTo(100 * 36);
        expect(best.alchemyXpPerHour).toBeCloseTo(40 * 36);
    });

    test('at +0 has no run, whether or not one was given', () => {
        const { best } = rate({ level: 0, runs: [] });
        expect(best).toMatchObject({ cost: 1000, netPerUnit: 2000, secondsPerUnit: 20, enhanceXpPerHour: 0 });
    });

    test.each([
        ['piece', { pieces: [] }],
        ['enhance', { runs: [] }],
        ['decompose', { decomposes: [] }],
        ['output', { unpricedOutputs: ['/items/enhancing_essence'] }],
    ])('with no price for the %s has a reason and no figure', (reason, over) => {
        const entry = rate(over);
        expect(entry).toMatchObject({ status: 'unpriced', reasons: [reason], best: null, variants: [] });
        expect(bestPaced(entry, undefined)).toBeNull();
    });
});

describe('the way it is done', () => {
    test('dearer to make but quicker wins the hour; slower and dearer is dropped', () => {
        const slow = decompose({ onSuccess: 3100, seconds: 200, catalystHrid: 'slow' });
        const worse = decompose({ onSuccess: 2900, seconds: 300, catalystHrid: 'worse' });
        const { best, variants } = rate({ decomposes: [worse, slow, decompose({ catalystHrid: 'quick' })] });
        expect(best.decompose.catalystHrid).toBe('quick');
        expect(variants.map((variant) => variant.decompose.catalystHrid)).toEqual(['slow', 'quick']);
    });

    test('a slower and dearer way that teaches more is kept: its XP can be the cheaper', () => {
        const teaches = run({ cost: 900, seconds: 90, xp: 400, protectFrom: 3 });
        const { best, variants } = rate({ pieces: [buy(4000)], runs: [run(), teaches] });
        expect(variants).toHaveLength(2);
        // 1500 lost for 140 XP, or 1900 for 440
        expect(best.run.protectFrom).toBe(3);
        expect(costPerXp(best)).toBeCloseTo(1900 / 440);
    });

    test('a gain is never passed over for a slower loss', () => {
        const entry = rate({ decomposes: [decompose({ onSuccess: 1501 }), decompose({ onSuccess: 10 })] });
        expect(entry.best.netPerUnit).toBe(1);
    });
});

describe('when every choice loses', () => {
    /**
     * A way that loses `cost` gold for each of its 140 XP, `seconds` long
     * @param {string} name - Its catalyst, to tell it by
     * @param {number} cost - Gold for each XP
     * @param {number} seconds - Seconds of the decompose
     */
    const way = (name, cost, seconds) => decompose({ onSuccess: 1500 - 140 * cost, seconds, catalystHrid: name });
    const orders = (list) =>
        list.length < 2
            ? [list]
            : list.flatMap((item, index) =>
                  orders(list.filter((_, at) => at !== index)).map((rest) => [item, ...rest])
              );
    const chosen = (ways) => rate({ decomposes: ways }).best.decompose.catalystHrid;
    const levelRow = (byLevel) => ({
        itemName: 'x',
        entries: Object.entries(byLevel).map(([level, only]) => rate({ level: Number(level), decomposes: [only] })),
    });

    test('the quickest XP within 5% of the cheapest wins, whatever order they come in', () => {
        // Each is within 5% of the one before it, so pair by pair the answer would depend on where it started
        const ways = [way('cheap', 100, 600), way('near', 104, 300), way('far', 108, 60)];
        for (const order of orders(ways)) expect(chosen(order)).toBe('near');
    });

    test('one just outside 5% is out however quick it is, and one on it is in', () => {
        expect(chosen([way('cheap', 100, 600), way('out', 105.1, 1)])).toBe('cheap');
        expect(chosen([way('cheap', 100, 600), way('in', 104.9, 500)])).toBe('in');
    });

    test('equally quick, the cheaper XP wins', () => {
        expect(chosen([way('dear', 104, 60), way('cheap', 100, 60)])).toBe('cheap');
    });

    test('levels are chosen by the same rule', () => {
        const row = levelRow({ 5: way('a', 100, 600), 7: way('b', 104, 300), 10: way('c', 108, 60) });
        for (const order of orders([5, 7, 10])) expect(bestTickedLevel(row, order, undefined).level).toBe(7);
        // A gain beats every loss, though it is slower and teaches no more
        const gain = levelRow({ 5: way('a', 100, 1), 7: decompose({ onSuccess: 1501, seconds: 9000 }) });
        expect(bestTickedLevel(gain, [5, 7], undefined).level).toBe(7);
    });

    test('Azure Boots: a way the market brings to a crawl gives way to one 1% dearer that it does not', () => {
        // Bought protection copies at 98.8 gold an XP, or made ones at 100.1, 20 traded a day
        const protects = { protectFrom: 4, protectionItemHrid: BOOTS, protections: 1.26, xp: 3136, cost: 0 };
        const entry = rate({
            pieces: [make(313427, 100)],
            runs: [run(protects), run({ ...protects, selfCopyCrafts: 1.26, cost: 4048, extraCraftSeconds: 4 })],
            decomposes: [decompose({ onSuccess: 0, xp: 36 })],
        });
        expect(entry.best.run.selfCopyCrafts).toBeUndefined();
        const paced = bestPaced(entry, () => ({ known: true, unitsPerDay: 20 }));
        expect(paced.variant.run.selfCopyCrafts).toBe(1.26);
        expect(paced.capped).toBe(false);
        expect(costPerXp(paced.variant)).toBeCloseTo(100.1, 1);
    });

    test('a way that is at a standstill is not cheap XP', () => {
        const entry = rate({ pieces: [buy(4000), make(9000, 60)] });
        expect(entry.best.piece.via).toBe('buy');
        expect(bestPaced(entry, () => ({ known: true, unitsPerDay: 0 })).variant.piece.via).toBe('make');
    });

    test('XP that is not lost on costs nothing, and a loss that teaches nothing has no price', () => {
        expect(costPerXp({ netPerUnit: 0, xpPerUnit: 10 })).toBe(0);
        expect(costPerXp({ netPerUnit: 50, xpPerUnit: 10 })).toBeLessThan(0);
        expect(costPerXp({ netPerUnit: -50, xpPerUnit: 0 })).toBe(Infinity);
    });
});

describe('copies the coin shop sells', () => {
    const protecting = run({
        protectFrom: 2,
        protectionItemHrid: BOOTS,
        protections: 3,
        protectionPrice: 100,
        costStdDev: 50,
        costMinimum: 100,
    });
    const slow = () => ({ known: true, unitsPerDay: 96 });

    test('are not held to the market, at the shop’s price', () => {
        // The market’s 100 is dearer: only the shop is left
        const [shop, ...others] = withShopCopies(protecting, BOOTS, 80);
        expect(others).toEqual([]);
        expect(shop).toMatchObject({ cost: 440, shopCopies: true, costStdDev: 44, costMinimum: 88 });
        const { best } = rate({ pieces: [{ via: 'shop', cost: 1000 }], runs: [shop] });
        expect(best.copies).toBe(0);
        expect(paceVariant(best, slow).capped).toBe(false);
    });

    test('cheaper on the market are weighed both ways', () => {
        const runs = withShopCopies(protecting, BOOTS, 120);
        expect(runs.map((entry) => entry.cost)).toEqual([500, 560]);
        const entry = rate({ pieces: [{ via: 'shop', cost: 1000 }], runs });
        expect(entry.best.cost).toBe(1500);
        expect(bestPaced(entry, slow)).toMatchObject({ capped: false, variant: { cost: 1560 } });
    });

    test('change nothing for made copies, another protection, or what the shop does not sell', () => {
        const made = { ...protecting, selfCopyCrafts: 3 };
        const mirror = { ...protecting, protectionItemHrid: '/items/mirror_of_protection' };
        expect(withShopCopies(made, BOOTS, 80)).toEqual([made]);
        expect(withShopCopies(mirror, BOOTS, 80)).toEqual([mirror]);
        expect(withShopCopies(protecting, BOOTS, null)).toEqual([protecting]);
    });
});

describe('the pace the market allows', () => {
    // A quarter of 96 a day is 1 an hour
    const thin = () => ({ known: true, unitsPerDay: 96 });

    test('holds every hourly figure to the copies that can be bought', () => {
        const { best } = rate();
        const paced = paceVariant(best, thin);
        expect(paced).toMatchObject({ capped: true, unitsPerHour: 1, netPerHour: 1500 });
        expect(paced.enhanceXpPerHour).toBeCloseTo(100);
        expect(paced.alchemyXpPerHour).toBeCloseTo(40);
    });

    test('counts bought protection copies, and not the ones made', () => {
        const protecting = { protectFrom: 2, protectionItemHrid: BOOTS, protections: 3 };
        expect(paceVariant(rate({ runs: [run(protecting)] }).best, thin).unitsPerHour).toBe(0.25);
        expect(paceVariant(rate({ runs: [run({ ...protecting, selfCopyCrafts: 3 })] }).best, thin).unitsPerHour).toBe(
            1
        );
        const mirror = run({ ...protecting, protectionItemHrid: '/items/mirror_of_protection' });
        expect(paceVariant(rate({ runs: [mirror] }).best, thin).unitsPerHour).toBe(1);
    });

    test('a measured 0 stops it, a loss included; an unknown or missing volume does not', () => {
        const none = () => ({ known: true, unitsPerDay: 0 });
        expect(paceVariant(rate().best, none)).toMatchObject({ capped: true, netPerHour: 0 });
        const loss = paceVariant(rate({ pieces: [buy(9000)] }).best, none);
        expect(Object.is(loss.netPerHour, 0)).toBe(true);
        for (const volume of [undefined, { known: false, unitsPerDay: 0 }]) {
            expect(paceVariant(rate().best, () => volume).capped).toBe(false);
        }
    });

    describe('what a made piece is made of', () => {
        const BASE = '/items/base';
        const HIDE = '/items/hide';
        const craftBuys = [
            { itemHrid: BASE, count: 1 },
            { itemHrid: HIDE, count: 10 },
        ];
        const made = (over = {}) => rate({ pieces: [make(1000, 40)], craftBuys, ...over });
        const trades = (perDay) => (hrid) =>
            hrid in perDay ? { known: true, unitsPerDay: perDay[hrid] } : { known: false, unitsPerDay: 0 };

        test('holds it back as the item itself does a bought one', () => {
            // None of the base trades, so none can be made, however many of the item itself do
            const paced = paceVariant(made().best, trades({ [BOOTS]: 1e6, [BASE]: 0, [HIDE]: 1e6 }));
            expect(paced).toMatchObject({ capped: true, netPerHour: 0, scarcest: { itemHrid: BASE } });
            expect(isScarce(paced)).toBe(true);
        });

        test('goes by the scarcest of it, for as many as each takes', () => {
            // A quarter of 240 hides a day is 60: 6 a day, 0.25 an hour. The base would allow 24
            const paced = paceVariant(made().best, trades({ [BOOTS]: 0, [BASE]: 96, [HIDE]: 240 }));
            expect(paced.unitsPerHour).toBeCloseTo(0.25);
            expect(paced.scarcest).toMatchObject({ itemHrid: HIDE, count: 10 });
            expect(isScarce(paced)).toBe(false);
        });

        test('counts the copies made to protect it too, and one not measured holds nothing', () => {
            const protecting = run({ protectFrom: 2, protectionItemHrid: BOOTS, protections: 3, selfCopyCrafts: 3 });
            const entry = made({ runs: [protecting] });
            expect(paceVariant(entry.best, trades({ [BASE]: 96 })).unitsPerHour).toBeCloseTo(0.25);
            expect(paceVariant(entry.best, trades({}))).toMatchObject({ capped: false, scarcest: null });
        });

        test('a dearer way that takes less of the market is kept, and wins once its rival cannot be done', () => {
            const entry = rate({ pieces: [make(1000, 1), buy(1100)], craftBuys });
            expect(entry.best.piece.via).toBe('make');
            expect(bestPaced(entry, trades({ [BOOTS]: 1e6, [BASE]: 0 })).variant.piece.via).toBe('buy');
        });
    });

    test('making it wins once too few can be bought', () => {
        const entry = rate({ pieces: [buy(), make(1200, 60)] });
        expect(entry.best.piece.via).toBe('buy');
        expect(bestPaced(entry, thin).variant.piece.via).toBe('make');
        expect(bestPaced(entry, undefined).variant.piece.via).toBe('buy');
    });
});

describe('the chance a piece loses money', () => {
    const chance = (over) => lossChance(rate(over).best).chance;

    test('is every failure and no success when the run cannot vary', () => {
        expect(chance({ decomposes: [decompose({ successRate: 0.8 })] })).toBeCloseTo(0.2);
        expect(chance({ level: 0, runs: [], pieces: [buy(5000)] })).toBe(1);
        expect(chance({ level: 0, runs: [] })).toBe(0);
    });

    test('grows with the spread of the run though the average gains', () => {
        const spread = (costStdDev) => chance({ runs: [run({ cost: 1500, costStdDev, costMinimum: 100 })] });
        expect(spread(0)).toBe(0);
        expect(spread(500)).toBeGreaterThan(0.05);
        expect(spread(1500)).toBeGreaterThan(spread(500));
    });

    test('charges the catalyst to a success only', () => {
        // 3000 less 1500 less the 1600 catalyst a success uses up is a loss either way
        expect(chance({ decomposes: [decompose({ successRate: 0.5, catalyst: 800 })] })).toBe(1);
        expect(chance({ decomposes: [decompose({ successRate: 0.5, catalyst: 700 })] })).toBe(0.5);
    });

    test('is not given when the spread is not known, and says when it is approximate', () => {
        expect(lossChance(rate({ runs: [run({ costStdDev: undefined })] }).best)).toBeNull();
        expect(lossChance(rate({ runs: [run({ spreadApprox: true })] }).best).approximate).toBe(true);
    });
});

describe('the rows', () => {
    const row = (name, worths, over = {}) => ({
        itemHrid: `/items/${name}`,
        itemName: name,
        skillHrid: '/skills/tailoring',
        entries: Object.entries(worths).map(([level, onSuccess]) =>
            rate({
                level: Number(level),
                ...(onSuccess === null ? { pieces: [] } : { decomposes: [decompose({ onSuccess })] }),
            })
        ),
        ...over,
    });
    const arrange = (rows, over = {}) =>
        arrangeDecomposeRows(rows, { levels: [5, 7], sort: 'net', descending: true, ...over }).map((r) => r.itemName);

    test('go by their best ticked level, with one that has no figure last either way', () => {
        const rows = [row('a', { 5: 2000, 7: 1000 }), row('none', { 5: null, 7: null }), row('b', { 5: 0, 7: 4000 })];
        expect(arrange(rows)).toEqual(['b', 'a', 'none']);
        expect(arrange(rows, { descending: false })).toEqual(['a', 'b', 'none']);
        expect(arrange(rows, { levels: [5] })).toEqual(['a', 'b', 'none']);
        expect(arrange(rows, { profitableOnly: true })).toEqual(['b', 'a']);
        expect(bestTickedLevel(rows[2], [5, 7], undefined).level).toBe(7);
        expect(bestTickedLevel(rows[1], [5, 7], undefined)).toBeNull();
    });

    test('by the price of XP put what is free first, the best hour ahead, and no figure last', () => {
        const rows = [
            row('dear', { 5: 0 }),
            row('none', { 5: null }),
            row('small gain', { 5: 1600 }),
            row('cheap', { 5: 1400 }),
            row('big gain', { 5: 9000 }),
        ];
        const by = { sort: 'xpCost', levels: [5] };
        expect(arrange(rows, { ...by, descending: false })).toEqual([
            'big gain',
            'small gain',
            'cheap',
            'dear',
            'none',
        ]);
        expect(arrange(rows, { ...by, descending: true })).toEqual(['dear', 'cheap', 'small gain', 'big gain', 'none']);
    });

    describe('once the market is measured', () => {
        const rows = [
            row('big', { 5: 9000 }),
            row('small', { 5: 1600 }),
            row('dear', { 5: 0 }),
            row('none', { 5: null }),
        ];
        for (const { entries, itemHrid } of rows) {
            for (const entry of entries) for (const variant of entry.variants) variant.itemHrid = itemHrid;
        }
        const perDay = { '/items/big': 3, '/items/small': 96, '/items/dear': 96 };
        const volumeOf = (hrid) => (hrid in perDay ? { known: true, unitsPerDay: perDay[hrid] } : undefined);

        test('one it supplies less than one a day of comes after every other by the price of XP, either way', () => {
            // A quarter of 3 a day is less than one, though it still nets most of an hour's worth
            const by = { sort: 'xpCost', levels: [5], volumeOf };
            expect(arrange(rows, { ...by, descending: false })).toEqual(['small', 'dear', 'big', 'none']);
            expect(arrange(rows, { ...by, descending: true })).toEqual(['dear', 'small', 'big', 'none']);
        });

        test('the other orders and Profitable only go by the figure shown', () => {
            expect(arrange(rows, { levels: [5], volumeOf: undefined })).toEqual(['big', 'small', 'dear', 'none']);
            perDay['/items/big'] = 0;
            expect(arrange(rows, { levels: [5], volumeOf })).toEqual(['small', 'big', 'dear', 'none']);
            expect(arrange(rows, { levels: [5], volumeOf, profitableOnly: true })).toEqual(['small']);
            expect(arrange(rows, { levels: [5], volumeOf, sort: 'enhanceXp' })).toEqual([
                'dear',
                'small',
                'big',
                'none',
            ]);
        });
    });

    test('are filtered by skill and by name', () => {
        const rows = [row('Boots', { 5: 1 }), row('Hat', { 5: 1 }, { skillHrid: null })];
        expect(arrange(rows, { skillHrid: '/skills/tailoring' })).toEqual(['Boots']);
        expect(arrange(rows, { query: ' HAT ' })).toEqual(['Hat']);
    });
});
