import { describe, test, expect } from 'vitest';
import {
    transmuteSourcesOf,
    transmutePlan,
    chainPlan,
    sourceItemRange,
    transmuteVerdict,
    transmuteOrderVerdict,
    seededRandom,
    coveredByTransmuteCalculator,
    coveredTransmuteTargets,
    transmuteTargetIndex,
    tooRareForRange,
    RANGE_ATTEMPT_BUDGET,
} from './book-transmute.js';

const drop = (name, rate = 0.2, min = 1, max = 1) => ({
    itemHrid: `/items/${name}`,
    dropRate: rate,
    minCount: min,
    maxCount: max,
});

/** The game's table for each of the five books that can become Frenzy: 0.5 success, 20% each */
const bookTable = () => ['provoke', 'elusiveness', 'frenzy', 'spike_shell', 'vampirism'].map((n) => drop(n));
const book = (name, extra = {}) => ({
    name,
    alchemyDetail: { transmuteSuccessRate: 0.5, bulkMultiplier: 1, transmuteDropTable: bookTable(), ...extra },
});
const itemDetailMap = {
    '/items/provoke': book('Provoke'),
    '/items/elusiveness': book('Elusiveness'),
    '/items/frenzy': book('Frenzy'),
    '/items/spike_shell': book('Spike Shell'),
    '/items/vampirism': book('Vampirism'),
    '/items/milk': { name: 'Milk', alchemyDetail: { transmuteSuccessRate: 0.7, transmuteDropTable: [drop('cheese')] } },
    '/items/no_alchemy': { name: 'Rock' },
};
const elusiveness = itemDetailMap['/items/elusiveness'].alchemyDetail.transmuteDropTable;

describe('transmuteSourcesOf', () => {
    test('lists every item whose table holds the book, never the book itself', () => {
        const names = transmuteSourcesOf('/items/frenzy', itemDetailMap).map((s) => s.hrid);
        expect(names.sort()).toEqual([
            '/items/elusiveness',
            '/items/provoke',
            '/items/spike_shell',
            '/items/vampirism',
        ]);
    });

    test('a book nothing transmutes into has no source', () => {
        expect(transmuteSourcesOf('/items/cheese_not_there', itemDetailMap)).toEqual([]);
        expect(transmuteSourcesOf('/items/milk', itemDetailMap)).toEqual([]);
    });

    test('a source that cannot succeed is left out', () => {
        const map = { ...itemDetailMap, '/items/provoke': book('Provoke', { transmuteSuccessRate: 0 }) };
        expect(transmuteSourcesOf('/items/frenzy', map).map((s) => s.hrid)).not.toContain('/items/provoke');
    });
});

describe('transmutePlan: source items per book with returned copies transmuted again', () => {
    const plan = (successRate, table = elusiveness) =>
        transmutePlan({ successRate, table, sourceHrid: '/items/elusiveness', targetHrid: '/items/frenzy' });

    test('p = 0.5: (1 - 0.1) / 0.1 = 9 source items, 10 attempts per book', () => {
        const result = plan(0.5);
        expect(result.sourceItemsPerBook).toBeCloseTo(9, 10);
        expect(result.attemptsPerBook).toBeCloseTo(10, 10);
        expect(result.selfPerAttempt).toBeCloseTo(0.1, 10);
    });

    test('p = 0.7: (1 - 0.14) / 0.14', () => {
        expect(plan(0.7).sourceItemsPerBook).toBeCloseTo(0.86 / 0.14, 10);
    });

    test('other drops per book: one each of the other three books (equal rates), and not the source or target', () => {
        const sides = plan(0.5).sides;
        expect(sides.map((s) => s.itemHrid).sort()).toEqual([
            '/items/provoke',
            '/items/spike_shell',
            '/items/vampirism',
        ]);
        for (const side of sides) expect(side.perBook).toBeCloseTo(1, 10);
    });

    test('a source whose table does not hold itself has no self return: E = 1 / a', () => {
        const table = [drop('frenzy', 0.2), drop('provoke', 0.2)];
        const result = plan(0.5, table);
        expect(result.selfPerAttempt).toBe(0);
        expect(result.sourceItemsPerBook).toBeCloseTo(10, 10);
        expect(result.attemptsPerBook).toBeCloseTo(10, 10);
    });

    test('a table that cannot make the book gives no plan', () => {
        expect(plan(0.5, [drop('provoke')])).toBeNull();
        expect(plan(0, elusiveness)).toBeNull();
    });

    test('a source that returns itself at least once per attempt has no plan', () => {
        expect(plan(1, [drop('elusiveness', 1, 1, 1), drop('frenzy', 0.1)])).toBeNull();
    });

    test('counts above 1 use their mean', () => {
        const table = [drop('frenzy', 0.2, 1, 3), drop('elusiveness', 0.2)];
        // a = 0.5 * 0.2 * 2 = 0.2, b = 0.1
        expect(plan(0.5, table).sourceItemsPerBook).toBeCloseTo(0.9 / 0.2, 10);
    });
});

