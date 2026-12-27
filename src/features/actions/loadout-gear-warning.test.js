/** @vitest-environment happy-dom */
/**
 * The gear warning against the real loadout store, the real action calculator and the game's shapes: character 32325
 * running Farmland with No Loadout while its default "All Skills" loadout exists.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({
    listeners: new Map(),
    characterId: 32325,
    actions: [],
    equipment: new Map(),
    items: [],
    settings: { loadoutGearWarning: true, loadoutSnapshot: true },
    settingCallbacks: [],
    taskAction: false,
    data: null,
    talismans: [],
    version: 0,
}));
const gameObject = vi.hoisted(() => ({ current: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => !!game.settings[key],
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        onSettingChange: (key, fn) => {
            const entry = { key, fn };
            game.settingCallbacks.push(entry);
            return () => game.settingCallbacks.splice(game.settingCallbacks.indexOf(entry), 1);
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => {
            if (!game.listeners.has(event)) game.listeners.set(event, new Set());
            game.listeners.get(event).add(fn);
        },
        off: (event, fn) => game.listeners.get(event)?.delete(fn),
        getCurrentCharacterId: () => game.characterId,
        getCurrentActions: () => game.actions,
        getEquipment: () => game.equipment,
        get characterItems() {
            return game.items;
        },
        getInventory: () => [...game.items],
        getSkills: () => [{ skillHrid: '/skills/foraging', level: 40 }],
        getInitClientData: () => game.data,
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid] || null,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getActionDrinkSlots: () => [],
        getHouseRooms: () => new Map(),
        getHouseRoomLevel: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        getTaskSpeedBonus: () => 0,
        isTaskAction: () => game.taskAction,
        getCharacterTalismans: () => game.talismans,
        getSlottedTalismans: () => [],
        noteLoadoutsChanged: () => {},
        // The real one moves with worn gear and loadouts; an edit here stands for either
        getBuffStateVersion: () => JSON.stringify([[...game.equipment], game.version]),
        characterData: {},
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('../../core/storage.js', () => ({
    default: { getJSON: vi.fn(async () => null), setJSON: vi.fn(), get: vi.fn(async () => null), set: vi.fn() },
}));
vi.mock('../../utils/item-navigation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getGameObject: () => gameObject.current,
}));

import loadoutGearWarning, { ANSWER_TIMEOUT_MS, findBetterLoadout } from './loadout-gear-warning.js';
import store from '../combat/loadout-snapshot.js';

const TOOL = '/item_locations/foraging_tool';
const BODY = '/item_locations/body';
const RING = '/item_locations/ring';

const gear = (noncombatStats) => ({ equipmentDetail: { noncombatStats } });
const GAME_DATA = {
    actionDetailMap: {
        '/actions/foraging/farmland': {
            hrid: '/actions/foraging/farmland',
            name: 'Farmland',
            type: '/action_types/foraging',
            baseTimeCost: 6e9,
            levelRequirement: { level: 40 },
        },
        '/actions/combat/fly': { hrid: '/actions/combat/fly', name: 'Fly', type: '/action_types/combat' },
        '/actions/enhancing/enhance': {
            hrid: '/actions/enhancing/enhance',
            name: 'Enhance',
            type: '/action_types/enhancing',
        },
    },
    itemDetailMap: {
        '/items/cheese_shears': gear({ foragingSpeed: 0.15 }),
        '/items/azure_shears': gear({ foragingSpeed: 0.3 }),
        '/items/foragers_top': gear({ foragingEfficiency: 0.1 }),
        '/items/ring_of_rare_find': gear({ skillingRareFind: 0.05 }),
        '/items/tiny_shears': gear({ foragingSpeed: 0.02 }),
    },
    enhancementLevelTotalBonusMultiplierTable: {},
};

const piece = (itemLocationHrid, itemHrid, enhancementLevel = 0) => ({
    itemLocationHrid,
    itemHrid,
    enhancementLevel,
});
const loadout = (id, name, equipment, extra = {}) => ({
    id: String(id),
    name,
    actionTypeHrid: '',
    isDefault: false,
    useExactEnhancement: false,
    ordinal: id,
    equipment,
    drinks: [],
    ...extra,
});
const own = (...hrids) =>
    hrids.map((itemHrid) => ({
        itemHrid,
        count: 1,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    }));
const setLoadouts = (...list) => {
    store.snapshots = Object.fromEntries(list.map((entry) => [entry.id, entry]));
    store.snapshotsReady = true;
    game.version++;
};
const ALL_SKILLS = () =>
    loadout(41730, 'All Skills', [piece(TOOL, '/items/azure_shears'), piece(BODY, '/items/foragers_top')], {
        isDefault: true,
    });
const farmland = (characterLoadoutID = 0) => [
    { actionHrid: '/actions/foraging/farmland', characterLoadoutID, ordinal: 1, isDone: false },
];

/** The panel and, under it, a fiber tree with the picker as the game's controlled Select */
function mountPanel({ name = 'Farmland', picker = null, actionHrid = '/actions/foraging/farmland' } = {}) {
    const panel = document.createElement('div');
    panel.className = 'SkillActionDetail_skillActionDetail__1p3aX';
    panel.innerHTML = `<div class="SkillActionDetail_name__2P1Nw">${name}</div>
        <div class="row"><div class="pick">x</div></div>
        <div class="SkillActionDetail_buttonsContainer__x"></div>`;
    document.body.appendChild(panel);
    const fiber = { stateNode: panel, memoizedProps: { actionDetail: { hrid: actionHrid } } };
    if (picker) {
        const select = {
            memoizedProps: {
                value: picker.value,
                onChange: picker.onChange,
                children: [{ props: { value: 0 } }, picker.options.map((value) => ({ props: { value } }))],
            },
            child: { stateNode: panel.querySelector('.pick') },
        };
        // An unrelated number input must not be taken for the picker
        fiber.child = { memoizedProps: { value: 5, onChange: () => {} }, sibling: select };
        select.return = fiber;
    }
    return { panel, fiber };
}

