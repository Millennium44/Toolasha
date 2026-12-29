/**
 * Tests for the Metz saved-loadouts builder and its GM publisher. The fixtures follow the shape
 * the Loadout Snapshots store produces (`id`, hrid-keyed equipment locations, `{abilityHrid, slot}`
 * abilities, `{itemHrid}` consumables); the expected output is the shape the Metz loadout picker
 * takes (upstream's contract).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveEnhancementLevel, highestOwnedEnhancements } from '../../utils/loadout-equipment.js';
import { getTimerRegistryCensus } from '../../utils/timer-registry.js';

const mocks = vi.hoisted(() => ({
    snapshots: [],
    abilities: [],
    items: [],
    characterId: 'char-1',
    ready: true,
    listeners: new Set(),
    characterListeners: new Set(),
    inputListeners: new Set(),
    talismans: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return { characterAbilities: mocks.abilities };
        },
        get characterItems() {
            return mocks.items;
        },
        getCurrentCharacterId: vi.fn(() => mocks.characterId),
        getEquipment: () => new Map((mocks.worn || []).map((item) => [item.itemLocationHrid, item])),
        getCharacterTalismans: () => mocks.talismans,
        getSlottedTalismans: () => mocks.talismans.filter((row) => row.slotIndex >= 1),
        on: vi.fn((event, fn) => {
            if (event === 'character_initialized') mocks.characterListeners.add(fn);
            else mocks.inputListeners.add(fn);
        }),
        off: vi.fn((event, fn) => {
            mocks.characterListeners.delete(fn);
            mocks.inputListeners.delete(fn);
        }),
    },
}));

vi.mock('./loadout-snapshot.js', () => ({
    default: {
        get snapshotsReady() {
            return mocks.ready;
        },
        getAllSnapshots: vi.fn(() => mocks.snapshots),
        resolveEquipment: vi.fn((snapshot) => {
            const owned = highestOwnedEnhancements(mocks.items);
            return (snapshot.equipment || []).map((equip) => ({
                ...equip,
                enhancementLevel: resolveEnhancementLevel(snapshot, equip, owned),
            }));
        }),
        whenReady: vi.fn(() => Promise.resolve(true)),
        onUpdate: vi.fn((fn) => mocks.listeners.add(fn)),
        offUpdate: vi.fn((fn) => mocks.listeners.delete(fn)),
    },
}));

import {
    buildMetzLoadouts,
    collectMetzLoadouts,
    getMetzLoadouts,
    markGroupLoadout,
    startMetzLoadoutPublisher,
    stopMetzLoadoutPublisher,
} from './combat-sim-loadouts-metz.js';

const T = (dependencyHrid, conditionHrid, comparatorHrid, value) => ({
    dependencyHrid,
    conditionHrid,
    comparatorHrid,
    value,
});
const HP_BELOW_60 = T(
    '/combat_trigger_dependencies/self',
    '/combat_trigger_conditions/current_hp',
    '/combat_trigger_comparators/less_than_equal',
    0.6
);
const ENEMIES_2 = T(
    '/combat_trigger_dependencies/all_enemies',
    '/combat_trigger_conditions/number_of_active_units',
    '/combat_trigger_comparators/greater_than_equal',
    2
);

const piece = (location, itemHrid, enhancementLevel) => ({
    itemLocationHrid: `/item_locations/${location}`,
    itemHrid: `/items/${itemHrid}`,
    enhancementLevel,
});

/** A stab/ranged/nature set with refined (+N) items, tool slots and spare map keys. */
const MELEE_SET = {
    id: '12',
    name: 'Dungeon',
    actionTypeHrid: '/action_types/combat',
    isDefault: false,
    useExactEnhancement: false,
    ordinal: 3,
    equipment: [
        piece('main_hand', 'holy_spear', 12),
        piece('off_hand', 'cursed_bow', 0),
        piece('body', 'rainbow_plate_body', 7),
        piece('legs', 'rainbow_plate_legs', 5),
        piece('back', 'chimerical_quiver', 4),
        piece('charm', 'sundering_charm', 3),
        piece('enhancing_tool', 'celestial_enhancer', 10),
        piece('foraging_tool', 'celestial_hatchet', 8),
    ],
    abilities: [
        { abilityHrid: '/abilities/flame_blast', slot: 2 },
        { abilityHrid: '/abilities/pierce', slot: 1 },
        { abilityHrid: '/abilities/nature_strike', slot: 5 },
    ],
    food: [{ itemHrid: '/items/spaceberry_cake' }, { itemHrid: '' }, { itemHrid: '' }],
    drinks: [{ itemHrid: '/items/ultra_ranged_coffee' }, { itemHrid: '/items/wisdom_coffee' }, { itemHrid: '' }],
    abilityCombatTriggersMap: { '/abilities/flame_blast': [ENEMIES_2], '/abilities/poke': [ENEMIES_2] },
    consumableCombatTriggersMap: { '/items/spaceberry_cake': [HP_BELOW_60] },
    savedAt: 1,
};