describe('sourceItemRange', () => {
    const range = (books, extra = {}) =>
        sourceItemRange({
            successRate: 0.5,
            table: elusiveness,
            sourceHrid: '/items/elusiveness',
            targetHrid: '/items/frenzy',
            books,
            // Seeded results stay equal on a busy machine: no wall-time cut
            timeLimitMs: Infinity,
            ...extra,
        });

    test('the same seed gives the same range', () => {
        expect(range(20)).toEqual(range(20));
    });

    test('brackets the expectation and is ordered', () => {
        const result = range(20);
        expect(result.low).toBeLessThanOrEqual(result.median);
        expect(result.median).toBeLessThanOrEqual(result.high);
        expect(result.low).toBeLessThan(180);
        expect(result.high).toBeGreaterThan(180);
        // The median of a right-skewed count sits near, not far from, 20 * 9
        expect(Math.abs(result.median - 180)).toBeLessThan(25);
    });

    test('more books than the simulated cap use the normal sum and still bracket N * E', () => {
        const result = range(1000);
        expect(result.low).toBeLessThan(9000);
        expect(result.high).toBeGreaterThan(9000);
        expect(result.high - result.low).toBeGreaterThan(0);
    });

    test('one book is at least one source item', () => {
        expect(range(1).low).toBeGreaterThanOrEqual(1);
    });

    test('no books or a table that cannot make the book has no range', () => {
        expect(range(0)).toBeNull();
        expect(range(5, { table: [drop('provoke')] })).toBeNull();
    });

    test('the generator is seeded', () => {
        const a = seededRandom(7);
        const b = seededRandom(7);
        expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    });
});

