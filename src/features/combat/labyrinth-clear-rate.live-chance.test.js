/** @vitest-environment happy-dom */

/**
 * The live clear chance over whole recorded labyrinth fights, fed through the module's own
 * `new_battle` / `battle_updated` handlers, and over the ways a fight can be joined late.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import recorded from '../../utils/__fixtures__/labyrinth-live-fights.json';
import { resetServerClock, learnServerClock } from '../../core/server-clock.js';

const settings = vi.hoisted(() => ({ labyrinthLiveCombatSim: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn((key) => settings[key] ?? true),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: vi.fn(() => () => {}),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        characterData: null,
        battleData: null,
        battleDataReceivedAt: null,
        getInitClientData: () => null,
        getCurrentCharacterId: () => 1,
        getCurrentActions: () => [{ actionHrid: '/actions/labyrinth/explore', isDone: false, ordinal: 1 }],
        getActionDetails: () => ({ type: '/action_types/labyrinth' }),
    },
}));

const { default: labyrinthClearRate } = await import('./labyrinth-clear-rate.js');
const { default: dataManager } = await import('../../core/data-manager.js');

const [salamander, siren, dryad, mimic] = recorded.fights;

/** What the readout says, without the seconds left */
const shown = () => (document.querySelector('.mwi-labyrinth-live-combat')?.textContent || '').trim();
const chance = () => shown().replace(/ \|.*/, ']');

const unit = (max, [cHP, atkCounter, dmgCounter]) => ({ cHP, mHP: max, atkCounter, dmgCounter });
const tickMessage = (fight, [, player, monster]) => ({
    type: 'battle_updated',
    battleId: 1,
    pMap: player ? { 0: unit(fight.playerMaxHp, player) } : {},
    mMap: monster ? { 0: unit(fight.monsterMaxHp, monster) } : {},
});

/** The `new_battle` the server sends: at the start, or again after a reload with the state it has reached */
function battleMessage(fight, { player = [fight.playerMaxHp, 1, 0], monster = [fight.monsterMaxHp, 1, 0] } = {}) {
    const side = (max, [hp, swings, splats]) => ({
        currentHitpoints: hp,
        maxHitpoints: max,
        attackAttemptCounter: swings,
        damageSplatCounter: splats,
    });
    return {
        type: 'new_battle',
        battleId: 1,
        players: [side(fight.playerMaxHp, player)],
        monsters: [{ ...side(fight.monsterMaxHp, monster), hrid: fight.monsterHrid, spawnTime: fight.spawnTime }],
    };
}

/** Feed the fight's ticks after `from` ms, up to `to`; returns the readout at each whole mark in `marks` (s) */
function play(fight, { from = -1, to = Infinity, marks = [] } = {}) {
    const read = {};
    const left = [...marks];
    for (const row of fight.ticks) {
        if (row[0] <= from || row[0] > to) continue;
        while (left.length && row[0] > left[0] * 1000) read[left.shift()] = chance();
        vi.setSystemTime(fight.receivedAt + row[0]);
        labyrinthClearRate.onBattleUpdated(tickMessage(fight, row));
    }
    return read;
}

/** The state a fight had reached, as a repeated `new_battle` states it */
function stateAt(fight, ms) {
    const state = { player: [fight.playerMaxHp, 1, 0], monster: [fight.monsterMaxHp, 1, 0] };
    for (const [at, player, monster] of fight.ticks) {
        if (at > ms) break;
        if (player) state.player = player;
        if (monster) state.monster = monster;
    }
    return state;
}

function start(fight) {
    vi.setSystemTime(fight.receivedAt);
    labyrinthClearRate.onNewBattle(battleMessage(fight));
}

/** The room calculator's figure for the room, or null while it has not been simulated */
function simulated(value) {
    vi.spyOn(labyrinthClearRate, 'roomForecast').mockReturnValue(value === null ? null : { clearChance: value });
}

beforeEach(() => {
    vi.useFakeTimers();
    settings.labyrinthLiveCombatSim = false;
    document.body.innerHTML =
        '<div class="Header_actionName_x"><div class="Header_displayName_x">Labyrinth - Room Lv.40</div></div>';
    labyrinthClearRate.clearLiveCombat();
    labyrinthClearRate._fight = null;
    vi.spyOn(labyrinthClearRate, 'liveRoomContext').mockImplementation(() => ({
        monsterHrid: labyrinthClearRate._fight?.monsterHrid,
        roomLevel: 40,
    }));
    simulated(null);
});

