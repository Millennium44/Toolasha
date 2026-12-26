import { describe, expect, test } from 'vitest';
import { lowHealthShares, sharePercent } from './party-figures.js';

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