describe('transmuteVerdict', () => {
    const plan = transmutePlan({
        successRate: 0.5,
        table: elusiveness,
        sourceHrid: '/items/elusiveness',
        targetHrid: '/items/frenzy',
    });
    const sidePrices = { '/items/provoke': 100, '/items/spike_shell': 100, '/items/vampirism': 100 };

    test('transmuting is cheaper: 9 sources at 100, fees, resale of three other books', () => {
        // 9 * 100 + 10 * 5 - 3 * 100 = 650 per book against 1000
        const verdict = transmuteVerdict({
            plan,
            books: 4,
            sourcePrice: 100,
            targetPrice: 1000,
            sidePrices,
            perAttemptCost: 5,
        });
        expect(verdict.status).toBe('ok');
        expect(verdict.costPerBook).toBeCloseTo(650, 8);
        expect(verdict.savingPerBook).toBeCloseTo(350, 8);
        expect(verdict.savingTotal).toBeCloseTo(1400, 8);
        expect(verdict.transmuteBetter).toBe(true);
    });

    test('buying is cheaper', () => {
        const verdict = transmuteVerdict({ plan, books: 2, sourcePrice: 200, targetPrice: 1000, sidePrices });
        // 1800 - 300 = 1500 per book
        expect(verdict.costPerBook).toBeCloseTo(1500, 8);
        expect(verdict.transmuteBetter).toBe(false);
        expect(verdict.savingPerBook).toBeCloseTo(-500, 8);
    });

    test('break-even source price makes the two ways equal', () => {
        const input = { plan, books: 3, targetPrice: 1000, sidePrices, perAttemptCost: 5 };
        const { breakevenSourcePrice } = transmuteVerdict({ ...input, sourcePrice: 100 });
        expect(breakevenSourcePrice).toBeCloseTo((1000 + 300 - 50) / 9, 8);
        expect(transmuteVerdict({ ...input, sourcePrice: breakevenSourcePrice }).savingPerBook).toBeCloseTo(0, 8);
    });

    test('running costs above the book price never pay, at any source price', () => {
        const verdict = transmuteVerdict({
            plan,
            books: 1,
            sourcePrice: 1,
            targetPrice: 10,
            sidePrices: { '/items/provoke': 0, '/items/spike_shell': 0, '/items/vampirism': 0 },
            perAttemptCost: 50,
        });
        expect(verdict.neverWorthIt).toBe(true);
        expect(verdict.breakevenSourcePrice).toBe(0);
    });

    test('an unpriced input gives no verdict and names what is missing, never 0', () => {
        const base = { plan, books: 1, sourcePrice: 100, targetPrice: 1000, sidePrices };
        expect(transmuteVerdict({ ...base, sourcePrice: null })).toEqual({ status: 'missing', missing: ['source'] });
        expect(transmuteVerdict({ ...base, targetPrice: undefined }).missing).toEqual(['target']);
        expect(transmuteVerdict({ ...base, sidePrices: { ...sidePrices, '/items/provoke': null } }).missing).toEqual([
            '/items/provoke',
        ]);
        expect(transmuteVerdict({ ...base, sidePrices: {} }).missing).toHaveLength(3);
    });

    test('a typed zero is a price', () => {
        expect(transmuteVerdict({ plan, books: 1, sourcePrice: 0, targetPrice: 500, sidePrices }).status).toBe('ok');
    });
});

