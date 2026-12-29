/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildNewBattle } from '../../__fixtures__/wire/new-battle.js';
import { resetServerClock } from '../../core/server-clock.js';

const state = vi.hoisted(() => ({
    settings: { portraitXp: true },
    battle: null,
    receivedAt: 0,
    skills: [],
    actions: [],
    profiles: [],
    handlers: {},
    labyrinth: false,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => state.settings[key], getSettingValue: (key, fallback) => fallback },
}));
vi.mock('../../core/storage.js', () => ({ default: { getJSON: async () => state.profiles } }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, fn) => (state.handlers[type] ||= []).push(fn),
        off: (type, fn) => (state.handlers[type] = (state.handlers[type] || []).filter((other) => other !== fn)),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get battleData() {
            return state.battle;
        },
        get battleDataReceivedAt() {
            return state.receivedAt;
        },
        getCurrentCharacterId: () => 900001,
        getSkills: () => state.skills,
        getCurrentActions: () => state.actions,
        getInitClientData: () => ({
            // Total experience on reaching each level; the last row is the maximum
            levelExperienceTable: [0, 0, 1000, 10000, 100000, 1000000],
            skillDetailMap: {
                '/skills/defense': { name: 'Defense' },
                '/skills/magic': { name: 'Magic' },
                '/skills/stamina': { name: 'Stamina' },
            },
        }),
    },
}));
vi.mock('./labyrinth-activity.js', () => ({ isLabyrinthFightActive: () => state.labyrinth }));
vi.mock('./combat-unit-buff-bars.js', () => ({ isTrialArea: (area) => Boolean(area.closest('.guild')) }));
vi.mock('../../utils/combat-actions.js', () => ({ runningCombatAction: (actions) => actions[0] }));

const { _instance: instance, default: portraitXp, shortTime, nextLevel, wireLevel } = await import('./portrait-xp.js');
const { default: domObserver } = await import('../../core/dom-observer.js');
domObserver.start();

const START = Date.parse(buildNewBattle().combatStartTime);
const HOUR = 3600_000;

/** A `new_battle` in the recorded shape, with the players' run experience set */
function battle(players, startMs = START) {
    const base = buildNewBattle();
    return {
        ...base,
        combatStartTime: new Date(startMs).toISOString(),
        players: players.map(([id, name, gained]) => {
            const player = structuredClone(base.players[0]);
            player.character.id = id;
            player.character.name = name;
            player.name = name;
            player.totalSkillExperienceMap = gained;
            // No levels unless a test states them: the capture's own are far above the small table here
            player.combatDetails = {};
            return player;
        }),
    };
}

function emit(type, data) {
    for (const fn of [...(state.handlers[type] || [])]) fn(data);
}

/** The next wave arrives: dataManager holds it first, then the handlers hear it */
function wave(data) {
    state.battle = data;
    state.receivedAt = Date.now();
    emit('new_battle', data);
    instance._draw();
}

const profile = (id, name, skills, timestamp) => ({
    characterID: id,
    characterName: name,
    timestamp,
    profile: {
        sharableCharacter: { id, name },
        characterSkills: Object.entries(skills).map(([hrid, experience]) => ({
            characterID: id,
            skillHrid: `/skills/${hrid}`,
            level: 1,
            experience,
        })),
    },
});

function battlePanel(names) {
    const panel = document.createElement('div');
    panel.className = 'BattlePanel_battlePanel__x';
    const area = document.createElement('div');
    area.className = 'BattlePanel_playersArea__x';
    for (const name of names) {
        const unit = document.createElement('div');
        unit.className = 'CombatUnit_combatUnit__x';
        const label = document.createElement('div');
        label.className = 'CombatUnit_name__x';
        label.textContent = name;
        unit.appendChild(label);
        area.appendChild(unit);
    }
    panel.appendChild(area);
    document.body.appendChild(panel);
    return area;
}

const boxes = () => [...document.querySelectorAll('[data-toolasha-portrait-xp]')];
const rows = (index) => [...boxes()[index].children].map((row) => [...row.children].map((el) => el.textContent));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const ME = [900001, 'Me', { '/skills/defense': 3000, '/skills/magic': 1000, '/skills/stamina': 500 }];
const gain = (defense) => [2, 'Friend', { '/skills/defense': defense }];

async function start(names = ['Me', 'Friend']) {
    battlePanel(names);
    portraitXp.initialize();
    await settle();
    instance._draw();
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START + HOUR);
    resetServerClock();
    Object.assign(state, {
        settings: { portraitXp: true },
        battle: null,
        receivedAt: 0,
        skills: [{ skillHrid: '/skills/defense', experience: 4000, level: 2 }],
        actions: [{ actionHrid: '/actions/combat/fly' }],
        profiles: [],
        handlers: {},
        labyrinth: false,
    });
});

