/**
 * Damage whose owner the feed only half says, on excerpts of real solo recordings.
 *
 * Driven at the recorded arrival times with the recorded buff maps and the game's own
 * ability data, because the rules under test turn on both. The expected figures were
 * counted straight off the messages, not read back from the tracker.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import insanityBleed from '../../utils/__fixtures__/combat-insanity-bleed.json';
import insanityMagic from '../../utils/__fixtures__/combat-insanity-magic.json';
import spikeShell from '../../utils/__fixtures__/combat-spike-shell-recast.json';
import retribution from '../../utils/__fixtures__/combat-retribution-recast.json';
import { DOT_ACTION } from '../../utils/damage-attribution.js';

const listeners = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({ data: {} }));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => game.data } }));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (type, handler) => (listeners[type] = handler), off: () => {} },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));

const tracker = await import('./damage-tracker.js');

/**
 * Feed a recording through the tracker at the times it was recorded.
 * @param {Object} recording - `{abilityDetailMap, ticks: [{at, type, payload}]}`
 * @returns {{damage: number, byAction: Object}} The player's total, and action → damage
 */
function replay(recording) {
    game.data = { abilityDetailMap: recording.abilityDetailMap };
    for (const { at, type, payload } of recording.ticks) {
        vi.setSystemTime(at);
        listeners[type](payload);
    }
    const [player] = tracker.damageBreakdown().players;
    return {
        damage: player.damage,
        byAction: Object.fromEntries(player.abilities.map((row) => [row.action, row.damage])),
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    tracker.default.initialize();
});

afterEach(() => {
    tracker.default.cleanup();
    vi.useRealTimers();
});

describe('a reflect whose cast no buff map has stated yet', () => {
    // The first battle outlives the buff its `new_battle` stated and recasts it; the
    // second opens with the cast 0.02 to 0.22 s from landing, in no buff map. The
    // messages before Retribution's second battle came up to 7 s late, so one more
    // reflect (306) arrives after the buff has run out and is read as an auto-attack
    test.each([
        ['Spike Shell', spikeShell, '/abilities/spike_shell', 5000, 42_500],
        ['Retribution', retribution, '/abilities/retribution', 6932, 43_400],
    ])('%s keeps all of its damage', (_name, recording, ability, reflected, total) => {
        const { damage, byAction } = replay(recording);
        expect(byAction[ability]).toBe(reflected);
        expect(byAction[DOT_ACTION]).toBeUndefined();
        expect(damage).toBe(total);
    });
});

describe('health a monster spends on its own Insanity', () => {
    // Raw health lost was 19,400 in both; Insanity took 473 and 2,910 of the first, 1,427 of the second
    test('is nobody’s damage', () => {
        const { damage, byAction } = replay(insanityMagic);
        expect(byAction[DOT_ACTION]).toBeUndefined();
        expect(damage).toBe(19_400 - 3383);
        expect(tracker.damageBreakdown().team.damage).toBe(19_400 - 3383);
    });

    test('is told apart on the enemy rows, so the health bars add up to the damage', () => {
        replay(insanityMagic);
        const { enemies, team } = tracker.damageBreakdown();
        expect(enemies.reduce((sum, enemy) => sum + enemy.selfPaid, 0)).toBe(3383);
        expect(enemies.reduce((sum, enemy) => sum + enemy.kills * enemy.maxHP - enemy.selfPaid, 0)).toBe(team.damage);
    });

    test('leaves a real bleed in the same battle alone', () => {
        const { damage, byAction } = replay(insanityBleed);
        expect(byAction[DOT_ACTION]).toBe(357);
        expect(damage).toBe(19_400 - 1427);
    });
});
