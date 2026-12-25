/**
 * The average attempts of an enhancing run that also stops after a set number of attempts, checked against playing
 * the run out.
 */

import { describe, test, expect } from 'vitest';
import { BASE_SUCCESS_RATES, calculateEnhancement, expectedAttemptsWithin } from './enhancement-calculator.js';

const seeded = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Average attempts of `runs` runs played attempt by attempt */
function played(chain, most, runs) {
    const { startLevel = 0, targetLevel, protectFrom = 0, successMultiplier, blessedTea, blessedTeaBonus } = chain;
    const random = seeded(7);
    let attempts = 0;
    for (let run = 0; run < runs; run++) {
        let level = startLevel;
        for (let done = 0; done < most && level < targetLevel; done++) {
            attempts++;
            if (random() < Math.min(1, (BASE_SUCCESS_RATES[level] / 100) * successMultiplier)) {
                level += blessedTea && random() < blessedTeaBonus * (chain.guzzlingBonus ?? 1) ? 2 : 1;
            } else level = protectFrom > 0 && level >= protectFrom ? level - 1 : 0;
        }
    }
    return attempts / runs;
}

const plain = { targetLevel: 2, successMultiplier: 1 };

describe('expectedAttemptsWithin', () => {
    test('a short run worked out by hand', () => {
        // +0 to +2 at 50% and 45%: always two attempts, and a third unless both of them landed
        expect(expectedAttemptsWithin(plain, 0)).toBe(0);
        expect(expectedAttemptsWithin(plain, 1)).toBe(1);
        expect(expectedAttemptsWithin(plain, 2)).toBeCloseTo(2, 12);
        expect(expectedAttemptsWithin(plain, 3)).toBeCloseTo(3 - 0.5 * 0.45, 12);
    });

    test.each([
        ['no protection', { targetLevel: 5, successMultiplier: 1.1 }],
        ['protected', { targetLevel: 8, protectFrom: 5, startLevel: 3, successMultiplier: 1.2 }],
        [
            'Blessed Tea',
            { targetLevel: 6, successMultiplier: 1.3, blessedTea: true, blessedTeaBonus: 0.01, guzzlingBonus: 12 },
        ],
    ])('%s: matches runs played out', (_name, chain) => {
        for (const most of [7, 20, 61]) {
            const exact = expectedAttemptsWithin(chain, most);
            expect(Math.abs(exact / played(chain, most, 40000) - 1)).toBeLessThan(0.02);
        }
    });

    test('with room to spare it is the plain average, and no limit is left to that', () => {
        const params = { enhancingLevel: 50, itemLevel: 50, toolBonus: 0, targetLevel: 10, protectFrom: 5 };
        const { attempts, successMultiplier } = calculateEnhancement(params);
        const chain = { ...params, successMultiplier };
        expect(expectedAttemptsWithin(chain, 1e7) / attempts).toBeCloseTo(1, 6);
        expect(expectedAttemptsWithin(chain, Math.round(attempts)) / attempts).toBeLessThan(0.75);
        expect(expectedAttemptsWithin(chain, Infinity)).toBeNull();
    });
});
