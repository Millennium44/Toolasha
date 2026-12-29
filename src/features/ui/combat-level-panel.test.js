/**
 * @vitest-environment happy-dom
 *
 * The panel's rendering, exercised rather than reasoned about.
 *
 * Everything else in this repository is tested in `node`, because everything
 * else worth testing is arithmetic. This file is the exception, and it exists
 * because of a specific failure: a method was called and never written, the
 * render threw on it, and every section below that point silently did not
 * appear. No arithmetic test could have caught that — the arithmetic was fine.
 * Only building the panel catches it.
 *
 * So the load-bearing assertion here is the dullest one: **the panel renders
 * every section and none of them reports a failure**. A missing method, a
 * renamed helper, a property read off an object that stopped having it — all of
 * them fail that one line.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The character the panel reads, swapped between tests.
 *
 * Hoisted because `vi.mock` factories run before the module body, so a plain
 * `let` here would still be in its temporal dead zone when the mock is built.
 */
const game = vi.hoisted(() => ({ skills: [], table: [] }));

/** The data manager's event bus, reduced to the one event the panel listens for */
const bus = vi.hoisted(() => ({ handlers: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => game.skills,
        getCurrentCharacterId: () => 1,
        getInitClientData: () => ({ levelExperienceTable: game.table }),
        on: (event, handler) => {
            (bus.handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            bus.handlers[event] = (bus.handlers[event] || []).filter((h) => h !== handler);
        },
        emit: (event, payload) => {
            for (const handler of bus.handlers[event] || []) handler(payload);
        },
    },
}));

// Geometry is held in IndexedDB, which is not what this file is about
const openFlag = vi.hoisted(() => vi.fn());

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    clampPanelToViewport: () => null,
    markPanelInteracted: () => {},
    saveOpenState: openFlag,
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
}));

// The selection is persisted, and IndexedDB is not what this file is about
vi.mock('../../core/storage.js', () => ({
    default: { getJSON: async () => null, setJSON: async () => {}, ready: Promise.resolve() },
}));
vi.mock('../../utils/character-key.js', () => ({
    readScoped: async () => null,
    writeScoped: async () => true,
    characterKey: (base) => `${base}_test`,
}));

/**
 * The WebSocket hook, reduced to the handlers the panel registers.
 *
 * The session is armed by combat rather than by the panel, so the messages are
 * what these tests have to be able to send — and a real hook would need a real
 * socket to send them down.
 */
const socket = vi.hoisted(() => ({ handlers: {} }));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            (socket.handlers[type] ||= []).push(handler);
        },
        off: (type, handler) => {
            socket.handlers[type] = (socket.handlers[type] || []).filter((entry) => entry !== handler);
        },
    },
}));

// Skill hrid -> charm experience percentage, for the tests that wear a combat charm
const xp = vi.hoisted(() => ({ charms: {} }));

vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: (skillHrid) => ({
        totalWisdom: 62.65,
        charmExperience: xp.charms[skillHrid] || 0,
        charmBreakdown: xp.charms[skillHrid] ? [{ name: 'Grandmaster Melee Charm' }] : [],
        totalMultiplier: 1.6265 + (xp.charms[skillHrid] || 0) / 100,
    }),
}));

const config = (await import('../../core/config.js')).default;

const { default: dataManager } = await import('../../core/data-manager.js');
const { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } =
    await import('../../utils/panel-z-index.js');
const {
    combatLevelPanel,
    combatSkillState,
    combatProgress,
    nextCombatLevel,
    busiest,
    projectedRates,
    selectedTarget,
    select,
    clearSelection,
    resetSession,
} = await import('./combat-level-panel.js');

/** A plausible experience curve, since the real one is 200 rows of the game's */
function experienceTable() {
    const table = [0, 0];
    for (let level = 2; level <= 200; level++) {
        table[level] = table[level - 1] + Math.round(1000 * Math.pow(1.09, level - 1));
    }
    return table;
}

/** The build from GWhiz's own panel, so the figures mean something */
const BUILD = { stamina: 110, intelligence: 100, attack: 129, defense: 120, melee: 134, ranged: 107, magic: 106 };

/**
 * Put a character in front of the panel.
 *
 * @param {Object} [fractions] - Skill name → how far into its level, 0 to 1
 * @returns {Array<Object>} The skill list the mock will serve
 */
function character(fractions = {}) {
    game.table = experienceTable();
    game.skills = Object.entries(BUILD).map(([name, level]) => {
        const floor = game.table[level];
        const span = game.table[level + 1] - floor;
        return {
            skillHrid: `/skills/${name}`,
            level,
            experience: floor + (fractions[name] ?? 0) * span,
        };
    });
    return game.skills;
}

/**
 * Give a skill experience, as the game would.
 * @param {string} name - Skill name
 * @param {number} amount - How much
 */
function grant(name, amount) {
    const skill = game.skills.find((entry) => entry.skillHrid === `/skills/${name}`);
    skill.experience += amount;
}

const text = () => combatLevelPanel.panel.textContent;
const FAILED = 'could not be drawn';

/**
 * The Time to Level line for one skill.
 * @param {string} name - Skill label
 * @returns {string} The row's text, cells run together
 */
function rowFor(name) {
    const rows = [...combatLevelPanel.panel.querySelectorAll('div')];
    const line = rows.find((div) => div.style.display === 'grid' && div.textContent.startsWith(name));
    return line?.textContent ?? '';
}

/**
 * Send one of the messages the panel listens to.
 * @param {string} type - Message type
 * @param {Object} [data] - Payload, which the session tracker does not read
 */