afterEach(() => {
    portraitXp.cleanup();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('figures', () => {
    test('short times and levels', () => {
        expect(shortTime(30)).toBe('1m');
        expect(shortTime(3 * 86400 + 4 * 3600)).toBe('3d 4h');
        expect(nextLevel(999, [0, 0, 1000])).toEqual({ level: 2, at: 1000 });
        expect(nextLevel(1000, [0, 0, 1000])).toBeNull();
    });

    test('yours: top two skills by rate, the rest and the total in the hover', async () => {
        state.battle = battle([ME]);
        await start(['Me']);
        // 6000 to go at 3000 an hour; magic has no live total here
        expect(rows(0)).toEqual([
            ['Defense/hr', '3.0K'],
            ['Level in', '2h 0m'],
            ['Magic/hr', '1.0K'],
            ['Level in', '—'],
        ]);
        expect(boxes()[0].title).toContain('4,500 XP/hr in all');
        expect(boxes()[0].title).toContain('Stamina: 500/hr');
    });

    test('every portrait has four lines; one without a profile is dashed and says why', async () => {
        state.battle = battle([ME, gain(2000), [3, 'Idle', {}]]);
        await start(['Me', 'Friend', 'Idle']);
        expect(boxes().map((box) => box.children.length)).toEqual([4, 4, 4]);
        expect(rows(1)).toEqual([
            ['Defense/hr', '2.0K'],
            ['Level in', '—'],
            ['', ''],
            ['', ''],
        ]);
        expect(boxes()[1].title).toContain('Open their profile once to see time to level.');
        expect(rows(2)[0]).toEqual(['XP/hr', '—']);
    });

    test('no rate before any time has passed', async () => {
        vi.setSystemTime(START);
        state.battle = battle([ME]);
        await start(['Me']);
        expect(rows(0)[0]).toEqual(['Defense/hr', '—']);
    });

    test('a skill at max level shows no time', async () => {
        state.skills = [{ skillHrid: '/skills/defense', experience: 1000000, level: 5 }];
        state.battle = battle([ME]);
        await start(['Me']);
        expect(rows(0)[1]).toEqual(['Level in', '—']);
        expect(boxes()[0].title).toContain('Defense: 3,000/hr, max level');
    });

    test('a dead teammate keeps their figures', async () => {
        const data = battle([gain(2000)]);
        data.players[0].currentHitpoints = 0;
        data.players[0].isActive = false;
        state.battle = data;
        await start(['Friend']);
        expect(rows(0)[0]).toEqual(['Defense/hr', '2.0K']);
    });
});

describe('a teammate', () => {
    test('profile saved before the run: its total plus the whole run, marked estimated', async () => {
        state.profiles = [profile(2, 'Friend', { defense: 2000 }, START - HOUR)];
        state.battle = battle([gain(2000)]);
        await start(['Friend']);
        // 10000 - 4000 at 2000 an hour
        expect(rows(0)[1]).toEqual(['Level in', '~3h 0m']);
        expect(boxes()[0].title).toContain('estimated from their profile');
    });

    test('a profile two levels behind the level they fight at gives no time', async () => {
        state.profiles = [profile(2, 'Friend', { defense: 2000 }, START - 30 * 24 * HOUR)];
        const data = battle([gain(2000)]);
        // Their total would read level 2; they are fighting at level 4
        data.players[0].combatDetails = { defenseLevel: 4 };
        state.battle = data;
        await start(['Friend']);
        expect(rows(0)[1]).toEqual(['Level in', '—']);
        expect(boxes()[0].title).toContain('Their profile is out of date.');
    });

    test('a level buff does not read as an out-of-date profile', async () => {
        state.profiles = [profile(2, 'Friend', { defense: 2000 }, START - HOUR)];
        const data = battle([gain(2000)]);
        data.players[0].combatDetails = { defenseLevel: 2 * 1.24838 + 3.387 };
        data.players[0].combatBuffMap = {
            '/buff_uniques/defense_coffee': {
                typeHrid: '/buff_types/defense_level',
                ratioBoost: 0.24838,
                flatBoost: 3.387,
            },
        };
        state.battle = data;
        await start(['Friend']);
        expect(rows(0)[1]).toEqual(['Level in', '~3h 0m']);
    });

    test('the recorded battle’s buffed levels come back to whole levels', () => {
        const [player] = buildNewBattle().players;
        expect(wireLevel(player, '/skills/magic')).toBe(153);
        expect(wireLevel(player, '/skills/intelligence')).toBe(150);
        expect(wireLevel(player, '/skills/defense')).toBe(150);
    });

    test('profile read mid-run: only what was gained after it is added', async () => {
        state.battle = battle([gain(2000)]);
        await start(['Friend']);
        emit('profile_shared', profile(2, 'Friend', { defense: 5000 }));
        instance._draw();
        expect(rows(0)[1]).toEqual(['Level in', '~2h 30m']);

        vi.setSystemTime(START + 2 * HOUR);
        wave(battle([gain(4000)]));
        // 5000 + 2000 gained since the read, not + 4000
        expect(rows(0)[1]).toEqual(['Level in', '~1h 30m']);
    });

    test('a saved profile from mid-run (a reload since) takes the run’s gain after it, spread evenly', async () => {
        // Half an hour into the hour that gained 2000: 1000 of it came after the read
        state.profiles = [profile(2, 'Friend', { defense: 5000 }, START + HOUR / 2)];
        state.battle = battle([gain(2000)]);
        state.receivedAt = START + HOUR;
        await start(['Friend']);
        // 6000; 4000 to go at 2000 an hour
        expect(rows(0)[1]).toEqual(['Level in', '~2h 0m']);
    });

    test('on a narrow tile only the ending of a label can wrap away', async () => {
        state.battle = battle([ME]);
        await start(['Me']);
        const labels = [...boxes()[0].children].slice(0, 2).map((row) => [...row.children[0].children]);
        expect(labels.map((parts) => parts.map((part) => part.textContent))).toEqual([
            ['Defense', '/hr'],
            ['Level', ' in'],
        ]);
    });

    test('a new run starts the count again and keeps what the last one added', async () => {
        state.profiles = [profile(2, 'Friend', { defense: 2000 }, START - HOUR)];
        state.battle = battle([gain(2000)]);
        await start(['Friend']);
        const restart = START + 2 * HOUR;
        vi.setSystemTime(restart + HOUR);
        wave(battle([gain(1000)], restart));
        await settle();
        instance._draw();
        // 2000 + 2000 kept + 1000 = 5000; 5000 to go at 1000 an hour
        expect(rows(0)).toEqual([
            ['Defense/hr', '1.0K'],
            ['Level in', '~5h 0m'],
            ['', ''],
            ['', ''],
        ]);
    });
});

describe('where it stays off', () => {
    test('the labyrinth draws nothing', async () => {
        state.labyrinth = true;
        state.battle = battle([ME]);
        await start(['Me']);
        expect(boxes()).toHaveLength(0);
    });

    test('a guild trial area draws nothing', async () => {
        state.battle = battle([ME]);
        const guild = document.createElement('div');
        guild.className = 'guild';
        guild.appendChild(battlePanel(['Me']).parentElement);
        document.body.appendChild(guild);
        portraitXp.initialize();
        instance._draw();
        expect(boxes()).toHaveLength(0);
    });

    test('the other script’s box, arriving first or later, keeps ours off', async () => {
        state.battle = battle([ME, gain(2000)]);
        await start();
        expect(boxes()).toHaveLength(2);
        const other = document.createElement('div');
        other.className = 'mwi-sim-helper-xp-rate';
        document.querySelector('[class*="playersArea"]').appendChild(other);
        instance._drawFrame();
        expect(boxes()).toHaveLength(0);
    });

    test('the setting off draws nothing; off and on mid-fight removes and redraws', async () => {
        state.battle = battle([ME, gain(2000)]);
        state.settings.portraitXp = false;
        await start();
        expect(boxes()).toHaveLength(0);

        state.settings.portraitXp = true;
        portraitXp.initialize();
        instance._draw();
        expect(boxes()).toHaveLength(2);

        portraitXp.cleanup();
        expect(boxes()).toHaveLength(0);
        expect(Object.values(state.handlers).flat()).toHaveLength(0);

        portraitXp.initialize();
        instance._draw();
        expect(boxes()).toHaveLength(2);
    });

    test('after a character switch nothing of the last one is left', async () => {
        state.battle = battle([gain(2000)]);
        await start(['Friend']);
        emit('profile_shared', profile(2, 'Friend', { defense: 5000 }));
        portraitXp.cleanup();
        expect(instance._anchors.size).toBe(0);
        state.battle = null;
        portraitXp.initialize();
        instance._draw();
        expect(boxes()).toHaveLength(0);
    });
});

describe('on the tile', () => {
    test('sits under the DPS meter when that is first, and a second draw moves nothing', async () => {
        state.battle = battle([ME]);
        const area = battlePanel(['Me']);
        const unit = area.firstElementChild;
        const meter = document.createElement('div');
        meter.setAttribute('data-toolasha-portrait-dps', '1');
        unit.prepend(meter);
        portraitXp.initialize();
        instance._draw();
        expect(unit.children[1]).toBe(boxes()[0]);

        const writes = [];
        const observer = new MutationObserver((list) => writes.push(...list));
        observer.observe(unit, { childList: true, subtree: true, attributes: true, characterData: true });
        instance._draw();
        await Promise.resolve();
        observer.disconnect();
        expect(writes).toEqual([]);
    });

    test('the battle messages alone draw and redraw it, on the next frame', async () => {
        await start(['Me']);
        expect(boxes()).toHaveLength(0);
        state.battle = battle([ME]);
        state.receivedAt = Date.now();
        emit('new_battle', state.battle);
        await vi.waitFor(() => expect(rows(0)[0]).toEqual(['Defense/hr', '3.0K']));
        vi.setSystemTime(START + 2 * HOUR);
        emit('battle_updated', {});
        await vi.waitFor(() => expect(rows(0)[0]).toEqual(['Defense/hr', '1.5K']));
    });

    test('a click on the box reaches the tile', async () => {
        state.battle = battle([ME]);
        await start(['Me']);
        const unit = document.querySelector('[class*="combatUnit"]');
        const clicked = vi.fn();
        unit.addEventListener('click', clicked);
        boxes()[0].children[0].click();
        expect(clicked).toHaveBeenCalled();
        expect(boxes()[0].style.pointerEvents).toBe('');
    });
});