describe('chainPlan: other drops transmuted again', () => {
    const member = (successRate = 0.5, perAttemptCost = 0) => ({ successRate, table: elusiveness, perAttemptCost });
    const members = new Map(
        ['elusiveness', 'provoke', 'spike_shell', 'vampirism'].map((n) => [`/items/${n}`, member()])
    );
    const plan = (retransmute) =>
        chainPlan({ sourceHrid: '/items/elusiveness', targetHrid: '/items/frenzy', members, retransmute });

    test('nothing retransmuted but the source itself: 9 inputs per book, the same as transmutePlan', () => {
        const result = plan([]);
        expect(result.sourceItemsPerBook).toBeCloseTo(9, 10);
        expect(result.attemptsPerBook).toBeCloseTo(10, 10);
        expect(result.sides).toHaveLength(3);
    });

    test('every other book retransmuted at p = 0.5: f = 0.1 / (1 - 0.4), 6 inputs per book', () => {
        const result = plan(members.keys());
        expect(result.sourceItemsPerBook).toBeCloseTo(6, 10);
        // the closed form p * r / (1 - p * (1 - r))
        expect(1 / result.sourceItemsPerBook).toBeCloseTo(0.1 / (1 - 0.5 * 0.8), 10);
        expect(result.sides).toEqual([]);
        // 1 / 0.6 attempts per copy, 6 copies per book
        expect(result.attemptsPerBook).toBeCloseTo(10, 10);
    });

    test('one drop retransmuted: 8 inputs, and the drops of the retransmuted book are carried on', () => {
        const result = plan(['/items/provoke']);
        expect(result.sourceItemsPerBook).toBeCloseTo(8, 10);
        expect(result.sides.map((s) => s.itemHrid).sort()).toEqual(['/items/spike_shell', '/items/vampirism']);
        // 10 attempts per book, 0.1 of each other book per attempt
        for (const side of result.sides) expect(side.perBook).toBeCloseTo(1, 8);
    });

    test('the attempts split by member: on the source alone, and on each book transmuted again', () => {
        const only = plan([]);
        expect(only.attemptsByMember).toHaveLength(1);
        expect(only.attemptsByMember[0]).toBeCloseTo(only.attemptsPerBook, 10);
        const result = plan(['/items/provoke']);
        expect(result.transmuted).toEqual(['/items/elusiveness', '/items/provoke']);
        // 8 inputs per book plus their returned copies are attempts on Elusiveness; the Provoke drops are the rest
        const [onSource, onProvoke] = result.attemptsByMember;
        expect(onSource + onProvoke).toBeCloseTo(result.attemptsPerBook, 10);
        expect(onProvoke).toBeGreaterThan(0);
        expect(onSource).toBeLessThan(result.attemptsPerBook);
    });

    test('fees accumulate over every attempt of the chain', () => {
        const paid = new Map([...members].map(([hrid]) => [hrid, member(0.5, 50)]));
        const result = chainPlan({
            sourceHrid: '/items/elusiveness',
            targetHrid: '/items/frenzy',
            members: paid,
            retransmute: [],
        });
        expect(result.runningCostPerBook).toBeCloseTo(500, 8);
    });

    test('the simulated range follows the retransmute choices: fewer inputs when others are fed back', () => {
        const input = { members, sourceHrid: '/items/elusiveness', targetHrid: '/items/frenzy', books: 60 };
        const sold = sourceItemRange({ ...input, timeLimitMs: 1e9, retransmute: [] });
        const again = sourceItemRange({ ...input, timeLimitMs: 1e9, retransmute: members.keys() });
        expect(again.median).toBeLessThan(sold.median);
        expect(Math.abs(again.median - 360)).toBeLessThan(40);
        expect(Math.abs(sold.median - 540)).toBeLessThan(50);
    });

    test('a kept drop is counted and credited nothing, and needs no price', () => {
        const result = plan([]);
        const verdict = transmuteVerdict({
            plan: result,
            books: 1,
            sourcePrice: 100,
            targetPrice: 1000,
            sidePrices: {},
            sideModes: Object.fromEntries(result.sides.map((s) => [s.itemHrid, 'keep'])),
        });
        expect(verdict.status).toBe('ok');
        expect(verdict.sideValuePerBook).toBe(0);
        expect(verdict.costPerBook).toBeCloseTo(900, 8);
    });
});

/**
 * The game's real essence tables (dist/live-icd.json, 2026-12-15): Abyssal Essence transmutes at 0.7 success, ten
 * items an action, into Golem, Twilight and itself at 0.333333 each. dropRate and transmuteSuccessRate are fractions,
 * bulkMultiplier is items per action.
 */
const essence = (name, others) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: [...others, name.toLowerCase().replace(' ', '_')].map((n) => drop(n, 0.333333)),
    },
});
const essenceMap = () => ({
    '/items/abyssal_essence': essence('Abyssal Essence', ['golem_essence', 'twilight_essence']),
    '/items/golem_essence': essence('Golem Essence', ['abyssal_essence', 'twilight_essence']),
    '/items/twilight_essence': essence('Twilight Essence', ['abyssal_essence', 'golem_essence']),
    // An item nothing transmutes into
    '/items/rock': { name: 'Rock' },
    // An item whose table has the target only at a zero rate is no source of it
    '/items/dud': {
        name: 'Dud',
        alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [drop('golem_essence', 0)] },
    },
});