function fire(type, data = {}) {
    for (const handler of socket.handlers[type] || []) handler(data);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T12:00:00Z'));
    character();
    // The rate history is module scope and survives the panel being hidden, by
    // design — but every test here rewinds the clock to the same instant, so a
    // previous test's readings are left stamped in this test's future (or, for a
    // test that moved the clock backwards, in its past) and get measured
    // against. That is how one test's five-minute window came out as
    // fifty-five. `character_switching` is the production "different character,
    // start again" reset and clears the session, the in-combat flag and the
    // history together.
    dataManager.emit('character_switching');
    // Out of combat, so a test that starts a fight starts a session with it
    fire('battle_unit_fetched');
    resetSession(combatSkillState().skills);
});

afterEach(() => {
    combatLevelPanel.hide();
    // The panel keeps its selections between openings, which is right for a
    // panel and wrong for a test — one test's target must not be the next's
    combatLevelPanel.targets = {};
    combatLevelPanel.lookup = { from: null, to: null };
    combatLevelPanel.collapsed = {};
    clearSelection();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the panel renders at all', () => {
    test('every section is drawn, and none of them fails', () => {
        // The assertion the missing-method bug would have failed. It shipped
        // because a panel that stops halfway looks like a panel missing a
        // feature, and nothing anywhere said otherwise.
        combatLevelPanel.show();

        for (const heading of ['Start:', 'Target Selector', 'Combat', 'Time to Level', 'Charms', 'Exp Lookup']) {
            expect(text()).toContain(heading);
        }
        expect(text()).not.toContain(FAILED);
    });

    test('it renders with a character that has no experience anywhere', () => {
        character();
        combatLevelPanel.show();
        expect(text()).not.toContain(FAILED);
    });

    test('it says so rather than throwing when the game has sent nothing', () => {
        game.skills = [];
        combatLevelPanel.show();
        expect(text()).toContain('No combat skills loaded yet');
    });

    test('opening it twice does not build a second one', () => {
        combatLevelPanel.show();
        combatLevelPanel.show();
        expect(document.querySelectorAll('#toolasha-combat-level-panel')).toHaveLength(1);
    });

    test('hiding it takes it off the page and stops its clock', () => {
        combatLevelPanel.show();
        combatLevelPanel.hide();
        expect(document.querySelector('#toolasha-combat-level-panel')).toBeNull();
        expect(combatLevelPanel.refreshId).toBeNull();
    });
});

