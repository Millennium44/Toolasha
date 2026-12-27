/**
 * @vitest-environment happy-dom
 *
 * The Time to Level tile, and the target it is supposed to follow.
 *
 * The row has two jobs and they conflict: on its own it reports whichever skill
 * is going up fastest, and once a target has been chosen in the Combat Level
 * panel it must report that instead. Getting the precedence wrong is not a
 * visible error — the tile goes on showing a true and useless number, and the
 * selector that was supposed to drive it looks broken.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ skills: [], table: [], dmHandlers: {}, actions: [], actionDetails: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => game.skills,
        getInitClientData: () => ({ levelExperienceTable: game.table }),
        on: (event, handler) => {
            // Every listener, as the real bus keeps them: this row and the Combat Level panel both hear a switch
            const earlier = game.dmHandlers[event];
            game.dmHandlers[event] = (payload) => {
                earlier?.(payload);
                handler(payload);
            };
        },
        off: () => {},
        getCurrentCharacterId: () => 'char1',
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => game.actionDetails[hrid],
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: { getJSON: async () => null, setJSON: async () => {} },
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    markPanelInteracted: () => {},
}));

vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({
        totalWisdom: 0,
        charmExperience: 0,
        charmBreakdown: [],
        totalMultiplier: 1,
    }),
}));

const { select, clearSelection } = await import('../ui/combat-level-panel.js');
const { trainingSkill } = await import('./skill-ttl-row.js');
const { registeredRows } = await import('../../utils/overlay-rows.js');

const ttlRow = registeredRows().find((row) => row.key === 'timeToLevel');

const BUILD = { stamina: 110, intelligence: 100, attack: 129, defense: 120, melee: 134, ranged: 107, magic: 106 };

function experienceTable() {
    const table = [0, 0];
    for (let level = 2; level <= 200; level++) {
        table[level] = table[level - 1] + Math.round(1000 * Math.pow(1.09, level - 1));
    }
    return table;
}

function character() {
    game.table = experienceTable();
    game.skills = Object.entries(BUILD).map(([name, level]) => ({
        skillHrid: `/skills/${name}`,
        level,
        experience: game.table[level],
    }));
}

function grant(name, amount) {
    game.skills.find((skill) => skill.skillHrid === `/skills/${name}`).experience += amount;
}

/** Draw the row and read it back */
function draw() {
    const container = document.createElement('div');
    ttlRow.render(container);
    return container.textContent;
}

/**
 * Let five minutes pass the way they do with the overlay up: a redraw every five
 * seconds, so no interval is a sampling gap (a first gain across a gap is
 * deliberately not measured; see skill-history.js).
 * @param {Object<string, number>} [gains] - Skill → experience over the five minutes, paid in five equal gains
 */
function elapseFiveMinutes(gains = {}) {
    const scratch = document.createElement('div');
    for (let step = 0; step < 60; step += 1) {
        vi.setSystemTime(Date.now() + 5 * 1000);
        if (step % 12 === 0) for (const [name, amount] of Object.entries(gains)) grant(name, amount / 5);
        ttlRow.render(scratch);
    }
}

/** Give the row two readings far enough apart to measure a rate from */
function train(name, amount) {
    draw();
    elapseFiveMinutes({ [name]: amount });
    return draw();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T12:00:00Z'));
    character();
    game.actions = [];
    game.actionDetails = {};
    clearSelection();
    // The row's experience samples live in a module-level history, and `train()`
    // pushes the clock five minutes forward — so the next test, which resets the
    // clock, starts with readings stamped in its own future and measures no rate
    // at all. character_switching is the row's own hook for dropping them.
    game.dmHandlers.character_switching?.();
});

afterEach(() => {
    clearSelection();
    vi.useRealTimers();
});

describe('with no target chosen', () => {
    test('it reports the skill going up fastest, as it always did', () => {
        // The level being worked towards, not the one already held: the time
        // beside it is time until that number
        expect(train('melee', 1000000)).toContain('Melee 135');
    });

    test('a slow fight that pays in lumps is timed over the fight, not over the seconds since it paid', () => {
        draw();
        // Nine and a half minutes of fighting, the payment, and half a minute more
        const tick = (seconds) => {
            for (let step = 0; step < seconds / 5; step += 1) {
                vi.setSystemTime(Date.now() + 5000);
                draw();
            }
        };
        tick(570);
        grant('melee', 1_000_000);
        tick(30);

        // A million in ten minutes
        expect(trainingSkill().xpPerHour).toBeCloseTo(6_000_000, -1);
    });

    test('nothing measurable yet draws nothing rather than a guess', () => {
        expect(draw()).toBe('');
    });
});

