/**
 * With no freeze the clock counts what it counted before it learned about backlogs: the totals
 * here were taken from that version, recording by recording, and none of them may reach the
 * backlog estimate.
 */

import { describe, test, expect } from 'vitest';
import { advanceFightClock, newFightClock, noteFightStart } from './fight-clock.js';

const recordings = import.meta.glob('./__fixtures__/*.json', { eager: true, import: 'default' });

function run(recording) {
    const clock = newFightClock();
    let total = 0;
    let retracted = 0;
    let estimated = false;
    for (const [index, tick] of recording.ticks.entries()) {
        const at = tick.at ?? recording.ticks.slice(index).find((later) => later.at !== undefined)?.at ?? 0;
        if (tick.type === 'new_battle') noteFightStart(clock, tick.payload, 1_000_000 + at);
        if (tick.type !== 'battle_updated') continue;
        const { ms, stallGap } = advanceFightClock(clock, tick.payload, 1_000_000 + at);
        total += ms;
        if (stallGap) retracted += 1;
        estimated ||= clock.run?.estimating === true;
    }
    return { total, retracted, estimated };
}

const EXPECTED = {
    './__fixtures__/combat-dungeon.json': 58957,
    './__fixtures__/combat-echo.json': 74794,
    './__fixtures__/combat-five.json': 144265,
    './__fixtures__/combat-insanity-bleed.json': 14553,
    './__fixtures__/combat-insanity-magic.json': 58960,
    './__fixtures__/combat-party-echo.json': 41241,
    './__fixtures__/combat-party-parry.json': 23847,
    './__fixtures__/combat-party-reflect.json': 66859,
    './__fixtures__/combat-party.json': 94251,
    './__fixtures__/combat-refresh.json': 46775,
    './__fixtures__/combat-retribution-recast.json': 31111,
    './__fixtures__/combat-run.json': 67041,
    './__fixtures__/combat-spike-shell-recast.json': 36136,
    './__fixtures__/labyrinth-pyre-hunter-bleed.json': 409727,
};

describe('a session with no freeze', () => {
    const names = Object.keys(recordings).filter((name) => recordings[name].ticks);

    test.each(names)('%s', (name) => {
        expect(run(recordings[name])).toEqual({ total: EXPECTED[name], retracted: 0, estimated: false });
    });
});
