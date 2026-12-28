/**
 * The player built from an account state, held against the one the Combat Sim builds from the same login: its own
 * `buildPlayerDTO`, with the default combat loadout put over it the way `zone-rate-sim.js` does. Every account here is
 * made up.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ handlers: new Map(), off: new Set() }));
vi.mock('../../core/websocket.js', () => ({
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
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        setJSON: async () => true,
        flushAll: async () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: (id) => !io.off.has(id), getSettingValue: (_id, value) => value },
}));

import dataManager from '../../core/data-manager.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildHardAccounts,
    buildInitCharacterData,
    gearPurchase,
    itemRow,
    loadoutRow,
    TAKEN_AT,
    WIRE_ID,
} from '../../__fixtures__/account-states.js';
import { applyPurchase, captureAccountState, stateFromWire, stateKey, withLevel } from '../../utils/account-state.js';
import { applyLoadoutSnapshotToDTO, buildGameDataPayload, buildPlayerDTO } from './combat-sim-adapter.js';
import { playerDtoFromState } from './state-player-dto.js';

const COMBAT = '/action_types/combat';
const item = (name) => `/items/${name}`;
const ability = (name) => `/abilities/${name}`;
const gear = (name, slot) => ({
    [item(name)]: {
        hrid: item(name),
        isTradable: true,
        equipmentDetail: { type: `/equipment_types/${slot}`, levelRequirements: [] },
    },
});
const consumable = (name) => ({ [item(name)]: { hrid: item(name), isTradable: true } });

const CLIENT_DATA = {
    ...ACCOUNT_CLIENT_DATA,
    actionDetailMap: {
        ...ACCOUNT_CLIENT_DATA.actionDetailMap,
        '/actions/combat/fly': { hrid: '/actions/combat/fly', type: COMBAT },
    },
    itemDetailMap: {
        ...ACCOUNT_CLIENT_DATA.itemDetailMap,
        ...gear('flail', 'main_hand'),
        ...gear('buckler', 'off_hand'),
        ...gear('plate_body', 'body'),
        ...gear('leather_body', 'body'),
        ...consumable('donut'),
        ...consumable('cake'),
        ...consumable('power_coffee'),
        ...consumable('lucky_coffee'),
        ...consumable('melee_coffee'),
    },
    abilityDetailMap: {
        [ability('aura')]: { isSpecialAbility: true },
        [ability('smack')]: {},
        [ability('poke')]: {},
        [ability('bash')]: {},
    },
    guildBuffDetailMap: {
        '/guild_buffs/force': { hrid: '/guild_buffs/force', shrineHrid: '/guild_shrines/force', isCombat: true },
        '/guild_buffs/tempo': { hrid: '/guild_buffs/tempo', shrineHrid: '/guild_shrines/tempo', isCombat: true },
    },
};

const trigger = (value) => ({
    dependencyHrid: '/combat_trigger_dependencies/self',
    conditionHrid: '/combat_trigger_conditions/current_hp',
    comparatorHrid: '/combat_trigger_comparators/less_than_equal',
    value,
});

const talisman = (id, slotIndex, grade, hrid = 'damage') => ({
    id,
    characterID: WIRE_ID,
    talismanTypeHrid: '/talisman_types/combat',
    modifiers: [{ hrid: `/talisman_modifiers/${hrid}`, grade }],
    slotIndex,
});

/** The default combat loadout: a two-hander is worn, this puts a flail and buckler away from it; body left blank */
const fightLoadout = (overrides = {}) =>
    loadoutRow(
        'Flail',
        COMBAT,
        { main_hand: ['flail'], off_hand: ['buckler'] },
        {
            drinkItemHrids: [item('power_coffee'), '', item('melee_coffee')],
            foodItemHrids: ['', item('cake'), item('cake')],
            abilityMap: { 4: ability('bash'), 1: ability('aura'), 2: ability('smack') },
            abilityCombatTriggersMap: { [ability('smack')]: [trigger(0)], [ability('aura')]: [] },
            consumableCombatTriggersMap: { [item('cake')]: [trigger(150)] },
            // Slot 1 takes the second copy; slot 2 is left as it is
            talismanIdMap: { 1: 900_302, 2: 0 },
            ...overrides,
        }
    );