describe('one section failing costs one section', () => {
    test('the sections after a thrown one still appear', () => {
        combatLevelPanel.show();
        vi.spyOn(combatLevelPanel, '_combatBlock').mockImplementation(() => {
            throw new Error('deliberate');
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        combatLevelPanel._render();

        expect(text()).toContain('deliberate');
        // The three sections below the one that threw
        expect(text()).toContain('Time to Level');
        expect(text()).toContain('Exp Lookup');
    });
});

describe('the figures on it', () => {
    test('lists a skill whose charm boosts it, with its source and multiplier', () => {
        xp.charms = { '/skills/melee': 19.6 };
        combatLevelPanel.show();
        expect(text()).toContain('+19.60%');
        expect(text()).toContain('Grandmaster Melee Charm');
        expect(text()).toContain('×1.823');
        expect(text()).not.toContain('No charm is boosting');
        expect(text()).not.toContain('could not be drawn');
        xp.charms = {};
    });

    test('the formula is the one the game’s own number comes from', () => {
        combatLevelPanel.show();
        expect(text()).toContain('0.1×(110+100+129+120+134)+0.5×134=126.300');
    });

    test('the bar counts the part-finished level, not just the whole ones', () => {
        // Melee halfway to 135 is worth 0.5 x 0.6 = 0.3 combat levels already
        // earned, so 126.300 + 0.300 = 126.600 — a 60% bar where the fraction
        // of the displayed number alone would say 30%
        character({ melee: 0.5 });
        combatLevelPanel.show();

        expect(combatProgress(combatSkillState()).partial.exact).toBeCloseTo(126.6, 6);
        expect(text()).toContain('60.0%');
        expect(text()).not.toContain('30.0%');
    });

    test('the shortest route to the next combat level is named', () => {
        combatLevelPanel.show();
        expect(text()).toContain('2 levels of Melee needed to level Combat');
    });
});

describe('rates, once there is a window to measure over', () => {
    /**
     * Move the clock forward and grant the experience that time bought.
     *
     * The clock is moved rather than let run: letting it run fires the panel's
     * five-second refresh sixty times for five minutes of measurement, which is
     * sixty full renders to produce two readings. Two readings is all a rate is.
     *
     * @param {number} minutes - How long
     * @param {Object<string, number>} perMinute - Skill name → experience a minute
     */
    function train(minutes, perMinute) {
        for (const [name, amount] of Object.entries(perMinute)) grant(name, amount * minutes);
        vi.setSystemTime(Date.now() + minutes * 60 * 1000);
        combatLevelPanel._render();
    }

    test('nothing claims a rate before the window is long enough', () => {
        combatLevelPanel.show();
        // Twenty seconds is the floor, and this is the first render
        expect(busiest(combatSkillState())).toBeNull();
        expect(text()).toContain('measuring');
    });

    test('a skill gaining experience gets its own block, with its share', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000, attack: 100000 });

        expect(busiest(combatSkillState()).name).toBe('melee');
        // 200k of every 300k
        expect(text()).toContain('(66.7%)');
        expect(text()).toContain('(33.3%)');
    });

    test('a skill gaining nothing gets a tile rather than a row of dashes', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000 });

        // Ranged is not being trained, so it is in the compact half
        expect(text()).toContain('Ranged');
        expect(text()).not.toContain(FAILED);
    });

    test('a clock that goes backwards starts the measurement again rather than stopping it', () => {
        // Readings stamped in the future cannot be measured against anything —
        // the window between them is negative — so without this the rates go
        // quiet until real time catches up, which for a resume from sleep can
        // be hours
        combatLevelPanel.show();
        train(5, { melee: 200000 });
        expect(busiest(combatSkillState()).name).toBe('melee');

        vi.setSystemTime(Date.now() - 60 * 60 * 1000);
        combatLevelPanel._render();
        expect(busiest(combatSkillState())).toBeNull();

        train(5, { melee: 200000 });
        expect(busiest(combatSkillState()).name).toBe('melee');
    });

    test('a fight begun a minute ago is not divided over the idle minutes before it', () => {
        combatLevelPanel.show();
        // Nine minutes of milking with the panel open, a reading every five seconds
        vi.advanceTimersByTime(9 * 60 * 1000);
        fire('new_battle');
        train(1, { melee: 200000 });

        expect(busiest(combatSkillState()).perHour).toBeCloseTo(200000 * 60, -1);
    });

    test('later battles of the same fight leave the measurement running', () => {
        combatLevelPanel.show();
        fire('new_battle');
        train(4, { melee: 100000 });
        fire('new_battle');
        train(1, { melee: 600000 });

        // A million over the five minutes, not 600k over the last one
        expect(busiest(combatSkillState()).perHour).toBeCloseTo(200000 * 60, -1);
    });

    test('a slow fight that pays in lumps is measured over the fight', () => {
        combatLevelPanel.show();
        vi.advanceTimersByTime(5 * 60 * 1000);
        fire('new_battle');
        vi.setSystemTime(Date.now() + 9 * 60 * 1000);
        combatLevelPanel._render();
        train(1, { melee: 3000000 });

        expect(busiest(combatSkillState()).perHour).toBeCloseTo(300000 * 60, -1);
    });

    test('switching character starts the measurement again rather than reporting the gap', () => {
        // A test-server character beside a live one is an ordinary thing to
        // have, and the difference between their totals is not a rate
        combatLevelPanel.show();
        train(5, { melee: 200000 });
        expect(busiest(combatSkillState()).name).toBe('melee');

        character();
        train(5, {});
        expect(busiest(combatSkillState())).toBeNull();

        train(5, { melee: 200000 });
        expect(busiest(combatSkillState()).name).toBe('melee');
        expect(text()).not.toContain(FAILED);
    });

    test('the next combat level is costed from the route, not from the rate alone', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000 });

        const next = nextCombatLevel(combatSkillState());
        expect(next.skill).toBe('melee');
        expect(next.levels).toBe(2);
        // Two levels of Melee at the measured rate, against the real table —
        // not the remaining combat fraction divided by a combat-per-hour figure
        expect(next.seconds).toBeGreaterThan(0);
        expect(next.seconds).toBeCloseTo(secondsForLevels('melee', 2, 200000 * 60), -1);
    });

    test('a skill at the level cap is never named the route to the next combat level', () => {
        character();
        // Melee carries the doubled term and sits on the table's last row
        const melee = game.skills.find((entry) => entry.skillHrid === '/skills/melee');
        melee.level = game.table.length - 1;
        melee.experience = game.table[melee.level];
        // Stamina 101 puts the combat level on a whole 165.0, so two levels of Melee would be the
        // shortest route against ten of anything else, were any left
        const stamina = game.skills.find((entry) => entry.skillHrid === '/skills/stamina');
        stamina.level = 101;
        stamina.experience = game.table[101];

        const state = combatSkillState();
        expect(state.skills.find((entry) => entry.name === 'melee').atCap).toBe(true);
        const next = nextCombatLevel(state);
        expect(next).not.toBeNull();
        expect(next.skill).not.toBe('melee');
        expect(next.levels).toBe(10);

        combatLevelPanel.show();
        expect(text()).not.toContain(FAILED);
    });

    /**
     * @param {string} name - Skill
     * @param {number} levels - How many
     * @param {number} perHour - Measured rate
     * @returns {number} Seconds those levels cost
     */
    function secondsForLevels(name, levels, perHour) {
        const skill = game.skills.find((entry) => entry.skillHrid === `/skills/${name}`);
        const owed = game.table[skill.level + levels] - skill.experience;
        return (owed / perHour) * 3600;
    }
});

