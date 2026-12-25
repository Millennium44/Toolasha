import { describe, test, expect } from 'vitest';
import {
    volumeCap,
    planTokenSpend,
    bestQuantities,
    DEFAULT_CAP_DAYS,
    DEFAULT_CAP_SHARE_PERCENT,
} from './dungeon-shop-plan.js';

const DEFAULTS = { days: DEFAULT_CAP_DAYS, sharePercent: DEFAULT_CAP_SHARE_PERCENT };

/** The Pirate shop's shape: a 1-token essence and 2,000/3,000-token items */
const OFFERS = [
    { itemHrid: '/items/pirate_essence', name: 'Pirate Essence', cost: 1, netValue: 150 },
    { itemHrid: '/items/marksman_brooch', name: 'Marksman Brooch', cost: 2000, netValue: 500_000 },
    { itemHrid: '/items/kraken_fang', name: 'Kraken Fang', cost: 3000, netValue: 900_000 },
    { itemHrid: '/items/damaged_anchor', name: 'Damaged Anchor', cost: 2000, netValue: 360_000 },
];

const measured = (unitsPerDay) => ({ unitsPerDay, known: true });

describe('volumeCap', () => {
    test('is N days × X% of the traded volume, in whole items', () => {
        expect(volumeCap(measured(10), DEFAULTS)).toEqual({ cap: 7, measured: true, unitsPerDay: 10 });
        expect(volumeCap(measured(4), DEFAULTS).cap).toBe(3);
    });

    test('changing N and X changes the cap', () => {
        expect(volumeCap(measured(10), { days: 7, sharePercent: 25 }).cap).toBe(17);
        expect(volumeCap(measured(10), { days: 3, sharePercent: 50 }).cap).toBe(15);
        expect(volumeCap(measured(10), { days: 1, sharePercent: 10 }).cap).toBe(1);
    });

    test('a measured zero caps at zero whatever the unmeasured switch says', () => {
        expect(volumeCap(measured(0), { ...DEFAULTS, includeUnmeasured: true })).toEqual({
            cap: 0,
            measured: true,
            unitsPerDay: 0,
        });
    });

    test('an unmeasured item caps at zero, or is uncapped when included', () => {
        expect(volumeCap({ unitsPerDay: 0, known: false }, DEFAULTS)).toEqual({
            cap: 0,
            measured: false,
            unitsPerDay: null,
        });
        expect(volumeCap(null, { ...DEFAULTS, includeUnmeasured: true }).cap).toBe(Number.POSITIVE_INFINITY);
    });
});

