/**
 * A slot a saved loadout leaves blank keeps the worn piece when the game loads it (measured live), so every reader
 * of "what this loadout puts on" sees the loadout's pieces over the gear worn now.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ worn: new Map(), slotted: [], owned: [], items: {}, inventory: [] }));

vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../core/storage.js', () => ({ default: { setJSON: vi.fn(), getJSON: vi.fn() } }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterItems() {
            return game.inventory;
        },
        getCurrentCharacterId: () => 1,
        getEquipment: () => new Map(game.worn),
        getSlottedTalismans: () => game.slotted,
        getCharacterTalismans: () => game.owned,
        getInitClientData: () => ({
            itemDetailMap: game.items,
            talismanModifierDetailMap: {
                '/talisman_modifiers/milking_speed': {
                    targetHrid: '/talisman_modifier_targets/noncombat_stat',
                    keys: ['MilkingSpeed'],
                    gradeValues: [0.01, 0.02, 0.03],
                },
            },
            enhancementLevelTotalBonusMultiplierTable: [],
        }),
        on: vi.fn(),
        off: vi.fn(),
    },
}));

const { default: loadoutSnapshot } = await import('./loadout-snapshot.js');
const { talismanBonusesOf } = await import('../../utils/talisman-bonuses.js');

const item = (slot, itemHrid, enhancementLevel = 0) => ({
    itemLocationHrid: `/item_locations/${slot}`,
    itemHrid,
    enhancementLevel,
});
const wear = (...pieces) => new Map(pieces.map((p) => [p.itemLocationHrid, p]));
const hridsOf = (map) =>
    Object.fromEntries(
        [...map].map(([slot, i]) => [slot.replace('/item_locations/', ''), `${i.itemHrid}+${i.enhancementLevel}`])
    );
const type = (t) => ({ equipmentDetail: { type: `/equipment_types/${t}` } });
const talisman = (id, slotIndex, grade) => ({
    id,
    slotIndex,
    modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade }],
});
const speedOf = (map) => talismanBonusesOf(map).noncombat.milkingSpeed || 0;

beforeEach(() => {
    game.items = {
        '/items/bow': type('two_hand'),
        '/items/sword': type('main_hand'),
        '/items/shield': type('off_hand'),
        '/items/belt': { equipmentDetail: { type: '/equipment_types/belt', combatStats: { talismanSlots: 3 } } },
    };
    game.worn = new Map();
    game.slotted = [];
    game.owned = [];
    game.inventory = [];
});

describe('equipmentMapOf fills blank slots with the worn gear', () => {
    test('a blank ring keeps the worn ring at its worn level, and a named piece replaces the worn one', () => {
        game.worn = wear(item('ring', '/items/ring', 7), item('head', '/items/old_hat', 2));
        game.inventory = [item('inventory', '/items/ring', 12)];
        const map = loadoutSnapshot.equipmentMapOf({
            useExactEnhancement: true,
            equipment: [item('head', '/items/hat', 10)],
        });
        expect(hridsOf(map)).toEqual({ head: '/items/hat+10', ring: '/items/ring+7' });
    });

    test('a one-hander with a blank off hand does not bring back the worn two-hander', () => {
        game.worn = wear(item('two_hand', '/items/bow', 5), item('ring', '/items/ring'));
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [item('main_hand', '/items/sword')] });
        expect(hridsOf(map)).toEqual({ main_hand: '/items/sword+0', ring: '/items/ring+0' });
    });

    test('a two-hander puts away the worn main hand and off hand', () => {
        game.worn = wear(item('main_hand', '/items/sword'), item('off_hand', '/items/shield', 3));
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [item('two_hand', '/items/bow')] });
        expect(hridsOf(map)).toEqual({ two_hand: '/items/bow+0' });
    });

    test('a two-hander filed under the main hand slot still takes both hands', () => {
        game.worn = wear(item('off_hand', '/items/shield', 3), item('ring', '/items/ring'));
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [item('main_hand', '/items/bow')] });
        expect(hridsOf(map)).toEqual({ main_hand: '/items/bow+0', ring: '/items/ring+0' });
    });

    test('a blank off hand keeps the worn shield under a new main hand', () => {
        game.worn = wear(item('main_hand', '/items/sword', 1), item('off_hand', '/items/shield', 3));
        const map = loadoutSnapshot.equipmentMapOf({
            useExactEnhancement: true,
            equipment: [item('main_hand', '/items/sword', 9)],
        });
        expect(hridsOf(map)).toEqual({ main_hand: '/items/sword+9', off_hand: '/items/shield+3' });
    });
});

describe('a kept belt and kept talisman slots', () => {
    beforeEach(() => {
        game.worn = wear(item('belt', '/items/belt'));
        game.slotted = [talisman(11, 1, 1), talisman(12, 2, 2)];
        game.owned = [...game.slotted, talisman(13, 0, 3)];
    });
    const hat = item('head', '/items/hat');

    test('no belt and no map in the loadout keeps the worn belt and talismans', () => {
        expect(speedOf(loadoutSnapshot.equipmentMapOf({ equipment: [hat] }))).toBeCloseTo(0.03);
    });

    test('a map naming one slot keeps the talisman slotted in another', () => {
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [hat], talismanIdMap: { 1: 13, 2: 0 } });
        expect(speedOf(map)).toBeCloseTo(0.05);
    });

    test('a talisman moved to another slot is not counted twice', () => {
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [hat], talismanIdMap: { 1: 0, 3: 12 } });
        expect(speedOf(map)).toBeCloseTo(0.03);
    });

    test('a map with every slot blank unslots them all', () => {
        const map = loadoutSnapshot.equipmentMapOf({ equipment: [hat], talismanIdMap: { 1: 0, 2: 0, 3: 0 } });
        expect(speedOf(map)).toBe(0);
    });
});
