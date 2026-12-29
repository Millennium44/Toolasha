/** @vitest-environment happy-dom */

/**
 * The Path with torches short in a run, on the panel: what is drawn, what the line says, and what Next does with it.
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
/** What is in the inventory, which a run never gets more from */
const bag = vi.hoisted(() => ({ items: null }));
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
        getInventory: () => bag.items,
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
const { resetPanelCache } = await import('./labyrinth-path-stepper.js');

const FLOOR = 12;
const UNCLEARABLE = 999;
const CHEST = '/labyrinth_room_types/treasure';
const status = () => document.querySelector('.mwi-labyrinth-tile-controls-status').textContent;
const overlay = (idx) => document.querySelector(`.mwi-labyrinth-path-overlay[data-tile-index="${idx}"]`);
/** Rooms drawn with a "Shroud" mark, by index */
const marked = () =>
    [...document.querySelectorAll('.mwi-labyrinth-path-overlay[data-tile-index]')]
        .filter((el) => el.textContent.startsWith('Shroud'))
        .map((el) => Number(el.dataset.tileIndex))
        .sort((a, b) => a - b);
const targets = () => labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx).sort((a, b) => a - b);

/** A room of the drawing: S cleared, X below the clear threshold, a number its seconds, T chest, U and F not in sight */
function roomOf(word) {
    if (word === 'U' || word === 'F') return null;
    if (word === 'S') return { isCleared: true, roomType: '/labyrinth_room_types/rest' };
    if (word === 'T') return { roomType: CHEST };
    const recommendedLevel = word === 'X' ? UNCLEARABLE : Number(word);
    return { roomType: '/labyrinth_room_types/skilling', skillHrid: '/skills/woodcutting', recommendedLevel };
}

const LATER = `S X X X T X X X
               S 543 84 X X X X X
               S T X X 704 X X X
               182 T 704 72 X X X X
               U U T S S S 122 X
               U X X X X X X 122
               U U X T X X X 85
               U U U X X T X F`;
const LINE = `S 10 50 20
              X X X 40
              X X X 30
              X X X F`;

let lab;
let panel;
/** Put a floor on the page, in a run holding `torch` and `shroud` */
function mount(text, torch, shroud) {
    const rooms = text
        .trim()
        .split('\n')
        .map((row) => row.trim().split(/\s+/).map(roomOf));
    const side = rooms.length;
    document.body.innerHTML = '<div id="root"></div>';
    const grid = document.createElement('div');
    for (let i = 0; i < side * side; i++) {
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        grid.appendChild(cell);
    }
    const wrapper = document.createElement('div');
    wrapper.appendChild(grid);
    document.body.appendChild(wrapper);
    lab = {
        roomData: rooms,
        currentFloor: FLOOR,
        pathData: '[]',
        torchItemHrid: '/items/expert_torch',
        torchCount: torch,
        shroudItemHrid: '/items/expert_shroud',
        shroudCount: shroud,
    };
    const joined = (x, y, path) =>
        [
            [x - 1, y],
            [x + 1, y],
            [x, y - 1],
            [x, y + 1],
        ].some(([a, b]) => lab.roomData[b]?.[a]?.isCleared || path.some((r) => r.x === a && r.y === b));
    panel = {
        handleRoomClick: () => {},
        state: { supplyMode: null },
        props: {
            characterLabyrinth: lab,
            characterInfo: { labyrinthPathCap: 5 },
            updateLabyrinthPathHandler: () => {},
        },
        isRoomPathable: (x, y, _lab, path) => joined(x, y, path),
        isValidShroudTarget: (x, y) => !lab.roomData[y][x]?.isCleared && joined(x, y, []),
    };
    document.getElementById('root')._reactRootContainer = {
        current: { stateNode: null, sibling: null, child: { stateNode: panel, child: null, sibling: null } },
    };
    resetPanelCache();
    Object.assign(labyrinthClearRate, {
        roomData: rooms,
        currentFloor: FLOOR,
        _labyrinth: lab,
        _pathData: '[]',
        _tileControlsCollapsed: false,
    });
    labyrinthClearRate.injectTileControls();
    return side;
}

