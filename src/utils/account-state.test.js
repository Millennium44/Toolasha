import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ handlers: new Map() }));
vi.mock('../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            if (!io.handlers.has(type)) io.handlers.set(type, new Set());
            io.handlers.get(type).add(fn);
        },
        off: (type, fn) => io.handlers.get(type)?.delete(fn),
        onSocketEvent: vi.fn(),
        offSocketEvent: vi.fn(),
    },
}));
vi.mock('../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        setJSON: async () => true,
        flushAll: async () => {},
    },
}));
vi.mock('../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: (_id, value) => value } }));

import dataManager from '../core/data-manager.js';
import loadoutSnapshot from '../features/combat/loadout-snapshot.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildBenchAccounts,
    buildHardAccounts,
    buildInitCharacterData,
    gearPurchase,
    itemRow,
    KIT_TYPES,
    LEVEL_XP,
    loadoutRow,
    roomPurchase,
    TAKEN_AT,
    WIRE_ID,
} from '../__fixtures__/account-states.js';
import { buildCharacterAction } from '../__fixtures__/wire/character-actions.js';
import {
    ambientKey,
    applyPurchase,
    captureAccountState,
    expiringWithin,
    purchaseOutcome,
    stateFromWire,
    stateKey,
    wearOwned,
    withLevel,
} from './account-state.js';

const HOUR_MS = 3_600_000;
const MILKING = '/action_types/milking';
const FORAGING = '/action_types/foraging';
const COMBAT = '/action_types/combat';
const TOOL = '/item_locations/milking_tool';
const EARRINGS = '/item_locations/earrings';

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}
/** A hard account, frozen: any write to an input throws */
const hard = (name) => deepFreeze(buildHardAccounts()[name]);
const fromWire = (overrides, options) =>
    stateFromWire(deepFreeze(buildInitCharacterData(overrides)), undefined, {
        clientData: ACCOUNT_CLIENT_DATA,
        ...options,
    });
const countOf = (state, itemHrid, enhancementLevel = 0) =>
    state.items
        .filter((row) => row.itemHrid === itemHrid && row.enhancementLevel === enhancementLevel)
        .reduce((sum, row) => sum + row.count, 0);
const refusal = (state, purchase) => {
    try {
        applyPurchase(state, purchase);
    } catch (error) {
        return error.problem;
    }
    return 'applied';
};

/** The cost of one item bought whole */
const bill = (name, coins, line = {}) => ({
    coins,
    known: true,
    lines: [{ itemHrid: `/items/${name}`, count: 1, unitPrice: coins, side: 'ask', ...line }],
});