const OTHER_LOADOUTS = {
    3: loadoutRow('Everything', '', { neck: ['necklace_of_efficiency'] }),
    21: loadoutRow('Spare', COMBAT, { body: ['leather_body'] }, { isDefault: false, abilityMap: { 1: 'x' } }),
};

/** A fighter's login: the fixture's, with combat gear, abilities, slots, talismans and shrines */
function fighter(overrides = {}) {
    const base = buildInitCharacterData();
    return buildInitCharacterData({
        characterSkills: base.characterSkills.map((row) =>
            row.skillHrid === '/skills/melee' ? { ...row, level: 88, experience: 5_000_000 } : row
        ),
        characterItems: [
            ...base.characterItems,
            itemRow('plate_body', { slot: 'body', enhancementLevel: 6 }),
            itemRow('leather_body', { count: 3 }),
            // Stack of copies; the loadout takes the best
            itemRow('flail', { enhancementLevel: 2, count: 3 }),
            itemRow('flail', { enhancementLevel: 9 }),
            itemRow('buckler'),
            itemRow('cake', { count: 50 }),
            itemRow('donut', { count: 50 }),
            itemRow('power_coffee', { count: 5 }),
        ],
        characterAbilities: [
            { abilityHrid: ability('aura'), level: 40 },
            { abilityHrid: ability('smack'), level: 71 },
            { abilityHrid: ability('poke'), level: 12 },
        ],
        combatUnit: {
            combatAbilities: [
                { abilityHrid: ability('poke'), level: 12 },
                { abilityHrid: ability('aura'), level: 40 },
                { abilityHrid: ability('smack'), level: 71 },
            ],
        },
        abilityCombatTriggersMap: { [ability('poke')]: [trigger(10)] },
        consumableCombatTriggersMap: { [item('donut')]: [trigger(200)] },
        actionTypeFoodSlotsMap: { [COMBAT]: [{ itemHrid: item('donut') }, null, { itemHrid: item('donut') }] },
        actionTypeDrinkSlotsMap: {
            ...base.actionTypeDrinkSlotsMap,
            [COMBAT]: [{ itemHrid: item('lucky_coffee') }, null, { itemHrid: item('power_coffee') }],
        },
        characterTalismans: [
            // The skilling one sits in the third slot, which the loadout does not name
            { ...base.characterTalismans[0], slotIndex: 3 },
            talisman(900_301, 1, 2),
            talisman(900_302, 0, 7),
            talisman(900_303, 2, 1, 'accuracy'),
        ],
        characterInfo: {
            ...base.characterInfo,
            labyrinthSkillingEfficiencyLevel: 4,
            labyrinthExperienceLevel: 2,
        },
        characterGuildBuffMap: { '/guild_buffs/force': { guildBuffHrid: '/guild_buffs/force', level: 3 } },
        guildActionTypeBuffsMap: { [COMBAT]: [{ typeHrid: '/buff_types/damage', ratioBoost: 0.03, flatBoost: 0 }] },
        achievementActionTypeBuffsMap: { [COMBAT]: [{ typeHrid: '/buff_types/accuracy', ratioBoost: 0.02 }] },
        personalActionTypeBuffsMap: {
            [COMBAT]: [
                { typeHrid: '/buff_types/wisdom', flatBoost: 0.1 },
                { typeHrid: '/buff_types/damage', ratioBoost: 0.08 },
            ],
        },
        communityBuffs: [
            { hrid: '/community_buff_types/experience', level: 7, isDone: false },
            { hrid: '/community_buff_types/combat_drop_quantity', level: 3, isDone: false },
        ],
        characterQuests: [
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/fly',
                goalCount: 100,
                currentCount: 40,
            },
        ],
        characterLoadoutMap: { ...OTHER_LOADOUTS, 20: fightLoadout() },
        ...overrides,
    });
}

