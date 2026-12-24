/**
 * @vitest-environment happy-dom
 *
 * The replay is resumed between fight boundaries instead of starting over. Every recording in the repo is fed
 * the way the recorder hands it over (a fresh array copy, longer each time) and must read exactly as a replay
 * from the first tick does.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const game = vi.hoisted(() => ({ abilityDetailMap: {} }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ actionDetailMap: {}, abilityDetailMap: game.abilityDetailMap }),
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    buildGameDataPayload: () => ({}),
    buildPlayerDTO: () => null,
    getCommunityBuffs: () => ({}),
    getCurrentCombatZone: () => null,
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({ runSimulation: async () => ({}) }));

import replayCheck, { observeRecording } from './combat-replay-check.js';
import { learnServerClock, resetServerClock } from '../../core/server-clock.js';

const folder = resolve(import.meta.dirname, '../../utils/__fixtures__');
const recordings = readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => [name, JSON.parse(readFileSync(resolve(folder, name), 'utf8'))])
    .filter(([, file]) => file.ticks?.some((tick) => tick?.type === 'new_battle'));

/** Where to stop and read: every battle boundary, the tick before it, and a few points inside fights */
function cuts(ticks) {
    const at = new Set([ticks.length]);
    ticks.forEach((tick, index) => {
        if (tick.type === 'new_battle') {
            at.add(index);
            at.add(index + 1);
        }
        if (index % 97 === 0) at.add(index);
    });
    return [...at].filter((n) => n > 0 && n <= ticks.length).sort((a, b) => a - b);
}

const context = { zoneHrid: null, difficultyTier: 0, loadout: null };

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    resetServerClock();
    game.abilityDetailMap = {};
    replayCheck.disable();
});

afterEach(() => vi.useRealTimers());

describe('resuming the replay of a growing recording', () => {
    test('the repo has recordings to prove it on', () => {
        expect(recordings.length).toBeGreaterThan(8);
    });

    test.each(recordings)('%s reads the same as a replay from the start at every cut', (_name, fixture) => {
        for (const length of cuts(fixture.ticks)) {
            const file = { ...fixture, combatZone: null, ticks: fixture.ticks.slice(0, length) };
            // The game-rules mark is added on top of the replay, and is not what this compares
            const { rules: _rules, ...resumed } = replayCheck.observationFrom(file) ?? {};
            const whole = observeRecording(file, context);
            if (whole === null) {
                expect(replayCheck.observationFrom(file)).toBe(null);
                continue;
            }
            // Each call takes its own stamp
            expect({ ...resumed, recordedAt: 0 }).toEqual({ ...whole, recordedAt: 0 });
        }
    });

    const [, sample] = recordings.find(([name]) => name === 'combat-run.json');
    const fileOf = (ticks) => ({ ...sample, combatZone: null, ticks: [...ticks] });
    /** How many ticks the last read took from the recording */
    const readBy = (ticks) => {
        let reads = 0;
        const counted = ticks.map(
            (tick) =>
                new Proxy(tick, {
                    get: (target, key) => {
                        if (key === 'payload') reads += 1;
                        return target[key];
                    },
                })
        );
        return { counted, reads: () => reads };
    };

    test('a second read of the same ticks replays none of them', () => {
        const { counted, reads } = readBy(sample.ticks);
        const first = replayCheck.observationFrom(fileOf(counted));
        const afterFirst = reads();
        const second = replayCheck.observationFrom(fileOf(counted));

        expect(afterFirst).toBeGreaterThan(0);
        expect(reads()).toBe(afterFirst);
        expect(second.fights).toEqual(first.fights);
        // Nothing inside one observation is the other's: the held fights are copied out
        const objectsIn = (value, into = new Set()) => {
            if (value && typeof value === 'object') {
                into.add(value);
                Object.values(value).forEach((child) => objectsIn(child, into));
            }
            return into;
        };
        const mine = objectsIn(first);
        expect([...objectsIn(second)].filter((object) => mine.has(object) && object !== sample.loadout)).toEqual([]);
    });

    test('a different recording, new ability data or a moved server clock starts over', () => {
        const { counted, reads } = readBy(sample.ticks);
        replayCheck.observationFrom(fileOf(counted));
        const once = reads();

        replayCheck.observationFrom(fileOf(counted.slice(1)));
        const shifted = reads();
        expect(shifted).toBeGreaterThan(once);

        game.abilityDetailMap = {};
        replayCheck.observationFrom(fileOf(counted.slice(1)));
        expect(reads()).toBeGreaterThan(shifted);
        const before = reads();
        const moved = fileOf(counted.slice(1));
        learnServerClock(Date.now() + 3_600_000);
        const { rules: _rules, ...resumed } = replayCheck.observationFrom(moved);
        expect(reads()).toBeGreaterThan(before);
        expect({ ...resumed, recordedAt: 0 }).toEqual({ ...observeRecording(moved, context), recordedAt: 0 });
    });
});
