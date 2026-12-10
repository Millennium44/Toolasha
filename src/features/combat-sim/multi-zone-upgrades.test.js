import { describe, expect, it } from 'vitest';

import { combineZoneUpgrades, normalizeZoneWeights, weightPercents, zoneGain } from './multi-zone-upgrades.js';

const baseline = (profitPerHour, xpPerHour = 1000) => ({
    profitPerHour,
    revenuePerHour: Math.max(profitPerHour, 0) + 10_000,
    costPerHour: 10_000,
    xpPerHour,
});

/** A measured row: absolute profit gain, its paired noise in percent of profitScale, significance as the advisor */
function row(
    description,
    { gain = 0, cost = 1_000_000, noise = 0.1, significant = true, xpGain = 0, extra = {} } = {}
) {
    return {
        candidate: {
            type: 'enhancement',
            slot: '/equipment_types/main_hand',
            upgradeHrid: '/items/sword',
            upgradeLevel: 12,
            description,
        },
        cost,
        metrics: { profitPerHour: 0, xpPerHour: 1000 + xpGain },
        economics: { profitGainPerHour: gain },
        noise: { profit: noise, xp: noise },
        significantBy: { profit: significant, xp: significant },
        ...extra,
    };
}

const zone = (label, weight, rows, base = baseline(50_000), state = 'done') => ({
    key: label,
    label,
    weight,
    state,
    results: { baseline: base, results: rows },
});

describe('normalizeZoneWeights', () => {
    it('normalizes positive weights and refuses an all-zero allocation', () => {
        expect(normalizeZoneWeights([75, 25])).toEqual([0.75, 0.25]);
        expect(normalizeZoneWeights([0, 0])).toBeNull();
        expect(normalizeZoneWeights([-5, 'x', 0])).toBeNull();
        expect(normalizeZoneWeights([2, -1, 2])).toEqual([0.5, 0, 0.5]);
    });

    it('shows whole percentages that sum to 100, a zero weight staying 0', () => {
        expect(weightPercents(normalizeZoneWeights([1, 1, 1]))).toEqual([34, 33, 33]);
        expect(weightPercents(normalizeZoneWeights([1, 0, 1]))).toEqual([50, 0, 50]);
    });
});