describe('the controls', () => {
    const inputs = () => [...combatLevelPanel.panel.querySelectorAll('input[type="number"]')];
    const selects = () => [...combatLevelPanel.panel.querySelectorAll('select')];

    test('a target typed into a row is kept and used', () => {
        combatLevelPanel.show();
        // The first row's target box, past the selector's own
        const box = inputs()[1];
        box.value = '140';
        box.dispatchEvent(new Event('change'));

        expect(combatLevelPanel.targets.stamina).toBe(140);
        expect(inputs()[1].value).toBe('140');
    });

    test('a target below one is refused rather than dividing by a negative', () => {
        combatLevelPanel.show();
        const box = inputs()[1];
        box.value = '-5';
        box.dispatchEvent(new Event('change'));

        expect(combatLevelPanel.targets.stamina).toBe(1);
    });

    test('choosing a different skill in the selector drops the level meant for the old one', () => {
        combatLevelPanel.show();
        select({ skill: 'melee', level: 200 });

        const picker = selects()[0];
        picker.value = 'magic';
        picker.dispatchEvent(new Event('change'));

        expect(selectedTarget().name).toBe('Magic');
        // The level was for the old skill, so it does not follow
        expect(selectedTarget().target).toBe(107);
    });

    test('the exp lookup shows the subtraction it did', () => {
        combatLevelPanel.show();
        combatLevelPanel.lookup = { from: 1, to: 3 };
        combatLevelPanel._render();

        const expected = game.table[3] - game.table[1];
        expect(text()).toContain(`${expected.toLocaleString()} exp`);
    });

    test('a folded section stays folded, and unfolds again', () => {
        combatLevelPanel.show();
        expect(text()).toContain('Exp Lookup');

        combatLevelPanel.collapsed.lookup = true;
        combatLevelPanel._render();
        expect(text()).toContain('▶ Exp Lookup');

        combatLevelPanel.collapsed.lookup = false;
        combatLevelPanel._render();
        expect(text()).toContain('▼ Exp Lookup');
    });

    test('Reset starts the session clock again', () => {
        combatLevelPanel.show();
        grant('melee', 500000);
        vi.setSystemTime(Date.now() + 10 * 60 * 1000);
        combatLevelPanel._render();
        expect(text()).toContain('500,000');

        const reset = [...combatLevelPanel.panel.querySelectorAll('button')].find(
            (button) => button.textContent === 'Reset'
        );
        reset.click();

        expect(text()).not.toContain('500,000');
    });
});

describe("holding a target box's spinner", () => {
    // Mirrors the production constant in combat-level-panel.js — the wait
    // after the last step before the settle that fires the full render.
    const TARGET_SETTLE_MS = 400;

    const inputs = () => [...combatLevelPanel.panel.querySelectorAll('input[type="number"]')];

    /** Give Stamina a measured rate, so its row has a target time to hold steady on */
    function trainStamina() {
        grant('stamina', 1_000_000);
        vi.setSystemTime(Date.now() + 5 * 60 * 1000);
        combatLevelPanel._render();
    }

    test('a step keeps the same element and updates the row live', () => {
        // The bug: the row's `onCommit` fired a full `_render()` on every
        // step, which rebuilt the whole panel and replaced this very input —
        // so a held spinner arrow died after one step, because the browser's
        // hold-to-repeat is tied to the element the mouse is still down on.
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1]; // Stamina's target box, past the selector's own
        box.focus();
        const before = rowFor('Stamina');

        box.value = '130';
        box.dispatchEvent(new Event('input'));

        // Still the same node — no rebuild happened — and the row's time cell
        // already reflects the new target
        expect(inputs()[1]).toBe(box);
        expect(document.activeElement).toBe(box);
        expect(rowFor('Stamina')).not.toBe(before);

        const afterFirstStep = rowFor('Stamina');
        box.value = '160';
        box.dispatchEvent(new Event('input'));

        expect(inputs()[1]).toBe(box);
        expect(rowFor('Stamina')).not.toBe(afterFirstStep);
    });

    test('the full render does not fire while steps keep coming', () => {
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1];
        box.focus();
        const render = vi.spyOn(combatLevelPanel, '_render');

        for (const value of ['131', '132', '133', '134', '135']) {
            box.value = value;
            box.dispatchEvent(new Event('input'));
            // Well inside the settle window, as a held key or spinner would land
            vi.advanceTimersByTime(50);
        }

        expect(render).not.toHaveBeenCalled();
        // The in-memory target is live even though nothing has settled yet
        expect(combatLevelPanel.targets.stamina).toBe(135);
    });

    test('it settles into one full render after the steps stop', () => {
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1];
        box.focus();
        box.value = '142';
        box.dispatchEvent(new Event('input'));

        vi.advanceTimersByTime(TARGET_SETTLE_MS);

        expect(combatLevelPanel.targets.stamina).toBe(142);
        // The settle rebuilt the row, so the target box holding 142 is a
        // fresh element — its value is what proves the settle actually ran
        expect(inputs()[1].value).toBe('142');
    });

    test('blur settles immediately rather than waiting out the idle window', () => {
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1];
        box.focus();
        box.value = '150';
        box.dispatchEvent(new Event('input'));
        box.dispatchEvent(new Event('blur'));

        expect(combatLevelPanel.targets.stamina).toBe(150);
        // The row was rebuilt as part of settling, so the box is a new element
        expect(inputs()[1]).not.toBe(box);
    });

    test('a cleared target box keeps the target instead of setting level 1', () => {
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1];
        box.value = '150';
        box.dispatchEvent(new Event('input'));
        box.dispatchEvent(new Event('blur'));
        expect(combatLevelPanel.targets.stamina).toBe(150);

        const again = inputs()[1];
        again.value = '';
        again.dispatchEvent(new Event('input'));
        again.dispatchEvent(new Event('blur'));

        expect(combatLevelPanel.targets.stamina).toBe(150);
    });

    test('the panel’s own five-second redraw never lands mid-hold', () => {
        combatLevelPanel.show();
        trainStamina();

        const box = inputs()[1];
        box.focus();
        box.value = '170';
        box.dispatchEvent(new Event('input'));

        // The periodic clock ticking while the box is still focused and the
        // settle timer has not fired yet
        combatLevelPanel._refresh();

        expect(inputs()[1]).toBe(box);
        expect(document.activeElement).toBe(box);
    });
});