describe('planTokenSpend', () => {
    test('a purchase that yields several units counts them all against the volume cap', () => {
        // 10 units a purchase, 25 units sellable: two purchases, not twenty-five
        const offers = [{ itemHrid: '/items/x', name: 'X', cost: 1, outputCount: 10, netValue: 100 }];
        const plan = planTokenSpend({
            offers,
            tokens: 1000,
            caps: { '/items/x': { cap: 25, measured: true } },
        });

        expect(plan.rows[0].quantity).toBe(2);
        expect(plan.rows[0].reason).toBe('volume');
    });

    const allCaps = (cap) => Object.fromEntries(OFFERS.map((o) => [o.itemHrid, { cap, measured: true }]));

    test('spends greedily by gold per token, in whole items', () => {
        // Fang 300/token, Brooch 250, Anchor 180, Essence 150
        const plan = planTokenSpend({ offers: OFFERS, tokens: 10_500, caps: allCaps(10_000) });
        const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));
        expect(plan.rows.map((r) => r.name)).toEqual([
            'Kraken Fang',
            'Marksman Brooch',
            'Damaged Anchor',
            'Pirate Essence',
        ]);
        expect(byName['Kraken Fang'].quantity).toBe(3);
        expect(byName['Marksman Brooch'].quantity).toBe(0);
        expect(byName['Pirate Essence'].quantity).toBe(1500);
        expect(plan.spent).toBe(10_500);
        expect(plan.leftover).toBe(0);
        expect(plan.gold).toBe(3 * 900_000 + 1500 * 150);
        for (const row of plan.rows) expect(Number.isInteger(row.quantity)).toBe(true);
    });

    test('a volume cap moves the rest down the ranking', () => {
        const caps = allCaps(100);
        caps['/items/kraken_fang'] = { cap: 1, measured: true };
        caps['/items/pirate_essence'] = { cap: 200, measured: true };
        const plan = planTokenSpend({ offers: OFFERS, tokens: 9500, caps });
        const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));
        expect(byName['Kraken Fang']).toMatchObject({ quantity: 1, reason: 'volume' });
        expect(byName['Marksman Brooch']).toMatchObject({ quantity: 3, tokens: 6000 });
        expect(byName['Damaged Anchor']).toMatchObject({ quantity: 0, reason: 'tokens' });
        expect(byName['Pirate Essence']).toMatchObject({ quantity: 200, reason: 'volume' });
        expect(plan.spent).toBe(3000 + 6000 + 200);
        expect(plan.leftover).toBe(9500 - 9200);

        // With 10,500 the Fang would strand 1,300 tokens: five Brooches are worth 100,000 more
        const more = planTokenSpend({ offers: OFFERS, tokens: 10_500, caps });
        expect(more.rows.map((r) => r.quantity)).toEqual([0, 5, 0, 200]);
        expect(more.rows[0].reason).toBe('tokens');
    });

    test('reports leftover tokens when every cap binds', () => {
        const plan = planTokenSpend({ offers: OFFERS, tokens: 50_000, caps: allCaps(1) });
        expect(plan.spent).toBe(1 + 2000 + 3000 + 2000);
        expect(plan.leftover).toBe(50_000 - 7001);
    });

    test('the essence takes leftovers only while it is worth something and within its cap', () => {
        const worthless = OFFERS.map((o) => (o.cost === 1 ? { ...o, netValue: 0 } : o));
        const plan = planTokenSpend({ offers: worthless, tokens: 3500, caps: allCaps(100) });
        const essence = plan.rows.find((r) => r.cost === 1);
        expect(essence).toMatchObject({ quantity: 0, reason: 'unprofitable' });
        expect(plan.leftover).toBe(500);
    });

    test('an unmeasured item plans nothing unless it was included, and is flagged', () => {
        const caps = allCaps(100);
        delete caps['/items/kraken_fang'];
        const excluded = planTokenSpend({ offers: OFFERS, tokens: 3000, caps });
        expect(excluded.rows.find((r) => r.name === 'Kraken Fang')).toMatchObject({
            quantity: 0,
            reason: 'no-volume',
            measured: false,
        });

        caps['/items/kraken_fang'] = { cap: Number.POSITIVE_INFINITY, measured: false };
        const included = planTokenSpend({ offers: OFFERS, tokens: 9000, caps });
        expect(included.rows.find((r) => r.name === 'Kraken Fang')).toMatchObject({
            quantity: 3,
            measured: false,
            reason: 'tokens',
        });
    });

    test('an item with no price is listed but never planned', () => {
        const offers = [
            ...OFFERS,
            { itemHrid: '/items/corsair_crest', name: 'Corsair Crest', cost: 2000, netValue: null },
        ];
        const plan = planTokenSpend({
            offers,
            tokens: 2000,
            caps: { ...allCaps(100), '/items/corsair_crest': { cap: 5, measured: true } },
        });
        expect(plan.rows.find((r) => r.name === 'Corsair Crest')).toMatchObject({ quantity: 0, reason: 'no-price' });
    });

    test('no tokens plans nothing', () => {
        const plan = planTokenSpend({ offers: OFFERS, tokens: 0, caps: allCaps(100) });
        expect(plan.spent).toBe(0);
        expect(plan.gold).toBe(0);
        expect(plan.rows.every((r) => r.quantity === 0)).toBe(true);
    });

    describe('the hold threshold', () => {
        // Measured live: 15,000 tokens on 5 Chaotic Chain at 6.4M gold/token, then
        // 1,170 tokens that used to fall through to Sinister Essence at 689 gold/token
        const CHAIN_ESSENCE = [
            { itemHrid: '/items/chaotic_chain', name: 'Chaotic Chain', cost: 3000, netValue: 3000 * 6_400_000 },
            { itemHrid: '/items/sinister_essence', name: 'Sinister Essence', cost: 1, netValue: 689 },
        ];
        const chainEssenceCaps = {
            '/items/chaotic_chain': { cap: 5, measured: true },
            '/items/sinister_essence': { cap: 1_000_000, measured: true },
        };

        test('an item far below the best gold/token is held for next run instead of spent on', () => {
            const plan = planTokenSpend({
                offers: CHAIN_ESSENCE,
                tokens: 16_170,
                caps: chainEssenceCaps,
                holdPercent: 80,
            });
            const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));

            expect(byName['Chaotic Chain']).toMatchObject({ quantity: 5, tokens: 15_000, reason: 'volume' });
            expect(byName['Sinister Essence']).toMatchObject({ quantity: 0, tokens: 0, reason: 'below-threshold' });
            expect(plan.spent).toBe(15_000);
            expect(plan.held).toBe(1170);
            expect(plan.leftover).toBe(0);
        });

        test('without a threshold, the same tokens fall through to the worse item as before', () => {
            const plan = planTokenSpend({ offers: CHAIN_ESSENCE, tokens: 16_170, caps: chainEssenceCaps });
            const essence = plan.rows.find((r) => r.name === 'Sinister Essence');
            expect(essence).toMatchObject({ quantity: 1170, reason: 'tokens' });
            expect(plan.held).toBe(0);
            expect(plan.leftover).toBe(0);
        });

        test('two items within the threshold of each other both get tokens', () => {
            const offers = [
                { itemHrid: '/items/a', name: 'A', cost: 1, netValue: 1000 },
                { itemHrid: '/items/b', name: 'B', cost: 1, netValue: 850 }, // 85% of A, above an 80% bar
            ];
            const caps = { '/items/a': { cap: 100, measured: true }, '/items/b': { cap: 100, measured: true } };
            const plan = planTokenSpend({ offers, tokens: 200, caps, holdPercent: 80 });
            const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));
            expect(byName['A'].quantity).toBe(100);
            expect(byName['B'].quantity).toBe(100);
            expect(plan.held).toBe(0);
        });

        test('an item exactly on the threshold is not held by float rounding', () => {
            // 24,000 / 2,000 = 12 and 28,800 / 3,000 = 9.6 — exactly 80%, but
            // 12 × 0.8 computes to 9.600000000000001
            const offers = [
                { itemHrid: '/items/a', name: 'A', cost: 2000, netValue: 24_000 },
                { itemHrid: '/items/b', name: 'B', cost: 3000, netValue: 28_800 },
            ];
            const caps = { '/items/a': { cap: 1, measured: true }, '/items/b': { cap: 5, measured: true } };
            const plan = planTokenSpend({ offers, tokens: 5000, caps, holdPercent: 80 });
            const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));
            expect(byName['B'].quantity).toBe(1);
            expect(plan.held).toBe(0);
        });

        test('a threshold of 0 reproduces the plan with no threshold at all', () => {
            const withThreshold = planTokenSpend({
                offers: OFFERS,
                tokens: 10_500,
                caps: Object.fromEntries(OFFERS.map((o) => [o.itemHrid, { cap: 10_000, measured: true }])),
                holdPercent: 0,
            });
            const withoutThreshold = planTokenSpend({
                offers: OFFERS,
                tokens: 10_500,
                caps: Object.fromEntries(OFFERS.map((o) => [o.itemHrid, { cap: 10_000, measured: true }])),
            });
            expect(withThreshold).toEqual(withoutThreshold);
            expect(withThreshold.held).toBe(0);
        });

        test('the best item can be uncapped or unmeasured-but-included and still set the bar', () => {
            const offers = [
                // 1,000 gold/token, but so expensive per purchase only one is affordable
                { itemHrid: '/items/best', name: 'Best', cost: 150, netValue: 150_000 },
                { itemHrid: '/items/worse', name: 'Worse', cost: 1, netValue: 500 }, // 50% of Best, below an 80% bar
            ];
            const caps = {
                '/items/best': { cap: Number.POSITIVE_INFINITY, measured: false },
                '/items/worse': { cap: 100, measured: true },
            };
            const plan = planTokenSpend({ offers, tokens: 200, caps, holdPercent: 80 });
            const byName = Object.fromEntries(plan.rows.map((r) => [r.name, r]));
            expect(byName['Best']).toMatchObject({ quantity: 1, tokens: 150 });
            expect(byName['Worse']).toMatchObject({ quantity: 0, reason: 'below-threshold' });
            expect(plan.spent).toBe(150);
            expect(plan.held).toBe(50);
            expect(plan.leftover).toBe(0);
        });
    });
});

