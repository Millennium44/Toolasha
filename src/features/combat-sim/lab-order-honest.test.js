/**
 * "Best of many" marks in the Lab: when every ability order (or every way to fit a checked ability) is worth the
 * same, the table must not name a winner more than about one time in twenty. Fights are drawn as win/lose trials and
 * go through the real table builders.
 */
import { describe, expect, test, vi } from 'vitest';

vi.mock('./combat-sim-worker-entry.js?worker', () => ({ default: '' }));

import {
    abilityOrderBar,
    extractAbilityOrderSection,
    judgeAbilityOrders,
    mergeCheckedAbilityRows,
} from './lab-swap-check.js';
import { bestOfManyZ } from './trigger-tuning.js';
import { SIGNIFICANCE_Z } from './upgrade-advisor.js';

/** Seeded uniform draws, so the measured rates are the same on every run */
function makeRandom(seed) {
    let s = seed;
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const TRIALS = 200;
const FIGHTS = 2;

/** Win rate measured over TRIALS fights that each win with chance `p` */
function measure(random, p) {
    let wins = 0;
    for (let i = 0; i < TRIALS; i++) if (random() < p) wins++;
    return wins / TRIALS;
}

/**
 * An analysis over `loadouts` loadouts of two fights each, with `rows` options each worth `0.6 + gain(index)`
 * @returns {Object} The shape `runLabyrinthAllFightsAnalysis` returns
 */
function analysisOf(random, { loadouts, rows, candidate, gain = () => 0, perLoadout }) {
    const fights = [];
    const contextFights = [];
    for (let l = 0; l < loadouts; l++) {
        for (let f = 0; f < FIGHTS; f++) {
            fights.push({
                monsterHrid: `/monsters/m${l}_${f}`,
                roomLevel: 100,
                loadoutName: `L${l}`,
                winRate: measure(random, 0.6),
                trials: TRIALS,
            });
            const abilities = [null, ...['a', 'b', 'c', 'd'].map((id) => ({ hrid: `/abilities/${id}${l}`, level: 1 }))];
            contextFights.push({ loadoutId: l + 1, dto: { abilities } });
        }
    }
    const results = [];
    for (let l = 0; l < (perLoadout ? loadouts : 1); l++) {
        for (let i = 0; i < rows; i++) {
            results.push({
                candidate: candidate(l, i),
                cost: 1e6,
                fights: fights.map((fight, at) => {
                    if (perLoadout && Math.floor(at / FIGHTS) !== l) return { ...fight, applied: false };
                    const winRate = measure(random, 0.6 + gain(i));
                    return { ...fight, winRate, winRateDelta: winRate - fight.winRate, applied: true };
                }),
            });
        }
    }
    const expectedAttempts = fights.reduce((sum, fight) => sum + 1 / fight.winRate, 0);
    return { baseline: { fights, runClearChance: 0.1, expectedAttempts }, results, context: { fights: contextFights } };
}

const isGain = (row) => row.significant && row.attemptsDelta < 0;

describe('bestOfManyZ', () => {
    test('one or two changes keep the usual bar; more raise it to the normal quantile of 5% shared out', () => {
        for (const tried of [0, 1, 2, NaN, undefined]) expect(bestOfManyZ(tried)).toBe(SIGNIFICANCE_Z);
        // Tabulated one-sided normal quantiles of 0.05/n
        expect(bestOfManyZ(5)).toBeCloseTo(2.3263, 2);
        expect(bestOfManyZ(50)).toBeCloseTo(3.0902, 2);
        expect(bestOfManyZ(500)).toBeCloseTo(3.719, 2);
    });
});

describe('the Ability order section', () => {
    const orders = (random, options) =>
        extractAbilityOrderSection(
            analysisOf(random, {
                rows: 23,
                perLoadout: true,
                candidate: (l, i) => ({ checkedAbilityKey: 'ability_order', order: [`/abilities/${l}_${i}`] }),
                ...options,
            }),
            {}
        ).section;
    const share = (tables, options, hit) => {
        const random = makeRandom(20261224);
        let hits = 0;
        for (let t = 0; t < tables; t++) if (hit(orders(random, options))) hits++;
        return hits / tables;
    };

    test.each([1, 3])(
        '23 equal orders in each of %i loadouts: a false winner in no more than 6 tables of 100',
        (loadouts) => {
            const named = share(300, { loadouts }, (section) => section.groups.some((g) => g.orders.some(isGain)));
            expect(named).toBeLessThanOrEqual(0.06);
        }
    );

    test('a real gain is still marked', () => {
        const found = share(100, { loadouts: 1, gain: (i) => (i === 7 ? 0.2 : 0) }, (section) =>
            isGain(section.groups[0].orders.find((o) => o.order[0] === '/abilities/0_7'))
        );
        expect(found).toBeGreaterThan(0.95);
    });

    test('a section an older build saved is judged by the same bar, and one with no orders is left as it is', () => {
        const orderAt = (attemptsDelta) => ({ order: [], attemptsDelta, attemptsDeltaNoise: 1, significant: true });
        const saved = { groups: [{ orders: [orderAt(-2.5), orderAt(-4), ...Array(21).fill(orderAt(0.1))] }] };
        expect(abilityOrderBar(saved)).toBeCloseTo(2.85, 2);
        expect(
            judgeAbilityOrders(saved)
                .groups[0].orders.map((o) => o.significant)
                .slice(0, 3)
        ).toEqual([false, true, false]);
        expect(saved.groups[0].orders[0].significant).toBe(true);
        expect(judgeAbilityOrders({ groups: [], noResult: true })).toEqual({ groups: [], noResult: true });
        expect(judgeAbilityOrders(undefined)).toBeNull();
    });
});

describe('a checked ability folded into its best way onto each bar', () => {
    const folded = (random, options) =>
        mergeCheckedAbilityRows(
            analysisOf(random, {
                candidate: (l, i) => ({
                    checkedAbility: true,
                    checkedAbilityKey: 'x@1',
                    upgradeHrid: '/abilities/x',
                    upgradeLevel: 1,
                    description: 'X',
                    slot: `ability_${i}`,
                    optionLabel: `way ${i}`,
                    isSelf: false,
                }),
                ...options,
            }),
            {}
        ).results[0];
    const share = (options) => {
        const random = makeRandom(1224);
        let hits = 0;
        for (let t = 0; t < 300; t++) if (isGain(folded(random, options))) hits++;
        return hits / 300;
    };

    test.each([
        [5, 1],
        [5, 3],
        [3, 6],
    ])('%i equal ways in %i loadouts: called a gain in no more than 6 checks of 100', (rows, loadouts) => {
        expect(share({ rows, loadouts })).toBeLessThanOrEqual(0.06);
    });

    test('a real gain is still marked, and the mark is the change against its own printed range', () => {
        expect(share({ rows: 5, loadouts: 3, gain: (i) => (i === 0 ? 0.2 : 0) })).toBeGreaterThan(0.95);
        const row = folded(makeRandom(3), { rows: 5, loadouts: 3 });
        expect(row.significant).toBe(Math.abs(row.attemptsDelta) > SIGNIFICANCE_Z * row.attemptsDeltaNoise);
    });

    test('one way onto the bar keeps its plain error', () => {
        const single = folded(makeRandom(4), { rows: 1, loadouts: 2 });
        const analysis = analysisOf(makeRandom(4), { rows: 1, loadouts: 2, candidate: () => ({}) });
        const variance = analysis.results[0].fights.reduce((sum, fight, i) => {
            const base = analysis.baseline.fights[i];
            const of = (p) => (p * (1 - p)) / TRIALS / p ** 4;
            return sum + of(fight.winRate) + of(base.winRate);
        }, 0);
        expect(single.attemptsDeltaNoise).toBeCloseTo(Math.sqrt(variance), 10);
    });
});
