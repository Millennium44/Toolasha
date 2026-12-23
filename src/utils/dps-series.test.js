/**
 * DPS over time from cumulative totals.
 */

import { describe, test, expect } from 'vitest';
import {
    newDpsSeries,
    noteTotals,
    seriesForNewRun,
    seriesView,
    BUCKET_MS,
    MAX_BUCKETS,
    RECENT_BUCKETS,
} from './dps-series.js';

const T0 = 1_000_000;
const at = (bucket) => T0 + bucket * BUCKET_MS;

describe('noteTotals', () => {
    test('the first reading is a baseline, not two seconds of everything done so far', () => {
        const series = newDpsSeries();
        noteTotals(series, at(0), [{ key: '0', name: 'Abe', damage: 50_000 }]);
        noteTotals(series, at(1), [{ key: '0', damage: 50_200 }]);
        expect(series.buckets[0].party).toBe(0);
        expect(series.buckets[1].damage['0']).toBe(200);
        expect(series.names['0']).toBe('Abe');
    });

    test('a series that began with the tracker counts from zero', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), [{ key: '0', damage: 300 }]);
        expect(series.buckets[0].party).toBe(300);
    });

    test('a late reading is spread across the buckets it covers', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), [{ key: '0', damage: 0 }]);
        noteTotals(series, at(30), [{ key: '0', damage: 3000 }]);
        for (let i = 1; i <= 30; i++) expect(series.buckets[i].party).toBeCloseTo(100, 9);
    });

    test('a player who appears later starts from zero, and a total that falls is a new baseline', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), [{ key: '0', damage: 100 }]);
        noteTotals(series, at(1), [
            { key: '0', damage: 50 },
            { key: '1', damage: 40 },
        ]);
        expect(series.buckets[1].damage['0']).toBeUndefined();
        expect(series.buckets[1].damage['1']).toBe(40);
        noteTotals(series, at(2), [{ key: '0', damage: 80 }]);
        expect(series.buckets[2].damage['0']).toBe(30);
    });

    test('a boss flag marks the buckets the reading covers', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), [], { boss: false });
        noteTotals(series, at(3), [], { boss: true });
        expect(series.buckets.map((bucket) => bucket.boss)).toEqual([false, true, true, true]);
    });

    test('the oldest buckets are dropped past the cap, keeping time aligned', () => {
        const series = newDpsSeries({ fromZero: true, maxBuckets: 10 });
        noteTotals(series, at(0), [{ key: '0', damage: 0 }]);
        noteTotals(series, at(14), [{ key: '0', damage: 1400 }]);
        expect(series.buckets).toHaveLength(10);
        expect(series.startAt).toBe(at(5));
        noteTotals(series, at(15), [{ key: '0', damage: 1500 }]);
        expect(series.buckets[10 - 1].party).toBe(100);
        expect(MAX_BUCKETS).toBeGreaterThan(1800);
    });
});

describe('a run the tracker began since the last reading', () => {
    const before = () => {
        const series = newDpsSeries();
        for (let i = 0; i <= 3; i++) noteTotals(series, at(i), [{ key: '0', damage: i * 100 }]);
        return series;
    };

    test('a first reading a minute into the run is spread over the minute', () => {
        const series = seriesForNewRun(before(), at(5));
        noteTotals(series, at(34) + 500, [{ key: '0', damage: 3000 }]);
        expect(series.startAt).toBe(at(5));
        expect(series.buckets.map((bucket) => bucket.party)).toEqual(Array(30).fill(100));
    });

    test('read promptly, it is one bucket as it always was', () => {
        const series = seriesForNewRun(before(), at(4) - 700);
        noteTotals(series, at(4), [{ key: '0', damage: 300 }]);
        expect(series.buckets.map((bucket) => bucket.party)).toEqual([300]);
    });

    test('it never reaches back past the last reading, and a start ahead of the clock is ignored', () => {
        expect(seriesForNewRun(before(), 1).startAt).toBe(at(3));

        const ahead = seriesForNewRun(before(), at(50));
        noteTotals(ahead, at(4), [{ key: '0', damage: 300 }]);
        expect(ahead.startAt).toBe(at(4));
        expect(ahead.buckets.map((bucket) => bucket.party)).toEqual([300]);
    });

    test('with no start stated or nothing before it, it begins at the first reading', () => {
        for (const series of [
            seriesForNewRun(before()),
            seriesForNewRun(newDpsSeries(), at(2)),
            seriesForNewRun(null),
        ]) {
            noteTotals(series, at(9), [{ key: '0', damage: 300 }]);
            expect(series.startAt).toBe(at(9));
            expect(series.buckets.map((bucket) => bucket.party)).toEqual([300]);
        }
    });
});

/**
 * The points worked out the plain way, bucket by bucket, for `seriesView` to be held to.
 * @param {Object} series @param {{now: number, window: string, smooth: number, maxPoints: number}} options
 * @returns {Array<Object>}
 */
