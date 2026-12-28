/**
 * @vitest-environment happy-dom
 *
 * Wiring, not arithmetic: which state paints the pill, which state must not,
 * and that the action being judged is the one the game is running rather than
 * the one at the front of the queue.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    actions: [],
    equipment: new Map(),
    inventory: [],
    items: {},
    skills: null,
    labyrinth: null,
    characterId: 'char-1',
    switching: false,
    dmHandlers: {},
    observerCallback: null,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            game.observerCallback = callback;
            return () => {
                game.observerCallback = null;
            };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return { labyrinth: game.labyrinth };
        },
        getCurrentActions: () => game.actions,
        getEquipment: () => new Map(game.equipment),
        getInventory: () => game.inventory,
        getItemDetails: (hrid) => game.items[hrid] || null,
        getCurrentCharacterId: () => game.characterId,
        getIsCharacterSwitching: () => game.switching,
        getSkills: () => game.skills,
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));

const warning = (await import('./equipment-mismatch-warning.js')).default;

const PILL = '#toolasha-equipment-mismatch';

/** The four pieces, with the bonuses the live game data carries for them. */
const ITEM_DATA = {
    '/items/red_culinary_hat': {
        name: 'Red Culinary Hat',
        equipmentDetail: { noncombatStats: { cookingEfficiency: 0.1, brewingEfficiency: 0.1 } },
    },
    '/items/eye_watch': {
        name: 'Eye Watch',
        equipmentDetail: {
            noncombatStats: { cheesesmithingEfficiency: 0.1, craftingEfficiency: 0.1, tailoringEfficiency: 0.1 },
        },
    },
    '/items/collectors_boots': {
        name: "Collector's Boots",
        equipmentDetail: {
            noncombatStats: { milkingEfficiency: 0.1, foragingEfficiency: 0.1, woodcuttingEfficiency: 0.1 },
        },
    },
    '/items/enchanted_gloves': {
        name: 'Enchanted Gloves',
        equipmentDetail: { noncombatStats: { alchemyEfficiency: 0.1, enhancingSpeed: 0.1 } },
    },
};

/** The header shape the pill anchors against. */
function buildHeader() {
    document.body.innerHTML = '';
    const info = document.createElement('div');
    info.className = 'Header_actionInfo_abc';
    const buffs = document.createElement('div');
    buffs.className = 'Header_communityBuffs_def';
    info.appendChild(buffs);
    document.body.appendChild(info);
}

function equip(slotHrid, itemHrid) {
    game.equipment.set(slotHrid, { itemHrid, itemLocationHrid: slotHrid, count: 1 });
}

function stock(itemHrid, count = 1) {
    game.inventory.push({ itemHrid, itemLocationHrid: '/item_locations/inventory', count });
}

function pillText() {
    return document.querySelector(PILL)?.querySelector('.toolasha-equipment-mismatch-text')?.textContent || null;
}

beforeEach(() => {
    game.setting = true;
    game.actions = [];
    game.equipment = new Map();
    game.inventory = [];
    game.items = { ...ITEM_DATA };
    game.labyrinth = null;
    game.characterId = 'char-1';
    game.switching = false;
    game.dmHandlers = {};
    game.observerCallback = null;
    buildHeader();
    warning.initialize();
});

afterEach(() => {
    warning.disable();
    vi.useRealTimers();
});