/** The game logs in: data manager takes the message, and the loadout store reads what it holds */
async function login(data) {
    await Promise.all([...io.handlers.get('init_character_data')].map((handler) => handler(data, { socket: {} })));
    loadoutSnapshot.disable();
    loadoutSnapshot.snapshots = {};
    await loadoutSnapshot.initialize();
}

/** The Combat Sim's own player: this character, with a loadout put on when one is named */
function simPlayer(loadoutId) {
    const dto = buildPlayerDTO();
    if (loadoutId) {
        const snapshot = loadoutSnapshot.snapshots[String(loadoutId)];
        expect(applyLoadoutSnapshotToDTO(dto, snapshot, buildGameDataPayload(), { keepWorn: true })).toBe(true);
    }
    return dto;
}

function expectSamePlayer(dto, expected) {
    expect(Object.keys(dto).sort()).toStrictEqual(Object.keys(expected).sort());
    for (const field of Object.keys(expected)) expect(dto[field], field).toStrictEqual(expected[field]);
}

const fromWire = (data) => stateFromWire(data, undefined, { clientData: CLIENT_DATA });

/** Log in, then check both readers' states build the sim's player */
async function check(overrides, loadoutId) {
    const data = fighter(overrides);
    await login(data);
    const expected = simPlayer(loadoutId);
    const live = captureAccountState();
    const wire = fromWire(data);
    expect(live.combat).toStrictEqual(wire.combat);
    expect(live.combat.from).toBe(loadoutId ? `loadout:${loadoutId}` : 'worn');
    for (const state of [live, wire]) expectSamePlayer(playerDtoFromState(state, buildGameDataPayload()), expected);
    return { data, expected, state: live };
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: TAKEN_AT });
    dataManager.initClientData = CLIENT_DATA;
    // Each test is a first login: a reconnect of the same character keeps what a login sets once
    dataManager.currentCharacterId = null;
    io.off.clear();
});
afterEach(() => vi.useRealTimers());

