import { describe, test, expect } from 'vitest';
import { usualBeacons } from './labyrinth-beacon-usual.js';

const floor = (beacons, over = {}) => ({
    shrouds: 0,
    beacons,
    spent: { shroud: 0, beacon: beacons },
    partial: false,
    ...over,
});
let stamp = 10000;
/** A run, newest first as the ring keeps them */
const run = (floors, over = {}) => {
    stamp -= 1;
    return { key: String(stamp), endedAt: stamp, floor: 14, left: { beacon: 5 }, floors, ...over };
};
const at = (...counts) => counts.map((n) => run({ 12: floor(n) }));

describe('usualBeacons', () => {
    test('no runs, one run and two runs are not enough', () => {
        expect(usualBeacons([], 12)).toBeNull();
        expect(usualBeacons(null, 12)).toBeNull();
        expect(usualBeacons(at(5), 12)).toBeNull();
        expect(usualBeacons(at(5, 4), 12)).toBeNull();
    });

    test('the median of the newest five, halves rounded up', () => {
        expect(usualBeacons(at(4, 6, 5), 12)).toEqual({ value: 5, runs: 3 });
        expect(usualBeacons(at(4, 5, 6, 7), 12)).toEqual({ value: 6, runs: 4 });
        expect(usualBeacons(at(6, 6, 6, 5, 4, 1, 1, 1), 12)).toEqual({ value: 6, runs: 5 });
    });

    test('a deeper or other floor has no usual', () => {
        expect(usualBeacons(at(4, 6, 5), 13)).toBeNull();
    });

    test('floors with no beacon placed do not count as zero', () => {
        expect(usualBeacons(at(0, 0, 5, 5, 0, 6), 12)).toEqual({ value: 5, runs: 3 });
    });

    test('a player who spends every beacon still has a usual on the deepest floor', () => {
        const spendsAll = (n11, n12, n13) =>
            run({ 11: floor(n11), 12: floor(n12), 13: floor(n13), 14: floor(0) }, { left: { beacon: 0 } });
        const runs = [spendsAll(3, 5, 7), spendsAll(4, 4, 5), spendsAll(3, 6, 6)];
        expect(usualBeacons(runs, 11)).toEqual({ value: 3, runs: 3 });
        expect(usualBeacons(runs, 13)).toEqual({ value: 6, runs: 3 });
        expect(usualBeacons(runs, 14)).toBeNull();
    });

    test('a floor after which none were left is read only when the others are too few', () => {
        const emptied = run({ 12: floor(2) }, { floor: 13, left: { beacon: 0 } });
        const later = run({ 12: floor(4), 13: floor(3) }, { left: { beacon: 0 } });
        expect(usualBeacons([emptied, later, ...at(4, 4)], 12)).toEqual({ value: 4, runs: 3 });
        expect(usualBeacons([emptied, later, ...at(5, 6, 6)], 12)).toEqual({ value: 6, runs: 4 });
        expect(usualBeacons([emptied, ...at(4, 4)], 12)).toEqual({ value: 4, runs: 3 });
    });

    test('a partial floor counts only when the run ended there, and was watched ending', () => {
        const joined = run({ 12: floor(1, { partial: true }), 13: floor(2) });
        const ended = run({ 12: floor(6, { partial: true }) }, { floor: 12 });
        const unseen = run({ 12: floor(1, { partial: true }) }, { floor: 12, endedByInference: true });
        expect(usualBeacons([joined, unseen, ended, ...at(5, 7)], 12)).toEqual({ value: 6, runs: 3 });
    });

    test('a run filed twice is read once', () => {
        const [a, b] = at(5, 5);
        expect(usualBeacons([a, { ...a }, b], 12)).toBeNull();
    });
});