describe('skipped items', () => {
    test('get no tokens, do not set the bar, and leave their tokens over', () => {
        const result = planTokenSpend({
            offers: [
                { itemHrid: '/items/pirate_essence', name: 'Pirate Essence', cost: 1, netValue: 150 },
                { itemHrid: '/items/marksman_brooch', name: 'Marksman Brooch', cost: 2000, netValue: 240_000 },
                { itemHrid: '/items/kraken_fang', name: 'Kraken Fang', cost: 3000, netValue: 210_000 },
            ],
            tokens: 7500,
            caps: {
                '/items/pirate_essence': { cap: 10_000, measured: true },
                '/items/marksman_brooch': { cap: 2, measured: true },
                '/items/kraken_fang': { cap: 1, measured: true },
            },
            holdPercent: 80,
            skip: ['/items/marksman_brooch', '/items/pirate_essence'],
        });
        const row = (hrid) => result.rows.find((r) => r.itemHrid === hrid);
        expect(row('/items/marksman_brooch')).toMatchObject({ quantity: 0, reason: 'skipped' });
        expect(row('/items/pirate_essence')).toMatchObject({ quantity: 0, reason: 'skipped' });
        // Fang is the best left once the brooch is skipped, so the 80% bar does not hold it
        expect(row('/items/kraken_fang').quantity).toBe(1);
        expect(result).toMatchObject({ spent: 3000, held: 0, leftover: 4500 });
    });
});