describe('the player from a state is the sim’s own player', () => {
    test('the default combat loadout over what is worn, among several', async () => {
        const { expected, state } = await check({}, 20);

        // What the comparison covered, so it cannot pass on two empty players
        expect(expected.equipment).toMatchObject({
            '/equipment_types/main_hand': { hrid: item('flail'), enhancementLevel: 9 },
            '/equipment_types/off_hand': { hrid: item('buckler'), enhancementLevel: 0 },
            '/equipment_types/body': { hrid: item('plate_body'), enhancementLevel: 6 },
        });
        expect(expected.equipment).not.toHaveProperty('/equipment_types/two_hand');
        expect(expected.abilities.map((entry) => entry && [entry.hrid, entry.level])).toEqual([
            [ability('aura'), 40],
            [ability('smack'), 71],
            // Never learned, as far as the message says
            [ability('bash'), 1],
            null,
            null,
        ]);
        expect(expected.abilities[1].triggers).toEqual([trigger(0)]);
        expect(expected.abilities[2].triggers).toBeNull();
        expect(expected.food.map((entry) => entry?.hrid ?? null)).toEqual([null, item('cake'), item('cake')]);
        // The empty slot stays where it is, and the coffee out of stock is still the loadout's
        expect(expected.drinks.map((entry) => entry?.hrid ?? null)).toEqual([
            item('power_coffee'),
            null,
            item('melee_coffee'),
        ]);
        expect(expected.talismans.map((row) => [row.slotIndex, row.modifiers[0].grade])).toEqual([
            [1, 7],
            [2, 1],
            [3, 2],
        ]);
        expect(expected.meleeLevel).toBe(88);
        expect(expected.tokenUpgrades.efficiency).toBe(4);
        expect(expected.guildShrineLevels).toEqual({ '/guild_buffs/force': 3, '/guild_buffs/tempo': 0 });
        expect(expected.guildCombatBuffs).toHaveLength(1);
        expect(expected.achievementCombatBuffs).toHaveLength(1);
        expect(expected.scrollBuffs).toHaveLength(2);
        expect(expected.communityBuffLevels.experience).toBe(7);
        expect(expected.mooPass).toBe(true);
        expect(expected.taskMonsterRemaining).toEqual({ '/monsters/fly': 60 });

        // The raw records, ids and all, not only what they add up to
        expect(state.combat.talismans.slice(0, 2)).toEqual([
            talisman(900_302, 1, 7),
            talisman(900_303, 2, 1, 'accuracy'),
        ]);
    });

    test('a loadout with every gear slot blank keeps the worn gear and still brings the rest', async () => {
        const blank = fightLoadout({ wearableMap: {}, abilityMap: {}, talismanIdMap: { 1: 0, 2: 0, 3: 0 } });
        const { expected, state } = await check({ characterLoadoutMap: { ...OTHER_LOADOUTS, 20: blank } }, 20);
        expect(state.kits[COMBAT].from).toBe('worn');
        expect(expected.equipment).toHaveProperty('/equipment_types/two_hand');
        expect(expected.abilities).toEqual([null, null, null, null, null]);
        expect(expected).not.toHaveProperty('talismans');
        expect(state.combat.talismans).toEqual([]);
    });

    test('two default combat loadouts of one name: the block, the kit and the store take the same one', async () => {
        const second = fightLoadout({ foodItemHrids: [item('donut'), '', ''] });
        const { state } = await check({ characterLoadoutMap: { 20: fightLoadout(), 22: second } }, 22);
        expect(state.kits[COMBAT].from).toBe('loadout:22');
        expect(loadoutSnapshot.findSnapshotForSkill(COMBAT).id).toBe('22');
    });

    test('with no default combat loadout: what is worn and slotted, empty slots in place', async () => {
        const { expected } = await check({ characterLoadoutMap: OTHER_LOADOUTS });
        expect(expected.drinks.map((entry) => entry?.hrid ?? null)).toEqual([
            item('lucky_coffee'),
            null,
            item('power_coffee'),
        ]);
        expect(expected.food[1]).toBeNull();
        expect(expected.abilities.map((entry) => entry?.hrid ?? null)).toEqual([
            ability('aura'),
            ability('poke'),
            ability('smack'),
            null,
            null,
        ]);
        expect(expected.talismans).toHaveLength(3);
    });

    test('a fight that is running is on what is worn, whatever the default loadout says', async () => {
        await check({
            characterActions: [
                {
                    id: 1,
                    characterID: WIRE_ID,
                    actionHrid: '/actions/combat/fly',
                    ordinal: 1,
                    isDone: false,
                    characterLoadoutID: 20,
                },
            ],
        });
    });

    test('with loadouts turned off the live read takes what is worn', async () => {
        io.off.add('loadoutSnapshot');
        await login(fighter());
        const state = captureAccountState();
        expect(state.combat.from).toBe('worn');
        expectSamePlayer(playerDtoFromState(state, buildGameDataPayload()), simPlayer());
    });

    test('an Iron Cow', async () => {
        const { state } = await check({ character: { id: WIRE_ID, name: 'Player01', gameMode: 'ironcow' } }, 20);
        expect(state.gameMode).toBe('ironcow');
    });

    test('a bare character: nothing slotted, no shrines, no tasks, no Moo Pass', async () => {
        const { expected } = await check({
            characterLoadoutMap: {},
            actionTypeFoodSlotsMap: {},
            actionTypeDrinkSlotsMap: {},
            combatUnit: { combatAbilities: [] },
            characterTalismans: [],
            characterGuildBuffMap: {},
            guildActionTypeBuffsMap: {},
            achievementActionTypeBuffsMap: {},
            personalActionTypeBuffsMap: {},
            characterQuests: [],
            characterHouseRoomMap: {},
            mooPassBuffs: [],
        });
        expect(expected.drinks).toEqual([null, null, null]);
        expect(expected.taskMonsterHrids).toEqual([]);
    });

    test('a party changes nothing: only the character’s own loadouts and gear are read', async () => {
        const theirs = { ...fightLoadout({ foodItemHrids: [item('donut')] }), characterID: 900_099 };
        const data = fighter({
            partyInfo: {
                partySlotMap: { a: { characterID: WIRE_ID }, b: { characterID: 900_099 } },
                sharableCharacterMap: { 900099: { name: 'Player02' } },
            },
        });
        const mine = fromWire(data);
        const mixed = fromWire({ ...data, characterLoadoutMap: { ...data.characterLoadoutMap, 99: theirs } });
        expect(mixed.combat).toStrictEqual(mine.combat);
        await login(data);
        expectSamePlayer(playerDtoFromState(mine, buildGameDataPayload()), simPlayer(20));
    });

    test('a house room row at level 0 is left out, where the sim keeps a 0 the engine skips', async () => {
        const room = '/house_rooms/dojo';
        const data = fighter({ characterHouseRoomMap: { [room]: { houseRoomHrid: room, level: 0 } } });
        await login(data);
        expect(simPlayer(20).houseRooms).toEqual({ [room]: 0 });
        expect(playerDtoFromState(fromWire(data), buildGameDataPayload()).houseRooms).toEqual({});
    });

    test('a loadout piece that is not owned: the state keeps the worn one, the one place they differ', async () => {
        const { wearableMap } = loadoutRow('b', COMBAT, { two_hand: ['spiked_bulwark'] });
        const data = fighter({ characterLoadoutMap: { 20: fightLoadout({ wearableMap }) } });
        await login(data);
        const expected = simPlayer(20);
        const dto = playerDtoFromState(fromWire(data), buildGameDataPayload());
        expect(expected.equipment['/equipment_types/two_hand'].hrid).toBe(item('spiked_bulwark'));
        expect(dto.equipment['/equipment_types/two_hand'].hrid).toBe(item('arcane_bow'));
        expect(dto.equipment['/equipment_types/body']).toStrictEqual(expected.equipment['/equipment_types/body']);
    });
});

