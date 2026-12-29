/** @vitest-environment happy-dom */

/**
 * The gear panel's Path group: what the player chooses about the route, through the select's own change event, on a
 * route Path really draws.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/** The settings, and the callbacks registered for each */
const settings = vi.hoisted(() => ({ map: new Map(), watchers: [] }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        setSetting: () => {},
        onSettingChange: (key, cb) => {
            const watcher = { key, cb };
            settings.watchers.push(watcher);
            return () => settings.watchers.splice(settings.watchers.indexOf(watcher), 1);
        },
        getSettingValue: (key, fallback) => settings.map.get(key) ?? fallback,
        // As the real one: listeners are called inside the write
        setSettingValue: (key, value) => {
            settings.map.set(key, value);
            for (const watcher of [...settings.watchers]) if (watcher.key === key) watcher.cb(value);
        },
        Z_NOTIFICATION: 10500,
        Z_FLOATING_PANEL: 10100,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {}, onReady: () => () => {} },
}));
const character = vi.hoisted(() => ({ id: 'me' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        getSkills: () => [],
        getInitClientData: () => null,
        getCommunityBuffLevel: () => 0,
        getCharacterTalismans: () => [],
        getSlottedTalismans: () => [],
        getCharacterGuildBuffLevel: () => 0,
        getInventory: () => null,
        getEquipment: () => new Map(),
        characterData: null,
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        getJSON: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => null,
        set: async () => true,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => false, getPrice: () => null } }));

const { default: labyrinthClearRate } = await import('./labyrinth-clear-rate.js');
const { describeRouteStep } = await import('./labyrinth-path-stepper.js');

const FLOOR = 5;
const q = (suffix) => document.querySelector(`.mwi-labyrinth-tile-controls-${suffix}`);
/** Rooms of the drawn route, by index */
const drawn = () =>
    [...document.querySelectorAll('.mwi-labyrinth-path-overlay[data-tile-index]')]
        .map((el) => Number(el.dataset.tileIndex))
        .sort((a, b) => a - b);

/** A fight of the given seconds; the clear time is read off the level by the stand-in below */
const fight = (seconds) => ({
    roomType: '/labyrinth_room_types/skilling',
    skillHrid: '/skills/woodcutting',
    recommendedLevel: seconds,
});
const UNCLEARABLE = 999;
const cleared = () => ({ isCleared: true, roomType: '/labyrinth_room_types/rest' });

/** Put a floor on the page with the toolbar above it */
function mount(rooms) {
    document.body.innerHTML = '';
    const grid = document.createElement('div');
    for (let i = 0; i < rooms.length * rooms.length; i++) {
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        grid.appendChild(cell);
    }
    const wrapper = document.createElement('div');
    wrapper.appendChild(grid);
    document.body.appendChild(wrapper);
    labyrinthClearRate.roomData = rooms;
    labyrinthClearRate.currentFloor = FLOOR;
    labyrinthClearRate._tileControlsCollapsed = false;
    labyrinthClearRate._labyrinth = {
        roomData: rooms,
        currentFloor: FLOOR,
        torchItemHrid: '/items/expert_torch',
        torchCount: 90,
        shroudItemHrid: '/items/expert_shroud',
        shroudCount: 9,
    };
    labyrinthClearRate.injectTileControls();
}

/** Pick an option the way a player does */
function pick(suffix, value) {
    const select = q(suffix);
    select.value = value;
    expect(select.value).toBe(value);
    select.dispatchEvent(new Event('change'));
}

let run;
/** The path runs a change set off, all finished */
const settled = () => Promise.all(run.mock.results.map(({ value }) => value));

beforeEach(() => {
    settings.map.clear();
    character.id = 'me';
    vi.spyOn(labyrinthClearRate, 'computeSkillingRoomClear').mockImplementation((_skill, level) => ({
        clearChance: level === UNCLEARABLE ? 0 : 1,
        expectedSeconds: level,
    }));
    run = vi.spyOn(labyrinthClearRate, 'runPathCalculation');
    labyrinthClearRate.watchHalfSettings();
});

