/**
 * The recorded fights, replayed through the real tracker, for the figures the
 * per-player meters now carry beyond damage: who landed each kill, and the team
 * total the table has to add up to.
 *
 * The clock is driven off each recording's own tick times, because a remembered
 * reflect cast is a window in time and a replay at one frozen instant would keep
 * every cast up forever.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import dungeon from '../../utils/__fixtures__/combat-dungeon.json';
import echo from '../../utils/__fixtures__/combat-echo.json';
import five from '../../utils/__fixtures__/combat-five.json';
import party from '../../utils/__fixtures__/combat-party.json';
import refresh from '../../utils/__fixtures__/combat-refresh.json';
import run from '../../utils/__fixtures__/combat-run.json';

const listeners = vi.hoisted(() => ({}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }) },
}));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] = handler),
        off: (type) => delete listeners[type],
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => null },
}));

const tracker = await import('./damage-tracker.js');
const taken = await import('./damage-taken-tracker.js');

const START = Date.parse('2026-09-12T00:00:00Z');

/**
 * Feed a whole recording through the tracker on its own clock.
 * @param {Object} recording - `{ticks: [{at, type, payload}]}`
 * @returns {Object} `damageBreakdown()` at the end
 */
function replay(recording) {
    for (const [index, tick] of recording.ticks.entries()) {
        // A trimmed recording states no time for its `new_battle`: it opens on the tick after it
        const at = tick.at ?? recording.ticks.slice(index).find((later) => later.at !== undefined)?.at;
        vi.setSystemTime(START + (at || 0));
        if (tick.type === 'new_battle') listeners.new_battle(tick.payload);
        else if (tick.type === 'battle_updated') listeners.battle_updated(tick.payload);
    }
    return tracker.damageBreakdown();
}

/** @param {Object} breakdown @returns {Object} slot → kills */
const killsBySlot = (breakdown) => Object.fromEntries(breakdown.players.map((row) => [row.index, row.kills]));

beforeEach(() => {
    vi.useFakeTimers();
    tracker.default.initialize();
});

afterEach(() => {
    tracker.default.cleanup();
    vi.useRealTimers();
});

describe('kills per player', () => {
    // Every kill in these recordings landed on a tick with a single owner. The
    // enemy tally can read short of the player kills where a monster was never
    // named (the refresh recording starts mid-fight): a kill needs a name to be
    // filed under a monster, and none to be filed under the player who landed it
    test.each([
        ['combat-dungeon', dungeon, { 0: 13 }],
        ['combat-five', five, { 0: 4, 1: 0, 2: 3, 3: 7, 4: 7 }],
        ['combat-party', party, { 0: 27, 1: 14 }],
        ['combat-refresh', refresh, { 0: 5 }],
        ['combat-run', run, { 0: 15 }],
    ])('%s', (_name, recording, expected) => {
        const breakdown = replay(recording);
        expect(killsBySlot(breakdown)).toEqual(expected);
        expect(breakdown.unownedKills).toBe(0);
    });
});

describe('the team total against the table', () => {
    // Ground truth is every point of monster health the recording lost, counted
    // straight off `mMap`. The rows plus the named remainder reach it exactly;
    // on the party recording the remainder is one hit the non-damaging filter
    // holds back (a slot with no action history when it landed)
    test.each([
        ['combat-dungeon', dungeon, 29335, 0, 0],
        ['combat-five', five, 109623, 0, 0],
        ['combat-party', party, 233768, 0, 1000],
        ['combat-refresh', refresh, 16430, 0, 0],
        ['combat-run', run, 31278, 0, 0],
    ])('%s', (_name, recording, lost, unattributed, filtered) => {
        const breakdown = replay(recording);
        const rows = breakdown.players.reduce((sum, row) => sum + row.damage, 0);

        expect(Math.round(breakdown.team.damage)).toBe(lost);
        expect(Math.round(breakdown.team.unattributed)).toBe(unattributed);
        expect(Math.round(breakdown.team.filtered)).toBe(filtered);
        expect(Math.round(rows + breakdown.team.unattributed + breakdown.team.filtered)).toBe(lost);
    });
});

/**
 * The five-player run with each player's stats on its `new_battle`s, as the live message
 * carries them and the trimmed recording does not. Player Three is the one who parries:
 * they are in five lone ticks answering an attack without being struck, and nobody else is.
 */
const fiveWithStats = {
    ...five,
    ticks: five.ticks.map((tick) =>
        tick.type === 'new_battle'
            ? {
                  ...tick,
                  payload: {
                      ...tick.payload,
                      players: tick.payload.players.map((player, index) => ({
                          ...player,
                          combatDetails: { combatStats: index === 2 ? { parry: 0.08 } : {} },
                      })),
                  },
              }
            : tick
    ),
};

/** @returns {Object} One player's abilities, action → `{damage, hits}` */
const abilitiesOf = (breakdown, index) =>
    Object.fromEntries(breakdown.players.find((row) => row.index === index).abilities.map((row) => [row.action, row]));