describe('any item another item transmutes into', () => {
    test('a non-book item with two possible inputs is covered, with both inputs and never itself', () => {
        const map = essenceMap();
        expect(coveredByTransmuteCalculator('/items/golem_essence', map)).toBe(true);
        expect(transmuteSourcesOf('/items/golem_essence', map).map((s) => s.hrid)).toEqual([
            '/items/abyssal_essence',
            '/items/twilight_essence',
        ]);
        expect(transmuteSourcesOf('/items/golem_essence', map)[0].bulkMultiplier).toBe(10);
        // Nothing makes a rock; an unknown hrid is not covered either
        expect(coveredByTransmuteCalculator('/items/rock', map)).toBe(false);
        expect(coveredByTransmuteCalculator('/items/nothing', map)).toBe(false);
        expect(coveredByTransmuteCalculator('/items/dud', map)).toBe(false);
    });

    test('books are still covered, and an item made by nothing is not', () => {
        expect(coveredByTransmuteCalculator('/items/frenzy', itemDetailMap)).toBe(true);
        expect(coveredByTransmuteCalculator('/items/cheese', itemDetailMap)).toBe(false);
        expect(coveredByTransmuteCalculator('/items/milk', itemDetailMap)).toBe(false);
    });

    test('the covered list is sorted by name, once per item, and skips an hrid with no details', () => {
        const map = essenceMap();
        expect(coveredTransmuteTargets(map).map((t) => t.name)).toEqual([
            'Abyssal Essence',
            'Golem Essence',
            'Twilight Essence',
        ]);
        // cheese has no item details here
        expect(coveredTransmuteTargets(itemDetailMap).map((t) => t.hrid)).not.toContain('/items/cheese');
    });

    test('the index is built once per map object and again for a replaced map', () => {
        const map = essenceMap();
        const first = transmuteTargetIndex(map);
        expect(transmuteTargetIndex(map)).toBe(first);
        const replaced = { ...map, '/items/golem_essence': { name: 'Golem Essence' } };
        delete replaced['/items/abyssal_essence'];
        expect(transmuteTargetIndex(replaced)).not.toBe(first);
        expect(transmuteTargetIndex(replaced).get('/items/golem_essence')).toEqual(['/items/twilight_essence']);
    });

    test('a retransmuted member the source never drops changes nothing', () => {
        const member = (table) => ({ successRate: 0.5, table, perAttemptCost: 10, hoursPerAttempt: 0.001 });
        const members = new Map([
            ['/items/elusiveness', member(elusiveness)],
            ['/items/provoke', member(elusiveness)],
            ['/items/stranger', member([drop('frenzy', 0.9)])],
        ]);
        const input = { sourceHrid: '/items/elusiveness', targetHrid: '/items/frenzy', members };
        const without = chainPlan({ ...input, retransmute: ['/items/provoke'] });
        const withStranger = chainPlan({ ...input, retransmute: ['/items/stranger', '/items/provoke'] });
        expect(withStranger.transmuted).toEqual(['/items/elusiveness', '/items/provoke']);
        expect(withStranger.sourceItemsPerBook).toBeCloseTo(without.sourceItemsPerBook, 12);
        expect(withStranger.runningCostPerBook).toBeCloseTo(without.runningCostPerBook, 12);
    });

    test('a very rare route (14,000 attempts an item) gets no range; a 1-in-1,000 route still gets one', () => {
        const rare = [drop('guzzling_energy', 0.00007), drop('coffee', 0.99993)];
        const input = { successRate: 1, sourceHrid: '/items/tea', targetHrid: '/items/guzzling_energy', books: 50 };
        expect(sourceItemRange({ ...input, table: rare })).toBeNull();
        expect(tooRareForRange(1 / 0.00007)).toBe(true);
        expect(tooRareForRange(10)).toBe(false);

        // 1,000 attempts an item: the trials are cut to the budget
        const uncommon = [drop('guzzling_energy', 0.001), drop('coffee', 0.999)];
        const range = sourceItemRange({ ...input, table: uncommon, timeLimitMs: 1e9 });
        // A slow machine: the clock runs out after a few trials, and too few trials give no range rather than a
        // narrow one; the clock is read every few trials, not per attempt
        let reads = 0;
        let clock = 0;
        const slow = () => {
            reads++;
            clock += 10;
            return clock;
        };
        expect(sourceItemRange({ ...input, table: uncommon, now: slow, timeLimitMs: 60 })).toBeNull();
        expect(reads).toBeLessThan(10);
        // About 15M simulated attempts a second: the budget keeps one call near 35 ms
        expect(RANGE_ATTEMPT_BUDGET).toBeLessThanOrEqual(500_000);
        expect(range.median / 50).toBeGreaterThan(850);
        expect(range.median / 50).toBeLessThan(1150);
        expect(range.low).toBeLessThan(range.high);
    });
});