/** Every piece a kit wears is a row of `items`, coins are not a row, and the state survives JSON */
function expectSound(state) {
    for (const [actionType, kit] of Object.entries(state.kits)) {
        for (const piece of Object.values(kit.equipment)) {
            expect(Object.keys(piece).sort(), actionType).toEqual(['enhancementLevel', 'itemHrid']);
            expect(countOf(state, piece.itemHrid, piece.enhancementLevel), piece.itemHrid).toBeGreaterThan(0);
        }
        expect(kit.drinks).toHaveLength(3);
    }
    const keys = state.items.map((row) => `${row.itemHrid}|${row.enhancementLevel}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(countOf(state, '/items/coin')).toBe(0);
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    expect(structuredClone(state)).toEqual(state);
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: TAKEN_AT });
    dataManager.initClientData = ACCOUNT_CLIENT_DATA;
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the made-up accounts', () => {
    test('nine bench accounts and the hard ones all have the shape', () => {
        const bench = [...buildBenchAccounts(), ...buildBenchAccounts(0)];
        expect(bench).toHaveLength(18);
        for (const state of [...bench, ...Object.values(buildHardAccounts())]) {
            expectSound(state);
            expect(Object.keys(state.kits)).toEqual(KIT_TYPES);
            expect(Object.keys(state.houseRooms)).toHaveLength(17);
            expect(Object.keys(state.skills)).toHaveLength(18);
        }
    });

    test('two tiers behind and kept up are what they say', () => {
        const tool = (state) => state.items[0].itemHrid;
        expect(buildBenchAccounts().slice(0, 3).map(tool)).toEqual([
            '/items/cheese_brush',
            '/items/azure_brush',
            '/items/crimson_brush',
        ]);
        expect(buildBenchAccounts(0).slice(0, 3).map(tool)).toEqual([
            '/items/azure_brush',
            '/items/crimson_brush',
            '/items/holy_brush',
        ]);
    });
});

describe('stateFromWire', () => {
    test('reads the message into the frozen shape', () => {
        const state = fromWire();
        expectSound(state);
        expect(Object.keys(state)).toEqual([
            'v',
            'takenAt',
            'source',
            'characterId',
            'gameMode',
            'coins',
            'skills',
            'items',
            'kits',
            'loadoutPieces',
            'houseRooms',
            'ambient',
            'schedule',
            'otherIncomePerDay',
            'combat',
        ]);
        expect(state).toMatchObject({
            v: 1,
            takenAt: TAKEN_AT,
            source: 'snapshot',
            characterId: WIRE_ID,
            gameMode: 'standard',
            coins: 1_250_000,
            schedule: { hoursPerDay: 24, shares: {} },
            otherIncomePerDay: { value: 0, low: 0, high: 0, from: 'none' },
        });
        expect(state.skills['/skills/milking']).toEqual({ level: 55, experience: 160_000 });
        expect(Object.keys(state.skills)).toHaveLength(18);
        expect(state.houseRooms['/house_rooms/dairy_barn']).toBe(2);
        expect(state.houseRooms['/house_rooms/garden']).toBe(0);
        expect(Object.keys(state.houseRooms)).toHaveLength(17);
        expect(Object.keys(state.kits).sort()).toEqual([...KIT_TYPES].sort());
    });

    test('a worn piece and loose copies of it are one row; the same name at another level is its own', () => {
        const state = fromWire();
        expect(countOf(state, '/items/burble_brush', 3)).toBe(3);
        expect(countOf(state, '/items/burble_brush', 0)).toBe(3);
        expect(countOf(state, '/items/milk')).toBe(4321);
        // A row at count 0 is gone, not owned
        expect(state.items.some((row) => row.itemHrid === '/items/crimson_shears')).toBe(false);
    });

    test('only what the game would not sell is marked', () => {
        const unsellable = fromWire()
            .items.filter((row) => row.sellable === false)
            .map((row) => row.itemHrid);
        // The cape cannot be traded; the bow can, and is locked
        expect(unsellable.sort()).toEqual(['/items/arcane_bow', '/items/gatherer_cape_refined']);
    });

    test('a kit is the default loadout over what is worn, at the best level owned, and names its loadout', () => {
        const { kits } = fromWire();
        expect(kits[MILKING].from).toBe('loadout:12');
        expect(kits[MILKING].equipment[TOOL]).toEqual({ itemHrid: '/items/crimson_brush', enhancementLevel: 7 });
        // A slot the loadout leaves blank keeps the worn piece
        expect(kits[MILKING].equipment[EARRINGS]).toEqual({
            itemHrid: '/items/earrings_of_gathering',
            enhancementLevel: 2,
        });
        expect(kits[MILKING].drinks).toEqual(['/items/gathering_tea', null, null]);
        expect(kits[MILKING]).not.toHaveProperty('missing');
        expect(kits[MILKING]).not.toHaveProperty('missingDrinks');

        // All Skills for the skills without their own, never for combat
        expect(kits[FORAGING].from).toBe('loadout:3');
        expect(kits[FORAGING].equipment['/item_locations/neck'].itemHrid).toBe('/items/necklace_of_efficiency');
        // The first slot's tea is out of stock
        expect(kits[FORAGING].drinks).toEqual(['/items/gathering_tea', null, null]);
        expect(kits[FORAGING].missingDrinks).toEqual(['/items/wisdom_tea']);
        expect(kits[COMBAT].from).toBe('worn');
        expect(kits[COMBAT].equipment).not.toHaveProperty('/item_locations/neck');
    });

    test('a pinned loadout keeps its own level, and one not owned at that level is missing', () => {
        const pinned = (level) =>
            fromWire({
                characterLoadoutMap: {
                    12: loadoutRow(
                        'Pinned',
                        MILKING,
                        { milking_tool: ['burble_brush', level] },
                        { useExactEnhancement: true }
                    ),
                },
            }).kits[MILKING];
        expect(pinned(0).equipment[TOOL].enhancementLevel).toBe(0);
        expect(pinned(9)).toMatchObject({
            equipment: { [TOOL]: { itemHrid: '/items/burble_brush', enhancementLevel: 3 } },
            missing: [{ slot: TOOL, itemHrid: '/items/burble_brush', enhancementLevel: 9 }],
        });
    });

    test('a piece the loadout names but nobody owns is not in the kit: the worn one stands in, both hands included', () => {
        const kit = fromWire({
            characterLoadoutMap: {
                12: loadoutRow('Sold', MILKING, { milking_tool: ['rainbow_brush'], two_hand: ['spiked_bulwark'] }),
            },
        }).kits[MILKING];
        expect(kit.equipment[TOOL]).toEqual({ itemHrid: '/items/burble_brush', enhancementLevel: 3 });
        expect(kit.equipment['/item_locations/two_hand'].itemHrid).toBe('/items/arcane_bow');
        expect(kit.missing.map((row) => row.itemHrid)).toEqual(['/items/rainbow_brush', '/items/spiked_bulwark']);
    });

    test('a loadout tea out of stock is named, and is not in the kit', () => {
        const teas = ['/items/wisdom_tea', '/items/gathering_tea', ''];
        const kit = fromWire({
            characterLoadoutMap: {
                12: loadoutRow('Teas', MILKING, { milking_tool: ['crimson_brush'] }, { drinkItemHrids: teas }),
            },
        }).kits[MILKING];
        expect(kit.drinks).toEqual(['/items/gathering_tea', null, null]);
        expect(kit.missingDrinks).toEqual(['/items/wisdom_tea']);
    });

    test('names what the loadouts no kit came from put on, under the belt name in use', () => {
        const pieces = (overrides) => fromWire(overrides).loadoutPieces;
        // 12 and 3 are the Milking and Foraging kits; 15 is not a default
        expect(pieces()).toEqual([{ itemHrid: '/items/burble_brush', enhancementLevel: null, from: 'loadout:15' }]);
        const characterLoadoutMap = {
            12: loadoutRow('Cows', MILKING, { milking_tool: ['crimson_brush'], neck: ['necklace_of_efficiency'] }),
            // The default of every other skill, but a brush does nothing for them
            3: loadoutRow('Everything', '', { milking_tool: ['burble_brush', 3], back: ['gatherer_cape_refined'] }),
            16: loadoutRow('', COMBAT, { belt: ['large_talisman_belt', 7] }, { useExactEnhancement: true }),
            17: loadoutRow('Theirs', MILKING, { milking_tool: ['rainbow_brush'] }, { characterID: 900_099 }),
        };
        expect(pieces({ characterLoadoutMap })).toEqual([
            { itemHrid: '/items/burble_brush', enhancementLevel: null, from: 'loadout:3' },
            { itemHrid: '/items/orions_belt', enhancementLevel: 7, from: 'loadout:16' },
        ]);
        // The running skill wears what is on now, so its own default loadout is not its kit
        const characterActions = [buildCharacterAction({ characterLoadoutID: 12 })];
        expect(pieces({ characterLoadoutMap, characterActions }).map((row) => row.from)).toContain('loadout:12');
        expect(pieces({ characterLoadoutMap: {} })).toEqual([]);
    });

    test('the running action is on worn gear, whatever its loadout; the others keep theirs', () => {
        const { kits } = fromWire({
            characterActions: [
                buildCharacterAction({ id: 2, actionHrid: '/actions/foraging/egg', ordinal: 5, characterLoadoutID: 3 }),
                buildCharacterAction({ id: 1, actionHrid: '/actions/milking/cow', ordinal: 1, characterLoadoutID: 12 }),
            ],
        });
        expect(kits[MILKING].from).toBe('worn');
        expect(kits[MILKING].equipment[TOOL].itemHrid).toBe('/items/burble_brush');
        expect(kits[FORAGING].from).toBe('loadout:3');
    });

    test('loadouts passed in replace the message’s own; null means none', () => {
        const wire = buildInitCharacterData();
        const read = (loadouts) => stateFromWire(wire, loadouts, { clientData: ACCOUNT_CLIENT_DATA }).kits[MILKING];
        expect(read({ 40: loadoutRow('Other', MILKING, { milking_tool: ['burble_brush'] }) }).from).toBe('loadout:40');
        expect(read(null).from).toBe('worn');
        // Another character's loadout is not this one's
        const foreign = loadoutRow('Theirs', MILKING, { milking_tool: ['burble_brush'] }, { characterID: 900_099 });
        expect(read({ 41: foreign }).from).toBe('worn');
    });

    test('a belt’s skilling lines are scaled by the belt of the kit', () => {
        const { ambient } = fromWire();
        // Grade 2 Milking Speed 0.045 on Orion's Belt +10: 0.2 + 14.5 x 0.004 = 0.258
        expect(ambient.talismanBonuses[MILKING].noncombat.milkingSpeed).toBeCloseTo(0.045 * 1.258, 10);
        expect(fromWire({ characterTalismans: [] }).ambient.talismanBonuses[MILKING]).toEqual({});
    });

    test('a scroll’s end comes from the character’s buff list, not the map, and is one row for all its skills', () => {
        const { ambient } = fromWire();
        expect(ambient.personalBuffs[MILKING]).toEqual([
            { typeHrid: '/buff_types/efficiency', flatBoost: 0.14, endsAt: TAKEN_AT + HOUR_MS },
        ]);
        expect(ambient.expiring).toEqual([
            {
                what: 'Scroll Of Efficiency',
                endsAt: TAKEN_AT + HOUR_MS,
                actionTypes: [MILKING, FORAGING],
                buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.14 }],
            },
            {
                what: 'Gathering Quantity',
                endsAt: TAKEN_AT + 5 * HOUR_MS,
                actionTypes: [FORAGING, MILKING, '/action_types/woodcutting'],
                buffs: [{ typeHrid: '/buff_types/gathering', flatBoost: expect.closeTo(0.295, 10) }],
            },
            {
                what: 'MooPass',
                endsAt: Date.parse('2027-01-10T00:00:00Z'),
                actionTypes: null,
                buffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05 }],
            },
        ]);
        expect(ambient.communityBuffs).toEqual([{ hrid: '/community_buff_types/gathering_quantity', level: 20 }]);
        expect(ambient.mooPassEndsAt).toBe(Date.parse('2027-01-10T00:00:00Z'));
        expect(ambient.achievementBuffs[MILKING][0].flatBoost).toBe(0.02);
        expect(ambient.guildBuffs[MILKING][0].flatBoost).toBe(0.07);
    });

    test.each([
        ['no list at all', undefined],
        ['an unreadable end', [{ hrid: '/personal_buff_types/efficiency', expiresAt: 'soon' }]],
        [
            'another character’s list',
            [{ characterID: 900_099, hrid: '/personal_buff_types/efficiency', expiresAt: '2026-12-28T13:00:00Z' }],
        ],
    ])('a counted scroll with %s ends at an unknown time, not never', (_name, characterBuffs) => {
        const state = fromWire({ characterBuffs });
        expect(state.ambient.personalBuffs[MILKING][0].endsAt).toBeNull();
        expect(expiringWithin(state, 1).map((row) => [row.what, row.endsAt])).toEqual([['Scroll Of Efficiency', null]]);
    });

    test('a lapsed MooPass counts nothing', () => {
        const state = fromWire({ characterInfo: { mooPassExpireTime: '2026-12-01T00:00:00Z' } });
        expect(state.ambient.mooPassEndsAt).toBeNull();
        expect(state.ambient.expiring.map((row) => row.what)).not.toContain('MooPass');
    });

    test('an account with nothing: no items, rooms, buffs, loadouts, drinks or actions', () => {
        const state = stateFromWire(
            { character: { id: 900_030, name: 'Player02' }, characterSkills: [], characterItems: [] },
            undefined,
            { clientData: ACCOUNT_CLIENT_DATA }
        );
        expectSound(state);
        expect(state).toMatchObject({ coins: 0, items: [], skills: {}, gameMode: null, takenAt: TAKEN_AT });
        expect(state.kits[MILKING]).toEqual({ equipment: {}, drinks: [null, null, null], from: 'worn' });
        expect(state.ambient.expiring).toEqual([]);
        expect(expiringWithin(state, 24)).toEqual([]);
    });

    test.each([
        ['no message', null],
        ['no character', { characterSkills: [], characterItems: [] }],
        ['no items', { character: { id: 1 }, characterSkills: [] }],
        ['no skills', { character: { id: 1 }, characterItems: [] }],
    ])('null for %s', (_name, message) => {
        expect(stateFromWire(message, undefined, { clientData: ACCOUNT_CLIENT_DATA })).toBeNull();
    });

    test('null without game data', () => {
        dataManager.initClientData = null;
        expect(stateFromWire(buildInitCharacterData())).toBeNull();
    });

    test('reads nothing of the character being played', () => {
        const names = ['characterData', 'characterItems', 'characterSkills', 'characterEquipment', 'characterActions'];
        const saved = names.map((name) => Object.getOwnPropertyDescriptor(dataManager, name));
        const read = vi.fn();
        for (const name of names)
            Object.defineProperty(dataManager, name, { configurable: true, get: () => read(name) });
        try {
            expectSound(fromWire({ characterItems: [] }));
            expectSound(fromWire());
        } finally {
            names.forEach((name, i) => Object.defineProperty(dataManager, name, saved[i]));
        }
        expect(read).not.toHaveBeenCalled();
    });
});

describe('captureAccountState', () => {
    const login = async (overrides) => {
        const jobs = [...io.handlers.get('init_character_data')].map((handler) =>
            handler(buildInitCharacterData(overrides), { socket: {} })
        );
        await Promise.all(jobs);
        loadoutSnapshot.disable();
        await loadoutSnapshot.initialize();
    };

    beforeEach(async () => {
        dataManager.currentCharacterId = null;
        dataManager.characterData = null;
        dataManager.isCharacterSwitching = false;
        await login();
    });

    test.each([
        ['idle', {}],
        [
            'milking with its loadout',
            { characterActions: [buildCharacterAction({ characterID: WIRE_ID, characterLoadoutID: 12 })] },
        ],
        ['no loadouts', { characterLoadoutMap: {} }],
        [
            'a loadout with teas and no gear',
            {
                characterLoadoutMap: {
                    12: loadoutRow('Teas', MILKING, {}, { drinkItemHrids: ['/items/gathering_tea', '', ''] }),
                },
            },
        ],
        [
            'a loadout naming a sold piece',
            { characterLoadoutMap: { 12: loadoutRow('Sold', MILKING, { milking_tool: ['rainbow_brush'] }) } },
        ],
        [
            'a loadout naming a tea out of stock, and one that is no default',
            {
                characterLoadoutMap: {
                    12: loadoutRow('Teas', MILKING, {}, { drinkItemHrids: ['/items/wisdom_tea', '', ''] }),
                    14: loadoutRow('Spare', COMBAT, { back: ['gatherer_cape_refined'] }, { isDefault: false }),
                },
            },
        ],
    ])('is what the login message says: %s', async (_name, overrides) => {
        await login(overrides);
        const live = captureAccountState();
        expectSound(live);
        expect(live.source).toBe('live');
        expect(live).toEqual({ ...fromWire(overrides), source: 'live' });
    });

    test('nothing done to a state reaches the live character', () => {
        // Every record the state was read from, frozen: a write to one throws
        deepFreeze(dataManager.characterData);
        deepFreeze(dataManager.characterItems);
        deepFreeze(dataManager.characterSkills);
        const reads = () =>
            structuredClone([
                dataManager.characterData,
                dataManager.getEquipment(),
                dataManager.getInventory(),
                dataManager.getSkills(),
                dataManager.getHouseRooms(),
                dataManager.personalActionTypeBuffsMap,
                loadoutSnapshot.getAllSnapshots(),
            ]);
        const before = reads();

        let state = captureAccountState();
        state = withLevel(state, '/skills/milking', 65, 500_000);
        state = applyPurchase(
            state,
            gearPurchase('rainbow_brush', 'milking_tool', 900_000, {
                replaces: [{ itemHrid: '/items/crimson_brush', enhancementLevel: 7, sellPrice: 400_000 }],
            })
        );
        state = applyPurchase(state, roomPurchase('garden', 1));

        expect(state.kits[MILKING].equipment[TOOL].itemHrid).toBe('/items/rainbow_brush');
        expect(reads()).toEqual(before);
    });

    test('a state shares no object with the live character, and is frozen all the way down', () => {
        const seen = new Set();
        const walk = (value, visit) => {
            if (!value || typeof value !== 'object') return;
            visit(value);
            for (const inner of value instanceof Map ? value.values() : Object.values(value)) walk(inner, visit);
        };
        walk(
            [
                dataManager.characterData,
                dataManager.characterItems,
                dataManager.characterEquipment,
                dataManager.characterHouseRooms,
                dataManager.getLiveTalismanBonuses(),
                loadoutSnapshot.snapshots,
            ],
            (value) => seen.add(value)
        );
        walk(captureAccountState(), (value) => {
            expect(seen.has(value)).toBe(false);
            expect(Object.isFrozen(value)).toBe(true);
        });
    });

    test('the live buffs have a key that moves when a calculator would read another one', async () => {
        const start = ambientKey();
        expect(start).toBe(ambientKey());
        // Renewed at the same size, and in another order
        dataManager.characterData.characterBuffs = [];
        dataManager.personalActionTypeBuffsMap = Object.fromEntries(
            Object.entries(dataManager.personalActionTypeBuffsMap).reverse()
        );
        dataManager.characterData.communityBuffs[0].expireTime = '2027-01-01T00:00:00Z';
        dataManager.characterItems = [];
        expect(ambientKey()).toBe(start);

        const community = dataManager.characterData.communityBuffs;
        const keys = [start];
        const change = (apply) => {
            apply();
            keys.push(ambientKey());
        };
        change(() => (dataManager.personalActionTypeBuffsMap = {}));
        change(() => (dataManager.characterData.communityBuffs = [{ ...community[0], level: 19 }]));
        change(() => (dataManager.characterData.achievementActionTypeBuffsMap = {}));
        change(() => (dataManager.characterData.guildActionTypeBuffsMap[MILKING][0].flatBoost = 0.08));
        change(() => (dataManager.characterData.mooPassBuffs = []));
        const wisdom = { typeHrid: '/buff_types/wisdom', flatBoost: 0.05, ratioBoost: 0 };
        change(() => (dataManager.characterData.mooPassActionTypeBuffsMap = { [MILKING]: [wisdom] }));
        change(() => dataManager.characterHouseRooms.set('/house_rooms/garden', { houseRoomHrid: 'g', level: 1 }));
        expect(new Set(keys).size).toBe(8);

        dataManager.isCharacterSwitching = true;
        expect(ambientKey()).toBeNull();
        dataManager.isCharacterSwitching = false;
        dataManager.characterData = null;
        expect(ambientKey()).toBeNull();
    });

    test('null while switching, with no character, or with no game data', () => {
        expect(captureAccountState()).not.toBeNull();
        dataManager.isCharacterSwitching = true;
        expect(captureAccountState()).toBeNull();
        dataManager.isCharacterSwitching = false;
        dataManager.initClientData = null;
        expect(captureAccountState()).toBeNull();
        dataManager.initClientData = ACCOUNT_CLIENT_DATA;
        dataManager.characterData = null;
        expect(captureAccountState()).toBeNull();
    });

    test('null when the records are one character and the id another', () => {
        dataManager.currentCharacterId = 900_099;
        expect(captureAccountState()).toBeNull();
    });
});

describe('applyPurchase: gear', () => {
    const priced = (itemHrid, enhancementLevel, sellPrice) => ({ itemHrid, enhancementLevel, sellPrice });
    const rainbow = (overrides) =>
        gearPurchase('rainbow_brush', 'milking_tool', 2_000_000, {
            replaces: [priced('/items/burble_brush', 3, 100_001)],
            ...overrides,
        });

    test('a piece two kits put on is charged once, owned once and worn by both', () => {
        const before = hard('sharedEarrings');
        const after = applyPurchase(
            before,
            gearPurchase('necklace_of_efficiency', 'neck', 1_000_000, { wearers: [MILKING, FORAGING, MILKING] })
        );
        expect(after.coins).toBe(4_000_000);
        expect(countOf(after, '/items/necklace_of_efficiency')).toBe(1);
        const neck = { itemHrid: '/items/necklace_of_efficiency', enhancementLevel: 0 };
        expect(after.kits[MILKING].equipment['/item_locations/neck']).toEqual(neck);
        expect(after.kits[FORAGING].equipment['/item_locations/neck']).toEqual(neck);
        expect(after.kits[COMBAT]).toBe(before.kits[COMBAT]);
        expectSound(after);
    });

    test('the shared old piece is sold once, and only when the last kit has stopped wearing it', () => {
        const start = hard('sharedEarrings');
        const old = '/items/earrings_of_gathering';
        const buy = (wearers, enhancementLevel) =>
            gearPurchase('earrings_of_gathering', 'earrings', 1_000_000, {
                enhancementLevel,
                wearers,
                replaces: [priced(old, 2, 500_001)],
            });

        // Both kits at once: 500,001 less 4% is 480,000.96, floored
        const both = applyPurchase(start, buy([MILKING, FORAGING], 5));
        expect(both.coins).toBe(5_000_000 - 1_000_000 + 480_000);
        expect(countOf(both, old, 2)).toBe(0);

        // One kit, then the other
        expect(purchaseOutcome(start, buy([MILKING], 5))).toEqual({
            problem: null,
            netCost: 1_000_000,
            used: [],
            sold: [],
            kept: [{ itemHrid: old, enhancementLevel: 2, why: 'worn' }],
        });
        const one = applyPurchase(start, buy([MILKING], 5));
        expect(one.coins).toBe(4_000_000);
        expect(countOf(one, old, 2)).toBe(1);
        expect(one.kits[FORAGING].equipment[EARRINGS].enhancementLevel).toBe(2);
        const two = applyPurchase(one, buy([FORAGING], 7));
        expect(two.coins).toBe(4_000_000 - 1_000_000 + 480_000);
        expect(countOf(two, old, 2)).toBe(0);
    });

    test('wearers holding different pieces: each is judged on its own', () => {
        const base = buildHardAccounts().sharedEarrings;
        const other = { itemHrid: '/items/earrings_of_gathering', enhancementLevel: 0 };
        base.items.push({ ...other, count: 1 });
        base.kits[FORAGING].equipment[EARRINGS] = other;
        const purchase = gearPurchase('earrings_of_gathering', 'earrings', 1_000_000, {
            enhancementLevel: 5,
            wearers: [MILKING, FORAGING],
            replaces: [priced(other.itemHrid, 2, 100_000), priced(other.itemHrid, 0, 50_000)],
        });
        const outcome = purchaseOutcome(deepFreeze(base), purchase);
        expect(outcome.sold.map((piece) => [piece.enhancementLevel, piece.coins])).toEqual([
            [2, 96_000],
            [0, 48_000],
        ]);
        expect(outcome.netCost).toBe(1_000_000 - 96_000 - 48_000);
    });

    test('of a piece owned twice one copy is sold, and its +0 namesakes are left alone', () => {
        const state = hard('ownedTwice');
        const purchase = rainbow({ wearers: KIT_TYPES });
        const after = applyPurchase(state, purchase);
        expect(after.coins).toBe(5_000_000 - 2_000_000 + 96_000);
        expect(countOf(after, '/items/burble_brush', 3)).toBe(1);
        expect(countOf(after, '/items/burble_brush', 0)).toBe(3);
    });

    test('the same purchase a second time is refused, not charged', () => {
        const once = applyPurchase(hard('ownedTwice'), rainbow());
        expect(refusal(once, rainbow())).toBe('owned');
        // Also for a kit that does not wear it yet: one copy serves them all
        expect(refusal(once, rainbow({ wearers: [FORAGING] }))).toBe('owned');
        // Another level of it is another piece
        expect(refusal(once, rainbow({ enhancementLevel: 3 }))).toBe('applied');
    });

    test.each([
        ['untradable', 'untradableWorn', '/items/gatherer_cape_refined', 5, 'back', 'unsellable'],
        ['worn by an Iron Cow', 'ironCow', '/items/burble_brush', 3, 'milking_tool', 'ironcow'],
        ['without a price', 'ownedTwice', '/items/burble_brush', 3, 'milking_tool', 'unpriced'],
    ])('a replaced piece %s stays owned and pays nothing', (_name, account, itemHrid, level, slot, why) => {
        const state = hard(account);
        const purchase = gearPurchase('rainbow_brush', slot, 1_000_000, {
            wearers: KIT_TYPES,
            replaces: [priced(itemHrid, level, why === 'unpriced' ? null : 9_000_000)],
            cost: bill('rainbow_brush', 1_000_000, { side: 'shop' }),
        });
        expect(purchaseOutcome(state, purchase)).toEqual({
            problem: null,
            netCost: 1_000_000,
            used: [],
            sold: [],
            kept: [{ itemHrid, enhancementLevel: level, why }],
        });
        const after = applyPurchase(state, purchase);
        expect(after.coins).toBe(state.coins - 1_000_000);
        expect(countOf(after, itemHrid, level)).toBe(countOf(state, itemHrid, level));
    });

    test('a kit wearing a piece that is not owned cannot sell it', () => {
        const state = buildHardAccounts().ownedTwice;
        state.items = [];
        expect(purchaseOutcome(state, rainbow({ wearers: KIT_TYPES })).kept[0].why).toBe('not-owned');
        expect(applyPurchase(state, rainbow({ wearers: KIT_TYPES })).coins).toBe(3_000_000);
    });

    test('a two-handed weapon puts away both hands, and an off hand puts it away', () => {
        const state = buildHardAccounts().empty;
        const bow = { itemHrid: '/items/arcane_bow', enhancementLevel: 5 };
        state.coins = 10;
        state.items = [{ ...bow, count: 1 }];
        state.kits[COMBAT].equipment['/item_locations/two_hand'] = bow;
        const after = applyPurchase(
            deepFreeze(state),
            gearPurchase('buckler', 'off_hand', 10, { wearers: [COMBAT], replaces: [priced(bow.itemHrid, 5, 101)] })
        );
        expect(Object.keys(after.kits[COMBAT].equipment)).toEqual(['/item_locations/off_hand']);
        expect(after.coins).toBe(96);
        expect(after.items.map((row) => row.itemHrid)).toEqual(['/items/buckler']);
    });

    test('works without game data: hands are still told apart by slot', () => {
        dataManager.initClientData = null;
        const state = buildHardAccounts().empty;
        const bow = { itemHrid: '/items/arcane_bow', enhancementLevel: 0 };
        state.items = [{ ...bow, count: 1 }];
        state.kits[COMBAT].equipment['/item_locations/two_hand'] = bow;
        const free = { wearers: [COMBAT] };
        const shield = applyPurchase(deepFreeze(state), gearPurchase('buckler', 'off_hand', 0, free));
        expect(Object.keys(shield.kits[COMBAT].equipment)).toEqual(['/item_locations/off_hand']);
        const both = applyPurchase(shield, gearPurchase('spiked_bulwark', 'two_hand', 0, free));
        expect(Object.keys(both.kits[COMBAT].equipment)).toEqual(['/item_locations/two_hand']);
    });

    test('a Talisman Belt keeps its skilling lines through other purchases, and is not bought itself', () => {
        const state = hard('talismanBelt');
        const after = applyPurchase(state, rainbow({ wearers: KIT_TYPES }));
        expect(after.ambient.talismanBonuses[MILKING].noncombat.milkingSpeed).toBeCloseTo(0.045 * 1.258, 10);
        expect(after.kits[MILKING].equipment['/item_locations/belt'].enhancementLevel).toBe(10);
        expect(countOf(after, '/items/orions_belt', 10)).toBe(1);
        expect(refusal(state, gearPurchase('orions_belt', 'belt', 1, { enhancementLevel: 12 }))).toBe('belt');
    });

    test('a chain of tools ends with one tool, and with every coin accounted for', () => {
        let state = hard('ownedTwice');
        const crimson = gearPurchase('crimson_brush', 'milking_tool', 1_000_000, {
            wearers: KIT_TYPES,
            replaces: [priced('/items/burble_brush', 3, 100_000)],
        });
        const last = rainbow({
            wearers: KIT_TYPES,
            requires: [{ skillHrid: '/skills/milking', level: 65 }],
            replaces: [priced('/items/burble_brush', 3, 100_000), priced('/items/crimson_brush', 0, 700_000)],
        });
        state = applyPurchase(state, crimson);
        expect(refusal(state, last)).toBe('level');
        state = applyPurchase(withLevel(state, '/skills/milking', 65, 500_000), last);
        expect(state.coins).toBe(5_000_000 - 1_000_000 + 96_000 - 2_000_000 + 672_000);
        expect(countOf(state, '/items/crimson_brush')).toBe(0);
        // The spare brush the first purchase left is still there
        expect(countOf(state, '/items/burble_brush', 3)).toBe(1);
        expectSound(state);
    });

    test('bought in either order the kits, items and coins come out the same', () => {
        const start = hard('sharedEarrings');
        const a = gearPurchase('necklace_of_efficiency', 'neck', 1_000_000, { wearers: [MILKING, FORAGING] });
        const b = rainbow();
        const ab = applyPurchase(applyPurchase(start, a), b);
        const ba = applyPurchase(applyPurchase(start, b), a);
        expect(stateKey(ab)).toBe(stateKey(ba));
        expect(stateKey(ab)).not.toBe(stateKey(start));
        expect(ab.coins).toBe(ba.coins);
    });

    test('a loadout piece that was missing is no longer once its slot is filled', () => {
        const state = fromWire({
            characterLoadoutMap: { 12: loadoutRow('Sold', MILKING, { milking_tool: ['rainbow_brush'] }) },
        });
        expect(state.kits[MILKING].missing).toHaveLength(1);
        const after = applyPurchase(state, rainbow({ cost: bill('rainbow_brush', 1) }));
        expect(after.kits[MILKING]).not.toHaveProperty('missing');
    });

    test.each([
        ['kind', { kind: 'ability' }],
        ['unpriced', { cost: { coins: 0, known: false } }],
        ['unpriced', { cost: { coins: null, known: true } }],
        ['unpriced', { cost: undefined }],
        ['slot', { slot: undefined }],
        ['belt', { slot: '/item_locations/belt' }],
        ['wearer', { wearers: [] }],
        ['wearer', { wearers: [MILKING, '/action_types/labyrinth'] }],
        ['level', { requires: [{ skillHrid: '/skills/milking', level: 65 }] }],
        ['level', { requires: [{ skillHrid: '/skills/total_level', level: 1250 }] }],
        ['coins', { cost: bill('rainbow_brush', 5_096_002) }],
        ['cost', { cost: { coins: 2_000_000, known: true } }],
        ['cost', { cost: { coins: 2_000_000, known: true, lines: [] } }],
        // The resale of the old piece already taken off
        ['cost', { cost: { ...bill('rainbow_brush', 2_000_000), coins: 1_904_000 } }],
        [
            'cost',
            {
                cost: {
                    coins: 1_904_000,
                    known: true,
                    lines: [
                        { itemHrid: '/items/rainbow_brush', count: 1, unitPrice: 2_000_000 },
                        { itemHrid: '/items/burble_brush', enhancementLevel: 3, count: 1, unitPrice: -96_000 },
                    ],
                },
            },
        ],
        ['cost', { cost: { ...bill('rainbow_brush', null), coins: 0 } }],
    ])('refused as %s: %j', (problem, overrides) => {
        const state = hard('ownedTwice');
        const purchase = rainbow({ wearers: KIT_TYPES, ...overrides });
        expect(purchaseOutcome(state, purchase).problem).toBe(problem);
        expect(refusal(state, purchase)).toBe(problem);
    });

    test('the sale of the old piece helps pay, to the last coin; a coin short is short', () => {
        const state = hard('ownedTwice');
        const at = (coins) => rainbow({ wearers: KIT_TYPES, cost: bill('rainbow_brush', coins) });
        expect(applyPurchase(state, at(5_096_000)).coins).toBe(0);
        expect(purchaseOutcome(state, at(5_096_001))).toMatchObject({ problem: 'coins', netCost: 5_000_001 });
        // Floating-point dust from earning by the hour is not a coin short
        expect(refusal({ ...state, coins: 5_000_000 - 1e-9 }, at(5_096_000))).toBe('applied');
    });

    test('a free purchase is one; an untradable one is marked as such', () => {
        const state = applyPurchase(hard('empty'), gearPurchase('gatherer_cape_refined', 'back', 0));
        expect(state.coins).toBe(0);
        expect(state.items).toEqual([
            { itemHrid: '/items/gatherer_cape_refined', enhancementLevel: 0, count: 1, sellable: false },
        ]);
    });

    test.each([['ironcow'], ['legacy_ironcow']])('%s buys nothing on the market', (gameMode) => {
        const state = { ...hard('ironCow'), gameMode };
        expect(refusal(state, rainbow())).toBe('ironcow');
        // A cost that does not say what it is made of is not taken for a shop price
        expect(refusal(state, rainbow({ cost: { coins: 5, known: true } }))).toBe('cost');
        const lines = [{ itemHrid: '/items/rainbow_brush', count: 1, unitPrice: 5, side: 'shop' }];
        expect(refusal(state, rainbow({ cost: { coins: 5, known: true, lines } }))).toBe('applied');
    });
});

describe('applyPurchase: what stays', () => {
    const priced = (itemHrid, enhancementLevel, sellPrice) => ({ itemHrid, enhancementLevel, sellPrice });
    const old = '/items/burble_brush';

    test('a worn tool is sold when its own skill replaces it, though every blank slot keeps it', () => {
        const state = fromWire({ characterLoadoutMap: {} });
        // Three +3 brushes, and one worn in all eleven kits
        expect(Object.values(state.kits).every((kit) => kit.equipment[TOOL].enhancementLevel === 3)).toBe(true);
        const one = { ...state, items: state.items.map((row) => (row.itemHrid === old ? { ...row, count: 1 } : row)) };
        const purchase = gearPurchase('rainbow_brush', 'milking_tool', 900_000, {
            replaces: [priced(old, 3, 100_000)],
        });
        const after = applyPurchase(deepFreeze(one), purchase);
        expect(after.coins).toBe(1_250_000 - 900_000 + 96_000);
        expect(countOf(after, old, 3)).toBe(0);
        // Gone from the kits it did nothing in, and the shared pieces are still in them
        expect(after.kits[FORAGING].equipment).not.toHaveProperty(TOOL);
        expect(after.kits[FORAGING].equipment[EARRINGS].enhancementLevel).toBe(2);
        expectSound(after);
        // With copies to spare it stays in them
        expect(applyPurchase(state, purchase).kits[FORAGING].equipment[TOOL].itemHrid).toBe(old);
        // Another skill's kit putting the new one on does not free it
        expect(purchaseOutcome(state, { ...purchase, wearers: [FORAGING] }).kept[0].why).toBe('worn');
    });

    test.each([
        ['no default', { isDefault: false }, []],
        [
            'the running skill’s own default',
            { isDefault: true },
            [buildCharacterAction({ characterID: WIRE_ID, characterLoadoutID: 15 })],
        ],
    ])('a piece a saved loadout puts on is not sold: %s', (_name, overrides, characterActions) => {
        const read = (pieces, more) =>
            fromWire({
                characterActions,
                characterLoadoutMap: { 15: loadoutRow('Saved', MILKING, pieces, { ...overrides, ...more }) },
            });
        const purchase = (enhancementLevel = 0, name = 'rainbow_brush') =>
            gearPurchase(name, 'milking_tool', 900_000, { enhancementLevel, replaces: [priced(old, 3, 100_000)] });
        const kept = read({ milking_tool: ['burble_brush'] });
        expect(purchaseOutcome(kept, purchase()).kept).toEqual([
            { itemHrid: old, enhancementLevel: 3, why: 'loadout' },
        ]);
        expect(applyPurchase(kept, purchase()).coins).toBe(350_000);
        // It puts on the best copy owned: a better one of the same frees the old one, unless the level is pinned
        expect(purchaseOutcome(kept, purchase(5, 'burble_brush')).sold).toHaveLength(1);
        const pinned = read({ milking_tool: ['burble_brush', 3] }, { useExactEnhancement: true });
        expect(purchaseOutcome(pinned, purchase(5, 'burble_brush')).kept[0].why).toBe('loadout');
        const other = read({ milking_tool: ['burble_brush', 9] }, { useExactEnhancement: true });
        expect(purchaseOutcome(other, purchase()).sold).toHaveLength(1);
    });
});

describe('applyPurchase: what is held of the bill', () => {
    const LUMBER = '/items/lumber';
    const withItems = (account, ...rows) => {
        const state = buildHardAccounts()[account];
        state.items.push(...rows.map(([name, count]) => ({ itemHrid: `/items/${name}`, enhancementLevel: 0, count })));
        return deepFreeze(state);
    };

    test('is used up and not paid for, once', () => {
        const state = withItems('sharedEarrings', ['lumber', 100], ['egg', 200], ['cheese_shears', 6]);
        const first = purchaseOutcome(state, roomPurchase('garden', 1));
        expect(first.used).toEqual([
            { itemHrid: LUMBER, enhancementLevel: 0, count: 75 },
            { itemHrid: '/items/egg', enhancementLevel: 0, count: 200 },
            { itemHrid: '/items/cheese_shears', enhancementLevel: 0, count: 6 },
        ]);
        expect(first.netCost).toBe(594_000 - 75 * 200 - 200 * 50 - 6 * 1500);
        const one = applyPurchase(state, roomPurchase('garden', 1));
        expect(one.coins).toBe(5_000_000 - first.netCost);
        expect([countOf(one, LUMBER), countOf(one, '/items/egg'), countOf(one, '/items/cheese_shears')]).toEqual([
            25, 0, 0,
        ]);
        // The next room finds what is left: 25 of its 75 lumber, no eggs
        const second = purchaseOutcome(one, roomPurchase('kitchen', 1));
        expect(second.used).toEqual([{ itemHrid: LUMBER, enhancementLevel: 0, count: 25 }]);
        expectSound(applyPurchase(one, roomPurchase('kitchen', 1)));
    });

    test('two lines of the same thing share one stock', () => {
        const line = { itemHrid: LUMBER, count: 60, unitPrice: 100, side: 'ask' };
        const cost = { coins: 12_000, known: true, lines: [line, line] };
        const outcome = purchaseOutcome(
            withItems('sharedEarrings', ['lumber', 100]),
            roomPurchase('garden', 1, { cost })
        );
        expect(outcome).toMatchObject({ netCost: 2_000, used: [{ itemHrid: LUMBER, count: 100 }] });
    });

    test('the copy a kit wears is not a material; a level that is not asked for is not one either', () => {
        const state = buildHardAccounts().empty;
        const brush = { itemHrid: '/items/cheese_brush', enhancementLevel: 0 };
        state.coins = 5_000_000;
        state.items = [
            { ...brush, count: 3 },
            { ...brush, enhancementLevel: 2, count: 5 },
        ];
        state.kits[MILKING].equipment[TOOL] = brush;
        const after = applyPurchase(deepFreeze(state), roomPurchase('dairy_barn', 1));
        expect(countOf(after, brush.itemHrid)).toBe(1);
        expect(countOf(after, brush.itemHrid, 2)).toBe(5);
        expect(after.coins).toBe(5_000_000 - 584_000 + 2 * 1500);
        expectSound(after);
    });

    test('a tool made out of the one it replaces uses that one up, and does not sell it too', () => {
        const state = hard('ownedTwice');
        const made = (enhancementLevel) =>
            gearPurchase('crimson_brush', 'milking_tool', 0, {
                replaces: [{ itemHrid: '/items/burble_brush', enhancementLevel: 3, sellPrice: 100_000 }],
                cost: {
                    coins: 250_000,
                    known: true,
                    lines: [
                        { itemHrid: '/items/burble_brush', enhancementLevel, count: 1, unitPrice: 200_000 },
                        { itemHrid: '/items/cheese', count: 500, unitPrice: 100 },
                    ],
                },
            });
        expect(purchaseOutcome(state, made(3))).toMatchObject({ netCost: 50_000, sold: [], kept: [] });
        expect(countOf(applyPurchase(state, made(3)), '/items/burble_brush', 3)).toBe(1);
        // Out of a +0 one, the +3 is sold as ever
        expect(purchaseOutcome(state, made(undefined))).toMatchObject({ netCost: 50_000 - 96_000 });
    });

    test('a better copy of what is held is bought, not paid for with the old one', () => {
        const state = hard('ownedTwice');
        const better = gearPurchase('burble_brush', 'milking_tool', 700_000, { enhancementLevel: 5 });
        expect(purchaseOutcome(state, better)).toMatchObject({ netCost: 700_000, used: [] });
    });

    test('an Iron Cow builds a room out of what it holds, and only then', () => {
        const all = [
            ['lumber', 75],
            ['egg', 500],
            ['wheat', 500],
            ['cotton', 750],
            ['cheese_shears', 6],
        ];
        const after = applyPurchase(withItems('ironCow', ...all), roomPurchase('garden', 1));
        expect(after.coins).toBe(4_500_000);
        expect(after.items).toHaveLength(1);
        const short = withItems('ironCow', ...all.slice(0, 4), ['cheese_shears', 5]);
        expect(purchaseOutcome(short, roomPurchase('garden', 1))).toMatchObject({ problem: 'ironcow', netCost: null });
        expect(refusal(hard('ironCow'), roomPurchase('garden', 1))).toBe('ironcow');
    });
});

describe('wearOwned', () => {
    const NECK = '/item_locations/neck';
    const crimson = { itemHrid: '/items/crimson_brush', enhancementLevel: 7 };
    const problemOf = (state, ...args) => {
        try {
            wearOwned(state, ...args);
        } catch (error) {
            return error.problem;
        }
        return 'worn';
    };

    test('puts a piece from the bag on, free, and keeps the old one', () => {
        const state = fromWire({ characterLoadoutMap: {} });
        const after = wearOwned(state, crimson, TOOL, [MILKING]);
        expect(after.kits[MILKING].equipment[TOOL]).toEqual(crimson);
        expect(after.kits[FORAGING]).toBe(state.kits[FORAGING]);
        expect(after.items).toBe(state.items);
        expect(after.coins).toBe(state.coins);
        expect(stateKey(after, [MILKING])).not.toBe(stateKey(state, [MILKING]));
        expectSound(after);
        expect(wearOwned(after, crimson, TOOL, [MILKING])).toBe(after);
        // One copy serves two kits
        const neck = { itemHrid: '/items/necklace_of_efficiency', enhancementLevel: 0 };
        const both = wearOwned(state, neck, NECK, [MILKING, FORAGING]);
        expect([both.kits[MILKING].equipment[NECK], both.kits[FORAGING].equipment[NECK]]).toEqual([neck, neck]);
    });

    test.each([
        ['not-owned', { ...crimson, enhancementLevel: 6 }, TOOL, [MILKING]],
        ['level', { itemHrid: '/items/gatherer_cape_refined', enhancementLevel: 0 }, '/item_locations/back', [MILKING]],
        ['slot', crimson, NECK, [MILKING]],
        ['slot', crimson, undefined, [MILKING]],
        ['slot', undefined, TOOL, [MILKING]],
        ['belt', { itemHrid: '/items/orions_belt', enhancementLevel: 10 }, '/item_locations/belt', [MILKING]],
        ['wearer', crimson, TOOL, []],
        ['wearer', crimson, TOOL, ['/action_types/labyrinth']],
    ])('refused as %s', (problem, ...args) => {
        expect(problemOf(fromWire(), ...args)).toBe(problem);
    });

    test('refused without the game data that has its level requirement', () => {
        const state = fromWire();
        dataManager.initClientData = null;
        expect(problemOf(state, crimson, TOOL, [MILKING])).toBe('unknown');
    });
});

describe('applyPurchase: rooms', () => {
    test('one level, one price, nothing else moved', () => {
        const before = hard('sharedEarrings');
        const after = applyPurchase(before, roomPurchase('garden', 1));
        // 500,000 coins and 94,000 of materials, none held
        expect(after.coins).toBe(5_000_000 - 594_000);
        expect(after.houseRooms).toEqual({ ...before.houseRooms, '/house_rooms/garden': 1 });
        expect(after.items).toEqual(before.items);
        expect(after.kits).toEqual(before.kits);
    });

    test('the same level twice is refused, and so is skipping one', () => {
        const state = applyPurchase(hard('sharedEarrings'), roomPurchase('garden', 1));
        expect(refusal(state, roomPurchase('garden', 1))).toBe('owned');
        expect(refusal(state, roomPurchase('garden', 3))).toBe('room');
        expect(refusal(state, roomPurchase('garden', undefined))).toBe('room');
        expect(refusal(state, roomPurchase('garden', 2))).toBe('applied');
        expect(refusal({ ...state, coins: 2_000_000 }, roomPurchase('garden', 2))).toBe('coins');
    });
});

describe('states are values', () => {
    const extra = { combat: { abilities: [{ hrid: '/abilities/poke', level: 3 }] }, someday: 7 };

    test('unknown keys come through every change, at the top and inside', () => {
        const base = buildHardAccounts().sharedEarrings;
        base.kits[MILKING].note = 'kept';
        base.skills['/skills/milking'].note = 'kept';
        base.items[0].note = 'kept';
        const state = deepFreeze({ ...base, ...extra });
        const steps = [
            applyPurchase(state, roomPurchase('garden', 1)),
            applyPurchase(state, gearPurchase('rainbow_brush', 'milking_tool', 1)),
            withLevel(state, '/skills/milking', 56, 170_000),
        ];
        for (const after of steps) {
            expect(after).toMatchObject(extra);
            expect(after.kits[MILKING].note).toBe('kept');
            expect(after.skills['/skills/milking'].note).toBe('kept');
            expect(after.items[0].note).toBe('kept');
            expect(after.ambient).toEqual(state.ambient);
        }
    });

    test('a state that is not frozen is neither written to nor frozen', () => {
        const state = { ...buildHardAccounts().sharedEarrings, ...structuredClone(extra) };
        const before = structuredClone(state);
        applyPurchase(state, gearPurchase('rainbow_brush', 'milking_tool', 1, { wearers: KIT_TYPES }));
        applyPurchase(state, roomPurchase('garden', 1));
        withLevel(state, '/skills/milking', 56, 170_000);
        purchaseOutcome(state, gearPurchase('rainbow_brush', 'milking_tool', 1));
        stateKey(state);
        expiringWithin(state, 24);
        expect(state).toEqual(before);
        const walk = (value) => {
            if (!value || typeof value !== 'object') return;
            expect(Object.isFrozen(value)).toBe(false);
            Object.values(value).forEach(walk);
        };
        walk(state);
    });

    test('writing into a state read from a character throws', () => {
        const state = fromWire();
        expect(() => (state.skills['/skills/milking'].level = 99)).toThrow(TypeError);
        expect(() => state.items.push({})).toThrow(TypeError);
        expect(() => (withLevel(state, '/skills/milking', 56, 1).skills['/skills/milking'].level = 99)).toThrow(
            TypeError
        );
    });
});

describe('withLevel', () => {
    test('sets the skill and moves the total level with it', () => {
        const before = hard('sharedEarrings');
        const after = withLevel(before, '/skills/milking', 57, 190_000);
        expect(after.skills['/skills/milking']).toEqual({ level: 57, experience: 190_000 });
        expect(after.skills['/skills/total_level'].level).toBe(before.skills['/skills/total_level'].level + 2);
        expect(after.skills['/skills/foraging']).toBe(before.skills['/skills/foraging']);
        const inside = withLevel(before, '/skills/milking', 55, LEVEL_XP[55] + 1);
        expect(inside.skills['/skills/total_level']).toEqual(before.skills['/skills/total_level']);
    });

    test.each([
        ['/skills/miling', 56, 1],
        ['/skills/milking', undefined, 1],
        ['/skills/milking', 56, undefined],
        ['/skills/milking', 56, NaN],
    ])('refuses %s at level %s with %s XP', (...args) => {
        expect(() => withLevel(hard('sharedEarrings'), ...args)).toThrow(RangeError);
    });
});

describe('stateKey', () => {
    test('moves with a planned level, piece, enhancement level or room, not with coins or XP inside a level', () => {
        const state = hard('sharedEarrings');
        const key = stateKey(state);
        expect(stateKey({ ...state, coins: 1 })).toBe(key);
        expect(stateKey(withLevel(state, '/skills/milking', 55, 160_000))).toBe(key);
        expect(stateKey(withLevel(state, '/skills/cooking', 2, 33))).toBe(key);

        const moved = [
            withLevel(state, '/skills/milking', 56, 170_000),
            applyPurchase(state, gearPurchase('rainbow_brush', 'milking_tool', 1)),
            applyPurchase(state, gearPurchase('burble_brush', 'milking_tool', 1, { enhancementLevel: 4 })),
            applyPurchase(state, roomPurchase('dairy_barn', 1)),
            // Every room adds to every skill's XP
            applyPurchase(state, roomPurchase('kitchen', 1)),
            { ...state, takenAt: state.takenAt + 1 },
            { ...state, characterId: 900_099 },
        ].map((after) => stateKey(after));
        expect(new Set([key, ...moved]).size).toBe(moved.length + 1);
    });

    test('is by action type when asked, and covers all of them when nothing is scheduled', () => {
        const state = hard('sharedEarrings');
        const foraging = withLevel(state, '/skills/foraging', 56, 170_000);
        expect(stateKey(foraging, [MILKING])).toBe(stateKey(state, [MILKING]));
        expect(stateKey(foraging, [FORAGING])).not.toBe(stateKey(state, [FORAGING]));
        const idle = hard('empty');
        expect(stateKey(withLevel(idle, '/skills/cooking', 2, 33))).not.toBe(stateKey(idle));
        expect(stateKey(withLevel(idle, '/skills/ranged', 2, 33), [COMBAT])).not.toBe(stateKey(idle, [COMBAT]));
    });

    test('holds the combat block, whatever order it was written in', () => {
        const state = {
            ...hard('sharedEarrings'),
            combat: { food: ['a', 'b'], abilities: { x: 1, y: { p: 1, q: 2 } } },
        };
        const key = stateKey(state);
        expect(key).not.toBe(stateKey(hard('sharedEarrings')));
        expect(stateKey({ ...state, combat: { abilities: { y: { q: 2, p: 1 }, x: 1 }, food: ['a', 'b'] } })).toBe(key);
        expect(stateKey({ ...state, combat: { ...state.combat, food: ['b', 'a'] } })).not.toBe(key);
        expect(stateKey({ ...state, combat: { ...state.combat, abilities: { x: 2 } } })).not.toBe(key);
    });

    test('a tool idle in another skill’s kit is not in that skill’s key', () => {
        const state = fromWire({ characterLoadoutMap: {} });
        const after = wearOwned(state, { itemHrid: '/items/crimson_brush', enhancementLevel: 7 }, TOOL, [FORAGING]);
        expect(stateKey(after, [FORAGING])).toBe(stateKey(state, [FORAGING]));
    });

    test('does not depend on the order things were written in', () => {
        const state = hard('sharedEarrings');
        const flip = (object) => Object.fromEntries(Object.entries(object).reverse());
        const kits = flip(state.kits);
        kits[MILKING] = { ...kits[MILKING], equipment: flip(kits[MILKING].equipment) };
        const flipped = {
            ...state,
            kits,
            houseRooms: flip(state.houseRooms),
            schedule: { ...state.schedule, shares: flip(state.schedule.shares) },
        };
        expect(stateKey(flipped)).toBe(stateKey(state));
    });
});

describe('expiringWithin', () => {
    const names = (state, hours) => expiringWithin(state, hours).map((row) => row.what);

    test('a scroll ending in an hour is inside two hours and outside half an hour', () => {
        const state = hard('sealEndingSoon');
        expect(names(state, 2)).toEqual(['Scroll Of Efficiency']);
        expect(names(state, 0.5)).toEqual([]);
        // It lasts the whole hour
        expect(names(state, 1)).toEqual([]);
    });

    test('is measured from when the state was read, not from now', () => {
        const state = hard('sealEndingSoon');
        vi.setSystemTime(TAKEN_AT + 100 * HOUR_MS);
        expect(names(state, 0.5)).toEqual([]);
    });

    test('is about the scheduled skills, soonest first; an ended buff still counted is in it, an unknown end last', () => {
        const state = buildHardAccounts().sealEndingSoon;
        const row = (what, endsAt, actionTypes) => ({ what, endsAt, actionTypes, buffs: [] });
        state.ambient.expiring.push(
            row('unknown', null, [MILKING]),
            row('elsewhere', TAKEN_AT + 1, [FORAGING]),
            row('ended', TAKEN_AT - 1, [MILKING, FORAGING]),
            row('everywhere', TAKEN_AT + 2, null),
            { what: 'as in the plan', endsAt: TAKEN_AT + 3 }
        );
        expect(names(state, 24)).toEqual(['ended', 'everywhere', 'as in the plan', 'Scroll Of Efficiency', 'unknown']);
        state.schedule.shares = { [FORAGING]: 1, [MILKING]: 0 };
        expect(names(state, 24)).toEqual(['ended', 'elsewhere', 'everywhere', 'as in the plan']);
        state.schedule.shares = {};
        expect(names(state, 24)).toHaveLength(6);
    });
});

test('an item row with no count is one piece', () => {
    const { count: _count, ...row } = itemRow('crimson_brush', { slot: 'milking_tool' });
    expect(countOf(fromWire({ characterItems: [row] }), '/items/crimson_brush')).toBe(1);
});
