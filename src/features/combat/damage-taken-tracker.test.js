/**
 * @vitest-environment happy-dom
 *
 * The tracker, over a session that starts in the wrong place.
 *
 * `utils/damage-taken.js` is tested on its own and replayed against a real
 * fight. What is left for the tracker is the bookkeeping around it, and the case
 * worth a test is a page reloaded mid-battle: no `new_battle` ever arrives for
 * the fight in progress, so nothing knows what it is fighting and everything it
 * does is filed under "Unknown Enemy" until the next fight begins.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const listeners = vi.hoisted(() => ({}));

vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => ({}) } }));
const labFight = vi.hoisted(() => ({ on: true }));
vi.mock('./labyrinth-activity.js', () => ({ isLabyrinthFightActive: () => labFight.on }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] = handler),
        off: (type) => delete listeners[type],
    },
}));

const tracker = await import('./damage-taken-tracker.js');

/**
 * The battle panel the game draws, which is where the names still are.
 * @param {Array<{name: string, hp: number, max: number}>} monsters - What to draw
 */
function drawPanel(monsters) {
    const tiles = monsters
        .map(
            (monster) =>
                `<div><div>${monster.name}</div><div>${monster.hp}/${monster.max}</div>` +
                `<div>${monster.max}/${monster.max}</div><div>Auto Attack</div></div>`
        )
        .join('');

    document.body.innerHTML = `<div class="BattlePanel_monstersArea__aB1">
        <div class="BattlePanel_combatUnitGrid__x9">${tiles}</div>
    </div>`;
}

/**
 * A tick, from the parts that matter.
 * @param {Object} players - Index → {hp, dmg}
 * @param {Object} monsters - Index → {hp}
 * @param {number} battleId - Which fight this is
 */
function tick(players, monsters, battleId = 1) {
    const pMap = {};
    for (const [index, p] of Object.entries(players)) pMap[index] = { cHP: p.hp, dmgCounter: p.dmg ?? 0 };

    const mMap = {};
    for (const [index, m] of Object.entries(monsters)) mMap[index] = { cHP: m.hp, cMP: 100, dmgCounter: 0 };

    listeners.battle_updated({ battleId, pMap, mMap });
}

beforeEach(() => {
    tracker.default.initialize();
    document.body.innerHTML = '';
});

afterEach(() => {
    tracker.default.cleanup();
    document.body.innerHTML = '';
});