beforeEach(() => {
    settings.map.clear();
    settings.map.set('labyrinthPathUnknownMode', 'shroud');
    character.id = 'me';
    bag.items = null;
    vi.spyOn(labyrinthClearRate, 'computeSkillingRoomClear').mockImplementation((_skill, level) => ({
        clearChance: level === UNCLEARABLE ? 0 : 1,
        expectedSeconds: level,
    }));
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
        _pathData: null,
        _shroudStepPlan: null,
        _tileControlsCollapsed: undefined,
    });
});

describe('what is drawn', () => {
    test('a clearable room shrouded to save a torch is marked, is a Shroud step, and the line says so', async () => {
        mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(marked()).toEqual([2, 3, 7, 11]);
        expect(targets()).toEqual([2, 3, 7, 11]);
        expect(status()).toBe(
            'Path: 6 rooms · 0 chests · torches run out first: 4 of 6 shrouds, 4 of them to save torches'
        );
    });

    test('with no shroud left the line says so in place of counting none of none', async () => {
        mount(LINE, 8, 0);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('torches are short, no shrouds left');
        expect(status()).not.toContain('0 of 0');
    });

    test('none is shrouded for a torch with advanced shrouds, which fail on this floor', async () => {
        mount(LINE, 4, 6);
        lab.shroudItemHrid = '/items/advanced_shroud';
        await labyrinthClearRate.runPathCalculation();
        // Four torches do not pay for six rooms, so the way goes through two that need a shroud, as it always did
        expect(marked()).toEqual([5, 6]);
        expect(status()).not.toContain('torches run out first');
    });

    test('with torches enough nothing is marked and the line is the one it was', async () => {
        mount(LINE, 90, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(marked()).toEqual([]);
        expect(targets()).toEqual([]);
        expect(status()).not.toContain('torches run out first');
        expect(status()).toBe('Path: 6 rooms · 0 shrouds · 0 chests');
    });

    test('a player floor: five chests with 8 torches and 6 shrouds', async () => {
        mount(LATER, 8, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('Path: 11 rooms');
        expect(status()).toContain('5 chests · torches run out first: 4 of 6 shrouds');
        expect(marked()).toEqual(targets());
    });

    test('chests left out by the Chests choice are told apart from those the supplies do not reach', async () => {
        settings.map.set('labyrinthPathChests', 'none');
        mount(LATER, 8, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('left out by choice');
        expect(status()).not.toMatch(/chests? left out(?! by choice)/);
    });

    test('a room already in the game queue is entered, so it is never marked', async () => {
        mount(LINE, 4, 6);
        labyrinthClearRate._pathData = '[{"x":1,"y":0},{"x":2,"y":0}]';
        await labyrinthClearRate.runPathCalculation();
        expect(marked()).not.toContain(2);
        expect(marked().length).toBeGreaterThan(0);
    });
});

describe('rooms queued by hand off the way', () => {
    test('an exit they keep out of reach is said to be for them', async () => {
        // The route to the exit takes all six torches; the two rooms queued below the entrance take two
        mount(
            `S 10 50 20
             5 X X 40
             5 X X 30
             X X X F`,
            6,
            0
        );
        const queued = [
            { x: 0, y: 1 },
            { x: 0, y: 2 },
        ];
        labyrinthClearRate._pathData = JSON.stringify(queued);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('queued rooms use the torches the exit needs');
        labyrinthClearRate._pathData = '[]';
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toMatch(/^Path: 6 rooms/);
        // Two fewer torches reach it neither way, so the queue is not to blame
        mount(LINE, 4, 0);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('the way out needs 6');
    });
});

describe('only what the run itself holds', () => {
    const held = (hrid, count) => ({ itemHrid: hrid, itemLocationHrid: '/item_locations/inventory', count });

    test('torches and shrouds in the inventory do not make a run any less short', async () => {
        bag.items = [held('/items/expert_torch', 500), held('/items/expert_shroud', 500)];
        mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(marked()).toEqual([2, 3, 7, 11]);
        expect(status()).toContain('4 of 6 shrouds');
        expect(status()).not.toMatch(/buy|restock|market/i);
    });

    test('with the counts of the run unreadable the inventory is not planned with', async () => {
        bag.items = [held('/items/expert_torch', 4), held('/items/expert_shroud', 6)];
        mount(LINE, 4, 6);
        for (const key of ['torchItemHrid', 'torchCount', 'shroudItemHrid', 'shroudCount']) delete lab[key];
        await labyrinthClearRate.runPathCalculation();
        expect(marked()).toEqual([]);
        expect(status()).not.toContain('torches run out first');
    });
});

describe('Next', () => {
    /** Press Next until the floor is done, the game entering what is queued when there is nothing else to press */
    async function walk(side, { replan }) {
        const spent = { torch: 0, shroud: 0 };
        const entered = [];
        const shrouded = [];
        // The first queued room is the one being run: its torch goes when it is entered
        const enter = () => {
            const [room] = JSON.parse(lab.pathData);
            const idx = room ? room.y * side + room.x : null;
            if (idx === null || entered.includes(idx)) return;
            entered.push(idx);
            lab.torchCount--;
            spent.torch++;
        };
        for (let press = 0; press < 80; press++) {
            const planned = new Set(targets());
            const step = labyrinthClearRate.describeNextStep();
            const queue = JSON.parse(lab.pathData);
            if (step.kind === 'route') {
                // The worst that could happen: a room meant for a shroud is queued instead
                expect(planned.has(step.idx)).toBe(false);
                lab.pathData = JSON.stringify([...queue, { x: step.x, y: step.y }]);
            } else if (step.kind === 'shroud') {
                expect(planned.has(step.idx)).toBe(true);
                lab.roomData[step.y][step.x] = { ...lab.roomData[step.y][step.x], isCleared: true };
                lab.shroudCount--;
                spent.shroud++;
                shrouded.push(step.idx);
            } else if (queue.length) {
                const [room] = queue;
                lab.roomData[room.y][room.x] = { ...(lab.roomData[room.y][room.x] ?? {}), isCleared: true };
                lab.pathData = JSON.stringify(queue.slice(1));
            } else break;
            enter();
            expect(Math.min(lab.torchCount, lab.shroudCount)).toBeGreaterThanOrEqual(0);
            labyrinthClearRate._pathData = lab.pathData;
            if (replan) await labyrinthClearRate.runPathCalculation();
        }
        return { spent, entered, shrouded };
    }

    test.each([
        ['on the route as drawn', false],
        ['with the route drawn again after every press', true],
    ])('walks a player floor to the exit within what is held, %s', async (_name, replan) => {
        const side = mount(LATER, 8, 6);
        await labyrinthClearRate.runPathCalculation();
        const chests = [...labyrinthClearRate._shroudStepPlan.route].filter(
            (i) => lab.roomData[Math.floor(i / side)][i % side]?.roomType === CHEST
        );
        const { spent, entered, shrouded } = await walk(side, { replan });
        expect(chests).toHaveLength(5);
        expect(entered).toEqual(expect.arrayContaining([...chests, 63]));
        expect(spent.torch + spent.shroud).toBe(11);
        expect(spent.torch).toBeLessThanOrEqual(8);
        expect(shrouded).not.toContain(63);
    });

    test('a floor of rooms that could all be cleared: the marked ones are shrouded, the rest entered', async () => {
        const side = mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        const { spent, entered, shrouded } = await walk(side, { replan: false });
        expect(shrouded).toEqual([2, 3, 7, 11]);
        expect(entered).toEqual([1, 15]);
        expect(spent).toEqual({ torch: 2, shroud: 4 });
    });

    test('turned off and on, nothing is remembered of the floor having been short', async () => {
        mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        labyrinthClearRate.disable();
        mount(LINE, 40, 2);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).not.toContain('torches run out first');
    });

    test('a floor once short stays so while shrouds are used up, and a new floor starts afresh', async () => {
        mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        lab.torchCount = 40;
        lab.shroudCount = 2;
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toContain('torches run out first');
        lab.currentFloor = labyrinthClearRate.currentFloor = FLOOR + 1;
        await labyrinthClearRate.runPathCalculation();
        expect(status()).not.toContain('torches run out first');
    });

    test('nor is it in a later run on the same floor, when the game gives no start time to tell the two apart', async () => {
        mount(LINE, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        const onFloor = (currentFloor) =>
            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { ...lab, currentFloor } });
        onFloor(1);
        onFloor(FLOOR);
        mount(LINE, 40, 2);
        await labyrinthClearRate.runPathCalculation();
        expect(status()).toBe('Path: 6 rooms · 0 shrouds · 0 chests');
    });
});

describe('a room revealed on the way', () => {
    /** Two rooms not in sight on the only way, counted as shrouds */
    const HIDDEN = `S 10 U 20
                    X X X U
                    X X X 30
                    X X X F`;
    const reveal = (x, y, room) => {
        lab.roomData[y][x] = room;
        labyrinthClearRate.refreshRevealedPathOverlays();
    };

    test('a shroud only guessed for it goes while the plan leaves a torch over, and is kept when none is left', async () => {
        mount(HIDDEN, 5, 2);
        await labyrinthClearRate.runPathCalculation();
        // Two guessed shrouds and four rooms to enter, with five torches
        expect(targets()).toEqual([2, 7]);
        expect(status()).toContain('torches run out first: 2 of 2 shrouds');
        expect(overlay(2).textContent).toBe('Shroud?');
        reveal(2, 0, roomOf('50'));
        expect(overlay(2).textContent).toBe('');
        expect(targets()).toEqual([7]);
        reveal(3, 1, roomOf('60'));
        expect(overlay(7).textContent).toBe('Shroud');
        expect(targets()).toEqual([7]);
    });

    test('torches the queued rooms off the way take are not left over', async () => {
        mount(
            `S 10 U 20
             5 X X U
             X X X 30
             X X X F`,
            4,
            2
        );
        labyrinthClearRate._pathData = '[{"x":1,"y":0},{"x":0,"y":1}]';
        await labyrinthClearRate.runPathCalculation();
        // The first room is being run. Three of the four torches are for the rest of the way, and one for the room queued
        // below the entrance
        expect(targets()).toEqual([2, 7]);
        expect(labyrinthClearRate._shroudStepPlan.torchesOver).toBe(0);
        reveal(2, 0, roomOf('50'));
        expect(targets()).toEqual([2, 7]);
    });

    test('one planned to save a torch is kept, however many torches are over', async () => {
        settings.map.set('labyrinthPathUnknownMode', 'clearable');
        mount(HIDDEN, 4, 2);
        await labyrinthClearRate.runPathCalculation();
        // Six rooms for four torches: the known ones go first, so a third shroud would be one not in sight
        labyrinthClearRate._shroudStepPlan.torchesOver = 5;
        const [saved] = targets();
        const [x, y] = [saved % 4, Math.floor(saved / 4)];
        overlay(saved).dataset.pending = '1';
        reveal(x, y, roomOf('50'));
        expect(targets()).toContain(saved);
    });

    test('a chest is entered with a torch, whatever was planned for it', async () => {
        mount(HIDDEN, 4, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(targets()).toContain(7);
        reveal(3, 1, roomOf('T'));
        expect(targets()).not.toContain(7);
    });

    test('with torches enough it loses it, as before', async () => {
        mount(HIDDEN, 90, 6);
        await labyrinthClearRate.runPathCalculation();
        expect(targets()).toContain(2);
        reveal(2, 0, roomOf('50'));
        expect(targets()).not.toContain(2);
        expect(overlay(2).textContent).toBe('');
    });
});