describe('the split is the best one, not gold per token first', () => {
    const quantitiesOf = (plan) => Object.fromEntries(plan.rows.map((r) => [r.name, r.quantity]));

    test('a dearer item is bought when the best gold per token would strand the tokens', () => {
        // The Chimerical shop on the 2026-12-22 test server: 600 tokens at 2,400 a token leaves 514 for a cheap
        // essence, while 1,000 tokens at 1,904 a token uses nearly all of them
        const offers = [
            { itemHrid: '/items/chimerical_essence', name: 'Essence', cost: 1, netValue: 405 },
            { itemHrid: '/items/griffin_leather', name: 'Griffin Leather', cost: 600, netValue: 1_440_000 },
            { itemHrid: '/items/manticore_sting', name: 'Manticore Sting', cost: 1000, netValue: 1_904_640 },
        ];
        const caps = Object.fromEntries(offers.map((o) => [o.itemHrid, { cap: 9, measured: true }]));
        const plan = planTokenSpend({ offers, tokens: 1114, caps, skip: ['/items/chimerical_essence'] });
        expect(quantitiesOf(plan)).toEqual({ 'Griffin Leather': 0, 'Manticore Sting': 1, Essence: 0 });
        expect(plan).toMatchObject({ gold: 1_904_640, spent: 1000, held: 0, leftover: 114 });
        expect(plan.rows.find((r) => r.name === 'Griffin Leather').reason).toBe('tokens');
    });

    test('an item below the hold threshold is not brought back to use the tokens up', () => {
        const offers = [
            { itemHrid: '/items/a', name: 'A', cost: 600, netValue: 1_440_000 },
            { itemHrid: '/items/b', name: 'B', cost: 1000, netValue: 1_904_640 },
        ];
        const caps = { '/items/a': { cap: 9, measured: true }, '/items/b': { cap: 9, measured: true } };
        const plan = planTokenSpend({ offers, tokens: 1114, caps, holdPercent: 80 });
        expect(quantitiesOf(plan)).toEqual({ A: 1, B: 0 });
        expect(plan).toMatchObject({ gold: 1_440_000, spent: 600, held: 0, leftover: 514 });
    });

    test('matches every split tried by hand, with duplicates, caps, several units a purchase and equal costs', () => {
        let seed = 11;
        const pick = (max) => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return Math.floor((seed / 2147483648) * max);
        };
        let beatGreedy = 0;
        for (let run = 0; run < 400; run += 1) {
            const items = Array.from({ length: 1 + pick(4) }, () => ({
                cost: [1, 2, 3, 3, 5, 7][pick(6)],
                netValue: 1 + pick(40),
                limit: pick(8) === 0 ? Infinity : pick(5),
            })).sort((a, b) => b.netValue / b.cost - a.netValue / a.cost || a.cost - b.cost);
            const tokens = pick(26);
            const most = (i, left) => {
                if (i === items.length) return 0;
                let top = 0;
                for (let n = 0; n <= items[i].limit && n * items[i].cost <= left; n += 1) {
                    top = Math.max(top, n * items[i].netValue + most(i + 1, left - n * items[i].cost));
                }
                return top;
            };
            const quantities = bestQuantities(items, tokens);
            quantities.forEach((n, i) => expect(n).toBeLessThanOrEqual(items[i].limit));
            expect(quantities.reduce((sum, n, i) => sum + n * items[i].cost, 0)).toBeLessThanOrEqual(tokens);
            expect(quantities.reduce((sum, n, i) => sum + n * items[i].netValue, 0)).toBe(most(0, tokens));
            let left = tokens;
            const greedy = items.reduce((sum, item) => {
                const n = Math.min(item.limit, Math.floor(left / item.cost));
                left -= n * item.cost;
                return sum + n * item.netValue;
            }, 0);
            if (most(0, tokens) > greedy) beatGreedy += 1;
        }
        expect(beatGreedy).toBeGreaterThan(20);
    });

    test('a stack too large to solve exactly is bought by gold per token, not left unplanned', () => {
        const items = [
            { cost: 1999, netValue: 5000, limit: Infinity },
            { cost: 1000, netValue: 2000, limit: Infinity },
            { cost: 1, netValue: 1, limit: 10 },
        ];
        expect(bestQuantities(items, 100_000_000)).toEqual([50_025, 0, 10]);
    });

    test('no items, no tokens and nothing affordable all buy nothing', () => {
        const items = [{ cost: 600, netValue: 5, limit: 3 }];
        expect(bestQuantities([], 100)).toEqual([]);
        expect(bestQuantities(items, 0)).toEqual([0]);
        expect(bestQuantities(items, 599)).toEqual([0]);
    });
});
