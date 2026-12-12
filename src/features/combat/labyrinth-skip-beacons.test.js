import { describe, test, expect } from 'vitest';
import { judgeSkip } from './labyrinth-skip-beacons.js';

const whole = (shrouds, beacons = 0) => ({ shrouds, beacons, spent: { shroud: 0, beacon: 0 }, partial: false });
const runsAt = (floor, ...shrouds) =>
    shrouds.map((n, i) => ({ key: String(500 - i), endedAt: 500 - i, floors: { [floor]: whole(n) } }));
const base = (over = {}) => ({
    max: 2,
    floor: 3,
    runs: runsAt(3, 2, 2, 2),
    live: { shrouds: 0, partial: false },
    held: 2,
    ledgerOn: true,
    ...over,
});

describe('judgeSkip thresholds', () => {
    test('an average exactly at the limit skips, one hair over does not', () => {
        expect(judgeSkip(base()).mode).toBe('skip');
        expect(judgeSkip(base({ runs: runsAt(3, 2, 2, 3) })).code).toBe('history-high');
    });

    test('exactly three whole floors are enough, two are not', () => {
        expect(judgeSkip(base({ runs: runsAt(3, 1, 1, 1) })).mode).toBe('skip');
        expect(judgeSkip(base({ runs: runsAt(3, 1, 1) })).code).toBe('no-history');
    });

    test('shrouds used equal to the limit still skip; one more does not', () => {
        expect(judgeSkip(base({ live: { shrouds: 2, partial: false }, held: 0 })).mode).toBe('skip');
        expect(judgeSkip(base({ live: { shrouds: 3, partial: false } }))).toMatchObject({ code: 'count', latch: true });
    });

    test('stock: held equal to what the limit still allows is enough', () => {
        expect(judgeSkip(base({ held: 2 })).mode).toBe('skip');
        expect(judgeSkip(base({ held: 1 }))).toMatchObject({ code: 'stock', latch: true });
        expect(judgeSkip(base({ live: { shrouds: 1, partial: false }, held: 1 })).mode).toBe('skip');
    });

    test('a limit of 0 skips only floors that never needed a shroud', () => {
        expect(judgeSkip(base({ max: 0, runs: runsAt(3, 0, 0, 0), held: 0 })).mode).toBe('skip');
        expect(judgeSkip(base({ max: 0, runs: runsAt(3, 0, 0, 1) })).code).toBe('history-high');
    });

    test('history not read is pending, never zero shrouds', () => {
        expect(judgeSkip(base({ runs: null }))).toMatchObject({ mode: 'pending', latch: false });
    });

    test('beacon-lit floors are named in the hover when they make up the sample', () => {
        const runs = [
            { key: '3', endedAt: 3, floors: { 3: whole(0, 2) } },
            { key: '2', endedAt: 2, floors: { 3: whole(0, 1) } },
            { key: '1', endedAt: 1, floors: { 3: whole(1) } },
        ];
        expect(judgeSkip(base({ runs })).text).toContain('2 of them lit with beacons so the figure may be low');
    });

    test('a lit average over the limit stops the skip even when the beacon-free floors look cheap', () => {
        const lit = (n) => ({ shrouds: n, beacons: 2, spent: { shroud: 0, beacon: 0 }, partial: false });
        const runs = [
            ...runsAt(3, 0, 0, 0),
            { key: '1', endedAt: 1, floors: { 3: lit(9) } },
            { key: '2', endedAt: 2, floors: { 3: lit(9) } },
        ];
        expect(judgeSkip(base({ runs })).code).toBe('history-high');
    });

    test('floors where walking was given up keep the beacon-free average from learning only the easy ones', () => {
        const gave = { shrouds: 1, beacons: 2, gaveUp: true, spent: { shroud: 0, beacon: 0 }, partial: false };
        const runs = [
            ...runsAt(3, 0),
            { key: '1', endedAt: 1, floors: { 3: gave } },
            { key: '2', endedAt: 2, floors: { 3: gave } },
            { key: '3', endedAt: 3, floors: { 3: gave } },
        ];
        // with limit 1 each given-up floor counts as 2, so the average is 1.5 and the beacon-free sample has 4 floors
        expect(judgeSkip(base({ runs, max: 1, held: 1 })).code).toBe('history-high');
        // with the limit at 2 they count as 3: 2.25 over the limit
        expect(judgeSkip(base({ runs })).code).toBe('history-high');
    });

    test('ledger switched on but not recording says to reload, a failed read says it could not be read', () => {
        expect(judgeSkip(base({ recording: false })).code).toBe('ledger-reload');
        expect(judgeSkip(base({ runs: null, readFailed: true }))).toMatchObject({ code: 'unreadable', latch: false });
    });
});