describe('buildMetzLoadouts', () => {
    test('shape matches the Metz picker contract for a refined multi-style set', () => {
        const levels = { '/abilities/pierce': 120, '/abilities/flame_blast': 95, '/abilities/nature_strike': 88 };

        expect(buildMetzLoadouts([MELEE_SET], levels)).toEqual([
            {
                id: '12',
                name: 'Dungeon',
                equipment: [
                    piece('main_hand', 'holy_spear', 12),
                    piece('off_hand', 'cursed_bow', 0),
                    piece('body', 'rainbow_plate_body', 7),
                    piece('legs', 'rainbow_plate_legs', 5),
                    piece('back', 'chimerical_quiver', 4),
                    piece('charm', 'sundering_charm', 3),
                ],
                abilities: [
                    { abilityHrid: '/abilities/pierce', level: 120 },
                    { abilityHrid: '/abilities/flame_blast', level: 95 },
                    { abilityHrid: '/abilities/nature_strike', level: 88 },
                ],
                food: [{ itemHrid: '/items/spaceberry_cake' }],
                drinks: [{ itemHrid: '/items/ultra_ranged_coffee' }, { itemHrid: '/items/wisdom_coffee' }],
                triggerMap: {
                    '/abilities/flame_blast': [ENEMIES_2],
                    '/items/spaceberry_cake': [HP_BELOW_60],
                },
            },
        ]);
    });

    test('a trigger entry is sent as saved, and a missing or unreadable one is left to the defaults', () => {
        const [loadout] = buildMetzLoadouts([
            {
                ...MELEE_SET,
                abilityCombatTriggersMap: {
                    '/abilities/pierce': [],
                    '/abilities/flame_blast': null,
                    '/abilities/nature_strike': [{ conditionHrid: 'half a trigger' }],
                },
                consumableCombatTriggersMap: {},
            },
        ]);

        expect(loadout.triggerMap).toStrictEqual({ '/abilities/pierce': [], '/abilities/flame_blast': null });
    });

    test('tool slots dropped, non-combat loadouts excluded, ordinal order, empty loadouts left out', () => {
        const combat = (id, ordinal, extra = {}) => ({ ...MELEE_SET, id, name: `L${id}`, ordinal, ...extra });
        const result = buildMetzLoadouts([
            combat('b', 2),
            combat('skill', 0, { actionTypeHrid: '/action_types/enhancing' }),
            combat('a', 1),
            combat('empty', 5, { equipment: [piece('enhancing_tool', 'celestial_enhancer', 10)], abilities: [] }),
            combat('blank-type', 4, { actionTypeHrid: '' }),
        ]);

        expect(result.map((l) => l.id)).toEqual(['a', 'b']);
        expect(JSON.stringify(result)).not.toContain('_tool');
    });

    test('defensive: junk entries, missing id and name, duplicate ability, malformed trigger row, empty input', () => {
        const defensive = {
            actionTypeHrid: '/action_types/combat',
            equipment: [
                { itemLocationHrid: '/item_locations/head', itemHrid: '/items/cotton_hat', enhancementLevel: '4' },
            ],
            abilities: [
                { abilityHrid: '/abilities/poke', slot: 4 },
                { abilityHrid: '/abilities/poke', slot: 1 },
                { abilityHrid: '', slot: 2 },
            ],
            abilityCombatTriggersMap: {
                '/abilities/poke': [ENEMIES_2, { conditionHrid: 'half a trigger' }, 'not a trigger'],
            },
        };

        expect(buildMetzLoadouts([null, 'junk', { actionTypeHrid: '/action_types/combat' }, defensive], null)).toEqual([
            {
                id: '1',
                name: 'Loadout 1',
                equipment: [piece('head', 'cotton_hat', 4)],
                abilities: [{ abilityHrid: '/abilities/poke', level: 1 }],
                food: [],
                drinks: [],
                triggerMap: { '/abilities/poke': [ENEMIES_2] },
            },
        ]);
        expect(buildMetzLoadouts(undefined)).toEqual([]);
        expect(buildMetzLoadouts([], {})).toEqual([]);
    });

    test('the input is never mutated', () => {
        const before = JSON.stringify(MELEE_SET);
        buildMetzLoadouts([MELEE_SET], { '/abilities/pierce': 3 });
        expect(JSON.stringify(MELEE_SET)).toBe(before);
    });
});