function plainPoints(series, { now, window, smooth, maxPoints }) {
    const end = Math.floor((now - series.startAt) / BUCKET_MS) - 1;
    const begin = window === 'session' ? 0 : Math.max(0, end - RECENT_BUCKETS + 1);
    const read = (i) => series.buckets[i] || { damage: {}, party: 0, boss: false };
    const drawn = {};
    for (let i = begin; i <= end; i++) {
        for (const [key, damage] of Object.entries(read(i).damage)) drawn[key] = (drawn[key] || 0) + damage;
    }
    const keys = Object.keys(drawn).sort((a, b) => drawn[b] - drawn[a]);
    const raw = [];
    for (let i = begin; i <= end; i++) {
        const lo = Math.max(0, i - smooth + 1);
        const mean = (of) => {
            let sum = 0;
            for (let j = lo; j <= i; j++) sum += of(read(j));
            return sum / (i - lo + 1) / (BUCKET_MS / 1000);
        };
        raw.push({
            t: i * BUCKET_MS,
            party: mean((bucket) => bucket.party),
            players: Object.fromEntries(keys.map((key) => [key, mean((bucket) => bucket.damage[key] || 0)])),
            boss: read(i).boss,
        });
    }
    const factor = Math.max(1, Math.ceil(raw.length / maxPoints));
    const points = [];
    for (let i = 0; i < raw.length; i += factor) {
        const group = raw.slice(i, i + factor);
        const mean = (of) => group.reduce((sum, point) => sum + of(point), 0) / group.length;
        points.push({
            t: group[0].t,
            party: mean((point) => point.party),
            players: Object.fromEntries(keys.map((key) => [key, mean((point) => point.players[key])])),
            boss: group.some((point) => point.boss),
        });
    }
    return points;
}

describe('seriesView', () => {
    test('to the last digit what working it out bucket by bucket gives, late readings and gaps included', () => {
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (const readings of [3, 40, 400, 2300]) {
            const series = newDpsSeries({ fromZero: readings % 3 === 0 });
            const totals = {};
            let now = T0;
            for (let i = 0; i < readings; i++) {
                now += random() > 0.97 ? random() * 60_000 : 1900 + random() * 200;
                for (let player = 0; player < 5; player++) {
                    if (random() > 0.3) totals[player] = (totals[player] || 0) + random() * 5000;
                }
                noteTotals(
                    series,
                    now,
                    Object.entries(totals).map(([key, damage]) => ({ key, damage })),
                    { boss: random() > 0.9 }
                );
            }
            for (const window of ['recent', 'session']) {
                for (const [smooth, maxPoints, later] of [
                    [8, 300, 0],
                    [1, 7, 2500],
                    [8, 300, 70_000],
                ]) {
                    const options = { now: now + later, window, smooth, maxPoints };
                    expect(seriesView(series, options).points).toEqual(plainPoints(series, options));
                }
            }
        }
    });

    function steady(buckets, rate = 100) {
        const series = newDpsSeries({ fromZero: true });
        for (let i = 0; i <= buckets; i++) {
            noteTotals(series, at(i), [
                { key: 'a', name: 'Abe', damage: i * rate * 2 },
                { key: 'b', name: 'Bo', damage: i * rate },
            ]);
        }
        return series;
    }

    test('nothing to draw before two whole buckets', () => {
        const series = newDpsSeries();
        expect(seriesView(series, { now: T0 })).toBeNull();
        noteTotals(series, at(0), []);
        expect(seriesView(series, { now: at(1) })).toBeNull();
    });

    test('a steady fight reads as its rate per second, players ordered by damage', () => {
        const view = seriesView(steady(20), { now: at(21), smooth: 1 });
        const last = view.points.at(-1);
        expect(last.players.a).toBeCloseTo(100, 9);
        expect(last.players.b).toBeCloseTo(50, 9);
        expect(last.party).toBeCloseTo(150, 9);
        expect(view.keys).toEqual(['a', 'b']);
        expect(view.names).toEqual({ a: 'Abe', b: 'Bo' });
    });

    test('the bucket still filling is left out, and idle time after the last reading falls to zero', () => {
        const view = seriesView(steady(10), { now: at(40) + 500, smooth: 1 });
        expect(view.points.at(-1).t).toBe(39 * BUCKET_MS);
        expect(view.points.at(-1).party).toBe(0);
    });

    test('the recent window is five minutes; the session window is everything kept', () => {
        const series = steady(400);
        expect(seriesView(series, { now: at(401), window: 'recent', maxPoints: 1000 }).points).toHaveLength(150);
        const session = seriesView(series, { now: at(401), window: 'session', maxPoints: 1000 });
        expect(session.points).toHaveLength(401);
    });

    test('a long window is averaged down, keeping any boss bucket visible', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), []);
        for (let i = 1; i <= 600; i++) noteTotals(series, at(i), [{ key: 'a', damage: i * 200 }], { boss: i === 300 });
        // Buckets 0..599 are whole at this clock: 600 points, six to a point
        const view = seriesView(series, { now: at(600), window: 'session', maxPoints: 100, smooth: 1 });
        expect(view.points.length).toBeLessThanOrEqual(100);
        expect(view.bucketMs).toBe(BUCKET_MS * 6);
        expect(view.points.filter((point) => point.boss)).toHaveLength(1);
        expect(view.points[10].players.a).toBeCloseTo(100, 9);
    });

    test('the trailing average smooths a burst over sixteen seconds', () => {
        const series = newDpsSeries({ fromZero: true });
        for (let i = 0; i <= 9; i++) noteTotals(series, at(i), [{ key: 'a', damage: 0 }]);
        noteTotals(series, at(10), [{ key: 'a', damage: 1600 }]);
        for (let i = 11; i <= 22; i++) noteTotals(series, at(i), [{ key: 'a', damage: 1600 }]);
        const view = seriesView(series, { now: at(23) });
        expect(Math.max(...view.points.map((point) => point.party))).toBeCloseTo(100, 9);
    });

    test('at the very start the average is over the buckets that exist, not padded with zeros', () => {
        const series = newDpsSeries({ fromZero: true });
        noteTotals(series, at(0), [{ key: 'a', damage: 200 }]);
        noteTotals(series, at(1), [{ key: 'a', damage: 400 }]);
        noteTotals(series, at(2), [{ key: 'a', damage: 600 }]);
        const view = seriesView(series, { now: at(3) });
        expect(view.points.map((point) => point.party)).toEqual([100, 100, 100]);
    });
});