describe('a redraw the user asked for is not the five-second one', () => {
    /** Move the clock on and grant, so there are rates to look at */
    function train(minutes, perMinute) {
        for (const [name, amount] of Object.entries(perMinute)) grant(name, amount * minutes);
        vi.setSystemTime(Date.now() + minutes * 60 * 1000);
        combatLevelPanel._render();
    }

    test('changing a dropdown updates immediately, while it still has focus', () => {
        // The bug: `change` fires with the dropdown still focused, and the
        // refresh guard treats that as "someone is typing" and skips the
        // redraw. So changing Focus appeared to do nothing until focus moved
        // and the clock came round.
        combatLevelPanel.show();
        train(5, { melee: 200000, attack: 100000 });

        const focus = combatLevelPanel.panel.querySelector('[data-control="assign-focus"]');
        focus.focus();
        focus.value = 'defense';
        focus.dispatchEvent(new Event('change'));

        expect(rowFor('Defense')).toContain('12,000,000');
    });

    test('the dropdown keeps focus across the redraw its own change caused', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000, attack: 100000 });

        const focus = combatLevelPanel.panel.querySelector('[data-control="assign-focus"]');
        focus.focus();
        focus.value = 'defense';
        focus.dispatchEvent(new Event('change'));

        expect(document.activeElement.dataset.control).toBe('assign-focus');
    });

    test('the five-second redraw still leaves a field being typed into alone', () => {
        combatLevelPanel.show();
        const box = combatLevelPanel.panel.querySelector('[data-control="target-stamina"]');
        box.focus();
        box.value = '14';

        combatLevelPanel._refresh();

        expect(combatLevelPanel.panel.querySelector('[data-control="target-stamina"]').value).toBe('14');
    });

    test('the Target Selector answers for a skill the shares have been pointed at', () => {
        // It read the measured rate while the table read the projected one, so
        // picking a skill you are not training said "—" with the answer two
        // inches below it
        combatLevelPanel.show();
        train(5, { melee: 200000 });

        select({ skill: 'defense', level: 151, focus: 'defense' });
        combatLevelPanel._render();

        const selector = [...combatLevelPanel.panel.querySelectorAll('div')].find((div) =>
            div.textContent.startsWith('Target Selector')
        );
        expect(selector.textContent).not.toContain('—');
    });

    test('the Target Selector says what time the target lands on, not just how long', () => {
        // "8h 16m" answers how long; whether that is before bed is the question
        // being asked, and working it out by hand is what this saves
        vi.setSystemTime(new Date('2026-09-17T12:00:00'));
        combatLevelPanel.show();
        train(5, { melee: 200000 });

        select({ skill: 'defense', level: 151, focus: 'defense' });
        combatLevelPanel._render();

        const selector = [...combatLevelPanel.panel.querySelectorAll('div')].find((div) =>
            div.textContent.startsWith('Target Selector')
        );
        // A clock time, whatever the format setting writes it as
        expect(selector.textContent).toMatch(/\d{1,2}:\d{2}/);
    });

    test('a target with no honest time gets no completion clock either', () => {
        combatLevelPanel.show();
        // Nothing pointed at it, so the answer is "—" and inventing a time
        // beside that would be worse than saying nothing
        select({ skill: 'ranged', level: 200, focus: null, primary: null });
        combatLevelPanel._render();

        const selector = [...combatLevelPanel.panel.querySelectorAll('div')].find((div) =>
            div.textContent.startsWith('Target Selector')
        );
        expect(selector.textContent).toContain('—');
        expect(selector.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    });
});

describe('selectedTarget, which is what the overlay row reads', () => {
    test('nothing chosen is nothing to say, not a default dressed up as a choice', () => {
        // The Time to Level row must go on answering its own question rather
        // than this one until a target is actually picked
        expect(selectedTarget()).toBeNull();
    });

    test('it answers with the panel closed, since that is when the row is read', () => {
        select({ skill: 'defense', level: 153 });
        expect(combatLevelPanel.panel).toBeNull();

        const chosen = selectedTarget();
        expect(chosen.name).toBe('Defense');
        expect(chosen.level).toBe(120);
        expect(chosen.target).toBe(153);
    });

    test('no level chosen means the next one', () => {
        select({ skill: 'ranged' });
        expect(selectedTarget().target).toBe(108);
    });

    test('the time comes from the projected rate, so it matches the panel', () => {
        combatLevelPanel.show();
        grant('melee', 1000000);
        vi.setSystemTime(Date.now() + 5 * 60 * 1000);
        combatLevelPanel._render();

        select({ skill: 'defense', focus: 'defense' });
        expect(selectedTarget().perHour).toBeCloseTo(12000000, 0);
        expect(selectedTarget().seconds).toBeGreaterThan(0);
    });

    test('a skill nothing is pointed at has no time rather than a made-up one', () => {
        select({ skill: 'magic' });
        expect(selectedTarget().seconds).toBeNull();
    });

    test('a skill the game has not sent is no answer rather than a crash', () => {
        select({ skill: 'nonsense' });
        expect(selectedTarget()).toBeNull();
    });
});