describe('collect, stored copy and publisher', () => {
    beforeEach(() => {
        vi.useRealTimers();
        mocks.snapshots = [];
        mocks.abilities = [];
        mocks.items = [];
        mocks.ready = true;
        mocks.characterId = 'char-1';
        mocks.listeners.clear();
        mocks.characterListeners.clear();
        mocks.inputListeners.clear();
        delete globalThis.GM_getValue;
        delete globalThis.GM_setValue;
        stopMetzLoadoutPublisher();
    });

    const ownedFor = (set) =>
        set.equipment.map((equip) => ({
            itemHrid: equip.itemHrid,
            enhancementLevel: equip.enhancementLevel,
            count: 1,
        }));

    test('collect resolves each piece to the highest owned level unless the loadout pins exact levels', () => {
        mocks.snapshots = [MELEE_SET, { ...MELEE_SET, id: '13', useExactEnhancement: true, ordinal: 4 }];
        mocks.items = [
            ...ownedFor(MELEE_SET),
            { itemHrid: '/items/holy_spear', enhancementLevel: 15, count: 1 },
            { itemHrid: '/items/holy_spear', enhancementLevel: 2, count: 3 },
        ];

        const [free, exact] = collectMetzLoadouts();

        expect(free.equipment.find((e) => e.itemHrid === '/items/holy_spear').enhancementLevel).toBe(15);
        expect(exact.equipment.find((e) => e.itemHrid === '/items/holy_spear').enhancementLevel).toBe(12);
    });

    test('collect skips a loadout needing gear no longer owned, but keeps it when no inventory is loaded', () => {
        mocks.snapshots = [
            MELEE_SET,
            { ...MELEE_SET, id: '14', ordinal: 4, equipment: [piece('body', 'gone_body', 3)] },
        ];
        mocks.abilities = [{ abilityHrid: '/abilities/pierce', level: 120 }];
        mocks.items = ownedFor(MELEE_SET);

        const loadouts = collectMetzLoadouts();

        expect(loadouts.map((l) => l.id)).toEqual(['12']);
        expect(loadouts[0].abilities.find((a) => a.abilityHrid === '/abilities/pierce').level).toBe(120);

        mocks.items = [];
        expect(collectMetzLoadouts().map((l) => l.id)).toEqual(['12', '14']);
    });

    test('getMetzLoadouts falls back to the stored copy for the same character only', () => {
        const stored = [{ id: '1', name: 'Stored' }];
        mocks.ready = false;
        globalThis.GM_getValue = vi.fn(() => JSON.stringify({ characterId: 'char-1', loadouts: stored }));

        expect(getMetzLoadouts('char-1')).toEqual(stored);
        expect(getMetzLoadouts('char-2')).toEqual([]);
    });

    test('getMetzLoadouts reports a loaded store with nothing to export instead of the stored copy', () => {
        const stored = [{ id: 'old', name: 'Stale' }];
        globalThis.GM_getValue = vi.fn(() => JSON.stringify({ characterId: 'char-1', loadouts: stored }));

        // The last saved loadout was deleted: the store is loaded and empty
        mocks.snapshots = [];
        expect(getMetzLoadouts('char-1')).toEqual([]);

        // Every saved loadout needs gear the character no longer owns, with an inventory to judge by
        mocks.snapshots = [{ ...MELEE_SET, equipment: [piece('body', 'gone_body', 3)] }];
        mocks.items = [{ itemHrid: '/items/other_thing', enhancementLevel: 0, count: 1 }];
        expect(getMetzLoadouts('char-1')).toEqual([]);

        // The store has not loaded (the Metz site, or early in login): empty is not known
        mocks.snapshots = [];
        mocks.ready = false;
        expect(getMetzLoadouts('char-1')).toEqual(stored);
    });

    test('getMetzLoadouts prefers the live store over storage', () => {
        mocks.snapshots = [MELEE_SET];
        globalThis.GM_getValue = vi.fn(() => JSON.stringify({ characterId: 'char-1', loadouts: [{ id: 'old' }] }));

        expect(getMetzLoadouts('char-1').map((l) => l.id)).toEqual(['12']);
    });

    test('the publisher writes once, and not again when the list is unchanged', async () => {
        vi.useFakeTimers();
        globalThis.GM_getValue = vi.fn(() => null);
        globalThis.GM_setValue = vi.fn();
        mocks.snapshots = [MELEE_SET];

        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(1);
        expect(globalThis.GM_setValue.mock.calls[0][0]).toBe('toolasha_metz_loadouts');
        const payload = JSON.parse(globalThis.GM_setValue.mock.calls[0][1]);
        expect(payload.characterId).toBe('char-1');
        expect(payload.loadouts.map((l) => l.id)).toEqual(['12']);

        [...mocks.listeners][0]();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(1);

        mocks.snapshots = [MELEE_SET, { ...MELEE_SET, id: '15', ordinal: 9 }];
        [...mocks.listeners][0]();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(2);

        stopMetzLoadoutPublisher();
        expect(mocks.listeners.size).toBe(0);
        expect(mocks.characterListeners.size).toBe(0);
    });

    test('a fired publish timer leaves the timer registry, so a long session does not hold every one', async () => {
        vi.useFakeTimers();
        globalThis.GM_getValue = vi.fn(() => null);
        globalThis.GM_setValue = vi.fn();
        mocks.snapshots = [MELEE_SET];

        const before = getTimerRegistryCensus().timeouts;
        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);
        for (let i = 0; i < 3; i += 1) {
            [...mocks.listeners][0]();
            vi.advanceTimersByTime(2100);
        }
        expect(getTimerRegistryCensus().timeouts).toBe(before);

        // A publish still pending is held until it fires or the publisher stops
        [...mocks.listeners][0]();
        expect(getTimerRegistryCensus().timeouts).toBe(before + 1);
        stopMetzLoadoutPublisher();
        expect(getTimerRegistryCensus().timeouts).toBe(before);
    });

    test('a fresh page does not rewrite a copy that is already stored', async () => {
        vi.useFakeTimers();
        mocks.snapshots = [MELEE_SET];
        const stored = JSON.stringify({ characterId: 'char-1', loadouts: collectMetzLoadouts() });
        globalThis.GM_getValue = vi.fn(() => stored);
        globalThis.GM_setValue = vi.fn();

        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);

        expect(globalThis.GM_setValue).not.toHaveBeenCalled();
    });

    test('nothing is written before the store has loaded, and a stopped publisher stays silent', async () => {
        vi.useFakeTimers();
        globalThis.GM_getValue = vi.fn(() => null);
        globalThis.GM_setValue = vi.fn();
        mocks.ready = false;

        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).not.toHaveBeenCalled();

        mocks.ready = true;
        [...mocks.listeners][0]();
        stopMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).not.toHaveBeenCalled();
    });

    test('a character switch republishes once the re-initialized store is ready', async () => {
        vi.useFakeTimers();
        globalThis.GM_getValue = vi.fn(() => null);
        globalThis.GM_setValue = vi.fn();
        mocks.snapshots = [MELEE_SET];
        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);

        mocks.characterId = 'char-2';
        mocks.snapshots = [];
        await [...mocks.characterListeners][0]();
        vi.advanceTimersByTime(2100);

        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(2);
        expect(JSON.parse(globalThis.GM_setValue.mock.calls[1][1])).toEqual({ characterId: 'char-2', loadouts: [] });
    });

    test('inventory and ability changes republish only when the built list changes', async () => {
        vi.useFakeTimers();
        globalThis.GM_getValue = vi.fn(() => null);
        globalThis.GM_setValue = vi.fn();
        mocks.snapshots = [MELEE_SET];
        mocks.items = ownedFor(MELEE_SET);
        mocks.abilities = [{ abilityHrid: '/abilities/pierce', level: 10 }];
        await startMetzLoadoutPublisher();
        vi.advanceTimersByTime(2100);
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(1);
        const fire = () => {
            for (const fn of [...mocks.inputListeners]) fn();
            vi.advanceTimersByTime(2100);
        };

        // unrelated item, no effect on any loadout
        mocks.items = [...mocks.items, { itemHrid: '/items/cheese', enhancementLevel: 0, count: 5 }];
        fire();
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(1);

        // a worn piece refined further
        mocks.items = [...mocks.items, { itemHrid: '/items/holy_spear', enhancementLevel: 14, count: 1 }];
        fire();
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(2);
        const spear = JSON.parse(globalThis.GM_setValue.mock.calls[1][1]).loadouts[0].equipment[0];
        expect(spear.enhancementLevel).toBe(14);

        // an ability level-up
        mocks.abilities = [{ abilityHrid: '/abilities/pierce', level: 11 }];
        fire();
        expect(globalThis.GM_setValue).toHaveBeenCalledTimes(3);

        stopMetzLoadoutPublisher();
        expect(mocks.inputListeners.size).toBe(0);
    });

    test('an exact-level loadout is skipped when the pinned level is no longer owned', () => {
        const exact = { ...MELEE_SET, useExactEnhancement: true };
        mocks.snapshots = [exact, { ...MELEE_SET, id: '16', ordinal: 9 }];
        // the +12 spear was sold; a +2 copy is kept
        mocks.items = [
            ...ownedFor(MELEE_SET).filter((i) => i.itemHrid !== '/items/holy_spear'),
            { itemHrid: '/items/holy_spear', enhancementLevel: 2, count: 1 },
        ];

        // the non-exact loadout still exports (it wears the best copy owned)
        expect(collectMetzLoadouts().map((l) => l.id)).toEqual(['16']);

        mocks.items = [...mocks.items, { itemHrid: '/items/holy_spear', enhancementLevel: 12, count: 1 }];
        expect(collectMetzLoadouts().map((l) => l.id)).toEqual(['12', '16']);
    });

    test('a free loadout exports the best level owned now, not a sold stored level', () => {
        mocks.snapshots = [MELEE_SET];
        const spearLevel = () =>
            collectMetzLoadouts()[0].equipment.find((e) => e.itemHrid === '/items/holy_spear').enhancementLevel;
        const rest = ownedFor(MELEE_SET).filter((i) => i.itemHrid !== '/items/holy_spear');

        // stored +12 sold, +2 kept
        mocks.items = [...rest, { itemHrid: '/items/holy_spear', enhancementLevel: 2, count: 1 }];
        expect(spearLevel()).toBe(2);

        mocks.items = [...mocks.items, { itemHrid: '/items/holy_spear', enhancementLevel: 15, count: 1 }];
        expect(spearLevel()).toBe(15);

        // no inventory loaded: the stored level stands
        mocks.items = [];
        expect(spearLevel()).toBe(12);
    });
});