describe('transmuteOrderVerdict: an amount costs the whole inputs it takes, less the spares', () => {
    // One stone makes 1,000 targets and 10 of another drop (sold for 100 after tax), with 5,000 coins of fees
    const plan = {
        sourceItemsPerBook: 0.001,
        attemptsPerBook: 0.001,
        runningCostPerBook: 5,
        sides: [{ itemHrid: '/items/side', perBook: 0.01 }],
    };
    const order = (extra) =>
        transmuteOrderVerdict({
            plan,
            books: 50,
            count: 1,
            sourcePrice: 10_000,
            targetPrice: 200,
            sidePrices: { '/items/side': 100 },
            ...extra,
        });

    test('50 from one whole stone: the stone, its fees and its drops, less 950 spare targets by their choice', () => {
        // Kept spares count nothing: 10,000 + 5,000 fees - 1,000 for the other drop = 14,000 against 10,000 to buy
        const kept = order({ spareTargetValue: 0 });
        expect(kept.costTotal).toBeCloseTo(14_000, 6);
        expect(kept.savingTotal).toBeCloseTo(-4_000, 6);
        expect(kept.transmuteBetter).toBe(false);
        expect(kept.spareTargets).toBeCloseTo(950, 6);
        // Worth transmuting while one stone costs under 10,000 - 4,000
        expect(kept.breakevenSourcePrice).toBeCloseTo(6_000, 6);
        // Sold once at 96 after tax: 14,000 - 950 x 96
        const sold = order({ spareTargetValue: 96 });
        expect(sold.costTotal).toBeCloseTo(14_000 - 91_200, 6);
        expect(sold.savingTotal).toBeCloseTo(10_000 - (14_000 - 91_200), 6);
        expect(sold.savingPerBook).toBeCloseTo(sold.savingTotal / 50, 9);
        expect(sold.partial).toBe(false);
    });

    test('an unpriced spare credits nothing and marks the result partial', () => {
        const unpriced = order({ spareTargetValue: null });
        expect(unpriced.partial).toBe(true);
        expect(unpriced.costTotal).toBeCloseTo(14_000, 6);
    });

    test('an amount the whole inputs make exactly is the per-book figure times the amount', () => {
        const exact = order({ books: 1_000, count: 1, spareTargetValue: 96 });
        const unit = transmuteVerdict({
            plan,
            books: 1_000,
            sourcePrice: 10_000,
            targetPrice: 200,
            sidePrices: { '/items/side': 100 },
        });
        expect(exact.spareTargets).toBeCloseTo(0, 9);
        expect(exact.savingTotal).toBeCloseTo(unit.savingTotal, 6);
        expect(exact.breakevenSourcePrice).toBeCloseTo(unit.breakevenSourcePrice, 6);
    });
});