describe('the combat level as a target', () => {
    /** Move the clock on and grant, so there is a rate to project from */
    function train(minutes, perMinute) {
        combatLevelPanel._render();
        for (const [name, amount] of Object.entries(perMinute)) grant(name, amount * minutes);
        vi.setSystemTime(Date.now() + minutes * 60 * 1000);
        combatLevelPanel._render();
    }

    test('Combat is offered in the Target Selector and nowhere else', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000, attack: 100000 });

        const target = combatLevelPanel.panel.querySelector('[data-control="ttl-skill"]');
        const focus = combatLevelPanel.panel.querySelector('[data-control="assign-focus"]');

        expect([...target.options].map((option) => option.value)).toContain('combat');
        // Primary and Focus are shares of experience, and combat level does not
        // receive experience
        expect([...focus.options].map((option) => option.value)).not.toContain('combat');
    });

    test('it defaults to the next combat level', () => {
        select({ skill: 'combat' });
        const chosen = selectedTarget();

        expect(chosen.name).toBe('Combat');
        expect(chosen.level).toBe(126);
        expect(chosen.target).toBe(127);
    });

    test('the default target is the next whole combat level even when part-levels already cross it', () => {
        // Every skill nearly a level on: the fractional figure reads 127+, but
        // the game still shows 126, and no whole level has been gained
        character({ stamina: 0.99, intelligence: 0.99, attack: 0.99, defense: 0.99, melee: 0.99, ranged: 0.99 });
        expect(combatProgress(combatSkillState()).partial.exact).toBeGreaterThanOrEqual(127);
        select({ skill: 'combat' });
        const chosen = selectedTarget();

        expect(chosen.level).toBe(126);
        expect(chosen.target).toBe(127);
    });

    test('the time is the clock run forward until the formula crosses', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000 });
        select({ skill: 'combat', level: 127 });

        const chosen = selectedTarget();
        expect(chosen.seconds).toBeGreaterThan(0);
        expect(Number.isFinite(chosen.seconds)).toBe(true);
    });

    test('a target already reached is no time at all', () => {
        combatLevelPanel.show();
        train(5, { melee: 200000 });
        select({ skill: 'combat', level: 100 });

        expect(selectedTarget().seconds).toBe(0);
    });

    test('with nothing gaining there is no time to give', () => {
        select({ skill: 'combat', level: 130 });
        expect(selectedTarget().seconds).toBeNull();
    });

    test('the panel draws it without any section failing', () => {
        select({ skill: 'combat', level: 130 });
        combatLevelPanel.show();

        expect(text()).toContain('Target Selector');
        expect(text()).not.toContain(FAILED);
    });
});

describe('projectedRates', () => {
    function measured(rates) {
        return { skills: Object.entries(rates).map(([name, perHour]) => ({ name, perHour })) };
    }

    test('the offensive skill carries the focus share and the other the primary', () => {
        const result = projectedRates(measured({ melee: 300, attack: 100 }));
        expect(result.focus).toBe('melee');
        expect(result.primary).toBe('attack');
        expect(result.rates).toEqual({ melee: 300, attack: 100 });
    });

    test('pointing a share elsewhere moves the rate with it, and only it', () => {
        const result = projectedRates(measured({ melee: 300, attack: 100 }), { focus: 'ranged' });
        // Melee would no longer be gaining under that plan, which is the model
        expect(result.rates).toEqual({ ranged: 300, attack: 100 });
    });

    test('both shares on one skill gives it both rather than losing one', () => {
        const result = projectedRates(measured({ melee: 300, attack: 100 }), { focus: 'magic', primary: 'magic' });
        expect(result.rates).toEqual({ magic: 400 });
    });

    test('nothing measured is no rates rather than a guess', () => {
        expect(projectedRates(measured({})).rates).toEqual({});
    });
});

describe('Primary and Focus point the measured shares somewhere else', () => {
    test('a skill gaining nothing is given the rate of the one it replaced', () => {
        combatLevelPanel.show();
        grant('melee', 1000000);
        vi.setSystemTime(Date.now() + 5 * 60 * 1000);
        combatLevelPanel._render();

        const melee = combatSkillState().skills.find((skill) => skill.name === 'melee');
        const ranged = combatSkillState().skills.find((skill) => skill.name === 'ranged');
        expect(melee.perHour).toBeCloseTo(12000000, 0);
        expect(ranged.perHour).toBeNull();

        select({ focus: 'ranged' });
        combatLevelPanel._render();

        // Ranged is not gaining anything, but under this assignment it would be
        // gaining what Melee is — which is the question the selector asks
        expect(rowFor('Ranged')).toContain('12,000,000');
        expect(text()).not.toContain(FAILED);
    });
});