describe('a session that began mid-fight', () => {
    test('the monsters are named from what the game is drawing', () => {
        // No `new_battle` will ever arrive for this fight, so without this every
        // hit of it lands under Unknown Enemy — which is what both this panel
        // and MCS's used to show after a reload
        drawPanel([{ name: 'Veyes', hp: 2395, max: 2395 }]);

        tick({ 0: { hp: 500, dmg: 3 } }, { 0: { hp: 2395 } });
        tick({ 0: { hp: 420, dmg: 4 } }, { 0: { hp: 2395 } });

        const enemies = tracker.takenBreakdown().enemies;
        expect(enemies.map((enemy) => enemy.name)).toEqual(['Veyes']);
        expect(enemies[0].damage).toBe(80);
    });

    test('a wave arriving one monster at a time is named all the way through', () => {
        // `mMap` is a delta, so the second monster of a wave may not report for
        // several ticks. Reading the panel only while the map was empty named
        // the first monster and left the rest of the wave Unknown for the whole
        // fight — which on a recorded refresh cost exactly one hit.
        drawPanel([
            { name: 'Veyes', hp: 2395, max: 2395 },
            { name: 'Eye', hp: 2035, max: 2035 },
        ]);

        // Two ticks that mention only the Veyes, then two that mention only the Eye
        tick({ 0: { hp: 500, dmg: 3 } }, { 0: { hp: 2395 } });
        tick({ 0: { hp: 480, dmg: 4 } }, { 0: { hp: 2395 } });
        tick({ 0: { hp: 480, dmg: 4 } }, { 1: { hp: 2035 } });
        tick({ 0: { hp: 400, dmg: 5 } }, { 1: { hp: 2035 } });

        const names = tracker.takenBreakdown().enemies.map((enemy) => enemy.name);
        expect(names).not.toContain('Unknown Enemy');
        expect(names).toContain('Eye');
    });

    test('with no panel to read it says Unknown Enemy, as before', () => {
        tick({ 0: { hp: 500, dmg: 3 } }, { 0: { hp: 2395 } });
        tick({ 0: { hp: 420, dmg: 4 } }, { 0: { hp: 2395 } });

        expect(tracker.takenBreakdown().enemies[0].name).toBe('Unknown Enemy');
    });

    test('once a battle is announced the payload wins over the panel', () => {
        // The panel is a recovery, not a source. A stale one left on screen must
        // never override what the game just said it spawned.
        drawPanel([{ name: 'Veyes', hp: 2395, max: 2395 }]);
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye', hrid: '/monsters/eye' } },
        });

        tick({ 0: { hp: 500, dmg: 3 } }, { 0: { hp: 2395 } }, 2);
        tick({ 0: { hp: 420, dmg: 4 } }, { 0: { hp: 2395 } }, 2);

        expect(tracker.takenBreakdown().enemies[0].name).toBe('Eye');
    });

    test('the recovered fight is not filed under a wave', () => {
        // Half a battle is not the composition that was fought, and counting it
        // as one would make that wave's per-encounter average wrong from then on
        drawPanel([{ name: 'Veyes', hp: 2395, max: 2395 }]);

        tick({ 0: { hp: 500, dmg: 3 } }, { 0: { hp: 2395 } });
        tick({ 0: { hp: 420, dmg: 4 } }, { 0: { hp: 2395 } });

        expect(tracker.takenBreakdown().waves).toEqual([]);
    });
});

describe('a labyrinth run held as one session', () => {
    test('a new room does not reset the session, even though its combatStartTime differs', () => {
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });

        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
            combatStartTime: 'room1',
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } });

        // A different room, a different combatStartTime — outside a labyrinth
        // this is a new session and the 80 above would be gone
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Wolf' } },
            combatStartTime: 'room2',
        });
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } }, 2);
        tick({ 0: { hp: 380, dmg: 2 } }, { 0: { hp: 2000 } }, 2);

        expect(tracker.takenBreakdown().players[0].damage).toBe(120);
    });

    test('isActive going false ends the run and the next room starts a fresh session', () => {
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
            combatStartTime: 'room1',
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } });

        listeners.labyrinth_updated({ labyrinth: { isActive: false } });
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Wolf' } },
            combatStartTime: 'afterwards',
        });

        expect(tracker.takenBreakdown().players[0].damage).toBe(0);
    });

    test('a regular zone fought while the run stays open is its own session', () => {
        // The run is still `isActive` after the character walks out to fight Fly
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
            combatStartTime: 'room1',
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } });

        labFight.on = false;
        try {
            listeners.new_battle({
                players: { 0: { name: 'You' } },
                monsters: { 0: { name: 'Fly' } },
                combatStartTime: 'zone',
            });
            expect(tracker.takenBreakdown().players[0].damage).toBe(0);
        } finally {
            labFight.on = true;
        }
    });
});

/**
 * The per-fight, per-slot fold behind the enemy tiles' outgoing line.
 *
 * The session tally already answers "what is hurting the party" by name; a
 * tile is a slot in this fight, and the cases worth testing are the two ways a
 * slot figure could lie — a hit two monsters could have landed filed on one of
 * their tiles, and last fight's damage worn by this fight's monster.
 */