describe('sourceItemRange: a drop worth many targets keeps its surplus on a large order (Codex review)', () => {
    // Mirror of Protection as the game has it: 50% success, a quarter of successes give 800 Star Fragments
    const table = [
        { itemHrid: '/items/mirror_of_protection', dropRate: 0.49, minCount: 1, maxCount: 1 },
        { itemHrid: '/items/star_fragment', dropRate: 0.25, minCount: 800, maxCount: 800 },
        { itemHrid: '/items/sunstone', dropRate: 0.25, minCount: 1, maxCount: 1 },
        { itemHrid: '/items/philosophers_stone', dropRate: 0.01, minCount: 1, maxCount: 1 },
    ];
    const range = (books) =>
        sourceItemRange({
            successRate: 0.5,
            table,
            sourceHrid: '/items/mirror_of_protection',
            targetHrid: '/items/star_fragment',
            books,
            timeLimitMs: Infinity,
        });

    test('300 (simulated whole) and 301 (the large-order path) give the same range', () => {
        const at300 = range(300);
        const at301 = range(301);
        expect(at300.high).toBeLessThan(40);
        for (const key of ['low', 'median', 'high']) {
            expect(Math.abs(at301[key] - at300[key])).toBeLessThanOrEqual(Math.max(2, at300[key] * 0.25));
        }
    });

    test('a large order of many inputs still reads about N over the targets one input makes', () => {
        const result = range(80_000);
        // Each attempt makes 0.5 x 0.25 x 800 = 100 fragments, and returns its mirror 0.5 x 0.49 of the time, so an
        // input is 1 / (1 - 0.245) attempts: about 132 fragments, 604 inputs for 80,000
        const expected = 80_000 / (100 / (1 - 0.245));
        expect(result.median).toBeGreaterThan(expected * 0.9);
        expect(result.median).toBeLessThan(expected * 1.1);
        expect(result.low).toBeLessThan(result.median);
        expect(result.high).toBeGreaterThan(result.median);
    });
});

describe('sourceItemRange: an order of a few hundred inputs of an 800-at-a-time drop', () => {
    test('its median sits on the expected count, whichever yields were sampled', () => {
        const table = [
            { itemHrid: '/items/target', dropRate: 0.05, minCount: 800, maxCount: 800 },
            { itemHrid: '/items/other', dropRate: 0.95, minCount: 1, maxCount: 1 },
        ];
        const members = new Map([['/items/source', { successRate: 0.5, table }]]);
        const input = { sourceHrid: '/items/source', targetHrid: '/items/target', members, books: 16_000 };
        // 20 drops at one chance in 40: 800 inputs expected
        const medians = [1, 2, 3, 4, 5, 6].map((seed) => sourceItemRange({ ...input, seed, timeLimitMs: 1e9 }).median);
        for (const median of medians) expect(Math.abs(median - 800)).toBeLessThan(45);
    });
});

describe('sourceItemRange: the range of a big order is centered on the expected count', () => {
    // One charm into another at 5% (advanced charms), and Star Fragments' 800 at a time
    const single = [{ itemHrid: '/items/target', dropRate: 0.05, minCount: 1, maxCount: 1 }];
    const many = [
        { itemHrid: '/items/target', dropRate: 0.05, minCount: 800, maxCount: 800 },
        { itemHrid: '/items/other', dropRate: 0.95, minCount: 1, maxCount: 1 },
    ];

    test.each([
        ['one at a time', single, 20_000],
        ['one at a time, a huge order', single, 1_000_000],
        ['800 at a time', many, 20_000_000],
    ])('%s', (_name, table, books) => {
        const members = new Map([['/items/source', { successRate: 0.5, table }]]);
        const input = { sourceHrid: '/items/source', targetHrid: '/items/target', members };
        const expected = chainPlan(input).sourceItemsPerBook * books;

        for (const seed of [1, 2, 3, 4, 5]) {
            const range = sourceItemRange({ ...input, books, seed, timeLimitMs: 1e9 });
            expect(range.median).toBe(Math.round(expected));
            expect(range.low).toBeLessThan(expected);
            expect(range.high).toBeGreaterThan(expected);
            // The spread itself is unchanged: 1.28 standard deviations of the count each way
            expect(range.high - range.low).toBeLessThan(expected * 0.05);
        }
    });
});