describe('the session starts when combat does', () => {
    /** The Session card's text, which is where the clock and the totals are */
    const sessionText = () => text().slice(text().indexOf('Start:'), text().indexOf('Target Selector'));

    test('a session opened into is already running, with the run’s figures on it', () => {
        // The bug this replaced: the clock started on the first render, so a
        // panel opened an hour into a grind said 5s, 0 exp and "measuring…" —
        // three figures about the panel rather than about the run
        // Ten minutes of not fighting first, so a clock that started at the
        // page load rather than at the fight would read forty minutes here
        vi.setSystemTime(new Date('2026-08-02T12:10:00Z'));
        fire('new_battle');

        grant('melee', 250_000);
        vi.setSystemTime(new Date('2026-08-02T12:40:00Z'));
        combatLevelPanel.show();

        expect(sessionText()).toContain('30m 00s');
        expect(sessionText()).toContain('250,000');
        expect(sessionText()).not.toContain('measuring…');
    });

    test('every battle of a run is the same session', () => {
        vi.setSystemTime(new Date('2026-08-02T12:05:00Z'));
        fire('new_battle');
        grant('melee', 100_000);
        vi.setSystemTime(new Date('2026-08-02T12:25:00Z'));
        fire('new_battle');
        grant('melee', 100_000);

        combatLevelPanel.show();
        expect(sessionText()).toContain('20m 00s');
        expect(sessionText()).toContain('200,000');
    });

    test('leaving combat and going back is a new session', () => {
        fire('new_battle');
        grant('melee', 100_000);

        vi.setSystemTime(new Date('2026-08-02T12:20:00Z'));
        fire('battle_unit_fetched');
        // Idle for five minutes, which is not part of either run
        vi.setSystemTime(new Date('2026-08-02T12:25:00Z'));
        fire('new_battle');

        combatLevelPanel.show();
        expect(sessionText()).toContain('0s');
        expect(sessionText()).toContain('Exp:0');
    });

    test('a guild trial unit sheet does not end the fight', () => {
        fire('new_battle');
        grant('melee', 100_000);

        vi.setSystemTime(new Date('2026-08-02T12:20:00Z'));
        fire('battle_unit_fetched', { isGuildBattle: true });
        vi.setSystemTime(new Date('2026-08-02T12:25:00Z'));
        fire('new_battle');

        combatLevelPanel.show();
        expect(sessionText()).toContain('25m 00s');
    });

    test('clicking a unit mid-fight does not end the session', () => {
        fire('new_battle');
        grant('melee', 100_000);

        vi.setSystemTime(new Date('2026-08-02T12:20:00Z'));
        // A monster's stat sheet: resolved combat details, no session totals
        fire('battle_unit_fetched', {
            unit: { combatDetails: { currentHitpoints: 500 }, totalLootMap: null, totalSkillExperienceMap: null },
        });
        // Another player's sheet, opened from their profile, carries their own totals
        fire('battle_unit_fetched', {
            unit: { character: { id: 999 }, totalLootMap: {}, totalSkillExperienceMap: { '/skills/melee': 5 } },
        });
        vi.setSystemTime(new Date('2026-08-02T12:25:00Z'));
        fire('new_battle');

        combatLevelPanel.show();
        expect(sessionText()).toContain('25m 00s');
        expect(sessionText()).toContain('100,000');
    });

    test('the end-of-run summary ends the session', () => {
        fire('new_battle');
        grant('melee', 100_000);

        vi.setSystemTime(new Date('2026-08-02T12:20:00Z'));
        fire('battle_unit_fetched', { unit: { totalLootMap: {}, totalSkillExperienceMap: { '/skills/melee': 9 } } });
        vi.setSystemTime(new Date('2026-08-02T12:25:00Z'));
        fire('new_battle');

        combatLevelPanel.show();
        expect(sessionText()).toContain('Exp:0');
    });

    test('Reset starts the clock again, and the run does not restart it', () => {
        fire('new_battle');
        grant('melee', 100_000);
        vi.setSystemTime(new Date('2026-08-02T12:05:00Z'));
        combatLevelPanel.show();

        const reset = [...combatLevelPanel.panel.querySelectorAll('button')].find(
            (button) => button.textContent === 'Reset'
        );
        reset.click();
        expect(sessionText()).toContain('Exp:0');

        // Still the same fight, so the next battle joins the session Reset just
        // started rather than starting a third one
        vi.setSystemTime(new Date('2026-08-02T12:06:00Z'));
        fire('new_battle');
        grant('melee', 50_000);
        combatLevelPanel._render();

        expect(sessionText()).toContain('1m 00s');
        expect(sessionText()).toContain('50,000');
    });
});