function setRoot(...fibers) {
    let root = document.getElementById('root');
    if (!root) {
        root = document.createElement('div');
        root.id = 'root';
        document.body.appendChild(root);
    }
    fibers.forEach((fiber, index) => (fiber.sibling = fibers[index + 1]));
    root._reactRootContainer = { current: { child: fibers[0] } };
}

const line = (panel) => panel.querySelector('.mwi-gear-warning');
const text = (panel) => line(panel)?.querySelector('span').textContent || null;
const emit = (event) => [...(game.listeners.get(event) || [])].forEach((fn) => fn({}));
const settle = () => vi.advanceTimersByTimeAsync(200);

async function start({ actions = farmland(), picker = null, ...rest } = {}) {
    game.actions = actions;
    const mounted = mountPanel({ picker, ...rest });
    setRoot(mounted.fiber);
    loadoutGearWarning.initialize();
    await settle();
    return mounted;
}

beforeEach(() => {
    vi.useFakeTimers();
    game.data = GAME_DATA;
    game.characterId = 32325;
    game.equipment = new Map([[TOOL, piece(TOOL, '/items/cheese_shears')]]);
    game.items = own('/items/cheese_shears', '/items/azure_shears', '/items/foragers_top');
    game.settings = { loadoutGearWarning: true, loadoutSnapshot: true };
    game.taskAction = false;
    game.talismans = [];
    gameObject.current = { handleLoadLoadout: vi.fn() };
    setLoadouts(ALL_SKILLS());
});