describe('blank slots', () => {
    afterEach(() => {
        mocks.worn = [];
        mocks.snapshots = [];
        mocks.items = [];
    });

    test('a slot the loadout leaves blank is exported with the worn piece, and a worn tool is not', () => {
        const worn = (slot, itemHrid, enhancementLevel) => ({
            itemLocationHrid: `/item_locations/${slot}`,
            itemHrid,
            enhancementLevel,
        });
        mocks.worn = [
            worn('ring', '/items/ring', 3),
            worn('main_hand', '/items/club', 8),
            worn('milking_tool', '/items/brush', 2),
        ];
        mocks.items = [];
        mocks.snapshots = [
            {
                id: 1,
                name: 'Melee',
                actionTypeHrid: '/action_types/combat',
                equipment: [worn('main_hand', '/items/sword', 5)],
            },
        ];
        expect(collectMetzLoadouts()[0].equipment).toEqual([
            worn('ring', '/items/ring', 3),
            worn('main_hand', '/items/sword', 5),
        ]);
    });
});

describe('a loadout carries its talismans', () => {
    const talisman = (id, slotIndex, grade) => ({
        id,
        talismanTypeHrid: '/talisman_types/combat',
        modifiers: [{ hrid: '/talisman_modifiers/armor', grade }],
        slotIndex,
    });
    const slotsOf = (talismanIdMap) => {
        mocks.snapshots = [{ ...MELEE_SET, talismanIdMap }];
        return collectMetzLoadouts()[0].talismans?.map((row) => [row.slotIndex, row.modifiers[0].grade]);
    };

    beforeEach(() => {
        mocks.items = [];
        // 11 and 12 are slotted, 13 sits in the bag
        mocks.talismans = [talisman(11, 1, 1), talisman(12, 2, 2), talisman(13, 0, 3)];
    });

    afterEach(() => {
        mocks.talismans = [];
        mocks.snapshots = [];
    });

    test('its own map wins, a slot it leaves blank keeps the worn one', () => {
        expect(slotsOf({ 1: 13, 2: 0, 3: 0 })).toEqual([
            [1, 3],
            [2, 2],
        ]);
    });

    test('no map keeps the slotted ones, and an all-blank map wears none', () => {
        expect(slotsOf(undefined)).toEqual([
            [1, 1],
            [2, 2],
        ]);
        expect(slotsOf({ 1: 0, 2: 0, 3: 0 })).toBeUndefined();
    });

    test('a talisman no longer owned is left out', () => {
        expect(slotsOf({ 1: 99, 2: 12 })).toEqual([[2, 2]]);
    });
});