describe('playerDtoFromState', () => {
    test('reads nothing of the character being played', async () => {
        const data = fighter();
        const state = fromWire(data);
        await login(data);
        const expected = simPlayer(20);
        await login(buildInitCharacterData({ character: { id: 900_099, gameMode: 'standard' } }));
        dataManager.characterData = null;
        dataManager.initClientData = null;
        expectSamePlayer(playerDtoFromState(state, CLIENT_DATA), expected);
    });

    test('a purchase and a level reach the fighter, and the state is not written to', () => {
        const state = fromWire(fighter());
        const bought = applyPurchase(
            state,
            gearPurchase('leather_body', 'body', 10, { enhancementLevel: 4, wearers: [COMBAT] })
        );
        const after = withLevel(bought, '/skills/melee', 90, 6_000_000);
        const dto = playerDtoFromState(after, CLIENT_DATA);
        expect(dto.equipment['/equipment_types/body']).toEqual({ hrid: item('leather_body'), enhancementLevel: 4 });
        expect(dto.meleeLevel).toBe(90);
        expect(stateKey(after, [COMBAT])).not.toBe(stateKey(state, [COMBAT]));

        // The copy is the caller's to edit
        dto.abilities[0].level = 1;
        dto.food[1].triggers.length = 0;
        expect(playerDtoFromState(state, CLIENT_DATA).abilities[0].level).toBe(40);
        expect(state.combat.food[1].triggers).toHaveLength(1);
    });

    test('the combat block is part of the state key', () => {
        const state = fromWire(fighter());
        const drinks = [...state.combat.drinks].reverse();
        expect(stateKey({ ...state, combat: { ...state.combat, drinks } })).not.toBe(stateKey(state));
    });

    test('null for a state built by hand, and without game data', () => {
        expect(playerDtoFromState(buildHardAccounts().ownedTwice, CLIENT_DATA)).toBeNull();
        expect(playerDtoFromState(fromWire(fighter()), null)).toBeNull();
        expect(playerDtoFromState(null, CLIENT_DATA)).toBeNull();
    });
});
