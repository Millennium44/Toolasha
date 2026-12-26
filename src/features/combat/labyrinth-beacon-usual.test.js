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
        const ended = run({ 11: floor(0), 12: floor(6, { partial: true }) }, { floor: 12 });
        const unseen = run({ 11: floor(0), 12: floor(1, { partial: true }) }, { floor: 12, endedByInference: true });
        expect(usualBeacons([joined, unseen, ended, ...at(5, 7)], 12)).toEqual({ value: 6, runs: 3 });
    });

    /** A real ledger's shape: each run is first watched on a deep floor, so that floor is marked partial */
    const real = () => {
        const joined = (n) => floor(n, { partial: true });
        const row = (start, floors, over = {}) =>
            run(floors, { start: { beacon: start }, left: { beacon: 0 }, ...over });
        return [
            row(10, { 12: joined(5), 13: floor(5), 14: joined(0) }),
            row(15, { 11: joined(4), 12: floor(4), 13: joined(7) }, { floor: 13 }),
            row(15, { 11: joined(4), 12: floor(4), 13: floor(7), 14: joined(0) }),
            row(15, { 10: joined(0), 11: floor(3), 12: floor(6), 13: floor(6), 14: joined(0) }),
        ];
    };

    test('the first watched floor counts when the run still held its full stock', () => {
        expect(usualBeacons(real(), 11)).toEqual({ value: 4, runs: 3 });
        expect(usualBeacons(real(), 12)).toEqual({ value: 4, runs: 3 });
        expect(usualBeacons(real(), 13)).toEqual({ value: 7, runs: 4 });
    });

    test('the first watched floor is left out when a full stock cannot be told', () => {
        const only = (start) => run({ 11: floor(4, { partial: true }) }, { start: { beacon: start } });
        const whole = () => run({ 11: floor(3) });
        // No other run to compare the stock with
        expect(usualBeacons([only(15), whole(), whole()], 11)).toBeNull();
        // A run that watched from the door says what full is
        const door = run({ 1: floor(0) }, { start: { beacon: 15 }, startTrusted: true });
        expect(usualBeacons([only(15), door, whole(), whole()], 11)).toEqual({ value: 3, runs: 3 });
        expect(usualBeacons([only(14), door, whole(), whole()], 11)).toBeNull();
    });

    test('a run filed twice is read once', () => {
        const [a, b] = at(5, 5);
        expect(usualBeacons([a, { ...a }, b], 12)).toBeNull();
    });
});