describe('what each slot is doing to the party this fight', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
    });

    afterEach(() => vi.useRealTimers());

    test('a hit pinned to one slot lands on that slot, with a rate', () => {
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye', hrid: '/monsters/eye' } },
        });

        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 1000);
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } });

        const fight = tracker.battleTakenBreakdown();
        expect(fight.enemies['0'].damage).toBe(80);
        expect(fight.enemies['0'].dps).toBeCloseTo(80);
    });

    test('a hit either of two monsters could have landed goes on neither tile', () => {
        // "An Eye hit you" is a fine answer for a name and no answer at all
        // for a tile — filing it on one of them would move damage between
        // tiles and then be read as evidence about which monster is dangerous
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' }, 1: { name: 'Eye' } },
        });

        // Both monsters attack on the same tick: two candidates
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 }, 1: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 1000);
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 }, 1: { hp: 2000 } });

        expect(tracker.battleTakenBreakdown().enemies).toEqual({});
        // The session tally still counts it — the name was unambiguous
        expect(tracker.takenBreakdown().enemies[0].damage).toBe(80);
    });

    test('a new battle starts the fold from nothing', () => {
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 1000);
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2000 } });
        expect(tracker.battleTakenBreakdown().enemies['0'].damage).toBe(80);

        // Last fight's slot 0 was a different monster
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Veyes' } },
        });
        expect(tracker.battleTakenBreakdown().enemies).toEqual({});
    });

    test('a party member who leaves does not haunt the table, and their slot is not inherited', () => {
        // Player 0 fights alongside a partner in slot 1, then leaves; a
        // different character joins and is dealt slot 0 in the next battle.
        // Without a roster check the tally is still keyed by slot, so the new
        // arrival's row would open already carrying the last person's damage,
        // and the departed member would keep a row of their own forever.
        listeners.new_battle({
            players: { 0: { name: 'Alice' }, 1: { name: 'Bob' } },
            monsters: { 0: { name: 'Eye' } },
            combatStartTime: 't1',
        });
        tick({ 0: { hp: 500, dmg: 0 }, 1: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        tick({ 0: { hp: 420, dmg: 1 }, 1: { hp: 400, dmg: 1 } }, { 0: { hp: 2000 } });

        let players = tracker.takenBreakdown().players;
        expect(players.map((p) => p.name).sort()).toEqual(['Alice', 'Bob']);
        expect(players.find((p) => p.name === 'Alice').damage).toBe(80);

        // Alice leaves; Carol takes over slot 0 in a fresh session
        listeners.new_battle({
            players: { 0: { name: 'Carol' } },
            monsters: { 0: { name: 'Veyes' } },
            combatStartTime: 't2',
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } }, 2);
        tick({ 0: { hp: 470, dmg: 1 } }, { 0: { hp: 2000 } }, 2);

        players = tracker.takenBreakdown().players;
        expect(players.map((p) => p.name)).toEqual(['Carol']);
        expect(players[0].damage).toBe(30);
    });

    test('a stall inside one fight keeps its damage in the totals and out of the rate', () => {
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
        });

        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 5000);
        tick({ 0: { hp: 450, dmg: 1 } }, { 0: { hp: 2000 } });
        // A minute with nothing heard, then one more hit lands in the same fight
        vi.setSystemTime(Date.now() + 60_000);
        tick({ 0: { hp: 400, dmg: 2 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 1000);
        tick({ 0: { hp: 350, dmg: 3 } }, { 0: { hp: 2000 } });

        const fight = tracker.battleTakenBreakdown();
        // All three hits are real damage; the one after the minute is not timed: 100 damage over 6 s
        expect(fight.enemies['0'].damage).toBe(150);
        expect(fight.enemies['0'].dps).toBeCloseTo(100 / 6);
        const you = tracker.takenBreakdown().players[0];
        expect(you.damage).toBe(150);
        expect(you.hits).toBe(3);
        expect(tracker.takenBreakdown().seconds).toBeCloseTo(6);
    });

    test('a stalled frame that kills the player still counts its damage', () => {
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 8000);
        tick({ 0: { hp: 0, dmg: 1 } }, { 0: { hp: 2000 } });
        const you = tracker.takenBreakdown().players[0];
        expect(you.damage).toBe(500);
    });

    test('the first tick after a new battle is kept whatever the wait before it', () => {
        listeners.new_battle({ players: { 0: { name: 'You' } }, monsters: { 0: { name: 'Eye' } } });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 30_000);
        listeners.new_battle({ players: { 0: { name: 'You' } }, monsters: { 0: { name: 'Eye' } } });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 1000);
        tick({ 0: { hp: 450, dmg: 1 } }, { 0: { hp: 2000 } });
        expect(tracker.battleTakenBreakdown().enemies['0'].damage).toBe(50);
    });

    test('too little of a fight gives damage and no rate', () => {
        listeners.new_battle({
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye' } },
        });

        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } });
        vi.setSystemTime(Date.now() + 200);
        tick({ 0: { hp: 460, dmg: 1 } }, { 0: { hp: 2000 } });

        const fight = tracker.battleTakenBreakdown();
        expect(fight.enemies['0'].damage).toBe(40);
        expect(fight.enemies['0'].dps).toBeNull();
    });
});

