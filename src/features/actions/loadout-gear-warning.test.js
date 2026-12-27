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
    slottedTalismans: [],
    drinkSlots: [],
    level: 40,
    onReady: null,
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
        getSkills: () => [{ skillHrid: '/skills/foraging', level: game.level }],
        getInitClientData: () => game.data,
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid] || null,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getActionDrinkSlots: () => game.drinkSlots,
        getHouseRooms: () => new Map(),
        getHouseRoomLevel: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        getTaskSpeedBonus: () => 0,
        getTaskSpeedParts: (detail, level) => ({
            base: detail.equipmentDetail.noncombatStats.taskSpeed || 0,
            enhancement: (detail.equipmentDetail.noncombatEnhancementBonuses?.taskSpeed || 0) * level,
        }),
        isTaskAction: () => game.taskAction,
        getCharacterTalismans: () => game.talismans,
        getSlottedTalismans: () => game.slottedTalismans,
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

import loadoutGearWarning, {
    ANSWER_TIMEOUT_MS,
    findBetterLoadout,
    readPanelLoadoutChoice,
    suggestionFor,
} from './loadout-gear-warning.js';
import store from '../combat/loadout-snapshot.js';

const TOOL = '/item_locations/foraging_tool';
const BODY = '/item_locations/body';
const RING = '/item_locations/ring';

