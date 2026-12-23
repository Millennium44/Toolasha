import { describe, test, expect } from 'vitest';
import { newTimeSplit, noteInterval } from './time-split.js';

const alive = { 0: { cHP: 100 }, 1: { cHP: 100 } };

/** A split that has seen both players alive at t = 1000 */
function started() {
    const split = newTimeSplit();
    noteInterval(split, { now: 1000, fought: 0, over: false, players: alive, roster: true });
    return split;
}

const tick = (split, now, { fought = 0, over = false, players } = {}) =>
    noteInterval(split, { now, fought, over, players });

describe('noteInterval', () => {
    test('counts nothing before there is an earlier message', () => {
        expect(started()).toMatchObject({ lastAt: 1000, wait: 0, players: {} });
    });

    test('a respawn is a wait once every monster is dead', () => {
        const split = started();
        tick(split, 3000, { over: true });
        expect(split.wait).toBe(2000);
    });

    test('a member dead in a fight is dead from the message that says so until one that says otherwise', () => {
        const split = started();
        tick(split, 2000, { fought: 1000, players: { 1: { cHP: 0 } } });
        tick(split, 5000, { fought: 3000 });
        tick(split, 6000, { over: true, players: { 1: { cHP: 50 } } });
        tick(split, 7000, { fought: 1000 });
        expect(split.players).toEqual({ 1: { inFight: 3000, inWait: 1000 } });
        expect(split.wait).toBe(1000);
    });

    test('a long wait with the whole party down is a wait, and dead for everybody', () => {
        const split = started();
        tick(split, 2000, { fought: 1000, players: { 0: { cHP: 0 }, 1: { cHP: 0 } } });
        tick(split, 16_000, {});
        expect(split.wait).toBe(14_000);
        expect(split.players[0]).toEqual({ inFight: 0, inWait: 14_000 });
        expect(split.players[1]).toEqual({ inFight: 0, inWait: 14_000 });
    });

    test('a break of a minute, or a gap nothing explains, is left unmeasured', () => {
        const split = started();
        tick(split, 90_000, { over: true });
        tick(split, 92_000, {});
        expect(split.wait).toBe(0);
        expect(split.players).toEqual({});
    });

    test('a member who left is no longer dead, and a new roster replaces the old one', () => {
        const split = started();
        tick(split, 2000, { fought: 1000, players: { 1: { cHP: 0 } } });
        tick(split, 3000, { fought: 1000, players: { 1: { cHP: 0, leftCombat: true } } });
        tick(split, 4000, { fought: 1000 });
        expect(split.players[1]).toEqual({ inFight: 1000, inWait: 0 });
    });
});
