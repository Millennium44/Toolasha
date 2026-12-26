/**
 * Skilling and enhancing room timing, against rows measured on the test server 2026-12-26, and the gear a room
 * loadout leaves to what is worn.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    worn: new Map(),
    snapshots: {},
    levels: {},
    characterData: null,
    itemDetailMap: {},
    owned: [],
}));

// Talisman scaling is its own tested module; here a talisman is worth its speed times the belt's level
vi.mock('../../utils/talisman-bonuses.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveLoadoutTalismans: (idMap) => Object.values(idMap || {}).map((id) => game.owned.find((t) => t.id === id)),
    computeTalismanBonuses: ({ talismans, belt }) => ({
        noncombat: { milkingSpeed: talismans.reduce((sum, t) => sum + t.speed, 0) * belt.enhancementLevel },
        buffs: {},
        combat: {},
    }),
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (key, fallback) => fallback, onSettingChange: () => () => {} },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(), register: vi.fn(), onReady: vi.fn() } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../core/storage.js', () => ({ default: { get: vi.fn(), set: vi.fn(), getJSON: vi.fn() } }));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => false, getPrice: () => null } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        get characterData() {
            return game.characterData;
        },
        getSkills: () => Object.entries(game.levels).map(([id, level]) => ({ skillHrid: `/skills/${id}`, level })),
        getInitClientData: () => ({ itemDetailMap: game.itemDetailMap }),
        getEquipment: () => new Map(game.worn),
        getCharacterTalismans: () => game.owned,
        getCommunityBuffLevel: () => 0,
        getCharacterGuildBuffLevel: () => 0,
    },
}));
vi.mock('./loadout-snapshot.js', () => ({
    default: {
        snapshots: game.snapshots,
        snapshotsReady: true,
        resolveEquipment: (snapshot) => snapshot?.equipment || [],
        equipmentMapOf: () => new Map(),
    },
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    buildPlayerDTO: vi.fn(),
    buildGameDataPayload: vi.fn(),
    applyLoadoutSnapshotToDTO: vi.fn(),
    getLabyrinthMonsters: () => [],
    getCommunityBuffs: () => ({}),
    getGuildBuffDetailMap: () => ({}),
    applyGuildBuffLevel: (buffs) => buffs,
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    getMaxWorkers: () => 1,
    runLabyrinthSimulation: vi.fn(),
    cancelSimulation: vi.fn(),
}));

const { default: lab } = await import('./labyrinth-clear-rate.js');
const { roomActionMs, fillEmptySlotsFromWorn } = await import('./labyrinth-formulas.js');

const item = (slot, stats) => ({
    equipmentDetail: { type: `/equipment_types/${slot}`, noncombatStats: stats },
});
const row = (slot, id) => ({
    itemLocationHrid: `/item_locations/${slot}`,
    itemHrid: `/items/${id}`,
    enhancementLevel: 0,
});
const wear = (slot, id) => game.worn.set(`/item_locations/${slot}`, row(slot, id));

/** Room loadout 3 for every skill the test names */
function loadout(skills, equipment) {
    game.snapshots[3] = { id: 3, name: 'All Skills', equipment };
    for (const id of skills) {
        const key = `labyrinthLoadout${id[0].toUpperCase()}${id.slice(1)}`;
        game.characterData.characterSetting[key] = 3;
    }
}

/** A room with no loadout reads the server's own buffs for the worn gear */
const wornSpeed = (id, speed) => {
    game.characterData.equipmentActionTypeBuffsMap[`/action_types/${id}`] = [
        { typeHrid: '/buff_types/action_speed', flatBoost: speed },
    ];
};

beforeEach(() => {
    game.worn.clear();
    for (const id of Object.keys(game.snapshots)) delete game.snapshots[id];
    game.levels = { enhancing: 100, milking: 100, tailoring: 100, alchemy: 100 };
    game.characterData = { characterSetting: {}, equipmentActionTypeBuffsMap: {} };
    game.itemDetailMap = {
        // Constructed stats: the measured speeds, split between the tool and a +0 Necklace of Speed
        '/items/necklace_of_speed': item('neck', { skillingSpeed: 0.04 }),
        '/items/alembic': item('alchemy_tool', { alchemySpeed: 0.9675 }),
        '/items/brush': item('milking_tool', { milkingSpeed: 0.2 }),
        '/items/sword': item('main_hand', {}),
        '/items/buckler': item('off_hand', { skillingSpeed: 0.1 }),
        '/items/spear': item('two_hand', { skillingSpeed: 0.2 }),
    };
});

describe('measured enhancing rooms (Enhancing 100)', () => {
    test.each([
        [29, 0.295, 3990, 0.9485],
        [25, 0.335, 3836, 0.9625],
    ])('room %i at speed %f takes %i ms', (room, speed, ms, success) => {
        wornSpeed('enhancing', speed);
        const live = lab.computeEnhancingClear(room);
        expect(live.actionTimeMs).toBe(ms);
        expect(live.successChance).toBeCloseTo(success, 4);
        expect(live.attempts).toBe(Math.floor(120000 / ms));

        const metrics = lab.getSkillingMetrics('enhancing', '/action_types/enhancing');
        expect(lab.computeEnhancingClearWithParams(metrics, 100, room).actionTimeMs).toBe(ms);
    });

    test('a room above the level gets no bonus and no penalty', () => {
        wornSpeed('enhancing', 0.335);
        expect(lab.computeEnhancingClear(130).actionTimeMs).toBe(Math.floor(8000 / 1.335));
        expect(lab.computeEnhancingClear(100).actionTimeMs).toBe(Math.floor(8000 / 1.335));
    });

    test('the next level speeds the attempts up too', () => {
        wornSpeed('enhancing', 0.335);
        game.levels.enhancing = 99;
        const before = lab.computeEnhancingClear(25);
        game.levels.enhancing = 100;
        expect(before.nextLevelClearChance).toBeCloseTo(lab.computeEnhancingClear(25).clearChance, 10);
    });
});