afterEach(() => {
    labyrinthClearRate.clearLiveCombat();
    labyrinthClearRate._fight = null;
    labyrinthClearRate._replay = null;
    Object.assign(dataManager, { characterData: null, battleData: null, battleDataReceivedAt: null });
    resetServerClock();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('recorded fights', () => {
    const marks = [10, 20, 40, 60, 90];
    const run = (fight, value) => {
        simulated(value);
        start(fight);
        return play(fight, { marks });
    };
    const low = (text) => Number(/(\d+)/.exec(text)[1]);

    test('a monster nothing has landed on for 40 seconds, in a room mostly won, is not called lost', () => {
        const read = run(salamander, salamander.simulated);
        expect(salamander.cleared).toBe(true);
        for (const mark of [10, 20]) expect(low(read[mark])).toBeGreaterThanOrEqual(30);
        expect(read[40]).not.toMatch(/<5%|~0%/);
        expect(read[60]).toBe('[Clear >95%]');
    });

    test('one early blow does not call a hopeless room won', () => {
        const read = run(dryad, dryad.simulated);
        expect(dryad.cleared).toBe(false);
        for (const mark of marks) expect(low(read[mark])).toBeLessThanOrEqual(15);
    });

    test('a slow opening in a room that is nearly always cleared reads as one', () => {
        const read = run(mimic, mimic.simulated);
        expect(mimic.cleared).toBe(true);
        for (const mark of [10, 20]) expect(low(read[mark])).toBeGreaterThanOrEqual(90);
    });

    test('a monster never hit reads under 5%, and never a flat 0% while the fight runs', () => {
        const read = run(siren, siren.simulated);
        for (const mark of marks) expect(read[mark]).toBe('[Clear <5%]');
    });

    test('without a simulated chance the first half minute is a range, and nothing is ever 0% or 100%', () => {
        for (const fight of recorded.fights) {
            labyrinthClearRate._fight = null;
            const read = run(fight, null);
            for (const mark of [10, 20]) expect(read[mark]).toMatch(/^\[Clear \d+–\d+%\?\]$/);
            for (const text of Object.values(read)) expect(text).not.toMatch(/~0%|~100%/);
        }
    });

    test('without one, a monster barely touched after 40 seconds is still a range: this one was won', () => {
        const read = run(salamander, null);
        expect(read[40]).toBe('[Clear 0–25%?]');
        expect(read[60]).toMatch(/^\[Clear [~>]\d+%\]$/);
    });

    test('a fight that runs out of time reads under 5% to its last tick, then the readout comes down', () => {
        run(siren, siren.simulated);
        expect(chance()).toBe('[Clear <5%]');
        vi.advanceTimersByTime(5000);
        expect(document.querySelector('.mwi-labyrinth-live-combat')).toBeNull();
    });

    test('with the room calculator never started there is no simulated chance, and nothing breaks', () => {
        labyrinthClearRate.roomForecast.mockRestore();
        start(mimic);
        play(mimic, { to: 12_000 });
        expect(labyrinthClearRate._fight.prior).toBeUndefined();
        expect(shown()).toMatch(/\d+–\d+%\?/);
    });

    test('a fight that is over reads 100% on a kill and 0% on a death', () => {
        run(mimic, mimic.simulated);
        labyrinthClearRate._liveCombatDrawnAt = 0; // past the once-a-second draw throttle
        labyrinthClearRate.onBattleUpdated(tickMessage(mimic, mimic.ticks.at(-1)));
        expect(shown()).toContain('Clear ~100%');

        labyrinthClearRate.clearLiveCombat();
        start(mimic);
        play(mimic, { to: 20_000 });
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate.onBattleUpdated(tickMessage(mimic, [0, [0, 40, 20], null]));
        expect(shown()).toContain('Clear ~0%');
    });

    test('a simulated chance that lands during the fight is taken up, one for another monster is not', () => {
        start(mimic);
        labyrinthClearRate.liveRoomContext.mockReturnValue({ monsterHrid: '/monsters/other', roomLevel: 40 });
        simulated(0.99);
        play(mimic, { to: 10_000 });
        expect(shown()).toMatch(/\d+–\d+%\?/);
        labyrinthClearRate.liveRoomContext.mockReturnValue({ monsterHrid: mimic.monsterHrid, roomLevel: 40 });
        play(mimic, { from: 10_000, to: 14_000 });
        expect(chance()).toBe('[Clear >95%]');
    });

    test('a forecast the sim could not run counts as none', () => {
        labyrinthClearRate.roomForecast.mockReturnValue({ clearChance: 0, failed: true });
        start(mimic);
        play(mimic, { to: 12_000 });
        expect(shown()).toMatch(/\d+–\d+%\?/);
    });
});

describe('a fight joined in progress', () => {
    const JOIN = 70_000;
    const secondsLeft = () => Number(/(\d+)s left/.exec(shown())?.[1]);
    const login = (fight, ms) => new Date(Date.parse(fight.spawnTime) + ms).toISOString();

    test('the battle sent again after a reload keeps the time already spent', () => {
        dataManager.characterData = { currentTimestamp: login(dryad, JOIN - 300) };
        vi.setSystemTime(dryad.receivedAt + JOIN);
        labyrinthClearRate.onNewBattle(battleMessage(dryad, stateAt(dryad, JOIN)));
        play(dryad, { from: JOIN, to: JOIN + 10_000 });
        // 80 s in: 40 left, where a fresh timer would say 110
        expect(secondsLeft()).toBeGreaterThanOrEqual(39);
        expect(secondsLeft()).toBeLessThanOrEqual(42);
        // The whole fight is measured, not the ten seconds since the reload
        expect(document.querySelector('.mwi-labyrinth-live-combat').title).toMatch(/Kill in ~[12]\d\ds/);
    });

    test('a readout wired after that battle arrived reads its start from the one dataManager holds', () => {
        Object.assign(dataManager, {
            characterData: { currentTimestamp: login(dryad, JOIN - 300) },
            battleData: battleMessage(dryad, stateAt(dryad, JOIN)),
            battleDataReceivedAt: dryad.receivedAt + JOIN,
        });
        play(dryad, { from: JOIN + 2000, to: JOIN + 10_000 });
        expect(secondsLeft()).toBeGreaterThanOrEqual(39);
        expect(secondsLeft()).toBeLessThanOrEqual(42);
    });

    test('with the start unknown no chance and no timer are quoted, and no replay runs', () => {
        settings.labyrinthLiveCombatSim = true;
        const replay = vi.spyOn(labyrinthClearRate, 'simulateFromHere').mockResolvedValue(null);
        simulated(0.9);
        vi.setSystemTime(mimic.receivedAt + 9000);
        labyrinthClearRate.onNewBattle(battleMessage(mimic, stateAt(mimic, 9000)));
        play(mimic, { from: 9000, to: 24_000 });
        expect(shown()).toBe('[Clear …]');
        expect(document.querySelector('.mwi-labyrinth-live-combat').title).toContain('room timer is unknown');
        expect(replay).not.toHaveBeenCalled();
    });

    test('with the start unknown, a monster not touched since is no verdict either', () => {
        vi.setSystemTime(siren.receivedAt + 60_000);
        labyrinthClearRate.onNewBattle(battleMessage(siren, stateAt(siren, 60_000)));
        play(siren, { from: 60_000 });
        expect(shown()).toBe('[Clear …]');
    });

    test('a monster at full health is not a fight that just began', () => {
        play(siren, { from: 60_000, to: 70_000 });
        expect(secondsLeft()).toBeNaN();
    });

    test('a fight whose start sat in a frozen tab is timed from when it spawned', () => {
        // The device clock was learned from an earlier room: 80 ms of trip
        const spawned = Date.parse(mimic.spawnTime);
        learnServerClock(spawned - 60_000, spawned - 60_000 + 80);
        vi.setSystemTime(mimic.receivedAt + 15_000);
        labyrinthClearRate.onNewBattle(battleMessage(mimic));
        play(mimic, { from: 15_000, to: 20_000 });
        expect(secondsLeft()).toBeGreaterThanOrEqual(99);
        expect(secondsLeft()).toBeLessThanOrEqual(102);
    });

    test('a device clock far off the server leaves a fresh fight its full timer', () => {
        const skew = 40_000;
        vi.setSystemTime(mimic.receivedAt + skew);
        labyrinthClearRate.onNewBattle(battleMessage(mimic));
        vi.setSystemTime(mimic.receivedAt + skew + 7000);
        labyrinthClearRate.onBattleUpdated(tickMessage(mimic, [0, [1200, 5, 2], [1100, 3, 2]]));
        expect(secondsLeft()).toBe(113);
    });
});
