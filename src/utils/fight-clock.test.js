import { describe, expect, test } from 'vitest';
import { advanceFightClock, MAX_FIGHT_GAP_MS, newFightClock, noteFightStart } from './fight-clock.js';

const battle = (...health) => ({
    monsters: Object.fromEntries(health.map((currentHitpoints, slot) => [slot, { currentHitpoints }])),
});
const tick = (mMap = {}, battleId = 1) => ({ battleId, mMap });

/** A clock one tick into a battle against monsters of the given health */
function started(...health) {
    const clock = newFightClock();
    noteFightStart(clock, battle(...health));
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
        expect(advanceFightClock(started(100), tick(), 1000 + MAX_FIGHT_GAP_MS)).toEqual({ ms: 0, untimed: true });
    });

    test('counts nothing across a new battle, announced or not', () => {
        const announced = started(100);
        noteFightStart(announced, battle(100));
        expect(advanceFightClock(announced, tick(), 1500)).toEqual({ ms: 0, untimed: false });
        expect(advanceFightClock(started(100), tick({}, 2), 1500)).toEqual({ ms: 0, untimed: false });
    });

    test('after a reload, one dead monster does not say the battle is over', () => {
        const clock = newFightClock();
        advanceFightClock(clock, tick({ 0: { cHP: 0 } }), 1000);
        expect(advanceFightClock(clock, tick(), 2500).ms).toBe(1500);
        expect(advanceFightClock(clock, tick(), 5000).ms).toBe(0);
    });
});
