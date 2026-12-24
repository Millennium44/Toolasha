/**
 * @vitest-environment happy-dom
 *
 * Battle lengths when the page handled its messages late, for the two readers that time a battle from
 * one `new_battle` to the next: the Sim Accuracy replay and the boss countdown.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const game = vi.hoisted(() => ({ handlers: {}, action: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ actionDetailMap: {}, abilityDetailMap: {} }),
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => [game.action],
        getActionDetails: () => ({
            combatZoneInfo: { fightInfo: { battlesPerBoss: 10, bossSpawns: [{}] } },
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (game.handlers[type] = handler),
        off: () => {},
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    buildGameDataPayload: () => ({}),
    buildPlayerDTO: () => null,
    getCommunityBuffs: () => ({}),
    getCurrentCombatZone: () => null,
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({ runSimulation: async () => ({}) }));

import { aggregateObservations, noiseMargin, observeRecording, replayFights } from './combat-replay-check.js';
import bossEta from './combat-boss-eta.js';
import { averageBattleMs } from '../../utils/boss-eta.js';

const folder = resolve(import.meta.dirname, '../../utils/__fixtures__');
const load = (name) => JSON.parse(readFileSync(resolve(folder, name), 'utf8'));
const START = Date.parse('2026-12-23T00:00:00Z');

/**
 * A session of whole battles, each stamped with its spawn as the game does, and 300 damage a second.
 * @param {number[]} lengths - Battle lengths, ms, respawn included
 * @returns {Array<Object>} Ticks, the last opening the battle that closes the last length
 */
function session(lengths) {
    const ticks = [];
    let at = START;
    const open = (battleId) =>
        ticks.push({
            at,
            type: 'new_battle',
            payload: {
                battleId,
                players: [{ name: 'A', currentHitpoints: 5000, maxHitpoints: 5000, isPreparingAutoAttack: true }],
                monsters: [
                    {
                        name: 'Fly',
                        spawnTime: new Date(at - 20).toISOString(),
                        currentHitpoints: 90_000,
                        maxHitpoints: 90_000,
                        damageSplatCounter: 0,
                    },
                ],
            },
        });
    lengths.forEach((length, index) => {
        open(index + 1);
        for (let ms = 1000; ms <= length - 3000; ms += 1000) {
            ticks.push({
                at: at + ms,
                type: 'battle_updated',
                payload: {
                    battleId: index + 1,
                    pMap: { 0: { cHP: 5000, atkCounter: ms / 1000, isAutoAtk: true } },
                    mMap: { 0: { cHP: 90_000 - ms * 0.3, mHP: 90_000, dmgCounter: ms / 1000 } },
                },
            });
        }
        at += length;
    });
    open(lengths.length + 1);
    return ticks;
}

/**
 * The page stops for a while: what falls in it is handled at its end, `spacing` ms apart, until caught up.
 */
function freeze(ticks, from, length, spacing = 5) {
    let free = 0;
    return ticks.map((tick) => {
        const held = tick.at >= START + from && tick.at < START + from + length;
        const at = Math.max(held ? START + from + length : tick.at, free);
        free = at === tick.at ? at : at + spacing;
        return { ...tick, at };
    });
}

const LENGTHS = [20_000, 23_000, 21_000, 22_000, 20_000, 24_000, 21_000, 22_000];
const secondsOf = (ticks) => replayFights(ticks).map((fight) => fight.seconds);

describe('Sim Accuracy: the length of a replayed fight', () => {
    test('a recorded opening that came seven seconds late does not lengthen the fight before it', () => {
        const [fight] = replayFights(load('combat-retribution-recast.json').ticks);
        expect(fight.seconds).toBeCloseTo(20.986, 2);
    });

    test('every recording whose page kept up reads exactly what its arrivals say', () => {
        let fights = 0;
        for (const name of readdirSync(folder).filter((file) => /^(combat|labyrinth)/.test(file))) {
            if (name === 'combat-retribution-recast.json') continue;
            const { ticks } = load(name);
            const openings = ticks.filter((tick) => tick.type === 'new_battle').map((tick) => tick.at);
            const expected = openings.slice(1).map((at, index) => Math.max(0, (at - openings[index]) / 1000));
            expect(secondsOf(ticks), name).toEqual(expected);
            fights += expected.length;
        }
        expect(fights).toBeGreaterThan(20);
    });

    test.each([
        ['handled in one burst', 5],
        ['worked off slowly across several fights', 700],
    ])('fights queued behind a freeze keep their length, %s', (_name, spacing) => {
        const whole = session(LENGTHS);
        const late = freeze(whole, 30_000, 70_000, spacing);
        const seconds = secondsOf(late);
        // Under two seconds the arrival stands, so that much may be left on any one fight, never adding up
        seconds.forEach((value, index) => expect(Math.abs(value - LENGTHS[index] / 1000)).toBeLessThanOrEqual(2));
        expect(Math.abs(seconds.reduce((sum, value) => sum + value) - 173)).toBeLessThanOrEqual(2);
    });

    test('the noise band and the rate are those of the same session unfrozen', () => {
        const read = (ticks) => aggregateObservations([observeRecording({ ticks }, { zoneHrid: 'z' })]);
        const whole = read(session(LENGTHS));
        const late = read(freeze(session(LENGTHS), 30_000, 70_000));
        expect(late.dps).toBeCloseTo(whole.dps, 6);
        expect(noiseMargin(late.samples.dps)).toBeCloseTo(noiseMargin(whole.samples.dps), 6);
    });

    test('a battle joined half way is timed from when it was joined, not from its old spawn', () => {
        const ticks = session([20_000, 20_000]);
        const joined = ticks.slice(12);
        joined.unshift({ ...ticks[0], at: joined[0].at - 100, payload: structuredClone(ticks[0].payload) });
        joined[0].payload.monsters[0].currentHitpoints = 80_000;
        expect(secondsOf(joined)[0]).toBeCloseTo((START + 20_000 - joined[0].at) / 1000, 6);
    });

    test('a battle stated twice, an unset stamp and no monsters all fall back to arrival', () => {
        const [opening] = session([20_000]);
        const at = (ms, spawnTime) => {
            const tick = structuredClone(opening);
            tick.at = START + ms;
            if (spawnTime === null) tick.payload.monsters = [];
            else if (spawnTime) tick.payload.monsters[0].spawnTime = spawnTime;
            return tick;
        };
        const next = new Date(START + 20_000).toISOString();
        expect(secondsOf([at(0), at(9000), at(20_000, next)])).toEqual([9, 11]);
        expect(secondsOf([at(0, '0001-01-01T00:00:00Z'), at(9000)])).toEqual([9]);
        expect(secondsOf([at(0, null), at(9000)])).toEqual([9]);
    });
});

describe('the boss countdown', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        game.action = { id: 1, actionHrid: '/actions/combat/fly', ordinal: 0, isDone: false };
        bossEta.initialize();
    });
    afterEach(() => {
        bossEta._reset();
        vi.useRealTimers();
    });

    const play = (ticks) => {
        for (const tick of ticks.filter((entry) => entry.type === 'new_battle')) {
            vi.setSystemTime(tick.at);
            game.handlers.new_battle(tick.payload);
        }
        return { normal: averageBattleMs(bossEta.samples), boss: averageBattleMs(bossEta.bossSamples) };
    };

    test('battles queued behind a frozen tab do not shrink the averages', () => {
        const lengths = Array(24).fill(20_000);
        lengths[9] = 45_000;
        lengths[19] = 45_000;
        expect(play(freeze(session(lengths), 130_000, 340_000))).toEqual({ normal: 20_000, boss: 45_000 });
    });
});