afterEach(() => {
    labyrinthClearRate.closeTileSettings();
    labyrinthClearRate.disable();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    Object.assign(labyrinthClearRate, {
        roomData: null,
        currentFloor: null,
        _labyrinth: null,
        _shroudStepPlan: null,
        _tileControlsCollapsed: undefined,
    });
});

describe('the Path group of the gear panel', () => {
    test('stands directly above the Beacons group and wraps instead of running over', () => {
        mount([
            [cleared(), fight(10)],
            [fight(20), null],
        ]);
        const group = q('path-settings');
        expect(q('settings-panel').contains(group)).toBe(true);
        expect(group.firstElementChild.textContent).toBe('Path');
        expect(group.nextElementSibling).toBe(q('beacon-settings'));
        expect(group.style.flexWrap).toBe('wrap');
        expect(group.style.maxWidth).toBe('100%');
        for (const select of group.querySelectorAll('select')) {
            expect(select.style.maxWidth).toBe('100%');
            expect(select.title.length).toBeGreaterThan(20);
        }
    });
});

describe('Equal routes', () => {
    const SUFFIX = 'path-tie-break';
    /** Two ways of five rooms: 40 seconds down the right, or past the hidden room along the bottom */
    const floor = () => [
        [cleared(), cleared(), fight(10), fight(10)],
        [cleared(), fight(500), fight(500), fight(10)],
        [fight(20), fight(500), fight(500), fight(10)],
        [fight(20), null, fight(20), null],
    ];
    const QUICK = [2, 3, 7, 11, 15];
    const SEEING = [8, 12, 13, 14, 15];

    beforeEach(() => settings.map.set('labyrinthPathUnknownMode', 'clearable'));

    test('is Faster until chosen otherwise', () => {
        mount(floor());
        expect(q(SUFFIX).value).toBe('time');
        expect([...q(SUFFIX).options].map((o) => [o.value, o.textContent])).toEqual([
            ['time', 'Route: Faster'],
            ['reveals', 'Route: More reveals'],
        ]);
        // Something else in storage reads as the default, in the select and for the planner
        settings.map.set('labyrinthPathTieBreak', 'fastest');
        mount(floor());
        expect(q(SUFFIX).value).toBe('time');
        expect(labyrinthClearRate.readPathChoices().tieBreak).toBe('time');
    });

    test('a change is saved and draws the route on screen again, once', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        expect(drawn()).toEqual(QUICK);
        run.mockClear();

        pick(SUFFIX, 'reveals');
        await settled();
        expect(settings.map.get('labyrinthPathTieBreak')).toBe('reveals');
        expect(run).toHaveBeenCalledTimes(1);
        expect(drawn()).toEqual(SEEING);
        expect(labyrinthClearRate._shroudStepPlan.route).toEqual(SEEING);

        pick(SUFFIX, 'time');
        await settled();
        expect(drawn()).toEqual(QUICK);
    });

    test('with no route on screen it is only saved', () => {
        mount(floor());
        pick(SUFFIX, 'reveals');
        expect(settings.map.get('labyrinthPathTieBreak')).toBe('reveals');
        expect(run).not.toHaveBeenCalled();
        expect(drawn()).toEqual([]);
    });

    test('a route drawn for another floor or character is not drawn again', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        run.mockClear();
        labyrinthClearRate.currentFloor = FLOOR + 1;
        pick(SUFFIX, 'reveals');
        labyrinthClearRate.currentFloor = FLOOR;
        character.id = 'someone-else';
        pick(SUFFIX, 'time');
        expect(run).not.toHaveBeenCalled();
    });

    test('a path that waits behind the room calculation is not withdrawn: it reads the choice when it plans', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        labyrinthClearRate.tileCalcRunning = true;
        void labyrinthClearRate.runPathCalculation();
        expect(labyrinthClearRate._pathQueued).toBe(true);
        run.mockClear();
        pick(SUFFIX, 'reveals');
        expect(run).not.toHaveBeenCalled();
        expect(labyrinthClearRate._pathQueued).toBe(true);
        // The wait can take minutes, and Next must not follow the route of the old choice through it
        expect(labyrinthClearRate._shroudStepPlan).toBe(null);
        expect(drawn()).toEqual([]);
        expect(q('status').textContent).toBe('');
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._pathQueued = false;
    });

    test('changed while the map is off the screen, Next has no outdated route left to follow', async () => {
        const { default: config } = await import('../../core/config.js');
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        expect(labyrinthClearRate._shroudStepPlan.route).toEqual(QUICK);
        run.mockClear();
        document.body.innerHTML = '';
        config.setSettingValue('labyrinthPathTieBreak', 'reveals');
        expect(run).not.toHaveBeenCalled();
        expect(labyrinthClearRate._shroudStepPlan).toBe(null);

        // Back on the map a press of Path draws it by the new choice
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        expect(labyrinthClearRate._shroudStepPlan.route).toEqual(SEEING);
    });

    test('with the step buttons off, which drops what Next follows, the drawn route still changes', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        labyrinthClearRate.syncStepButtons();
        expect(labyrinthClearRate._shroudStepPlan).toBe(null);
        expect(drawn()).toEqual(QUICK);
        run.mockClear();
        pick(SUFFIX, 'reveals');
        await settled();
        expect(run).toHaveBeenCalledTimes(1);
        expect(drawn()).toEqual(SEEING);
    });

    test('once the route is cleared with the Clear button, a change is only saved', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        run.mockClear();
        q('clear-button').click();
        pick(SUFFIX, 'reveals');
        expect(run).not.toHaveBeenCalled();
        expect(drawn()).toEqual([]);
    });

    test('the choice is still there when the toolbar is built again', () => {
        mount(floor());
        pick(SUFFIX, 'reveals');
        document.querySelector('.mwi-labyrinth-tile-controls').remove();
        document.querySelectorAll('.mwi-labyrinth-tile-controls-settings-panel').forEach((el) => el.remove());
        labyrinthClearRate.injectTileControls();
        expect(document.querySelectorAll(`.mwi-labyrinth-tile-controls-${SUFFIX}`)).toHaveLength(1);
        expect(q(SUFFIX).value).toBe('reveals');
    });

    test('a change on the Settings page moves the select and draws the route again', async () => {
        const { default: config } = await import('../../core/config.js');
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        run.mockClear();
        config.setSettingValue('labyrinthPathTieBreak', 'reveals');
        await settled();
        expect(q(SUFFIX).value).toBe('reveals');
        expect(run).toHaveBeenCalledTimes(1);
        expect(drawn()).toEqual(SEEING);
    });

    test('nothing listens once the feature is off', () => {
        const heard = () => settings.watchers.filter(({ key }) => key.startsWith('labyrinthPath')).length;
        expect(heard()).toBeGreaterThan(0);
        labyrinthClearRate.disable();
        expect(heard()).toBe(0);
    });
});

