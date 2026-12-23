/**
 * Damage whose owner the feed only half says, on excerpts of real recordings.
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
import partyEcho from '../../utils/__fixtures__/combat-party-echo.json';
import partyParry from '../../utils/__fixtures__/combat-party-parry.json';
import partyReflect from '../../utils/__fixtures__/combat-party-reflect.json';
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

describe('three players in one fight', () => {
    /**
     * Replay, then read every player's rows.
     * @param {Object} recording - As for {@link replay}
     * @param {Object} [options] - `{unknown}`: slots whose build the feed never states
     * @returns {Object} Slot → action → `{damage, hits, misses}`, damage rounded
     */
    function rowsOf(recording, { unknown = [] } = {}) {
        const copy = structuredClone(recording);
        for (const slot of unknown) {
            delete copy.ticks[0].payload.players[slot].combatDetails.combatStats;
            delete copy.ticks[0].payload.players[slot].combatAbilities;
        }
        replay(copy);
        const rows = {};
        for (const { index, abilities } of tracker.damageBreakdown().players) {
            rows[index] = {};
            for (const { action, damage, hits, misses } of abilities) {
                rows[index][action.split('/').pop()] = { damage: Math.round(damage), hits, misses };
            }
        }
        return rows;
    }

    /** Health the monsters lost, straight off the messages */
    function healthLost(recording) {
        const health = {};
        let lost = 0;
        for (const { type, payload } of recording.ticks) {
            const units = type === 'new_battle' ? payload.monsters : payload.mMap;
            for (const [index, unit] of Object.entries(units)) {
                const now = unit.cHP ?? unit.currentHitpoints;
                if (type !== 'new_battle') lost += Math.max(0, health[index] - now);
                health[index] = now;
            }
        }
        return lost;
    }

    test.each([
        ['Echo', partyEcho],
        ['reflect', partyReflect],
        ['parry', partyParry],
    ])('every point the monsters lost is on somebody’s row, %s', (_name, recording) => {
        const rows = rowsOf(recording);
        const { team } = tracker.damageBreakdown();
        expect(team.damage).toBeCloseTo(healthLost(recording), 6);
        expect(team.attributed).toBeCloseTo(team.damage, 6);
        expect(Object.keys(rows).sort()).toEqual(['0', '1', '2']);
    });

    // Player 2's Echo (341 in two splats) lands 0.8 s into Player 1's bleed, beside Player 1, whom the
    // cast healed. The bleed ticks alone, six times: 28, 28, 28 and 21, 21, 22
    test.each([[[]], [[0]], [[2]]])(
        'an Echo beside a healed ally is not the ally’s bleed, unknown builds %j',
        (unknown) => {
            const rows = rowsOf(partyEcho, { unknown });
            expect(rows[0].dot.damage).toBe(148);
            expect(rows[1].dot).toBeUndefined();
            expect(rows[2].dot).toBeUndefined();
        }
    );

    test('an Echo of a build never stated still goes to whoever swung', () => {
        const rows = rowsOf(partyEcho, { unknown: [0, 1, 2] });
        expect(rows[0].dot.damage).toBe(148);
        expect(rows[1].dot.damage).toBe(171);
    });

    // Player 1 is struck 11 times in the 9 s after respawning with a Spike Shell cast before the
    // death, all answered, and three more times once it is over, none answered. Off the messages: 36 answers of
    // one splat for 232 damage, 12 of two for 594
    test('reflects survive the wearer’s death and are told apart by their splats', () => {
        const rows = rowsOf(partyReflect);
        expect(rows[0].dot).toBeUndefined();
        const { spike_shell: thorns, retribution: retaliation } = rows[0];
        expect(thorns.hits + retaliation.hits).toBe(0);
        expect(thorns.damage + retaliation.damage).toBe(826);
        // One splat is Spike Shell's alone, and what it averages is its part of a pair
        expect(Math.abs(thorns.damage - (232 + (12 * 232) / 36))).toBeLessThan(5);
        expect(rows[1].dot).toBeUndefined();
        expect(rows[2].dot).toBeUndefined();
    });

    // Five counters: 177 beside nobody, three misses, and 178 on a golem whose thorns struck Player 2 back
    // while the parry healed Player 3
    test('a parry is the parrier’s auto-attack, thorns or not', () => {
        const rows = rowsOf(partyParry);
        expect(rows[1].auto).toEqual({ damage: 355, hits: 2, misses: 3 });
        expect(rows[1].dot).toBeUndefined();
        expect(rows[2].dot).toBeUndefined();
    });

    test('a parrier whose build was never stated is still found by the thorns', () => {
        const rows = rowsOf(partyParry, { unknown: [0, 1, 2] });
        expect(rows[1].entangle.damage).toBe(321 + 355);
    });
});
