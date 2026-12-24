import { describe, expect, test } from 'vitest';
import { advanceFightClock, MAX_DOWN_GAP_MS, MAX_FIGHT_GAP_MS, newFightClock, noteFightStart } from './fight-clock.js';

const battle = (...health) => ({
    monsters: Object.fromEntries(health.map((currentHitpoints, slot) => [slot, { currentHitpoints }])),
});
const tick = (mMap = {}, battleId = 1) => ({ battleId, mMap });

/** Play `[at, message]` pairs, a `new_battle` being the one with `monsters` @returns {number} Seconds counted */
function play(messages) {
    const clock = newFightClock();
    let ms = 0;
    for (const [at, message] of messages) {
        if (message.monsters) noteFightStart(clock, message, at);
        else ms += advanceFightClock(clock, message, at).ms;
    }
    return ms / 1000;
}

/** A clock one tick into a battle against monsters of the given health */
function started(...health) {
    const clock = newFightClock();
    noteFightStart(clock, battle(...health), 1000);
    advanceFightClock(clock, tick(), 1000);
    return clock;
}

describe('the fight clock', () => {
    test('counts a pause of over two seconds while something is alive', () => {
        expect(advanceFightClock(started(100), tick(), 3700).ms).toBe(2700);
    });

    test('counts the gap ended by the last kill, and nothing after it', () => {
        const clock = started(100, 50);
        advanceFightClock(clock, tick({ 1: { cHP: 0 } }), 2000);
        expect(advanceFightClock(clock, tick({ 0: { cHP: 0 } }), 3000).ms).toBe(1000);
        expect(advanceFightClock(clock, tick(), 3500)).toEqual({ ms: 0, untimed: true });
    });

    test('leaves a stall out, and says so', () => {
        expect(advanceFightClock(started(100), tick(), 1000 + MAX_FIGHT_GAP_MS)).toEqual({
            ms: 0,
            untimed: true,
            provisional: true,
        });
    });

    test('counts nothing before a new battle, announced or not', () => {
        const announced = started(100);
        noteFightStart(announced, battle(100), 1500);
        expect(advanceFightClock(announced, tick(), 1500)).toEqual({ ms: 0, untimed: false });
        expect(advanceFightClock(started(100), tick({}, 2), 1500)).toEqual({ ms: 0, untimed: false });
    });

    test('after a reload, one dead monster does not say the battle is over', () => {
        const clock = newFightClock();
        advanceFightClock(clock, tick({ 0: { cHP: 0 } }), 1000);
        expect(advanceFightClock(clock, tick(), 2500).ms).toBe(1500);
        expect(advanceFightClock(clock, tick(), 5000).ms).toBe(0);
    });

    test('starts at the new battle, windup included, and stops at its last kill', () => {
        const kill = tick({ 0: { cHP: 0 } });
        const messages = [
            [10_000, battle(100)],
            // The windup: 4.6 s was the longest recorded
            [14_600, tick()],
            [16_000, kill],
            // A buff recast in the respawn wait, then the next battle
            [17_000, tick()],
            [19_000, battle(100)],
            [20_000, tick({ 0: { cHP: 0 } }, 2)],
        ];
        expect(play(messages)).toBeCloseTo(6 + 1);
    });

    test('a dungeon wave starts at its own new battle, and the walk to it is left out', () => {
        const wave = (at, id) => [
            [at, battle(100, 100)],
            [at + 2000, tick({ 0: { cHP: 0 } }, id)],
            [at + 3000, tick({ 1: { cHP: 0 } }, id)],
        ];
        expect(play([...wave(1000, 1), ...wave(9000, 2), ...wave(17_000, 3)])).toBeCloseTo(9);
    });

    test('messages held back by a frozen tab lose no time', () => {
        // Every second a tick for 60 s, those between 20 and 45 s all handed over at 45 s
        const messages = [[1000, battle(1000)]];
        for (let at = 2000; at <= 61_000; at += 1000) {
            messages.push([at > 20_000 && at < 45_000 ? 45_000 : at, tick()]);
        }
        expect(play(messages)).toBeCloseTo(60);
    });

    test('a dropped connection that comes back with the battle restated counts none of the time away', () => {
        const messages = [
            [1000, battle(1000)],
            [3000, tick()],
            // 25 s away; the server restates the battle in progress
            [28_000, battle(400)],
            [29_000, tick({ 0: { cHP: 0 } })],
        ];
        expect(play(messages)).toBeCloseTo(3);
    });

    test('a wipe leaves the wait to respawn out', () => {
        const messages = [
            [1000, { ...battle(1000), players: { 0: { currentHitpoints: 500 } } }],
            [3000, { ...tick(), pMap: { 0: { cHP: 0 } } }],
            [3000 + MAX_DOWN_GAP_MS + 4000, { ...tick(), pMap: { 0: { cHP: 500 } } }],
            [14_000, tick()],
        ];
        expect(play(messages)).toBeCloseTo(2 + 2);
    });

    test('a tick from a monster in the middle of a wipe does not make the wait count', () => {
        const messages = [
            [1000, { ...battle(1000), players: { 0: { currentHitpoints: 500 } } }],
            [3000, { ...tick(), pMap: { 0: { cHP: 0 } } }],
            // The 15 s respawn, cut by two monster ticks: only what is under 5 s from the death counts
            [7000, tick()],
            [11_000, tick()],
            [15_000, tick()],
            [18_000, { ...tick(), pMap: { 0: { cHP: 500 } } }],
            [19_000, tick()],
        ];
        expect(play(messages)).toBeCloseTo(2 + 4 + 1);
    });

    test('a member who left the fight does not keep a wiped party alive', () => {
        const players = { 0: { currentHitpoints: 500 }, 1: { currentHitpoints: 500 } };
        const messages = [
            [1000, { ...battle(1000), players }],
            [2000, { ...tick(), pMap: { 1: { cHP: 500, leftCombat: true } } }],
            [3000, { ...tick(), pMap: { 0: { cHP: 0, leftCombat: false } } }],
            [12_000, tick()],
        ];
        expect(play(messages)).toBeCloseTo(2);
    });

    test('one member down in a living party does not stop the clock', () => {
        const players = { 0: { currentHitpoints: 500 }, 1: { currentHitpoints: 500 } };
        const messages = [
            [1000, { ...battle(1000), players }],
            [3000, { ...tick(), pMap: { 0: { cHP: 0 } } }],
            [10_000, tick()],
        ];
        expect(play(messages)).toBeCloseTo(9);
    });

    test('joined mid-battle, it starts at the first tick seen', () => {
        expect(
            play([
                [50_000, tick()],
                [53_000, tick()],
            ])
        ).toBeCloseTo(3);
    });
});