describe('Chests', () => {
    const SUFFIX = 'path-chests';
    /** The way out runs down the left and along the bottom; one chest is beside it, the other three rooms up the right */
    const floor = () => {
        const bar = () => fight(UNCLEARABLE);
        const chest = () => ({ roomType: '/labyrinth_room_types/treasure' });
        return [
            [cleared(), bar(), bar(), bar(), chest()],
            [fight(10), bar(), bar(), bar(), fight(10)],
            [fight(10), chest(), bar(), bar(), fight(10)],
            [fight(10), bar(), bar(), bar(), fight(10)],
            [fight(10), fight(10), fight(10), fight(10), null],
        ];
    };
    const WAY = [5, 10, 15, 20, 21, 22, 23, 24];
    const sorted = (rooms) => rooms.sort((a, b) => a - b);
    const status = () => q('status').textContent;

    test('is All until chosen otherwise', () => {
        mount(floor());
        expect(q(SUFFIX).value).toBe('all');
        expect([...q(SUFFIX).options].map((o) => [o.value, o.textContent])).toEqual([
            ['all', 'Chests: All'],
            ['near', 'Chests: Near the route'],
            ['none', 'Chests: None'],
        ]);
    });

    test('each choice draws its route, and says how many chests it leaves', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        expect(drawn()).toEqual(sorted([...WAY, 11, 4, 9, 14, 19]));
        expect(status()).toContain('· 2 chests');
        expect(status()).not.toContain('left out');
        run.mockClear();

        pick(SUFFIX, 'near');
        await settled();
        expect(settings.map.get('labyrinthPathChests')).toBe('near');
        expect(run).toHaveBeenCalledTimes(1);
        expect(drawn()).toEqual(sorted([...WAY, 11]));
        expect(status()).toContain('· 1 chest · 1 chest left out by choice');

        pick(SUFFIX, 'none');
        await settled();
        expect(drawn()).toEqual(WAY);
        expect(status()).toContain('· 0 chests · 2 chests left out by choice');

        pick(SUFFIX, 'all');
        await settled();
        expect(status()).not.toContain('left out');
    });

    test('a chest the torches do not reach is not said to be left out by choice', async () => {
        mount(floor());
        Object.assign(labyrinthClearRate._labyrinth, { torchCount: 9, shroudCount: 0 });
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('1 chest left out');
        pick(SUFFIX, 'near');
        await settled();
        expect(drawn()).toEqual(sorted([...WAY, 11]));
        expect(status()).not.toContain('by choice');
    });

    test('with the exit out of reach and None nothing is drawn, and back on All the chest in reach is', async () => {
        mount(floor());
        settings.map.set('labyrinthPathChests', 'none');
        Object.assign(labyrinthClearRate._labyrinth, { torchCount: 3, shroudCount: 0 });
        await labyrinthClearRate.runPathCalculation();
        expect(drawn()).toEqual([]);
        expect(status()).toContain('No route to the exit');
        run.mockClear();
        pick(SUFFIX, 'all');
        await settled();
        expect(run).toHaveBeenCalledTimes(1);
        expect(drawn()).toEqual([5, 10, 11]);
        expect(status()).toContain('chests only: 1 chest');
    });

    test('with the way out done, None leaves Next nothing to queue and All the chest', async () => {
        const rooms = floor().map((row) => row.map((room) => (room?.recommendedLevel === 10 ? cleared() : room)));
        rooms[4][4] = { roomType: '', recommendedLevel: 0, isCleared: true };
        mount(rooms);
        const panel = {
            state: {},
            props: {
                characterLabyrinth: { roomData: rooms, currentFloor: FLOOR, pathData: '[]' },
                updateLabyrinthPathHandler: () => {},
            },
            isRoomPathable: () => true,
        };
        const next = () => describeRouteStep({ plan: labyrinthClearRate._shroudStepPlan, panel, characterId: 'me' });
        await labyrinthClearRate.runPathCalculation();
        expect(next().code).toBe('ready');
        pick(SUFFIX, 'none');
        await settled();
        expect(['done', 'nothing-needed']).toContain(next().code);
        expect(status()).toContain('2 chests left out by choice');
    });

    test('with no route on screen it is only saved', () => {
        mount(floor());
        pick(SUFFIX, 'none');
        expect(settings.map.get('labyrinthPathChests')).toBe('none');
        expect(run).not.toHaveBeenCalled();
    });
});

