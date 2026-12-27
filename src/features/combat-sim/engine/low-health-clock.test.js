/**
 * Time each player spends under half and a quarter of their hitpoints, and dead.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import CombatSimulator from './combat-simulator.js';
import { setGameData } from './game-data.js';
import { LowHealthClock } from './low-health-clock.js';
import { clearSimRng } from './rng.js';
import { DUNGEON, FLAIL, FRAIL, HEALER, SPEAR, dto, run } from './seeded-fight.fixture.js';

const unit = (hrid, currentHitpoints, maxHitpoints = 100) => ({
    hrid,
    combatDetails: { currentHitpoints, maxHitpoints },
});

describe('LowHealthClock', () => {
    test('counts each stretch at the hitpoints it was spent at', () => {
        const [a, b] = [unit('player1', 100), unit('player2', 24)];
        const clock = new LowHealthClock([a, b]);
        clock.add(10, true);
        a.combatDetails.currentHitpoints = 50; // exactly half and exactly a quarter are not under it
        b.combatDetails.currentHitpoints = 25;
        clock.add(4, true);
        a.combatDetails.currentHitpoints = 49;
        b.combatDetails.currentHitpoints = 0;
        clock.add(3, true);

        expect(clock.toResult()).toEqual({
            player1: { fight: 17, under50: 3, under25: 0, dead: 0 },
            player2: { fight: 14, under50: 14, under25: 10, dead: 3 },
        });
    });

    test('the wait between waves counts for the dead alone', () => {
        const clock = new LowHealthClock([unit('player1', 10), unit('player2', 0)]);
        clock.add(5, false);
        expect(clock.toResult()).toEqual({
            player1: { fight: 0, under50: 0, under25: 0, dead: 0 },
            player2: { fight: 0, under50: 0, under25: 0, dead: 5 },
        });
    });
});

describe('a run records it', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        clearSimRng();
        setGameData(null);
    });

    /** The same shares read a second way: every player's state after each event, held until the next one */
    function watched(options) {
        const seen = [];
        const original = CombatSimulator.prototype.processEvent;
        vi.spyOn(CombatSimulator.prototype, 'processEvent').mockImplementation(function (event) {
            const out = original.call(this, event);
            seen.push({
                at: this.simulationTime,
                fighting: Boolean(this.enemies),
                hp: this.players.map(({ combatDetails: d }) => d.currentHitpoints / d.maxHitpoints),
            });
            return out;
        });
        const result = run(options);
        const expected = options.party.map(() => ({ fight: 0, under50: 0, under25: 0, dead: 0 }));
        seen.forEach(({ at, fighting, hp }, i) => {
            const length = (seen[i + 1]?.at ?? result.simulatedTime) - at;
            hp.forEach((share, p) => {
                if (share <= 0) expected[p].dead += length;
                else if (fighting) {
                    expected[p].fight += length;
                    if (share < 0.5) expected[p].under50 += length;
                    if (share < 0.25) expected[p].under25 += length;
                }
            });
        });
        return { result, expected };
    }

    test.each([
        ['a zone with deaths and respawns', { party: [FRAIL, HEALER], tier: 1, hours: 1 }],
        ['a dungeon with wipes', { party: [FRAIL, FLAIL], zone: DUNGEON, tier: 1, hours: 1 }],
    ])('%s', (_name, options) => {
        const { result, expected } = watched(options);
        expect(expected[0].under25).toBeGreaterThan(0);
        expect(expected[0].dead).toBeGreaterThan(0);
        expected.forEach((times, p) => {
            for (const [key, ns] of Object.entries(times)) {
                expect(result.lowHealthTime[`player${p + 1}`][key] / 1e9, key).toBeCloseTo(ns / 1e9, 3);
            }
        });
    });

    test('a labyrinth room records none', () => {
        expect(
            run({ party: [dto('fury_spear', ['frenzy'], { food: false })], room: 60, hours: 0.5 }).lowHealthTime
        ).toBe(null);
    });

    test('it crosses from the worker to the page', () => {
        const result = run({ party: [SPEAR], hours: 0.5 });
        expect(structuredClone(result).lowHealthTime.player1.fight).toBeGreaterThan(0);
    });
});