describe('with a target chosen in the panel', () => {
    test('it follows the choice rather than the fastest skill', () => {
        // The reported bug: choosing Defense left the tile reporting Melee
        train('melee', 1000000);

        select({ skill: 'defense', level: 121, focus: 'defense' });
        const drawn = draw();

        expect(drawn).toContain('Defense 121');
        expect(drawn).not.toContain('Melee');
    });

    test('a target several levels off is the number on the tile', () => {
        train('melee', 1000000);
        select({ skill: 'defense', level: 130, focus: 'defense' });

        expect(draw()).toContain('Defense 130');
    });

    test('no arrow, because it cost the number it was introducing', () => {
        // "Defense → 130:" ellipsised to "Defense → 1…" on a tile this narrow
        train('melee', 1000000);
        select({ skill: 'defense', level: 130, focus: 'defense' });

        expect(draw()).not.toContain('→');
    });

    test('a skill nothing is pointed at says so rather than inventing a time', () => {
        train('melee', 1000000);
        select({ skill: 'magic', level: 110 });

        const container = document.createElement('div');
        ttlRow.render(container);
        expect(container.textContent).toContain('Magic');
        expect(container.textContent).toContain('—');
        expect(container.title).toContain('Nothing is pointed at this skill');
    });

    test('the combat level is a target like any other', () => {
        train('melee', 1000000);
        select({ skill: 'combat', level: 130, focus: 'melee' });

        const drawn = draw();
        expect(drawn).toContain('Combat 130');
        expect(drawn).not.toContain('Melee');
    });

    test('clearing the choice hands the row back its own question', () => {
        train('melee', 1000000);
        select({ skill: 'defense', level: 121 });
        expect(draw()).toContain('Defense');

        clearSelection();
        expect(draw()).toContain('Melee');
    });
});

describe('a combat target yields the tile, but only to a skilling skill', () => {
    function addSkill(name, level) {
        game.skills.push({ skillHrid: `/skills/${name}`, level, experience: game.table[level] });
    }

    test('a target gaining nothing steps aside while tailoring climbs, and keeps the tooltip', () => {
        addSkill('tailoring', 150);
        select({ skill: 'melee', level: 140 });
        train('tailoring', 1000000);

        const container = document.createElement('div');
        ttlRow.render(container);
        expect(container.textContent).toContain('Tailoring 151');
        expect(container.textContent).not.toContain('Melee');
        expect(container.title).toContain('Target Melee 140 is set but gaining nothing');
    });

    test('with nothing climbing at all, the target holds the tile', () => {
        select({ skill: 'melee', level: 140 });

        const drawn = draw();
        expect(drawn).toContain('Melee 140');
        expect(drawn).toContain('—');
    });
});

describe('the Skill Time to Level tile answers only for the queue', () => {
    const skillingRow = registeredRows().find((row) => row.key === 'skillTimeToLevel');

    function drawSkilling() {
        const container = document.createElement('div');
        skillingRow.render(container);
        return container;
    }

    function queueTailoring() {
        game.skills.push({ skillHrid: '/skills/tailoring', level: 150, experience: game.table[150] });
        game.actions = [{ actionHrid: '/actions/tailoring/kraken_tunic', isDone: false, ordinal: 0 }];
        game.actionDetails['/actions/tailoring/kraken_tunic'] = { type: '/action_types/tailoring' };
    }

    test('it reports the queued skill with a measured time, and no target can redirect it', () => {
        // The module-level history carries earlier tests' readings, and its
        // sample throttle would swallow this test's second reading — start it
        // the way a fresh character does
        game.dmHandlers.character_switching();
        queueTailoring();
        select({ skill: 'melee', level: 140 });

        drawSkilling();
        elapseFiveMinutes({ tailoring: 1000000 });
        const container = drawSkilling();

        expect(container.textContent).toContain('Tailoring 151');
        expect(container.textContent).not.toContain('Melee');
        expect(container.title).toContain('xp/hr');
    });

    test('no rate yet shows the skill with a dash rather than nothing', () => {
        queueTailoring();

        const container = drawSkilling();
        expect(container.textContent).toContain('Tailoring 151');
        expect(container.textContent).toContain('—');
    });

    test('a combat action up front blanks it rather than borrowing combat numbers', () => {
        train('melee', 1000000);
        game.actions = [{ actionHrid: '/actions/combat/golem_cave', isDone: false, ordinal: 0 }];
        game.actionDetails['/actions/combat/golem_cave'] = { type: '/action_types/combat' };

        expect(drawSkilling().textContent).toBe('');
    });
});