describe('Order', () => {
    const SUFFIX = 'path-order';
    /** The way out along the top and down the right; a chest three rooms down the left */
    const floor = () => {
        const bar = () => fight(UNCLEARABLE);
        return [
            [cleared(), fight(10), fight(10), fight(10)],
            [fight(10), bar(), bar(), fight(10)],
            [fight(10), bar(), bar(), fight(10)],
            [{ roomType: '/labyrinth_room_types/treasure' }, bar(), bar(), null],
        ];
    };
    const OUT = [1, 2, 3, 7, 11, 15];
    const CHEST = [4, 8, 12];
    const route = () => labyrinthClearRate._shroudStepPlan.route;

    /** What Next would queue on the drawn route, by the game's own rule for a room it takes */
    const press = (queue, cap = 20) => {
        const roomData = labyrinthClearRate.roomData;
        const panel = {
            state: { supplyMode: null },
            props: {
                characterLabyrinth: {
                    roomData,
                    currentFloor: FLOOR,
                    pathData: JSON.stringify(queue.map((i) => ({ x: i % 4, y: Math.floor(i / 4) }))),
                },
                characterInfo: { labyrinthPathCap: cap },
                updateLabyrinthPathHandler: () => {},
            },
            isRoomPathable: (x, y, lab, path) =>
                [
                    [x - 1, y],
                    [x + 1, y],
                    [x, y - 1],
                    [x, y + 1],
                ].some(([a, b]) => lab.roomData[b]?.[a]?.isCleared || path.some((r) => r.x === a && r.y === b)),
        };
        return describeRouteStep({ plan: labyrinthClearRate._shroudStepPlan, panel, characterId: 'me' });
    };
    /** Press Next until the whole route is queued */
    const pressAll = (queue = []) => {
        for (let step = press(queue); step.code !== 'queued'; step = press(queue)) {
            expect(step).toMatchObject({ action: 'path', code: 'ready' });
            queue.push(step.idx);
        }
        return queue;
    };

    test('is the way out first until chosen otherwise, and a change only reorders the rooms', async () => {
        mount(floor());
        expect(q(SUFFIX).value).toBe('exit');
        expect([...q(SUFFIX).options].map((o) => [o.value, o.textContent])).toEqual([
            ['exit', 'Order: Way out first'],
            ['chests', 'Order: Chests first'],
        ]);
        await labyrinthClearRate.runPathCalculation();
        expect(route()).toEqual([...OUT, ...CHEST]);
        const rooms = drawn();
        const status = q('status').textContent;
        run.mockClear();

        pick(SUFFIX, 'chests');
        await settled();
        expect(settings.map.get('labyrinthPathOrder')).toBe('chests');
        expect(run).toHaveBeenCalledTimes(1);
        expect(route()).toEqual([...CHEST, ...OUT]);
        expect(drawn()).toEqual(rooms);
        expect(q('status').textContent).toBe(status);
        expect(pressAll()).toEqual([...CHEST, ...OUT]);
    });

    test('changed with rooms already in the queue, no room is queued twice and the game takes each', async () => {
        mount(floor());
        await labyrinthClearRate.runPathCalculation();
        const queue = [press([]).idx];
        queue.push(press(queue).idx);
        expect(queue).toEqual([1, 2]);

        pick(SUFFIX, 'chests');
        await settled();
        expect(press(queue).idx).toBe(4);
        queue.push(4);

        // And back again, half way to the chest
        pick(SUFFIX, 'exit');
        await settled();
        expect(press(queue).idx).toBe(3);
        pick(SUFFIX, 'chests');
        await settled();
        pressAll(queue);
        expect(queue).toEqual([1, 2, 4, 8, 12, 3, 7, 11, 15]);
        expect(new Set(queue).size).toBe(queue.length);
    });

    test('short of shrouds, the chests come first only while the torches last for every room', async () => {
        const rooms = floor();
        rooms[1][3] = fight(UNCLEARABLE);
        settings.map.set('labyrinthPathOrder', 'chests');
        mount(rooms);
        // One shroud short; eight rooms to enter, five of them on the way out
        Object.assign(labyrinthClearRate._labyrinth, { shroudCount: 0, torchCount: 8 });
        await labyrinthClearRate.runPathCalculation();
        expect(route()).toEqual([...CHEST, ...OUT]);
        expect(q('status').textContent).not.toContain('way out first');

        labyrinthClearRate._labyrinth.torchCount = 7;
        await labyrinthClearRate.runPathCalculation();
        expect(route()).toEqual([...OUT, ...CHEST]);
        expect(q('status').textContent).toContain('way out first: torches may run out');

        // Nothing to say to a player who takes the way out first anyway
        pick(SUFFIX, 'exit');
        await settled();
        expect(route()).toEqual([...OUT, ...CHEST]);
        expect(q('status').textContent).not.toContain('way out first');
    });

    test('with no route on screen it is only saved', () => {
        mount(floor());
        pick(SUFFIX, 'chests');
        expect(settings.map.get('labyrinthPathOrder')).toBe('chests');
        expect(run).not.toHaveBeenCalled();
    });
});