describe('the seconds the rates divide by', () => {
    // Counted straight off the messages: each `new_battle` to that battle's last
    // kill. Only combat-run and combat-echo say when a `new_battle` arrived; the
    // others can show no windup. Two recordings start mid-battle, before any roster
    // is known, and may keep a little of that battle's wait
    test.each([
        ['combat-run', run, 66.9, 0.2],
        ['combat-party', party, 92.9, 1.5],
        ['combat-five', five, 144.3, 0.1],
        ['combat-dungeon', dungeon, 59.0, 0.1],
        ['combat-refresh', refresh, 46.7, 0.2],
    ])('%s: dealt and taken both measure the fighting', (_name, recording, seconds, slack) => {
        taken.default.initialize();
        const takenTick = listeners.battle_updated;
        const takenBattle = listeners.new_battle;
        tracker.default.initialize();
        const { new_battle: dealtBattle, battle_updated: dealtTick } = listeners;
        listeners.new_battle = (data) => {
            dealtBattle(data);
            takenBattle(data);
        };
        listeners.battle_updated = (data) => {
            dealtTick(data);
            takenTick(data);
        };

        const dealt = replay(recording).seconds;
        expect(Math.abs(dealt - seconds)).toBeLessThanOrEqual(slack);
        expect(taken.takenBreakdown().seconds).toBeCloseTo(dealt, 3);
        taken.default.cleanup();
    });
});

describe('a tank’s Retribution and Spike Shell', () => {
    // It answers an attack that missed the tank as well, and on those ticks the
    // tank's health does not move: 38 of the run’s 89 reflects, 3,992 damage. The tank
    // casts Spike Shell 0.3 s before every Retribution, so both are up together
    test.each([
        ['no stats stated', five],
        ['stats stated', fiveWithStats],
    ])('is never filed as an auto attack or a bleed, %s', (_name, recording) => {
        const rows = abilitiesOf(replay(recording), '0');

        const [retribution, thorns] = ['retribution', 'spike_shell'].map((name) => rows[`/abilities/${name}`].damage);
        expect(Math.round(retribution + thorns)).toBeGreaterThan(9000);
        expect(retribution).toBeGreaterThan(thorns);
        expect(rows.auto.hits).toBeLessThan(31);
        expect(rows.dot).toBeUndefined();
    });
});

describe('a parry made for somebody else', () => {
    // Four ticks carry the tank and Player Three, neither struck nor swinging, as a
    // monster's attack is answered: 282 damage and two misses. The last swinger
    // each time was another player, who was not in the tick at all
    test('goes to the player who can parry', () => {
        const rows = Object.fromEntries(replay(fiveWithStats).players.map((row) => [row.index, row.damage]));

        expect(Math.round(rows[1])).toBe(5451);
        expect(Math.round(rows[2])).toBe(11969 + 282);
    });
});

describe('an Echo talisman', () => {
    // Four of the casts here ring their target twice on one swing. The capture kept no
    // ability names, so every cast is one unnamed ability
    test('is a second hit of the cast, not a bleed', () => {
        const breakdown = replay(echo);
        const rows = abilitiesOf(breakdown, '0');

        expect(rows.dot).toBeUndefined();
        expect(Math.round(rows['/abilities/unrecorded'].damage)).toBe(29286);
        expect(rows['/abilities/unrecorded'].hits).toBe(19);
        expect(Math.round(breakdown.team.damage)).toBe(79460);
    });
});

describe('healing done', () => {
    /** Every health rise a recording shows, revives excepted, counted straight off `pMap` */
    function rises(recording) {
        const last = {};
        let total = 0;
        for (const tick of recording.ticks) {
            if (tick.type !== 'battle_updated') continue;
            for (const [index, player] of Object.entries(tick.payload.pMap || {})) {
                const health = Number(player?.cHP);
                if (!Number.isFinite(health)) continue;
                if (last[index] > 0 && health > last[index]) total += health - last[index];
                last[index] = health;
            }
        }
        return total;
    }

    // Credited, uncredited and regeneration are every rise: nothing is dropped,
    // and neither of the last two is on a row. The recordings carry no sheets, so
    // no Life Steal or Bloom is known, and replay without ability data, so only a
    // heal its hrid names as one earns a row — the healer on the five-player run
    test.each([
        ['combat-dungeon', dungeon, 0, 246, 74],
        ['combat-five', five, 1150, 1047, 1618],
        ['combat-party', party, 0, 291, 1450],
        ['combat-refresh', refresh, 0, 185, 130],
        ['combat-run', run, 0, 758, 197],
    ])('%s', (_name, recording, credited, uncredited, regen) => {
        const { healing } = replay(recording);

        expect(Math.round(healing.total)).toBe(credited);
        expect(Math.round(healing.uncredited)).toBe(uncredited);
        expect(Math.round(healing.regen)).toBe(regen);
        expect(Math.round(healing.total + healing.uncredited + healing.regen)).toBe(rises(recording));
        expect(healing.shared).toBe(0);
    });

    test('combat-five: the only row is the healer’s, and only their heal', () => {
        const { healing } = replay(five);

        expect(healing.players).toHaveLength(1);
        const healer = healing.players[0];
        expect(healer.index).toBe('1');
        expect(Math.round(healer.healing)).toBe(1150);
        expect(healer.abilities.map((ability) => ability.action)).toEqual(['/abilities/rejuvenate']);
    });
});