describe('the expensive direction: the piece is in the bag', () => {
    test('a production action with the piece unequipped names the piece', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');

        warning.render();

        expect(pillText()).toBe('Red Culinary Hat not equipped');
        expect(document.querySelector(PILL).dataset.code).toBe('production-hat');
    });

    test('the same action with the piece equipped says nothing', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        equip('/item_locations/head', '/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('a piece the player does not own at all says nothing', () => {
        game.actions = [{ actionHrid: '/actions/milking/cow', ordinal: 1 }];

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('the gloves rule fires on enhancing, whose bonus the data records as a speed stat', () => {
        game.actions = [{ actionHrid: '/actions/enhancing', ordinal: 1 }];
        stock('/items/enchanted_gloves');

        warning.render();

        expect(pillText()).toBe('Enchanted Gloves not equipped');
    });

    test('a reconnect that installs a different queue repaints', () => {
        vi.useFakeTimers();
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        warning.render();

        game.actions = [];
        game.dmHandlers.character_initialized();
        vi.runAllTimers();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('a rule the game data does not confirm is skipped rather than guessed at', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        game.items['/items/red_culinary_hat'] = { name: 'Red Culinary Hat', equipmentDetail: { noncombatStats: {} } };

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('an enhanced copy of the piece is the same piece', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        game.equipment.set('/item_locations/head', {
            itemHrid: '/items/red_culinary_hat',
            enhancementLevel: 12,
            count: 1,
        });
        stock('/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('item data that has not landed yet says nothing rather than throwing', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        // Early boot, or a reconnect that cleared the details
        game.items = {};

        expect(() => warning.render()).not.toThrow();
        expect(document.querySelector(PILL)).toBeNull();
    });

    test('only the rule the action belongs to is consulted', () => {
        // Milking with the cooking hat on: the hat's rule does not cover
        // milking, and the boots' rule has no boots to miss
        game.actions = [{ actionHrid: '/actions/milking/cow', ordinal: 1 }];
        equip('/item_locations/head', '/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });
});

describe('a family of pieces for one slot', () => {
    const hat = (name, efficiency, level) => ({
        name,
        equipmentDetail: {
            noncombatStats: { cookingEfficiency: efficiency, brewingEfficiency: efficiency },
            levelRequirements: [{ skillHrid: '/skills/cooking', level }],
        },
    });
    const copy = (itemHrid, enhancementLevel, itemLocationHrid) => ({
        itemHrid,
        enhancementLevel,
        itemLocationHrid,
        count: 1,
    });
    const inBag = (itemHrid, level = 0) => game.inventory.push(copy(itemHrid, level, '/item_locations/inventory'));
    const wear = (itemHrid, level = 0) =>
        game.equipment.set('/item_locations/head', copy(itemHrid, level, '/item_locations/head'));
    const verdict = () => warning.evaluate()?.text ?? null;

    beforeEach(() => {
        game.items = {
            ...ITEM_DATA,
            '/items/explorers_hat': hat("Explorer's Hat", 0.15, 100),
            '/items/explorers_hat_refined': hat("Explorer's Hat ★", 0.162, 115),
        };
        game.skills = [{ skillHrid: '/skills/cooking', level: 100 }];
        game.actions = [{ id: 1, ordinal: 0, actionHrid: '/actions/cooking/donut' }];
    });
    afterEach(() => {
        game.skills = null;
    });

    test("an old hat in the bag is no warning while Explorer's Hat is worn", () => {
        wear('/items/explorers_hat');
        inBag('/items/red_culinary_hat', 10);
        expect(verdict()).toBeNull();
    });

    test("Explorer's Hat in the bag beats the old one worn", () => {
        wear('/items/red_culinary_hat', 10);
        inBag('/items/explorers_hat');
        expect(verdict()).toBe("Explorer's Hat not equipped");
    });

    test('a higher enhancement can beat the better type', () => {
        // Level 15 and up: 10% x 1.5+ is more than a plain 15%
        wear('/items/red_culinary_hat', 20);
        inBag('/items/explorers_hat');
        expect(verdict()).toBeNull();
    });

    test('a piece above the character is never asked for; the best wearable one is', () => {
        inBag('/items/explorers_hat_refined');
        expect(verdict()).toBeNull();
        inBag('/items/red_culinary_hat');
        inBag('/items/explorers_hat');
        expect(verdict()).toBe("Explorer's Hat not equipped");
    });

    test("Explorer's Hat worn into a fight is named", () => {
        wear('/items/explorers_hat');
        game.actions = [{ id: 1, ordinal: 0, actionHrid: '/actions/combat/fly' }];
        expect(verdict()).toBe("Skilling gear in combat: Explorer's Hat");
    });
});

describe('skilling gear worn into a fight', () => {
    test('a production piece equipped during combat warns', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');

        warning.render();

        expect(document.querySelector(PILL).dataset.code).toBe('skilling-gear-in-combat');
        expect(pillText()).toContain("Collector's Boots");
    });

    test('combat with no production gear on says nothing', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/sighted_bamboo_boots');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });
});

describe('suppression', () => {
    test('a labyrinth room fight says nothing — the run picks the loadout, not the player', () => {
        game.actions = [{ actionHrid: '/actions/labyrinth/explore', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.labyrinth = { isActive: true };

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('an open run while fighting a regular zone still warns', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.labyrinth = { isActive: true };

        warning.render();

        expect(document.querySelector(PILL)).not.toBeNull();
    });

    test('a queued room action behind a running zone fight does not hide the warning', () => {
        game.actions = [
            { actionHrid: '/actions/labyrinth/explore', ordinal: 2 },
            { actionHrid: '/actions/combat/fly', ordinal: 1 },
        ];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.labyrinth = { isActive: true };

        warning.render();

        expect(document.querySelector(PILL)).not.toBeNull();
    });

    test('a run that ended keeps its floor and an empty room list, and is not a run', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.labyrinth = { isActive: false, currentFloor: 3, roomData: [] };

        warning.render();

        expect(document.querySelector(PILL)).not.toBeNull();
    });

    test('a run the server says has ended is not a run', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.labyrinth = { isActive: false };

        warning.render();

        expect(document.querySelector(PILL)).not.toBeNull();
    });

    test('a character mid-switch is not judged', () => {
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');
        game.switching = true;

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('a switch inside the debounce window does not paint the departing character', () => {
        vi.useFakeTimers();
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');

        warning.schedule();
        game.characterId = 'char-2';
        vi.advanceTimersByTime(1000);

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('no switch inside the window paints as usual', () => {
        vi.useFakeTimers();
        game.actions = [{ actionHrid: '/actions/combat/fly', ordinal: 1 }];
        equip('/item_locations/feet', '/items/collectors_boots');

        warning.schedule();
        vi.advanceTimersByTime(1000);

        expect(document.querySelector(PILL)).not.toBeNull();
    });
});

describe('which action is judged', () => {
    test('the running action is the lowest ordinal, not the front of the array', () => {
        // A requeued cooking repeat sits first with the higher ordinal; the
        // combat action behind it is the one actually running.
        game.actions = [
            { actionHrid: '/actions/cooking/cheese', ordinal: 7 },
            { actionHrid: '/actions/combat/fly', ordinal: 2 },
        ];
        stock('/items/red_culinary_hat');
        equip('/item_locations/feet', '/items/collectors_boots');

        warning.render();

        // Reading actions[0] would have produced the cooking-hat warning
        expect(document.querySelector(PILL).dataset.code).toBe('skilling-gear-in-combat');
    });

    test('a finished action is not the running one', () => {
        game.actions = [
            { actionHrid: '/actions/combat/fly', ordinal: 1, isDone: true },
            { actionHrid: '/actions/cooking/cheese', ordinal: 2 },
        ];
        stock('/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL).dataset.code).toBe('production-hat');
    });

    test('a solo action dragged below a running party fight is not judged', () => {
        // The live queue after dragging Apple Gummy into the first queued slot:
        // its ordinal is far below the fight's, but the fight has a party and
        // the game keeps running it. This showed "Red Culinary Hat not equipped".
        game.actions = [
            { actionHrid: '/actions/cooking/apple_gummy', ordinal: -4294967077, partyID: 0, isDone: false },
            { actionHrid: '/actions/combat/pirate_cove', ordinal: 0, partyID: 5530, isDone: false },
            { actionHrid: '/actions/crafting/philosophers_ring', ordinal: 219, partyID: 0, isDone: false },
        ];
        stock('/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('an empty queue says nothing', () => {
        stock('/items/red_culinary_hat');

        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });
});

describe('the debounce holds one timer, not a session of them', () => {
    test('repeated scheduling retains nothing', () => {
        vi.useFakeTimers();
        const spy = vi.spyOn(warning.registry, 'registerTimeout');

        // `items_updated` fires on every craft, every drop and every loadout
        // swap, and each one schedules
        for (let i = 0; i < 200; i += 1) warning.schedule();

        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();

        // And the one live timer is still cleared by teardown
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        warning.disable();
        vi.advanceTimersByTime(1000);
        expect(document.querySelector(PILL)).toBeNull();
    });
});

describe('staying where it was put', () => {
    /** Fixed rects for the two nodes `position` measures, so a move is visible */
    function measured(anchorRect) {
        const host = document.querySelector('[class*="Header_actionInfo"]');
        const anchorNode = host.querySelector('[class*="Header_communityBuffs"]');
        host.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 40, width: 480, height: 40 });
        anchorNode.getBoundingClientRect = () => anchorRect;
        return { host, anchorNode };
    }

    /** Run the queued frame now — a real one is async and the assertion is not */
    function flushFrame(work) {
        const raf = window.requestAnimationFrame;
        window.requestAnimationFrame = (callback) => {
            callback();
            return 1;
        };
        try {
            work();
        } finally {
            window.requestAnimationFrame = raf;
        }
    }

    test('a viewport change re-places the pill against the moved anchor', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');

        const nodes = measured({ left: 200, top: 0, bottom: 22, width: 220, height: 22 });
        warning.render();
        expect(document.querySelector(PILL).style.left).toBe('200px');

        // The window narrows and the header reflows. No node is inserted, so
        // the header observer never fires and nothing else would notice.
        nodes.anchorNode.getBoundingClientRect = () => ({ left: 44, top: 0, bottom: 18, width: 90, height: 18 });
        flushFrame(() => window.dispatchEvent(new Event('resize')));

        expect(document.querySelector(PILL).style.left).toBe('44px');
        expect(document.querySelector(PILL).style.top).toBe('22px');
    });

    test('a resize with the header gone takes the pill down rather than measuring a detached rect', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        measured({ left: 200, top: 0, bottom: 22, width: 220, height: 22 });
        warning.render();
        expect(document.querySelector(PILL)).not.toBeNull();

        document.body.innerHTML = '';
        flushFrame(() => window.dispatchEvent(new Event('resize')));

        expect(document.querySelector(PILL)).toBeNull();
    });

    test('the resize listener goes with the feature', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        measured({ left: 200, top: 0, bottom: 22, width: 220, height: 22 });
        warning.render();

        warning.disable();
        const spy = vi.spyOn(warning, 'reposition');
        flushFrame(() => window.dispatchEvent(new Event('resize')));

        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('teardown', () => {
    test('disable removes the pill and unhooks the header', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        warning.render();
        expect(document.querySelector(PILL)).not.toBeNull();

        warning.disable();

        expect(document.querySelector(PILL)).toBeNull();
        expect(document.querySelector('.toolasha-equipment-mismatch-host')).toBeNull();
        expect(Object.keys(game.dmHandlers)).toHaveLength(0);
    });

    test('a state that no longer warrants the pill takes it down again', () => {
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        warning.render();
        expect(document.querySelector(PILL)).not.toBeNull();

        equip('/item_locations/head', '/items/red_culinary_hat');
        warning.render();

        expect(document.querySelector(PILL)).toBeNull();
    });
});

describe('a narrow window stacks the community buffs above the action name', () => {
    const rect = (left, top, right, bottom) => () => ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
    });

    /** The header as measured at 412 px: buffs at y 3-43, the action name from y 45 */
    function draw({ buffs = [176, 217], info = rect(3, 3, 283, 104), row = rect(3, 3, 283, 43), name } = {}) {
        const host = document.querySelector('[class*="Header_actionInfo"]');
        const anchorNode = host.querySelector('[class*="Header_communityBuffs"]');
        const nameNode = document.createElement('div');
        nameNode.className = 'Header_actionName_ghi';
        host.appendChild(nameNode);
        host.getBoundingClientRect = info;
        anchorNode.getBoundingClientRect = row;
        nameNode.getBoundingClientRect = name || rect(3, 45, 283, 59);
        for (const right of buffs) {
            const buff = anchorNode.appendChild(document.createElement('div'));
            buff.getBoundingClientRect = rect(right - 40, 3, right, 43);
        }
        game.actions = [{ actionHrid: '/actions/cooking/cheese', ordinal: 1 }];
        stock('/items/red_culinary_hat');
        warning.render();
        const { left, top } = document.querySelector(PILL).style;
        return { left: parseFloat(left), top: parseFloat(top) };
    }

    test('the pill goes after the last buff, inside the row, off the name', () => {
        // x 221 and y 12-34 on screen, the host starting at (3, 3)
        expect(draw()).toEqual({ left: 218, top: 9 });
    });

    test('a row too full for it takes the pill over its end rather than past the header', () => {
        expect(draw({ buffs: [346, 389], info: rect(3, 3, 389, 104), row: rect(3, 3, 389, 43) }).left).toBe(358);
    });

    test('a row running past the screen keeps the pill on it', () => {
        const width = window.innerWidth;
        Object.assign(window, { innerWidth: 375 });
        try {
            expect(draw({ buffs: [389], info: rect(3, 3, 389, 104), row: rect(3, 3, 389, 43) }).left).toBe(344);
        } finally {
            Object.assign(window, { innerWidth: width });
        }
    });

    test('with no buffs it goes above the name, as far as the screen allows', () => {
        const placed = draw({
            buffs: [],
            info: rect(3, 18, 269, 79),
            row: rect(3, 18, 269, 18),
            name: rect(3, 20, 269, 34),
        });

        // y 0 on screen: the host starts at 18
        expect(placed).toEqual({ left: 0, top: -18 });
    });

    test('a row beside the action name, as on a wide screen, keeps the pill under it', () => {
        const placed = draw({
            buffs: [1059],
            info: rect(7, 30, 1059, 102),
            row: rect(800, 30, 1059, 81),
            name: rect(7, 29, 754, 47),
        });

        expect(placed).toEqual({ left: 793, top: 55 });
    });

    test('an empty row to the right of the action name leaves the pill under it', () => {
        const placed = draw({
            buffs: [],
            info: rect(7, 30, 1059, 102),
            row: rect(1059, 30, 1059, 30),
            name: rect(7, 29, 1023, 47),
        });

        expect(placed).toEqual({ left: 1052, top: 4 });
    });
});