const gear = (noncombatStats) => ({ equipmentDetail: { noncombatStats } });
const tea = (buffs) => ({ consumableDetail: { cooldownDuration: 300e9, buffs } });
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
        '/items/plain_ring': gear({}),
        '/items/badge_low': gear({ taskSpeed: 0.1 }),
        '/items/badge_high': {
            equipmentDetail: { noncombatStats: { taskSpeed: 0.1 }, noncombatEnhancementBonuses: { taskSpeed: 0.02 } },
        },
        '/items/big_shears': {
            equipmentDetail: { type: '/equipment_types/two_hand', noncombatStats: { foragingSpeed: 0.6 } },
        },
        '/items/explorers_boots': gear({ foragingEfficiency: 0.03 }),
        '/items/efficiency_tea': tea([{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }]),
        '/items/wisdom_tea': tea([{ typeHrid: '/buff_types/wisdom', flatBoost: 0.12 }]),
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
    game.slottedTalismans = [];
    game.drinkSlots = [];
    game.level = 40;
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
        expect(text(panel)).toBe('⚠ Your "All Skills" loadout does 24% more actions per hour than what you have on');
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
    const better = () => findBetterLoadout('/actions/foraging/farmland');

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

    test('a loadout naming a piece not owned is not offered, however much the rest would gain', () => {
        // The shears alone would gain 13%
        game.items = own('/items/cheese_shears', '/items/azure_shears');
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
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
        game.items.push(...own('/items/ring_of_rare_find', '/items/plain_ring'));
        setLoadouts(
            loadout(1, 'Plain', [piece(TOOL, '/items/azure_shears'), piece(RING, '/items/plain_ring')], {
                isDefault: true,
            })
        );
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

const BOOTS = '/item_locations/feet';
const TRINKET = '/item_locations/trinket';
const suggest = () => {
    const panel = document.querySelector('.SkillActionDetail_skillActionDetail__1p3aX');
    return suggestionFor(panel);
};
const open = (options) => {
    game.actions = options.actions ?? [];
    const mounted = mountPanel(options);
    setRoot(mounted.fiber);
    return mounted;
};
const pick = (value, options = [41730]) => ({ value, onChange: vi.fn(), options });
const tool = (id, name, hrid, extra) => loadout(id, name, [piece(TOOL, hrid)], extra);
const teaStock = (...hrids) =>
    hrids.map((itemHrid) => ({ itemHrid, count: 5, itemLocationHrid: '/item_locations/inventory' }));

describe('what each side is made of', () => {
    test('a blank slot keeps the worn piece, so a worn ring is not lost', () => {
        game.equipment.set(RING, piece(RING, '/items/ring_of_rare_find'));
        game.items.push(...own('/items/ring_of_rare_find'));
        open({});
        expect(suggestionFor(document.body.firstElementChild)).toBeNull();
        game.actions = farmland();
        expect(suggest()).toMatchObject({ mode: 'running', name: 'All Skills' });
    });

    test('a worn piece in a blank slot counts for the loadout too', () => {
        // 10% from the worn top on both sides: only the shears differ
        game.equipment.set(BODY, piece(BODY, '/items/foragers_top'));
        setLoadouts(tool(1, 'Tool', '/items/azure_shears'));
        open({ actions: farmland() });
        expect(suggest().gain).toBeCloseTo(1.3 / 1.15 - 1, 6);
    });

    test('a two-handed piece puts the worn hands away', () => {
        game.equipment.set('/item_locations/main_hand', piece('/item_locations/main_hand', '/items/ring_of_rare_find'));
        game.items.push(...own('/items/big_shears'));
        setLoadouts(loadout(1, 'Big', [piece('/item_locations/two_hand', '/items/big_shears')]));
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
    });

    test('an exact level that is gone is not offered even when other pieces gain', () => {
        setLoadouts({
            ...ALL_SKILLS(),
            useExactEnhancement: true,
            equipment: [piece(TOOL, '/items/azure_shears'), piece(BODY, '/items/foragers_top', 3)],
        });
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
    });

    test('a highest-owned loadout is scored at the copy owned now, not the level it was saved at', () => {
        game.data = {
            ...GAME_DATA,
            itemDetailMap: {
                ...GAME_DATA.itemDetailMap,
                '/items/tiny_shears': {
                    equipmentDetail: {
                        noncombatStats: { foragingSpeed: 0.02 },
                        noncombatEnhancementBonuses: { foragingSpeed: 0.05 },
                    },
                },
            },
        };
        game.equipment = new Map();
        game.items = own('/items/tiny_shears');
        setLoadouts(loadout(1, 'Sold', [piece(TOOL, '/items/tiny_shears', 10)]));
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
    });

    test('a picked loadout that cannot be worn says nothing', () => {
        setLoadouts(ALL_SKILLS(), tool(5, 'Gone', '/items/tiny_shears'));
        open({ picker: pick(5, [41730, 5]) });
        expect(suggest()).toBeNull();
    });

    test('a picker with one value that is no loadout is not the picker', () => {
        const { panel } = open({ picker: pick(0, [41730, 77]) });
        expect(readPanelLoadoutChoice(panel)).toBeNull();
    });
});

describe('teas', () => {
    beforeEach(() => {
        game.items.push(...teaStock('/items/efficiency_tea', '/items/wisdom_tea'));
    });

    test('a loadout naming no teas keeps the slotted ones, and is not credited with a skill default', () => {
        game.drinkSlots = [{ itemHrid: '/items/efficiency_tea' }];
        setLoadouts(ALL_SKILLS());
        open({ actions: farmland() });
        expect(suggest().gain).toBeCloseTo((1.2 * 1.3) / (1.1 * 1.15) - 1, 6);
    });

    test('a loadout that loses a tea effect is not offered', () => {
        game.drinkSlots = [{ itemHrid: '/items/wisdom_tea' }];
        setLoadouts({ ...ALL_SKILLS(), drinks: [{ itemHrid: '/items/efficiency_tea' }] });
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
    });

    test("a loadout's own tea counts toward its speed", () => {
        setLoadouts(
            loadout(1, 'Teas', [piece(TOOL, '/items/cheese_shears')], {
                drinks: [{ itemHrid: '/items/efficiency_tea' }],
            })
        );
        open({ actions: farmland() });
        expect(suggest().gain).toBeCloseTo(0.1, 6);
    });

    test('No Loadout in the picker starts with the slotted teas, not the default loadout teas', () => {
        setLoadouts({ ...ALL_SKILLS(), drinks: [{ itemHrid: '/items/efficiency_tea' }] });
        open({ picker: pick(0) });
        expect(suggest().gain).toBeCloseTo((1.2 * 1.3) / 1.15 - 1, 6);
    });
});

describe('task badge', () => {
    beforeEach(() => {
        game.taskAction = true;
        game.items.push(...own('/items/badge_low', '/items/badge_high'));
        game.items.push({
            itemHrid: '/items/badge_high',
            count: 1,
            enhancementLevel: 5,
            itemLocationHrid: '/item_locations/inventory',
        });
    });

    test('each side gets its own badge at its own level', () => {
        game.equipment.set(TRINKET, piece(TRINKET, '/items/badge_low'));
        setLoadouts(loadout(1, 'Badge', [piece(TRINKET, '/items/badge_high', 5)], { useExactEnhancement: true }));
        open({ actions: farmland() });
        expect(suggest().gain).toBeCloseTo(1.2 / 1.1 - 1, 6);
    });

    test('a faster loadout that gives up task speed is not offered', () => {
        game.equipment.set(TRINKET, piece(TRINKET, '/items/badge_high', 5));
        setLoadouts(loadout(1, 'Fast', [piece(TOOL, '/items/azure_shears'), piece(TRINKET, '/items/badge_low')]));
        open({ actions: farmland() });
        expect(suggest()).toBeNull();
    });
});

describe('the header pill', () => {
    const boots = () => {
        game.settings.equipmentMismatchWarning = true;
        game.items.push(...own('/items/explorers_boots'));
        open({ actions: farmland() });
    };

    test('a loadout without the bag piece the pill names is not offered while running', () => {
        boots();
        expect(suggest()).toBeNull();
    });

    test('a loadout wearing it is', () => {
        setLoadouts({
            ...ALL_SKILLS(),
            equipment: [...ALL_SKILLS().equipment, piece(BOOTS, '/items/explorers_boots')],
        });
        boots();
        expect(suggest()).toMatchObject({ name: 'All Skills' });
    });

    test('with the pill off it does not filter', () => {
        boots();
        game.settings.equipmentMismatchWarning = false;
        expect(suggest()).toMatchObject({ name: 'All Skills' });
    });
});

describe('while running', () => {
    beforeEach(() => {
        game.data = {
            ...GAME_DATA,
            actionDetailMap: {
                ...GAME_DATA.actionDetailMap,
                '/actions/foraging/misty': {
                    hrid: '/actions/foraging/misty',
                    name: 'Misty',
                    type: '/action_types/foraging',
                    baseTimeCost: 6e9,
                    levelRequirement: { level: 30 },
                },
            },
        };
    });

    test("another action's panel shows its own advice, not the running one's", () => {
        open({ actions: farmland(), actionHrid: '/actions/foraging/misty', name: 'Misty' });
        expect(suggest()).toBeNull();
        document.body.innerHTML = '';
        open({ actions: farmland(), actionHrid: '/actions/foraging/misty', name: 'Misty', picker: pick(0) });
        expect(suggest()).toMatchObject({ mode: 'start' });
        expect(suggest().gain).not.toBeCloseTo((1.1 * 1.3) / 1.15 - 1, 6);
    });
});

describe('redrawing', () => {
    test('a second read follows the remembered path instead of walking the tree', () => {
        const { panel, fiber } = open({ picker: pick(0) });
        const found = new WeakMap();
        expect(readPanelLoadoutChoice(panel, found)).not.toBeNull();
        let walked = 0;
        const bystander = {
            get stateNode() {
                walked++;
                return null;
            },
        };
        // First under the root, so a walk from the top cannot miss it
        setRoot(bystander, fiber);
        expect(readPanelLoadoutChoice(panel, found)).not.toBeNull();
        walked = 0;
        expect(readPanelLoadoutChoice(panel, found).id).toBe(0);
        expect(walked).toBe(0);
    });

    test('a replaced picker node is found again', () => {
        const { panel, fiber } = open({ picker: pick(0) });
        const found = new WeakMap();
        readPanelLoadoutChoice(panel, found);
        const node = document.createElement('div');
        panel.querySelector('.pick').replaceWith(node);
        fiber.child.sibling.child.stateNode = node;
        expect(readPanelLoadoutChoice(panel, found).element).toBe(node);
    });

    test('loadout snapshots switched off takes the line away', async () => {
        const { panel } = await start();
        game.settings.loadoutSnapshot = false;
        game.settingCallbacks.filter((entry) => entry.key === 'loadoutSnapshot').forEach((entry) => entry.fn(false));
        await settle();
        expect(line(panel)).toBeNull();
    });

    test('a changed buff clears what was remembered', async () => {
        const { panel } = await start();
        const before = text(panel);
        // Nothing in the key moves for a house or community buff
        game.data = {
            ...GAME_DATA,
            itemDetailMap: { ...GAME_DATA.itemDetailMap, '/items/azure_shears': gear({ foragingSpeed: 0.6 }) },
        };
        emit('buffs_updated');
        await settle();
        expect(text(panel)).not.toBe(before);
    });

    test('a level up is its own answer', () => {
        open({ actions: farmland() });
        const memo = new Map();
        const panel = document.body.firstElementChild;
        suggestionFor(panel, memo);
        game.level = 41;
        suggestionFor(panel, memo);
        expect(memo.size).toBe(2);
    });

    test('the line appears when the saved loadouts finish loading', async () => {
        let ready;
        const spy = vi.spyOn(store, 'whenReady').mockReturnValue(new Promise((resolve) => (ready = resolve)));
        store.snapshotsReady = false;
        const { panel } = await start();
        expect(line(panel)).toBeNull();
        store.snapshotsReady = true;
        ready();
        await settle();
        await settle();
        expect(line(panel)).not.toBeNull();
        spy.mockRestore();
    });

    test('a press for a loadout no longer the best sends nothing and redraws', async () => {
        const { panel } = await start();
        const button = line(panel).querySelector('button');
        game.items.push(...own('/items/big_shears'));
        setLoadouts(
            ALL_SKILLS(),
            loadout(9, 'Newer', [piece(TOOL, '/items/big_shears'), piece(BODY, '/items/foragers_top')])
        );
        button.click();
        await vi.advanceTimersByTimeAsync(1);
        expect(gameObject.current.handleLoadLoadout).not.toHaveBeenCalled();
        expect(text(panel)).toContain('"Newer"');
    });

    test("another skill's running action does not bring the pill's piece into this panel", () => {
        game.data = {
            ...game.data,
            actionDetailMap: {
                ...game.data.actionDetailMap,
                '/actions/milking/cow': {
                    hrid: '/actions/milking/cow',
                    type: '/action_types/milking',
                    baseTimeCost: 6e9,
                },
            },
        };
        // The boots rule covers milking and foraging alike
        game.settings.equipmentMismatchWarning = true;
        game.items.push(...own('/items/explorers_boots'));
        open({ actions: [{ actionHrid: '/actions/milking/cow', ordinal: 1 }], picker: pick(0) });
        expect(suggest()).toMatchObject({ name: 'All Skills' });
    });
});

describe('talismans', () => {
    test('a faster loadout that loses a talisman line is not offered', () => {
        game.data = {
            ...GAME_DATA,
            itemDetailMap: {
                ...GAME_DATA.itemDetailMap,
                '/items/talisman_belt': {
                    equipmentDetail: { noncombatStats: {}, combatStats: { talismanSlots: 3, talismanPower: 0 } },
                },
            },
            talismanModifierDetailMap: {
                '/talisman_modifiers/rare_find': {
                    hrid: '/talisman_modifiers/rare_find',
                    targetHrid: '/talisman_modifier_targets/noncombat_stat',
                    keys: ['SkillingRareFind'],
                    gradeValues: [0.2],
                },
            },
        };
        game.items.push(...own('/items/talisman_belt'));
        game.talismans = [{ id: 77, modifiers: [{ hrid: '/talisman_modifiers/rare_find', grade: 1 }] }];
        const belt = piece('/item_locations/belt', '/items/talisman_belt');
        setLoadouts(
            loadout(41730, 'All Skills', [piece(TOOL, '/items/azure_shears'), belt], { talismanIdMap: {} }),
            loadout(5, 'Charmed', [piece(TOOL, '/items/cheese_shears'), belt], { talismanIdMap: { 1: 77 } })
        );
        open({ picker: pick(5, [41730, 5]) });
        expect(suggest()).toBeNull();
        game.talismans = [];
        expect(suggest()).toMatchObject({ name: 'All Skills' });
    });
});

describe('talismans after a loadout is put on', () => {
    const BELT = '/item_locations/belt';
    const modifier = (hrid, key) => ({
        hrid,
        targetHrid: '/talisman_modifier_targets/noncombat_stat',
        keys: [key],
        gradeValues: [0.2],
    });
    const SPEED = '/talisman_modifiers/foraging_speed';
    const RARE = '/talisman_modifiers/rare_find';
    const rows = (...list) => list.map(([id, slotIndex, hrid]) => ({ id, slotIndex, modifiers: [{ hrid, grade: 1 }] }));
    const belted = (id, talismanIdMap) =>
        loadout(id, `L${id}`, [piece(TOOL, '/items/azure_shears'), piece(BELT, '/items/talisman_belt')], {
            ...(talismanIdMap === undefined ? {} : { talismanIdMap }),
        });
    /** Rare find slotted in slot 2, a speed talisman in the bag; the worn belt is the loadout's */
    const setup = () => {
        game.data = {
            ...GAME_DATA,
            itemDetailMap: {
                ...GAME_DATA.itemDetailMap,
                '/items/talisman_belt': {
                    equipmentDetail: { noncombatStats: {}, combatStats: { talismanSlots: 3, talismanPower: 0 } },
                },
            },
            talismanModifierDetailMap: {
                [SPEED]: modifier(SPEED, 'ForagingSpeed'),
                [RARE]: modifier(RARE, 'SkillingRareFind'),
            },
        };
        game.items.push(...own('/items/talisman_belt'));
        game.equipment.set(BELT, piece(BELT, '/items/talisman_belt'));
        game.talismans = rows([77, null, SPEED], [88, 2, RARE]);
        game.slottedTalismans = rows([88, 2, RARE]);
    };
    // The worn gear carries the slotted rare find, as dataManager.getEquipment does
    const worn = async () => {
        const { attachTalismanBonuses, computeLoadoutTalismanBonuses } =
            await import('../../utils/talisman-bonuses.js');
        attachTalismanBonuses(
            game.equipment,
            computeLoadoutTalismanBonuses({
                talismanIdMap: { 2: 88 },
                equipment: [...game.equipment.values()],
                ownedTalismans: game.talismans,
                itemDetailMap: game.data.itemDetailMap,
                modifierDetailMap: game.data.talismanModifierDetailMap,
            })
        );
    };
    const offered = async (talismanIdMap) => {
        setup();
        await worn();
        setLoadouts(belted(1, talismanIdMap));
        open({ actions: farmland() });
        return suggest();
    };

    test('every slot blank unslots them all, so the rare find is lost and it is not offered', async () => {
        expect(await offered({ 1: 0, 2: 0, 3: 0 })).toBeNull();
    });

    test('naming only slot 1 keeps the talisman in slot 2 and adds the named one', async () => {
        const result = await offered({ 1: 77, 2: 0, 3: 0 });
        // Azure shears and the slot 1 speed talisman, against cheese shears
        expect(result.gain).toBeCloseTo((1 + 0.3 + 0.2) / 1.15 - 1, 6);
    });

    test('a loadout with no talisman field keeps the slotted ones', async () => {
        const result = await offered(undefined);
        expect(result.gain).toBeCloseTo(1.3 / 1.15 - 1, 6);
    });

    test('a talisman the map moves to another slot is not counted twice', async () => {
        setup();
        game.talismans = rows([77, 2, SPEED]);
        game.slottedTalismans = rows([77, 2, SPEED]);
        setLoadouts(belted(1, { 1: 77, 2: 0 }));
        open({ actions: farmland() });
        expect(suggest().gain).toBeCloseTo(1.5 / 1.15 - 1, 6);
    });

    test('a picked loadout with every slot blank starts with no talismans', async () => {
        setup();
        await worn();
        setLoadouts(belted(1, { 1: 77, 2: 0 }), belted(5, { 1: 0, 2: 0 }));
        open({ picker: pick(5, [1, 5]) });
        expect(suggest()).toMatchObject({ name: 'L1' });
        expect(suggest().gain).toBeCloseTo(1.5 / 1.3 - 1, 6);
    });
});

describe('the button', () => {
    test('is a small quiet one, not filled and not the warning color', async () => {
        await start();
        const css = [...document.querySelectorAll('style')].map((style) => style.textContent).join();
        const rule = css.slice(css.indexOf('.mwi-gear-warning button {'));
        expect(rule).toContain('height: 30px');
        expect(rule.slice(0, rule.indexOf('}'))).not.toContain('currentColor');
    });
});
