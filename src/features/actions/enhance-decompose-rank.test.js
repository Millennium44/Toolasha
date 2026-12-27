/**
 * The arithmetic of enhance-then-decompose: both steps' time, the choice between ways, the market's pace, the chance
 * of a loss, and that a missing price is a reason and never a figure.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: (_key, fallback) => fallback, getSetting: () => undefined, onSettingChange: () => {} },
}));

const { arrangeDecomposeRows, bestPaced, bestTickedLevel, lossChance, paceVariant, rateDecomposeLevel } =
    await import('./enhance-decompose-rank.js');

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

    test('when every way loses, the smallest loss on a piece wins, not the slowest way to lose more', () => {
        const { best } = rate({
            decomposes: [
                decompose({ onSuccess: 1400, seconds: 20, catalystHrid: 'small' }),
                decompose({ onSuccess: 1000, seconds: 9000, catalystHrid: 'slow' }),
            ],
        });
        expect(best.decompose.catalystHrid).toBe('small');
    });

    test('a gain is never passed over for a slower loss', () => {
        const entry = rate({ decomposes: [decompose({ onSuccess: 1501 }), decompose({ onSuccess: 10 })] });
        expect(entry.best.netPerUnit).toBe(1);
    });
});

describe('the pace the market allows', () => {
    // A quarter of 96 a day is 1 an hour
    const thin = { known: true, unitsPerDay: 96 };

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
        const none = { known: true, unitsPerDay: 0 };
        expect(paceVariant(rate().best, none)).toMatchObject({ capped: true, netPerHour: 0 });
        const loss = paceVariant(rate({ pieces: [buy(9000)] }).best, none);
        expect(Object.is(loss.netPerHour, 0)).toBe(true);
        for (const volume of [undefined, { known: false, unitsPerDay: 0 }]) {
            expect(paceVariant(rate().best, volume).capped).toBe(false);
        }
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

    test('are filtered by skill and by name', () => {
        const rows = [row('Boots', { 5: 1 }), row('Hat', { 5: 1 }, { skillHrid: null })];
        expect(arrange(rows, { skillHrid: '/skills/tailoring' })).toEqual(['Boots']);
        expect(arrange(rows, { query: ' HAT ' })).toEqual(['Hat']);
    });
});