describe('name recovery after a reload', () => {
    test('the panel is read until the slots are named and not again, with the same figures', () => {
        // Three in the party against two of the same monster
        drawPanel([
            { name: 'Eye', hp: 2035, max: 2035 },
            { name: 'Eye', hp: 2035, max: 2035 },
        ]);
        const reads = vi.spyOn(document, 'querySelector');
        const panelReads = () => reads.mock.calls.filter(([selector]) => selector.includes('monstersArea')).length;
        const party = (hp) => ({ 0: { hp, dmg: 0 }, 1: { hp: 1000, dmg: 0 }, 2: { hp: 1000, dmg: 0 } });

        // Only the first monster is mentioned at first; the second arrives later and is still named
        tick(party(1000), { 0: { hp: 2035 } });
        tick(party(1000), { 0: { hp: 2035 } });
        tick(party(1000), { 1: { hp: 2035 } });
        for (let i = 0; i < 100; i += 1) tick(party(1000), { 0: { hp: 2000 }, 1: { hp: 2000 } });

        expect(panelReads()).toBe(2);
        expect(tracker.takenBreakdown().enemies.every((enemy) => enemy.name !== 'Unknown Enemy')).toBe(true);
        reads.mockRestore();
    });
});

describe('a battle whose new_battle never arrived', () => {
    test('is named from the panel, not after the last fight’s monsters', () => {
        listeners.new_battle({
            players: { 0: { name: 'You', currentHitpoints: 500 } },
            monsters: { 0: { name: 'Eye', currentHitpoints: 2000 } },
        });
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } }, 1);

        drawPanel([{ name: 'Veyes', hp: 2395, max: 2395 }]);
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2395 } }, 2);
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2395 } }, 2);

        const run = tracker.takenBreakdown();
        expect(run.enemies.map((enemy) => enemy.name)).toEqual(['Veyes']);
        // Its damage is not filed under the last wave either
        expect(run.waves.map((wave) => wave.damage ?? 0)).toEqual(run.waves.map(() => 0));
    });
});

describe('a battle whose new_battle never arrived, after rooms on one battle id', () => {
    test('is named from the panel', () => {
        const room = (name) =>
            listeners.new_battle({
                players: { 0: { name: 'You', currentHitpoints: 500 } },
                monsters: { 0: { name, currentHitpoints: 2000 } },
            });
        for (const name of ['Eye', 'Fly']) {
            room(name);
            tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2000 } }, 1);
        }

        drawPanel([{ name: 'Veyes', hp: 2395, max: 2395 }]);
        tick({ 0: { hp: 500, dmg: 0 } }, { 0: { hp: 2395 } }, 2);
        tick({ 0: { hp: 420, dmg: 1 } }, { 0: { hp: 2395 } }, 2);

        expect(tracker.takenBreakdown().enemies.map((enemy) => enemy.name)).toEqual(['Veyes']);
    });
});
