/**
 * @vitest-environment happy-dom
 *
 * A combat task's profit line when the sim's drops or consumables are unpriced.
 *
 * `calculateSimRevenue` counts an item nothing can price at zero. For a drop that
 * makes the total a floor; for a consumable (a potion with no market listing) it
 * makes the cost too small and the profit too big. The line used to draw both as
 * a complete figure; it now says "≥" for the first and withholds the second.
 */

import { describe, test, expect, vi } from 'vitest';
import taskProfitDisplay from './task-profit-display.js';

vi.mock('../combat-sim/combat-sim-runner.js', () => ({ runSimulation: vi.fn() }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildAllPlayerDTOs: vi.fn(),
    buildGameDataPayload: vi.fn(),
    getCommunityBuffs: vi.fn(() => ({})),
    applyLoadoutSnapshotToDTO: vi.fn(),
    calculateSimRevenue: vi.fn(() => ({ netPerHour: 0, dropEntries: [], consumableEntries: [] })),
}));

const rewardValue = {
    coins: 1000,
    taskTokens: 0,
    purpleGift: 0,
    total: 1000,
    isPartial: false,
    breakdown: { tokenValue: 0, tokensReceived: 0, giftPerTaskPoint: 0 },
    error: null,
};
const dropEntries = [{ itemHrid: '/items/cheese', name: 'Cheese', countPerHour: 10, unitValue: 100, totalValue: 1000 }];

/**
 * @param {{drops: string[], consumables: string[]}} unpriced - What nothing could price
 * @param {Array<Object>} consumableEntries - Priced consumables
 * @returns {string} The first line of the rendered estimate
 */
function render(
    unpriced,
    consumableEntries = [],
    { timeEstimate = '1h', completionSeconds = 3600, killsPerHour = 100, whole = false, rewards = rewardValue } = {}
) {
    const container = document.createElement('div');
    taskProfitDisplay._renderCombatEstimateResult(
        container,
        { quantity: 100, currentProgress: 0, coinReward: 1000, taskTokenReward: 0 },
        'Rat',
        killsPerHour,
        timeEstimate,
        completionSeconds,
        '',
        0,
        rewards,
        dropEntries,
        consumableEntries,
        'solo',
        null,
        null,
        0,
        true,
        unpriced
    );
    return whole ? container.textContent : container.firstElementChild.textContent;
}

describe('combat estimate with unpriced items', () => {
    test('token rewards resting on value-map prices mark the profit, the token line and nothing else', () => {
        const rewards = {
            ...rewardValue,
            taskTokens: 500,
            total: 1500,
            isEstimated: true,
            tokenRewardIsEstimated: true,
            giftRewardIsEstimated: false,
        };
        expect(render({ drops: [], consumables: [] }, [], { rewards })).toContain('~2.5K');
        expect(render({ drops: ['/items/x'], consumables: [] }, [], { rewards })).toContain('≥ ~2.5K');
        const text = render({ drops: [], consumables: [] }, [], { rewards, whole: true });
        expect(text).toContain('Task Tokens: ~500');
        expect(text).toContain("Purple's Gift: 0");
        expect(render({ drops: [], consumables: [] }, [], { whole: true })).not.toContain('~');
    });

    test('fully priced reads as a plain figure', () => {
        const line = render({ drops: [], consumables: [] });
        expect(line).toContain('2.0K');
        expect(line).not.toContain('≥');
        expect(line).not.toContain('--');
    });

    test('an unpriced drop makes the figure a floor', () => {
        const line = render({ drops: ['/items/odd_drop'], consumables: [] });
        expect(line).toContain('≥ 2.0K');
    });

    test('an unpriced consumable withholds the figure instead of charging it at zero', () => {
        const line = render({ drops: [], consumables: ['/items/mystery_tea'] });
        expect(line).toContain('-- ⚠');
        expect(line).not.toContain('2.0K');
    });

    test('a sim with no kills of the monster withholds the figure instead of quoting the rewards alone', () => {
        const line = render({ drops: [], consumables: [] }, [], { timeEstimate: '???', completionSeconds: null });
        expect(line).toContain('-- ⚠');
        expect(line).not.toContain('1.0K');
    });
});

describe('a slow combat target', () => {
    const figures = (kills) =>
        taskProfitDisplay._deriveCombatEstimateFigures(
            { deaths: { '/monsters/rat': kills }, encounters: kills * 10 },
            '/monsters/rat',
            10,
            { quantity: 100, currentProgress: 0 }
        );

    test('is timed and filled from the rate the sim measured, not a whole one', () => {
        expect(figures(24)).toMatchObject({ completionSeconds: 150000, predictedFights: 1000 });
    });

    test('below half a kill an hour is still estimated', () => {
        expect(figures(4)).toMatchObject({ completionSeconds: 900000, predictedFights: 1000 });
    });

    test('shows its rate with a decimal, and never as zero', () => {
        const line = (killsPerHour) => render({ drops: [], consumables: [] }, [], { killsPerHour, whole: true });
        expect(line(2.4)).toContain('(2.4/hr');
        expect(line(0.02)).toContain('(<0.1/hr');
    });
});