describe('Time to Level while a skilling action runs', () => {
    const FORAGING = '/actions/foraging/star_fruit';
    const TAILORING = '/actions/tailoring/kraken_tunic';
    const COMBAT = '/actions/combat/golem_cave';

    function withActions(actions) {
        game.skills.push({ skillHrid: '/skills/foraging', level: 100, experience: game.table[100] });
        game.skills.push({ skillHrid: '/skills/tailoring', level: 150, experience: game.table[150] });
        game.actionDetails[FORAGING] = { type: '/action_types/foraging' };
        game.actionDetails[TAILORING] = { type: '/action_types/tailoring' };
        game.actionDetails[COMBAT] = { type: '/action_types/combat' };
        game.actions = actions;
        game.dmHandlers.character_switching();
    }

    function drawTile() {
        const container = document.createElement('div');
        ttlRow.render(container);
        return container;
    }

    test('it follows the running skill even when combat skill is climbing faster and a target is set', () => {
        withActions([{ actionHrid: FORAGING, isDone: false, ordinal: 0 }]);
        select({ skill: 'melee', level: 140 });

        draw();
        elapseFiveMinutes({ melee: 5_000_000, foraging: 100_000 });
        const tile = drawTile();

        expect(tile.textContent).toContain('Foraging 101');
        expect(tile.textContent).not.toContain('Melee');
        expect(tile.title).toContain('Following the skill you are training');
        expect(tile.title).toContain('Melee 140 target');
    });

    test('a skilling action queued behind the running one does not take the tile, whatever the array order', () => {
        // Insertion order is not queue order: tailoring sits first in the array
        // but runs second
        withActions([
            { actionHrid: TAILORING, isDone: false, ordinal: 7 },
            { actionHrid: FORAGING, isDone: false, ordinal: 3 },
        ]);

        expect(drawTile().textContent).toContain('Foraging 101');
    });

    test('a combat action running keeps today’s tile, even with skilling queued behind it', () => {
        withActions([
            { actionHrid: TAILORING, isDone: false, ordinal: 9 },
            { actionHrid: COMBAT, isDone: false, ordinal: 2 },
        ]);

        expect(train('melee', 1000000)).toContain('Melee 135');
        select({ skill: 'defense', level: 121, focus: 'defense' });
        expect(draw()).toContain('Defense 121');
    });

    test('nothing running keeps today’s tile, target included', () => {
        withActions([]);
        select({ skill: 'melee', level: 140 });

        expect(draw()).toContain('Melee 140');
    });

    test('a skill started two minutes ago reads its own rate, not one action too many', async () => {
        const { runningSkillReading } = await import('./skill-ttl-row.js');
        withActions([{ actionHrid: FORAGING, isDone: false, ordinal: 0 }]);
        const step = (seconds) => {
            vi.setSystemTime(Date.now() + seconds * 1000);
            drawTile();
        };
        drawTile();
        // An action every 20 seconds pays 100: 18,000 an hour
        for (let at = 5; at <= 125; at += 5) {
            if (at % 20 === 0) grant('foraging', 100);
            step(5);
            if (at === 20) expect(runningSkillReading().xpPerHour).toBeNull();
            if (at >= 40) expect(runningSkillReading().xpPerHour).toBeCloseTo(18_000, 6);
        }
    });

    test('Experience/hr reads the very window the tile divides by', async () => {
        const { runningSkillReading } = await import('./skill-ttl-row.js');
        withActions([{ actionHrid: FORAGING, isDone: false, ordinal: 0 }]);

        // One reading is not a rate
        expect(runningSkillReading()).toEqual({ hrid: '/skills/foraging', name: 'Foraging', xpPerHour: null });

        elapseFiveMinutes({ foraging: 100_000 });
        const reading = runningSkillReading();
        expect(reading.xpPerHour).toBeGreaterThan(0);
        expect(drawTile().title).toContain(`${Math.round(reading.xpPerHour).toLocaleString()} xp/hr`);
    });

    test('there is no reading while combat or nothing is running', async () => {
        const { runningSkillReading } = await import('./skill-ttl-row.js');
        withActions([{ actionHrid: COMBAT, isDone: false, ordinal: 0 }]);
        expect(runningSkillReading()).toBeNull();

        game.actions = [];
        expect(runningSkillReading()).toBeNull();
    });
});

describe('this row keeps its own history, apart from combat-level-panel.js', () => {
    test('character_switching clears it, so a switch to a higher-xp character is not read as a burst of progress', () => {
        // This row's own skill-history instance only self-corrects a reading
        // that goes *backwards* — a switch to a character further along in a
        // skill looks exactly like real progress until the ten-minute window
        // rolls the old reading out on its own. Without a reset tied to
        // character_switching, the tile would report a huge xp/hr and a
        // nonsense ETA under the arriving character's name.
        train('melee', 1000000);
        expect(draw()).toContain('Melee 135');

        // The switch: a different character, already much further along in
        // the same skill — nothing here looks like a decrease
        game.skills = game.skills.map((skill) =>
            skill.skillHrid === '/skills/melee' ? { ...skill, experience: skill.experience + 50_000_000 } : skill
        );
        game.dmHandlers.character_switching();

        // Without the reset, this reads an enormous rate from the 50M jump
        // over the last sample interval — with it, there is nothing measurable
        // again until two fresh readings land
        expect(draw()).toBe('');
    });
});