afterEach(() => {
    loadoutGearWarning.disable();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('while the action runs', () => {
    test('names the All Skills loadout and the percent from the worn gear', async () => {
        const { panel } = await start();
        // (1.10 / 6) * 1.30 against (1 / 6) * 1.15
        expect(text(panel)).toBe(
            '⚠ Your "All Skills" loadout does 24% more actions per hour than what you are wearing'
        );
    });

    test('one press sends one load through the game, after the click, and waits', async () => {
        const { panel } = await start();
        const button = line(panel).querySelector('button');
        button.click();
        expect(gameObject.current.handleLoadLoadout).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(gameObject.current.handleLoadLoadout.mock.calls).toEqual([[41730]]);
        expect(line(panel).querySelector('button').disabled).toBe(true);
        line(panel).querySelector('button').click();
        await vi.advanceTimersByTimeAsync(1);
        expect(gameObject.current.handleLoadLoadout).toHaveBeenCalledTimes(1);
    });

    test('says the game did not answer, then forgets it when items arrive', async () => {
        const { panel } = await start();
        line(panel).querySelector('button').click();
        await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS + 1);
        expect(text(panel)).toBe('The game did not answer. Load "All Skills" from your Loadouts.');
        expect(line(panel).querySelector('button').disabled).toBe(false);
        game.equipment = new Map([
            [TOOL, piece(TOOL, '/items/azure_shears')],
            [BODY, piece(BODY, '/items/foragers_top')],
        ]);
        emit('items_updated');
        await settle();
        expect(line(panel)).toBeNull();
    });

    test('gathered items arriving do not answer the press, nor recompute the line', async () => {
        const { panel } = await start();
        line(panel).querySelector('button').click();
        const spy = vi.spyOn(store, 'getAllSnapshots');
        [...game.listeners.get('items_updated')].forEach((fn) =>
            fn({ endCharacterItems: [{ itemHrid: '/items/egg' }] })
        );
        await settle();
        expect(line(panel).querySelector('button').disabled).toBe(true);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    test('a game without the handler says so at once', async () => {
        gameObject.current = {};
        const { panel } = await start();
        line(panel).querySelector('button').click();
        await vi.advanceTimersByTimeAsync(1);
        expect(text(panel)).toContain('did not answer');
    });

    test('nothing is sent when the loadout is no longer better at the press', async () => {
        const { panel } = await start();
        const button = line(panel).querySelector('button');
        setLoadouts();
        button.click();
        await vi.advanceTimersByTimeAsync(1);
        expect(gameObject.current.handleLoadLoadout).not.toHaveBeenCalled();
        expect(line(panel)).toBeNull();
    });

    test('a character switch before the send drops the press', async () => {
        const { panel } = await start();
        line(panel).querySelector('button').click();
        game.characterId = 99;
        emit('character_switching');
        await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS + 1);
        expect(gameObject.current.handleLoadLoadout).not.toHaveBeenCalled();
        expect(line(panel)).toBeNull();
    });
});

describe('before Start', () => {
    const picker = (value, options = [41730]) => ({ value, onChange: vi.fn(), options });

    test('No Loadout: the line sits under the picker row and Use it only sets the picker', async () => {
        const choice = picker(0);
        const { panel } = await start({ actions: [], picker: choice });
        expect(text(panel)).toBe(
            '⚠ Your "All Skills" loadout does 24% more actions per hour than what this would start in'
        );
        expect(panel.querySelector('.row').nextElementSibling).toBe(line(panel));
        line(panel).querySelector('button').click();
        await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS);
        expect(choice.onChange.mock.calls[0][0]).toEqual({ target: { value: 41730 } });
        expect(gameObject.current.handleLoadLoadout).not.toHaveBeenCalled();
    });

    test('the best loadout already picked shows nothing', async () => {
        const { panel } = await start({ actions: [], picker: picker(41730) });
        expect(line(panel)).toBeNull();
    });

    test('a picked non-default better than the default is left alone, a worse one names the best', async () => {
        setLoadouts(
            ALL_SKILLS(),
            loadout(5, 'Slow', [piece(TOOL, '/items/cheese_shears')], { actionTypeHrid: '/action_types/foraging' })
        );
        const worse = await start({ actions: [], picker: picker(5, [41730, 5]) });
        expect(text(worse.panel)).toContain('"All Skills" loadout does 24% more');
        loadoutGearWarning.disable();
        document.body.innerHTML = '';
        setLoadouts(
            loadout(41730, 'All Skills', [piece(TOOL, '/items/cheese_shears')], { isDefault: true }),
            loadout(5, 'Fast', [piece(TOOL, '/items/azure_shears')], { actionTypeHrid: '/action_types/foraging' })
        );
        const better = await start({ actions: [], picker: picker(5, [41730, 5]) });
        expect(line(better.panel)).toBeNull();
    });

    test('a skill running in good gear still warns about a worse pick', async () => {
        game.equipment = new Map([
            [TOOL, piece(TOOL, '/items/azure_shears')],
            [BODY, piece(BODY, '/items/foragers_top')],
        ]);
        setLoadouts(ALL_SKILLS(), loadout(5, 'Slow', [piece(TOOL, '/items/cheese_shears')]));
        const { panel } = await start({ picker: picker(5, [41730, 5]) });
        expect(text(panel)).toContain('what this would start in');
    });

    test('only a loadout the picker offers is suggested', async () => {
        setLoadouts(ALL_SKILLS(), loadout(5, 'Tool only', [piece(TOOL, '/items/azure_shears')]));
        const { panel } = await start({ actions: [], picker: picker(0, [5]) });
        expect(text(panel)).toContain('"Tool only"');
    });

    test('an unreadable picker shows nothing before Start', async () => {
        const { panel } = await start({ actions: [] });
        expect(line(panel)).toBeNull();
    });

    test('another skill running does not stop the pre-Start line', async () => {
        const { panel } = await start({ actions: [{ actionHrid: '/actions/combat/fly' }], picker: picker(0) });
        expect(text(panel)).toContain('what this would start in');
    });

    test('a Chinese title is read from the component props', async () => {
        const { panel } = await start({ actions: [], name: '农场', picker: picker(0) });
        expect(text(panel)).toContain('24%');
    });
});

describe('which loadouts count', () => {
    const better = () => findBetterLoadout('/actions/foraging/farmland', game.equipment);

    test('no saved loadout, a loadout without gear, and a store not loaded yet say nothing', () => {
        setLoadouts();
        expect(better()).toBeNull();
        setLoadouts(loadout(1, 'Teas only', [], { isDefault: true }));
        expect(better()).toBeNull();
        setLoadouts(ALL_SKILLS());
        store.snapshotsReady = false;
        expect(better()).toBeNull();
    });

    test('another skill and combat loadouts are not candidates', () => {
        setLoadouts({ ...ALL_SKILLS(), actionTypeHrid: '/action_types/milking' });
        expect(better()).toBeNull();
        setLoadouts({ ...ALL_SKILLS(), actionTypeHrid: '/action_types/combat' });
        expect(better()).toBeNull();
    });

    test('the best of several is named', () => {
        setLoadouts(
            loadout(1, 'Tool only', [piece(TOOL, '/items/azure_shears')]),
            ALL_SKILLS(),
            loadout(3, 'Top only', [piece(BODY, '/items/foragers_top')])
        );
        expect(better()).toMatchObject({ id: '41730', name: 'All Skills' });
    });

    test('under 3% is not clearly worse', () => {
        game.equipment = new Map();
        game.items = own('/items/tiny_shears');
        setLoadouts(loadout(1, 'Tiny', [piece(TOOL, '/items/tiny_shears')]));
        expect(better()).toBeNull();
    });

    test('pieces no longer owned do not count toward the gain', () => {
        game.items = own('/items/cheese_shears', '/items/foragers_top');
        // Only the top is left: 1.10 / 6 against 1.15 / 6 worn, so nothing
        expect(better()).toBeNull();
        game.items = [];
        expect(better()).toBeNull();
    });

    test('an exact-level piece whose level is gone does not count', () => {
        setLoadouts({
            ...ALL_SKILLS(),
            useExactEnhancement: true,
            equipment: [piece(TOOL, '/items/azure_shears', 10)],
        });
        expect(better()).toBeNull();
    });

    test('faster but giving up rare find is not called better', () => {
        game.equipment.set(RING, piece(RING, '/items/ring_of_rare_find'));
        game.items.push(...own('/items/ring_of_rare_find'));
        expect(better()).toBeNull();
    });

    test('loadout snapshots switched off says nothing', () => {
        game.settings.loadoutSnapshot = false;
        expect(better()).toBeNull();
    });

    test('a talisman the loadout names counts only while it is owned', () => {
        game.data = {
            ...GAME_DATA,
            itemDetailMap: {
                ...GAME_DATA.itemDetailMap,
                '/items/talisman_belt': {
                    equipmentDetail: { noncombatStats: {}, combatStats: { talismanSlots: 3, talismanPower: 0 } },
                },
            },
            talismanModifierDetailMap: {
                '/talisman_modifiers/foraging_speed': {
                    hrid: '/talisman_modifiers/foraging_speed',
                    targetHrid: '/talisman_modifier_targets/noncombat_stat',
                    keys: ['ForagingSpeed'],
                    gradeValues: [0.2],
                },
            },
        };
        game.items = own('/items/cheese_shears', '/items/talisman_belt');
        setLoadouts(
            loadout(
                1,
                'Belt',
                [piece(TOOL, '/items/cheese_shears'), piece('/item_locations/belt', '/items/talisman_belt')],
                { talismanIdMap: { 1: 77 } }
            )
        );
        game.talismans = [{ id: 77, modifiers: [{ hrid: '/talisman_modifiers/foraging_speed', grade: 1 }] }];
        expect(better()).toMatchObject({ name: 'Belt' });
        game.talismans = [];
        expect(better()).toBeNull();
    });

    test('enhancing and combat panels get no line', async () => {
        const { panel } = await start({
            actions: [],
            name: 'Enhance',
            actionHrid: '/actions/enhancing/enhance',
            picker: { value: 0, onChange: vi.fn(), options: [41730] },
        });
        expect(line(panel)).toBeNull();
    });
});

describe('lifecycle', () => {
    test('turning the setting off removes the line at once, from both panels', async () => {
        game.actions = farmland();
        const first = mountPanel();
        const second = mountPanel();
        setRoot(first.fiber, second.fiber);
        loadoutGearWarning.initialize();
        await settle();
        expect(document.querySelectorAll('.mwi-gear-warning')).toHaveLength(2);
        game.settings.loadoutGearWarning = false;
        game.settingCallbacks.filter((entry) => entry.key === 'loadoutGearWarning').forEach((entry) => entry.fn(false));
        expect(document.querySelectorAll('.mwi-gear-warning')).toHaveLength(0);
        emit('items_updated');
        await settle();
        expect(document.querySelectorAll('.mwi-gear-warning')).toHaveLength(0);
        for (const event of ['items_updated', 'actions_updated', 'character_switching']) {
            expect(game.listeners.get(event).size).toBe(0);
        }
    });

    test('a redrawn panel gets one line back, and our own line does not loop', async () => {
        const { panel } = await start();
        const spy = vi.spyOn(loadoutGearWarning, 'redraw');
        line(panel).remove();
        await settle();
        await settle();
        expect(panel.querySelectorAll('.mwi-gear-warning')).toHaveLength(0);
        panel.querySelector('.row').appendChild(document.createElement('i'));
        await settle();
        await settle();
        expect(panel.querySelectorAll('.mwi-gear-warning')).toHaveLength(1);
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });
});
