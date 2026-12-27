import { describe, expect, test } from 'vitest';
import { effectiveDps, lowHealthShares, sharePercent } from './party-figures.js';

describe('effectiveDps', () => {
    const result = {
        simulatedTime: 10e9,
        totalDamageDealt: { player1: 1000, player2: 500 },
        damageHelped: { player1: { player2: 200, player3: 100 }, player2: { player3: 50 } },
    };

    test('damage dealt, less what teammates are credited with, plus what this player is', () => {
        expect(effectiveDps(result, 'player1')).toEqual({ effective: 70, own: 100, given: 30, received: 0 });
        expect(effectiveDps(result, 'player2')).toEqual({ effective: 65, own: 50, given: 5, received: 20 });
        // Dealt nothing, and still caused some
        expect(effectiveDps(result, 'player3')).toEqual({ effective: 15, own: 0, given: 0, received: 15 });
    });

    test('a player who was not in the run has none; one who was and did nothing has 0', () => {
        expect(effectiveDps(result, 'player4')).toBeNull();
        const idle = { ...result, lowHealthTime: { player4: { fight: 1, under50: 0, under25: 0, dead: 0 } } };
        expect(effectiveDps(idle, 'player4')).toMatchObject({ effective: 0 });
    });

    test('a result from before it, a lone player or no time has no figure', () => {
        expect(effectiveDps({ ...result, damageHelped: undefined }, 'player1')).toBeNull();
        expect(effectiveDps({ ...result, damageHelped: null }, 'player1')).toBeNull();
        expect(effectiveDps({ ...result, simulatedTime: 0 }, 'player1')).toBeNull();
        expect(effectiveDps(undefined, 'player1')).toBeNull();
    });
});

describe('lowHealthShares', () => {
    const result = {
        simulatedTime: 200,
        lowHealthTime: {
            player1: { fight: 80, under50: 20, under25: 4, dead: 50 },
            player2: { fight: 0, under50: 0, under25: 0, dead: 200 },
        },
    };

    test('low health is of the time alive in a fight, dead time of the whole run', () => {
        expect(lowHealthShares(result, 'player1')).toEqual({ under50: 0.25, under25: 0.05, dead: 0.25 });
    });

    test('a player who never stood in a fight has no low-health time, not NaN', () => {
        expect(lowHealthShares(result, 'player2')).toEqual({ under50: 0, under25: 0, dead: 1 });
    });

    test('a result from before the counters, or without the player, has no figure', () => {
        expect(lowHealthShares({ simulatedTime: 200 }, 'player1')).toBeNull();
        expect(lowHealthShares({ simulatedTime: 200, lowHealthTime: null }, 'player1')).toBeNull();
        expect(lowHealthShares(result, 'player3')).toBeNull();
    });
});

test('sharePercent never rounds a dip down to nothing', () => {
    expect([0, 0.0001, 0.0005, 0.1234, 1].map(sharePercent)).toEqual(['0%', '<0.1%', '0.1%', '12.3%', '100.0%']);
});