describe('markGroupLoadout against what the publisher really builds', () => {
    const hash = (location, item, level) => `100::/item_locations/${location}::/items/${item}::${level}`;
    const held = (location, item, level) => ({ ...piece(location, item, level), count: 1 });
    // Saved with a bow saved at +8, a tool, and the body slot left blank
    const saved = {
        useExactEnhancement: false,
        wearableMap: {
            '/item_locations/two_hand': hash('inventory', 'group_bow', 8),
            '/item_locations/enhancing_tool': hash('inventory', 'enhancer', 3),
            '/item_locations/body': '',
        },
        abilityMap: { 1: '/abilities/poke', 2: '' },
        foodItemHrids: ['/items/spaceberry_cake', ''],
        drinkItemHrids: ['', ''],
    };
    const items = [
        // Worn now: a one-handed set the two-hander replaces, and the body the blank slot keeps
        held('main_hand', 'solo_sword', 3),
        held('off_hand', 'solo_shield', 3),
        held('body', 'worn_body', 6),
        held('enhancing_tool', 'enhancer', 3),
        held('inventory', 'group_bow', 10),
    ];
    const abilities = [{ abilityHrid: '/abilities/poke', level: 50 }];

    test('the collected loadout matches its own saved entry and is marked', () => {
        mocks.items = items;
        mocks.abilities = abilities;
        mocks.worn = items.filter((item) => item.itemLocationHrid !== '/item_locations/inventory');
        mocks.snapshots = [
            {
                id: '31',
                name: 'Group',
                actionTypeHrid: '/action_types/combat',
                useExactEnhancement: false,
                equipment: [piece('two_hand', 'group_bow', 8), piece('enhancing_tool', 'enhancer', 3)],
                abilities: [{ abilityHrid: '/abilities/poke', slot: 1 }],
                food: [{ itemHrid: '/items/spaceberry_cake' }, { itemHrid: '' }],
                drinks: [{ itemHrid: '' }],
            },
        ];
        const built = collectMetzLoadouts();

        const [marked] = markGroupLoadout(built, 31, {
            characterLoadoutMap: { 31: saved },
            items,
            abilities,
            itemDetailMap: {},
        });

        expect(built[0].equipment).toEqual([piece('body', 'worn_body', 6), piece('two_hand', 'group_bow', 10)]);
        expect(marked.groupCombat).toBe(true);
    });

    const two = {
        id: '31',
        equipment: [],
        abilities: [
            { abilityHrid: '/abilities/poke', level: 50 },
            { abilityHrid: '/abilities/heal', level: 20 },
        ],
        food: [],
        drinks: [],
        triggerMap: { '/abilities/poke': [], '/abilities/heal': [HP_BELOW_60] },
    };
    const game = (abilityMap, healTrigger = HP_BELOW_60) => ({
        characterLoadoutMap: {
            31: {
                wearableMap: {},
                abilityMap,
                abilityCombatTriggersMap: { '/abilities/poke': [], '/abilities/heal': [healTrigger] },
            },
        },
        items: [],
        abilities: [],
        itemDetailMap: {},
    });

    test.each([
        ['the same order', game({ 1: '/abilities/poke', 2: '', 3: '/abilities/heal' }), true],
        ['abilities swapped since', game({ 1: '/abilities/heal', 3: '/abilities/poke' }), undefined],
        ['a trigger changed since', game({ 1: '/abilities/poke', 3: '/abilities/heal' }, ENEMIES_2), undefined],
    ])('a stored copy is marked only while it still fights the same: %s', (_label, current, mark) => {
        expect(markGroupLoadout([two], 31, current)[0].groupCombat).toBe(mark);
    });
});
