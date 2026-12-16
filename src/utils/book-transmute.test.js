import { describe, test, expect } from 'vitest';
import {
    transmuteSourcesOf,
    transmutePlan,
    chainPlan,
    sourceItemRange,
    transmuteVerdict,
    seededRandom,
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
        const sold = sourceItemRange({ ...input, retransmute: [] });
        const again = sourceItemRange({ ...input, retransmute: members.keys() });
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