describe('combineZoneUpgrades', () => {
    it('carries a partial or guessed price from any zone, a floor over a guess (#1299 review)', () => {
        const guessed = { partialCost: 'guild tokens valued at an assumed exchange rate', partialCostKind: 'assumed' };
        const floor = { partialCost: 'guild tokens not priced', partialCostKind: 'floor' };
        const out = combineZoneUpgrades(
            [
                zone('Swamp', 50, [row('Shrine', { gain: 100, noise: 0, extra: { costDetail: guessed } })]),
                zone('Cave', 50, [row('Shrine', { gain: 100, noise: 0, extra: floor })]),
            ],
            'profit'
        );
        expect(out.rows[0]).toMatchObject({ partialCost: 'guild tokens not priced', partialCostKind: 'floor' });
        const whole = combineZoneUpgrades(
            [zone('Swamp', 50, [row('Sword', { gain: 100, noise: 0 })]), zone('Cave', 50, [row('Sword', { gain: 1 })])],
            'profit'
        );
        expect(whole.rows[0].partialCost).toBeUndefined();
    });

    it('75/25 with +100 and -200 per hour is +25 per hour, and the -200 stays visible', () => {
        const out = combineZoneUpgrades(
            [
                zone('Swamp', 75, [row('Sword +12', { gain: 100, noise: 0 })]),
                zone('Gobo', 25, [row('Sword +12', { gain: -200, noise: 0 })]),
            ],
            'profit'
        );
        expect(out.complete).toBe(true);
        expect(out.percents).toEqual([75, 25]);
        const [r] = out.rows;
        expect(r.weighted.gain).toBeCloseTo(25);
        expect(r.regressions).toEqual(['Gobo']);
        expect(r.zones.map((z) => z.gain)).toEqual([100, -200]);
    });

    it('changing weights recomputes from the same analyses', () => {
        const scenarios = [
            zone('A', 75, [row('X', { gain: 100, noise: 0 })]),
            zone('B', 25, [row('X', { gain: -200, noise: 0 })]),
        ];
        const first = combineZoneUpgrades(scenarios);
        scenarios[0].weight = 50;
        scenarios[1].weight = 50;
        const second = combineZoneUpgrades(scenarios);
        expect(first.rows[0].weighted.gain).toBeCloseTo(25);
        expect(second.rows[0].weighted.gain).toBeCloseTo(-50);
        expect(second.rows[0].status).toBe('worse');
    });

    it('counts one purchase once across three zones', () => {
        const rows = () => [row('Sword +12', { gain: 1000, cost: 10_000_000, noise: 0 })];
        const out = combineZoneUpgrades([zone('A', 1, rows()), zone('B', 1, rows()), zone('C', 1, rows())]);
        expect(out.rows[0].cost).toBe(10_000_000);
        expect(out.rows[0].costDiffers).toBe(false);
        expect(out.rows[0].weighted.repayHours).toBeCloseTo(10_000);
    });

    it('flags costs read at different prices and counts the highest; an unknown cost in any zone is unknown', () => {
        const out = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 1000, cost: 10_000_000, noise: 0 })]),
            zone('B', 1, [row('X', { gain: 1000, cost: 11_000_000, noise: 0 })]),
        ]);
        expect(out.rows[0].cost).toBe(11_000_000);
        expect(out.rows[0].costDiffers).toBe(true);
        const unknown = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 1000, cost: null, noise: 0 })]),
            zone('B', 1, [row('X', { gain: 1000, cost: 5, noise: 0 })]),
        ]);
        expect(unknown.rows[0].cost).toBeNull();
        expect(unknown.rows[0].status).toBe('unknown-cost');
        expect(unknown.rows[0].weighted.repayHours).toBeNull();
    });

    it('gives no weighted figure while a weighted zone is unfinished, rather than counting it as zero', () => {
        const out = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 1000, noise: 0 })]),
            zone('B', 1, [row('X', { gain: 1000, noise: 0 })], baseline(50_000), 'stopped'),
        ]);
        expect(out.complete).toBe(false);
        expect(out.unfinished).toEqual(['B']);
        expect(out.rows[0].weighted).toBeNull();
        expect(out.rows[0].status).toBe('incomplete');
    });

    it('a zero-weight zone that did not finish does not block the comparison', () => {
        const out = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 1000, noise: 0 })]),
            zone('B', 0, [], null, 'failed'),
        ]);
        expect(out.complete).toBe(true);
        expect(out.rows[0].weighted.gain).toBeCloseTo(1000);
        expect(out.rows[0].status).toBe('ranked');
    });

    it('a candidate missing from a finished weighted zone is incomplete, not zero gain', () => {
        const out = combineZoneUpgrades([zone('A', 1, [row('X', { gain: 1000, noise: 0 })]), zone('B', 1, [])]);
        expect(out.rows[0].missing).toEqual(['B']);
        expect(out.rows[0].weighted).toBeNull();
        expect(out.rows[0].status).toBe('incomplete');
    });

    it('refuses an all-zero allocation', () => {
        const out = combineZoneUpgrades([zone('A', 0, [row('X')]), zone('B', 0, [row('X')])]);
        expect(out.weights).toBeNull();
        expect(out.complete).toBe(false);
        expect(out.rows[0].weighted).toBeNull();
    });

    it('an unpriced running cost in any weighted zone keeps the profit gain unranked, with no repay time', () => {
        const out = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 5000, noise: 0 })]),
            zone('B', 1, [row('X', { gain: 5000, noise: 0, extra: { costUnpriced: ['/items/coffee'] } })]),
        ]);
        expect(out.rows[0].status).toBe('unpriced');
        expect(out.rows[0].weighted.significant).toBe(false);
        expect(out.rows[0].weighted.repayHours).toBeNull();
        expect(out.rows[0].weighted.goldPer).toBe(Infinity);
    });

    it('adds the zones’ errors linearly, so correlated zones are not made artificially precise', () => {
        // profitScale here is max(50k, 60k revenue, 10k cost, floor) = 60k; 1% noise is 600/hr per zone
        const scenarios = [
            zone('A', 1, [row('X', { gain: 1000, noise: 1 })]),
            zone('B', 1, [row('X', { gain: 1000, noise: 1 })]),
        ];
        const out = combineZoneUpgrades(scenarios);
        expect(out.rows[0].weighted.sigma).toBeCloseTo(600);
        // 1000 < 1.96 × 600: inside the noise. In quadrature (424) it would have cleared
        expect(out.rows[0].weighted.significant).toBe(false);
        expect(out.rows[0].status).toBe('noise');
    });

    it('ranks by gold per 0.01% of the weighted percent, cheaper first, and numbers the ranked rows', () => {
        const scenarios = [
            zone('A', 1, [
                row('Cheap', { gain: 1000, cost: 1_000_000, noise: 0 }),
                row('Dear', { gain: 1000, cost: 9_000_000, noise: 0 }),
            ]),
            zone('B', 1, [
                row('Cheap', { gain: 1000, cost: 1_000_000, noise: 0 }),
                row('Dear', { gain: 1000, cost: 9_000_000, noise: 0 }),
            ]),
        ];
        const out = combineZoneUpgrades(scenarios);
        expect(out.rows.map((r) => [r.description, r.rank])).toEqual([
            ['Cheap', 1],
            ['Dear', 2],
        ]);
        // 1000 on a 50k weighted baseline is +2%
        expect(out.rows[0].weighted.pct).toBeCloseTo(2);
        expect(out.rows[0].weighted.goldPer).toBeCloseTo(1_000_000 / 200);
    });

    it('reads a zero or negative weighted baseline on computeDeltas’ scale', () => {
        const zero = combineZoneUpgrades([zone('A', 1, [row('X', { gain: 500, noise: 0 })], baseline(0))]);
        expect(zero.rows[0].weighted.pct).toBe(100);
        const negative = combineZoneUpgrades([zone('A', 1, [row('X', { gain: 500, noise: 0 })], baseline(-1000))]);
        expect(negative.rows[0].weighted.pct).toBeCloseTo(50);
        expect(negative.rows[0].status).toBe('ranked');
    });

    it('keeps same-named candidates on different slots apart, and leaves out combat levels and ability orders', () => {
        const ring = row('Ring +5');
        const other = row('Ring +5', { extra: {} });
        other.candidate = { ...other.candidate, slot: '/equipment_types/ring_2' };
        const level = row('Stamina 90');
        level.candidate = { type: 'combat_level', description: 'Stamina 90' };
        const order = row('Order');
        order.candidate = { type: 'ability_order', description: 'Order' };
        const out = combineZoneUpgrades([zone('A', 1, [ring, other, level, order])]);
        expect(out.rows).toHaveLength(2);
    });

    it('a verify that refuted the objective in a weighted zone takes the row out of the ranking', () => {
        const out = combineZoneUpgrades([
            zone('A', 1, [row('X', { gain: 1000, noise: 0, extra: { verifyRefuted: ['profit', 'repay'] } })]),
            zone('B', 1, [row('X', { gain: 1000, noise: 0 })]),
        ]);
        expect(out.rows[0].status).toBe('refuted');
        expect(out.rows[0].rank).toBeUndefined();
    });

    it('ranks on EXP from the xp/hr difference, not the profit gain', () => {
        const out = combineZoneUpgrades(
            [
                zone('A', 3, [row('X', { gain: -9999, xpGain: 40, noise: 0 })]),
                zone('B', 1, [row('X', { gain: -9999, xpGain: 0, noise: 0 })]),
            ],
            'xp'
        );
        expect(out.rows[0].weighted.gain).toBeCloseTo(30);
        expect(out.rows[0].weighted.pct).toBeCloseTo(3);
        expect(out.rows[0].weighted.repayHours).toBeNull();
    });
});

describe('zoneGain', () => {
    it('judges profit noise on profitScale, as one zone does', () => {
        const measured = zoneGain(row('X', { gain: 100, noise: 2 }), baseline(50_000), 'profit');
        expect(measured.sigma).toBeCloseTo(1200);
        expect(measured.gain).toBe(100);
    });
});