describe('measured skilling rooms: no level speed bonus', () => {
    test.each([
        ['milking', 0.34, 7462],
        ['tailoring', 0.04, 9615],
        ['alchemy', 1.0075, 4981],
    ])('%s at speed %f takes %i ms', (id, speed, ms) => {
        wornSpeed(id, speed);
        expect(lab.computeSkillingClear(`/skills/${id}`, 25).actionTimeMs).toBe(ms);
    });

    test('a quotient that is whole on paper is not cut short', () => {
        expect(roomActionMs(false, 0.6)).toBe(6250);
        expect(roomActionMs(true, 0.295, 71)).toBe(3990);
        expect(roomActionMs(true, 0.335, 75)).toBe(3836);
    });
});

describe('a slot the room loadout leaves empty keeps the worn item', () => {
    beforeEach(() => {
        loadout(
            ['tailoring', 'alchemy'],
            [row('alchemy_tool', 'alembic'), row('main_hand', 'sword'), row('off_hand', 'buckler')]
        );
        game.itemDetailMap['/items/buckler'] = item('off_hand', {});
        wear('neck', 'necklace_of_speed');
    });

    test.each([
        ['tailoring', 9615],
        ['alchemy', 4981],
    ])('%s takes %i ms with the Necklace of Speed worn', (id, ms) => {
        expect(lab.computeSkillingClear(`/skills/${id}`, 25).actionTimeMs).toBe(ms);
    });

    test('the tile signature moves when the worn neck does', () => {
        const signature = () => lab._tileInputsReader()({ skillHrid: '/skills/tailoring' }, 25);
        const before = signature();
        game.worn.clear();
        expect(signature()).not.toBe(before);
    });
});

describe('hands', () => {
    const speed = () => lab.getSkillingMetrics('milking', '/action_types/milking').actionSpeedBonus;

    test('a two-handed loadout clears the worn shield', () => {
        loadout(['milking'], [row('two_hand', 'spear')]);
        wear('off_hand', 'buckler');
        wear('milking_tool', 'brush');
        expect(speed()).toBeCloseTo(0.4, 10);
    });

    test.each(['main_hand', 'off_hand'])('a loadout %s clears a worn two-handed piece', (slot) => {
        loadout(['milking'], [row(slot, slot === 'main_hand' ? 'sword' : 'buckler')]);
        wear('two_hand', 'spear');
        expect(speed()).toBeCloseTo(slot === 'main_hand' ? 0 : 0.1, 10);
    });

    test('another skill’s worn tool is not borrowed', () => {
        expect(
            fillEmptySlotsFromWorn({}, { '/item_locations/alchemy_tool': 1, '/item_locations/neck': 2 }, 'milking')
        ).toEqual({ '/item_locations/neck': 2 });
    });
});

// Not measured in game: the loadout keeps the worn belt like any other empty slot
describe('a loadout with no belt of its own', () => {
    const speed = () => lab.getSkillingMetrics('milking', '/action_types/milking').actionSpeedBonus;
    beforeEach(async () => {
        game.itemDetailMap['/items/belt'] = item('belt', {});
        game.owned = [{ id: 'listed', speed: 0.01 }];
        loadout(['milking'], [row('milking_tool', 'brush')]);
        game.worn.set('/item_locations/belt', { ...row('belt', 'belt'), enhancementLevel: 3 });
    });

    test('scales its own talisman list by the worn belt', () => {
        game.snapshots[3].talismanIdMap = { 0: 'listed' };
        expect(speed()).toBeCloseTo(0.2 + 0.03, 10);
    });

    test('with no list of its own, counts the worn belt’s talismans', async () => {
        const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
        const { default: dataManager } = await import('../../core/data-manager.js');
        const spy = vi
            .spyOn(dataManager, 'getEquipment')
            .mockImplementation(() =>
                attachTalismanBonuses(new Map(game.worn), { noncombat: { milkingSpeed: 0.05 }, buffs: {}, combat: {} })
            );
        expect(speed()).toBeCloseTo(0.25, 10);
        spy.mockRestore();
    });
});

describe('a worn change redraws what reads it', () => {
    test('once for a slot change, never for inventory rows', () => {
        const redraw = vi.spyOn(lab, '_onBuffInputsChanged').mockImplementation(async () => {});
        lab._wornSignature = lab._wornGearSignature();
        lab._onWornItemsMaybeChanged({ endCharacterItems: [{ itemLocationHrid: '/item_locations/inventory' }] });
        expect(redraw).not.toHaveBeenCalled();

        wear('neck', 'necklace_of_speed');
        const message = { endCharacterItems: [game.worn.get('/item_locations/neck')] };
        lab._onWornItemsMaybeChanged(message);
        lab._onWornItemsMaybeChanged(message);
        expect(redraw).toHaveBeenCalledTimes(1);
        redraw.mockRestore();
    });
});