describe('opening, folding and switching', () => {
    const REFRESH_MS = 5000;

    test('a panel created after another was raised opens above it', () => {
        // Created panels take the base z-index, which is underneath every panel
        // raised since the page loaded — so the panel you just asked for opened
        // behind the ones you did not
        const other = document.createElement('div');
        other.style.zIndex = String(config.Z_FLOATING_PANEL);
        document.body.appendChild(other);
        registerFloatingPanel(other);
        bringPanelToFront(other);

        combatLevelPanel.show();

        expect(parseInt(combatLevelPanel.panel.style.zIndex, 10)).toBeGreaterThan(parseInt(other.style.zIndex, 10));

        unregisterFloatingPanel(other);
        other.remove();
    });

    test('showing it after its element was taken off the page rebuilds it once', () => {
        combatLevelPanel.show();
        const first = combatLevelPanel.panel;
        first.remove();

        combatLevelPanel.show();

        expect(document.querySelectorAll('#toolasha-combat-level-panel')).toHaveLength(1);
        expect(combatLevelPanel.panel).not.toBe(first);
    });

    test('a folded panel is not rebuilt, but its rates keep accruing', () => {
        combatLevelPanel.show();
        combatLevelPanel.minimizeCtl = { collapsed: true, destroy: () => {} };
        const render = vi.spyOn(combatLevelPanel, '_render');

        fire('new_battle');
        grant('melee', 600_000);
        vi.advanceTimersByTime(REFRESH_MS * 12);

        expect(render).not.toHaveBeenCalled();

        // Unfolding shows the rate that has been running all along rather than
        // one starting from nothing: the sampling is outside the render guard
        combatLevelPanel.minimizeCtl = { collapsed: false, destroy: () => {} };
        combatLevelPanel._render();

        expect(combatLevelPanel.headerRate.textContent).toContain('exp/hr');
    });

    test('switching character rebuilds the panel and forgets its targets', () => {
        combatLevelPanel.show();
        const before = combatLevelPanel.panel;
        combatLevelPanel.targets['/skills/melee'] = 150;

        dataManager.emit('character_switched', {});

        expect(combatLevelPanel.panel).not.toBe(null);
        expect(combatLevelPanel.panel).not.toBe(before);
        expect(before.isConnected).toBe(false);
        expect(combatLevelPanel.targets).toEqual({});
        expect(document.querySelectorAll('#toolasha-combat-level-panel')).toHaveLength(1);
    });

    test('a pending settle timer from before a character switch does not restore onto the new character', () => {
        // The bug: `_number()`'s settle timer was local to the input, and
        // nothing cancelled it when a character switch tore the row down and
        // reset `targets`. It fired 400ms later anyway and wrote the
        // departed character's typed level onto the arriving character's
        // panel.
        combatLevelPanel.show();
        const box = combatLevelPanel.panel.querySelector('[data-control="target-melee"]');
        box.focus();
        box.value = '177';
        box.dispatchEvent(new Event('input'));

        dataManager.emit('character_switched', {});
        expect(combatLevelPanel.targets).toEqual({});

        vi.advanceTimersByTime(401);

        expect(combatLevelPanel.targets).toEqual({});
    });

    test('switching character does not open a panel that was closed', () => {
        expect(combatLevelPanel.panel).toBe(null);

        dataManager.emit('character_switched', {});

        expect(combatLevelPanel.panel).toBe(null);
    });

    test('a closed panel still forgets the targets the last character was aiming at', () => {
        // The reset used to sit behind the `if (!panel) return` guard above, so
        // it only ran when the panel happened to be open at the moment of the
        // switch. `targets` is keyed by skill name, which every character
        // shares, so the arriving character opened the panel already aiming at
        // levels the departing one had typed.
        expect(combatLevelPanel.panel).toBe(null);
        combatLevelPanel.targets['/skills/melee'] = 150;
        combatLevelPanel.lookup = { from: 90, to: 120 };

        dataManager.emit('character_switched', {});

        expect(combatLevelPanel.targets).toEqual({});
        expect(combatLevelPanel.lookup).toEqual({ from: null, to: null });
    });

    test('switching to a character with more combat experience does not credit the gap to this session', async () => {
        // The one direction `sessionIsStale` cannot see: experience going *up*
        // across a switch looks exactly like a very good few seconds of combat.
        // An iron cow's low totals swapped for the main's much higher ones is
        // the ordinary case this account produces.
        const { registeredRows } = await import('../../utils/overlay-rows.js');
        const sessionRow = registeredRows().find((entry) => entry.key === 'combatSession');

        const readSessionTotal = () => {
            const container = document.createElement('div');
            sessionRow.render(container);
            return container.textContent;
        };

        // A real few seconds of combat, so there is a legitimate small gain on
        // the books before the switch
        fire('new_battle');
        vi.advanceTimersByTime(30_000);
        grant('melee', 500);
        expect(readSessionTotal()).toContain('500 exp');

        // The switch: a different character, already much further along in the
        // same skills — nothing here looks like a decrease
        game.skills = game.skills.map((skill) => ({ ...skill, experience: skill.experience + 50_000_000 }));
        dataManager.emit('character_switched', {});

        // Without the reset this reports ~50,000,000 gained in this session,
        // which is the other character's progress, not this one's
        const after = readSessionTotal();
        expect(after).not.toContain('50.0M');
        expect(after).not.toContain('50M');
    });

    test('the same reset happens at character_switching, before character_switched arrives', async () => {
        // dataManager sets characterSkills to the arriving character's data
        // synchronously, but character_switched itself is deferred — so the
        // overlay's own 1s redraw timer can land in the gap between the two,
        // reading the arriving character's skills against a session baseline
        // that is still the departing character's. Only firing
        // character_switching here (never character_switched) reproduces
        // exactly that gap: if the reset only happened on character_switched,
        // this render would still show the spurious gain.
        const { registeredRows } = await import('../../utils/overlay-rows.js');
        const sessionRow = registeredRows().find((entry) => entry.key === 'combatSession');

        const readSessionTotal = () => {
            const container = document.createElement('div');
            sessionRow.render(container);
            return container.textContent;
        };

        fire('new_battle');
        vi.advanceTimersByTime(30_000);
        grant('melee', 500);
        expect(readSessionTotal()).toContain('500 exp');

        game.skills = game.skills.map((skill) => ({ ...skill, experience: skill.experience + 50_000_000 }));
        dataManager.emit('character_switching', {});

        const duringTheGap = readSessionTotal();
        expect(duringTheGap).not.toContain('50.0M');
        expect(duringTheGap).not.toContain('50M');
    });
});

describe('whether the panel is open', () => {
    test('follows what is on the page: closed, shown, closed by its button, folded, torn off', () => {
        expect(combatLevelPanel.isOpen()).toBe(false);
        combatLevelPanel.show();
        expect(combatLevelPanel.isOpen()).toBe(true);
        combatLevelPanel.minimizeCtl.setCollapsed(true);
        expect(combatLevelPanel.minimizeCtl.collapsed).toBe(true);
        expect(combatLevelPanel.isOpen()).toBe(true);
        [...combatLevelPanel.panel.querySelectorAll('button')].find((b) => b.textContent === '✕').click();
        expect(combatLevelPanel.isOpen()).toBe(false);
        combatLevelPanel.show();
        combatLevelPanel.panel.remove();
        expect(combatLevelPanel.isOpen()).toBe(false);
    });

    test('writes no open flag, with or without remember, and marks its root as a panel', () => {
        openFlag.mockClear();
        for (const options of [{ remember: false }, undefined]) {
            combatLevelPanel.show(options);
            expect(combatLevelPanel.panel.getAttribute('data-toolasha-surface')).toBe('panel');
            combatLevelPanel.hide(options);
            expect(combatLevelPanel.isOpen()).toBe(false);
        }
        expect(openFlag).not.toHaveBeenCalled();
    });
});
