import { describe, test, expect } from 'vitest';
import { alchemyReturns, planExtraRows, playRow } from './alchemy-requeue.js';

const rate = (returns, successRate = 0.5) => ({ successRate, bulk: 1, returns });
const gives = (hrid, perSuccess = 1) => ({ hrid, perSuccess });

describe('further alchemy rounds', () => {
    test.each([
        [
            'two books returning each other',
            { a: 40 },
            { a: rate([gives('b')]), b: rate([gives('a')]) },
            8,
            ['b 20', 'a 10', 'b 5'],
        ],
        ['a self-return alone is finished by its own row', { a: 40 }, { a: rate([gives('a')]) }, 8, []],
        ['a self-return lengthens the row', { a: 30 }, { a: rate([gives('a'), gives('b')]), b: rate([]) }, 8, ['b 30']],
        ['none returned', { a: 40 }, { a: rate([]), b: rate([]) }, 8, []],
        ['unknown rate', { a: 40 }, { a: rate([gives('b')]), b: null }, 8, []],
        [
            'more candidates than slots',
            { a: 40 },
            { a: rate([gives('b'), gives('c', 2)]), b: rate([]), c: rate([]) },
            1,
            ['c 40'],
        ],
    ])('%s', (_label, held, rates, slots, expected) => {
        const stock = new Map(Object.entries(held));
        playRow(stock, { input: 'a', rate: rates.a });
        const rows = planExtraRows({ stock, candidates: Object.keys(rates), rateOf: (hrid) => rates[hrid], slots });
        expect(rows.map((row) => `${row.hrid} ${Math.round(row.expected)}`)).toEqual(expected);
    });

    test('decompose returns its outputs for each success', () => {
        const details = { alchemyDetail: { decomposeItems: [{ itemHrid: 'b', count: 3 }] } };
        const stock = new Map([['a', 20]]);
        playRow(stock, { input: 'a', rate: rate(alchemyReturns('decompose', details, 2)) });
        // 20 attempts at bulk 1, half of them succeeding, 6 copies each
        expect(stock.get('b')).toBe(60);
    });
});
