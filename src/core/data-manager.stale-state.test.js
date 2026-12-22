/**
 * State that used to stay wrong for the rest of the session with nothing on screen to say so.
 * Every test drives the real message handlers with the rows the game sends.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildActionCompleted } from '../__fixtures__/wire/action-completed.js';
import { buildCharacterAction } from '../__fixtures__/wire/character-actions.js';
import { buildListingPlaced } from '../__fixtures__/wire/market.js';
import { buildQuest } from '../__fixtures__/wire/quests-updated.js';
import { buildSkillRow } from '../__fixtures__/wire/skills-updated.js';
import { buildItemsUpdated } from '../__fixtures__/wire/items-updated.js';

const io = vi.hoisted(() => ({ handlers: new Map(), flush: vi.fn(), get: vi.fn(), setJSON: vi.fn() }));
vi.mock('./websocket.js', () => ({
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
vi.mock('./storage.js', () => ({
    default: {
        get: (...args) => io.get(...args),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: async (...args) => io.setJSON(...args) ?? true,
        flushAll: () => io.flush(),
    },
}));

import dataManager from './data-manager.js';

const MAIN_HAND = '/item_locations/main_hand';
const INVENTORY = '/item_locations/inventory';

/** A full item row, keyed the way the game keys it */
let nextRowId = 1;
const itemRow = (characterID, itemHrid, enhancementLevel, itemLocationHrid, count) => ({
    ...buildItemsUpdated().endCharacterItems[0],
    id: nextRowId++,
    characterID,
    itemHrid,
    enhancementLevel,
    itemLocationHrid,
    count,
    hash: `${characterID}::${itemLocationHrid}::${itemHrid}::${enhancementLevel}`,
});

const initial = (id, overrides = {}) => ({
    type: 'init_character_data',
    character: { id, name: `Name ${id}` },
    characterSkills: [],
    characterItems: [],
    characterActions: [],
    characterQuests: [],
    myMarketListings: [],
    ...overrides,
});

/** Deliver one message as the websocket hook does: typed handlers first, then the wildcard */
const dispatch = (type, data, socket) => {
    const message = { type, ...data };
    const jobs = [...(io.handlers.get(type) || [])].map((handler) => handler(message, { socket }));
    for (const handler of io.handlers.get('*') || []) handler(message, { socket });
    return Promise.all(jobs);
};

let socketA;

beforeEach(() => {
    io.flush.mockReset().mockResolvedValue(undefined);
    io.get.mockReset().mockImplementation(async (_key, _store, fallback) => fallback);
    dataManager.eventListeners.clear();
    dataManager.currentCharacterId = null;
    dataManager.currentCharacterName = null;
    dataManager.characterData = null;
    dataManager.characterEquipment.clear();
    dataManager.personalActionTypeBuffsMap = {};
    dataManager.characterGuildBuffMap = {};
    dataManager.guildBuildingLevelMap = {};
    dataManager.activeSocket = null;
    dataManager.activeSocketCharacterId = null;
    dataManager._activeSocketAwaitingCharacter = false;
    dataManager._heldMessages = null;
    dataManager.isCharacterSwitching = false;
    dataManager.lastCharacterSwitchTime = 0;
    socketA = { id: 'A' };
});

describe('a slot whose item is swapped', () => {
    test.each(['departing row last', 'departing row first'])('holds the new item: %s', async (order) => {
        const worn = itemRow('a', '/items/cheese_sword', 3, MAIN_HAND, 1);
        const other = itemRow('a', '/items/cheese_sword', 5, INVENTORY, 1);
        await dispatch('init_character_data', initial('a', { characterItems: [worn, other] }), socketA);

        const arriving = itemRow('a', '/items/cheese_sword', 5, MAIN_HAND, 1);
        const departing = { ...worn, count: 0 };
        const rows = order === 'departing row last' ? [arriving, departing] : [departing, arriving];
        dispatch(
            'items_updated',
            {
                endCharacterItems: [
                    { ...other, count: 0 },
                    itemRow('a', '/items/cheese_sword', 3, INVENTORY, 1),
                    ...rows,
                ],
            },
            socketA
        );

        expect(dataManager.getEquipment().get(MAIN_HAND)?.enhancementLevel).toBe(5);
        expect(dataManager.getInventory().filter((row) => row.itemLocationHrid === MAIN_HAND)).toEqual([arriving]);
    });

    test('is empty after a plain unequip', async () => {
        const worn = itemRow('a', '/items/cheese_sword', 3, MAIN_HAND, 1);
        await dispatch('init_character_data', initial('a', { characterItems: [worn] }), socketA);

        dispatch(
            'items_updated',
            { endCharacterItems: [itemRow('a', '/items/cheese_sword', 3, INVENTORY, 1), { ...worn, count: 0 }] },
            socketA
        );

        expect(dataManager.getEquipment().has(MAIN_HAND)).toBe(false);
    });
});

describe('a reconnect to the same character without a reload', () => {
    test('takes off gear that was unequipped while disconnected', async () => {
        const worn = itemRow('a', '/items/cheese_sword', 3, MAIN_HAND, 1);
        const boots = itemRow('a', '/items/cheese_boots', 0, '/item_locations/feet', 1);
        await dispatch('init_character_data', initial('a', { characterItems: [worn, boots] }), socketA);

        // The login list holds only what exists: the emptied slot has no row at all
        const items = [itemRow('a', '/items/cheese_sword', 3, INVENTORY, 1), boots];
        await dispatch('init_character_data', initial('a', { characterItems: items }), { id: 'A2' });

        expect([...dataManager.getEquipment().keys()]).toEqual(['/item_locations/feet']);
    });
});

describe('personal (scroll) buffs that have ended', () => {
    const EFFICIENCY = '/buff_types/efficiency';
    const active = { '/action_types/milking': [{ typeHrid: EFFICIENCY, flatBoost: 0.14 }] };
    const read = () => dataManager.getPersonalBuffFlatBoost('/action_types/milking', EFFICIENCY);

    test.each([
        ['null', { personalActionTypeBuffsMap: null }],
        ['absent', {}],
    ])('are gone after a reconnect whose login says %s', async (_label, login) => {
        await dispatch('init_character_data', initial('a', { personalActionTypeBuffsMap: active }), socketA);
        expect(read()).toBe(0.14);

        await dispatch('init_character_data', initial('a', login), { id: 'A2' });

        expect(read()).toBe(0);
    });

    test('read as zero, without throwing, once an update carries null', async () => {
        await dispatch('init_character_data', initial('a', { personalActionTypeBuffsMap: active }), socketA);

        dispatch('personal_buffs_updated', { personalActionTypeBuffsMap: null, characterBuffs: null }, socketA);

        expect(read()).toBe(0);
        expect(dataManager.characterData.characterBuffs).toEqual([]);
    });
});

describe('messages for the arriving character while the departing one is torn down', () => {
    const SHRINE = '/guild_shrines/force';
    const action = (characterID, id, overrides = {}) =>
        buildCharacterAction({ id, characterID, ordinal: id, ...overrides });
    let socketB;
    let release;

    /** Log in as `a`, then start a switch to `b` that waits on the departing character's flush */
    async function switchTo(login, first = {}) {
        socketB = { id: 'B' };
        await dispatch('init_character_data', initial('a', first), socketA);
        io.flush.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
        const pending = dispatch('init_character_data', initial('b', login), socketB);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        return { pending };
    }

    beforeEach(() => {
        release = null;
    });

    // A failed test must not leave its switch pending in front of the next one's
    afterEach(async () => {
        release?.();
        await dataManager._switchChain;
    });

    test('reach that character, in order, and never the departing one', async () => {
        const wine = itemRow('b', '/items/wine', 0, INVENTORY, 5);
        const claimed = buildQuest({ id: 7, category: '/quest_category/random_task' });
        const { pending } = await switchTo(
            {
                characterItems: [wine],
                characterActions: [action('b', 1), action('b', 2), action('b', 3)],
                characterQuests: [claimed],
                characterSkills: [buildSkillRow('/skills/milking', 10, 1000)],
            },
            {
                characterItems: [itemRow('a', '/items/wine', 0, INVENTORY, 40)],
                characterActions: [action('a', 50)],
                characterSkills: [buildSkillRow('/skills/milking', 90, 9000)],
            }
        );

        dispatch(
            'action_completed',
            buildActionCompleted({
                endCharacterAction: action('b', 1, { currentCount: 1, isDone: true }),
                endCharacterItems: [{ ...wine, count: 4 }, itemRow('b', '/items/cheese', 0, INVENTORY, 1)],
                endCharacterSkills: [buildSkillRow('/skills/milking', 11, 1400)],
                endCharacterQuests: null,
            }),
            socketB
        );
        dispatch('actions_updated', { endCharacterActions: [action('b', 1, { isDone: true })] }, socketB);
        dispatch(
            'items_updated',
            { endCharacterItems: [{ ...wine, count: 0 }, itemRow('b', '/items/cheese_sword', 2, MAIN_HAND, 1)] },
            socketB
        );
        dispatch('quests_updated', { endCharacterQuests: [{ ...claimed, status: '/quest_status/claimed' }] }, socketB);
        dispatch('market_listings_updated', buildListingPlaced(), socketB);

        // Still the departing character's, untouched
        expect(dataManager.getCurrentCharacterId()).toBe('a');
        expect(dataManager.getInventory().map((row) => row.count)).toEqual([40]);
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([50]);
        expect(dataManager.getSkills()[0].level).toBe(90);
        expect(dataManager.getMarketListings()).toEqual([]);

        const initialized = vi.fn();
        dataManager.on('character_initialized', initialized);
        release();
        await pending;
        await vi.waitFor(() => expect(initialized).toHaveBeenCalled());

        expect(dataManager.getCurrentCharacterId()).toBe('b');
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([2, 3]);
        expect(dataManager.getInventory().map((row) => [row.itemHrid, row.count])).toEqual([
            ['/items/cheese', 1],
            ['/items/cheese_sword', 1],
        ]);
        expect(dataManager.getEquipment().get(MAIN_HAND)?.enhancementLevel).toBe(2);
        expect(dataManager.getSkills()[0].level).toBe(11);
        expect(dataManager.characterQuests).toEqual([]);
        expect(dataManager.getMarketListings()).toHaveLength(1);
        // Features start from the payload, so it must carry the same listings
        expect(initialized.mock.calls[0][0].myMarketListings).toHaveLength(1);
        expect(initialized.mock.calls[0][0]._isCharacterSwitch).toBe(true);

        // And later messages are applied as they come
        dispatch('actions_updated', { endCharacterActions: [action('b', 2, { isDone: true })] }, socketB);
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([3]);
    });

    test("the arriving login's shrine levels are not taken for the departing character's", async () => {
        const { pending } = await switchTo(
            { characterGuildBuffMap: {}, guildBuildingLevelMap: { [SHRINE]: 4 } },
            { characterGuildBuffMap: {}, guildBuildingLevelMap: { [SHRINE]: 9 } }
        );
        expect(dataManager.getGuildBuildingLevel(SHRINE)).toBe(9);

        dispatch('guild_updated', { guild: { id: 2 }, guildBuildingLevelMap: { [SHRINE]: 5 } }, socketB);
        expect(dataManager.getGuildBuildingLevel(SHRINE)).toBe(9);

        release();
        await pending;
        expect(dataManager.getGuildBuildingLevel(SHRINE)).toBe(5);
        expect(dataManager.characterData.guild).toEqual({ id: 2 });
    });

    test('a switch on to a third character keeps each message with its own', async () => {
        const { pending: pendingB } = await switchTo({ characterActions: [action('b', 1)] });
        dispatch('actions_updated', { endCharacterActions: [action('b', 1, { isDone: true })] }, socketB);

        const socketC = { id: 'C' };
        const pendingC = dispatch(
            'init_character_data',
            initial('c', { characterActions: [action('c', 8), action('c', 9)] }),
            socketC
        );
        dispatch('actions_updated', { endCharacterActions: [action('c', 8, { isDone: true })] }, socketC);
        dispatch('actions_updated', { endCharacterActions: [action('b', 4)] }, socketB);

        release();
        await pendingB;
        await pendingC;

        expect(dataManager.getCurrentCharacterId()).toBe('c');
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([9]);
    });

    test('a switch whose login cannot be read does not go on holding messages', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { pending } = await switchTo({ characterActions: null });
        release();
        await pending;
        expect(error).toHaveBeenCalled();
        error.mockRestore();

        dispatch('items_updated', { endCharacterItems: [itemRow('b', '/items/wine', 0, INVENTORY, 3)] }, socketB);
        expect(dataManager.getInventory().map((row) => row.count)).toEqual([3]);
    });
});

describe('messages that arrive while a login with nobody departing waits for storage', () => {
    const SHRINE = '/guild_shrines/force';
    const FORCE = '/guild_buffs/force_combat';
    const MILKING = '/action_types/milking';
    const EFFICIENCY = '/buff_types/efficiency';
    const GARDEN = '/house_rooms/garden';
    const action = (id, overrides = {}) => buildCharacterAction({ id, characterID: 'a', ordinal: id, ...overrides });
    const shrineBuff = (level) => ({ [FORCE]: { characterID: 'a', guildBuffHrid: FORCE, level } });
    const personal = (flatBoost) => ({ [MILKING]: [{ typeHrid: EFFICIENCY, flatBoost }] });
    const drinks = (itemHrid) => ({ [MILKING]: [{ itemHrid, isActive: true }] });
    const garden = (level) => ({ [GARDEN]: { houseRoomHrid: GARDEN, level } });
    const login = (overrides = {}) =>
        initial('a', {
            characterActions: [action(1), action(2)],
            characterGuildBuffMap: shrineBuff(1),
            guildBuildingLevelMap: { [SHRINE]: 4 },
            actionTypeDrinkSlotsMap: drinks('/items/milking_tea'),
            characterHouseRoomMap: garden(3),
            ...overrides,
        });
    let releases;

    /** Start a login that stays suspended on the stored action boundary until its release is called */
    async function suspended(payload, socket) {
        const count = releases.length;
        io.get.mockImplementationOnce(
            (_key, _store, fallback) => new Promise((resolve) => releases.push(() => resolve(fallback)))
        );
        const done = dispatch('init_character_data', payload, socket);
        await vi.waitFor(() => expect(releases.length).toBe(count + 1));
        return { done, release: releases[count] };
    }

    /** One of each message whose state the install used to write over */
    function sendUpdates(socket) {
        // A listing first: it replaces characterData, which parted it from the login payload
        dispatch('market_listings_updated', buildListingPlaced(), socket);
        dispatch(
            'guild_updated',
            { guild: { id: 1 }, guildBuildingLevelMap: { [SHRINE]: 5 }, characterGuildBuffMap: shrineBuff(2) },
            socket
        );
        dispatch('personal_buffs_updated', { personalActionTypeBuffsMap: personal(0.14), characterBuffs: [] }, socket);
        dispatch(
            'action_type_consumable_slots_updated',
            { actionTypeDrinkSlotsMap: drinks('/items/wisdom_tea'), actionTypeFoodSlotsMap: {} },
            socket
        );
        dispatch('house_rooms_updated', { characterHouseRoomMap: garden(4), houseActionTypeBuffsMap: {} }, socket);
        dispatch('actions_updated', { endCharacterActions: [action(1, { isDone: true }), action(3)] }, socket);
    }

    function expectUpdated() {
        expect(dataManager.getGuildBuildingLevel(SHRINE)).toBe(5);
        expect(dataManager.getCharacterGuildBuffLevel(FORCE)).toBe(2);
        expect(dataManager.getPersonalBuffFlatBoost(MILKING, EFFICIENCY)).toBe(0.14);
        expect(dataManager.getActionDrinkSlots(MILKING)[0].itemHrid).toBe('/items/wisdom_tea');
        expect(dataManager.getHouseRoomLevel(GARDEN)).toBe(4);
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([2, 3]);
        expect(dataManager.getMarketListings()).toHaveLength(1);
    }

    beforeEach(() => {
        releases = [];
    });

    afterEach(async () => {
        for (const release of releases) release();
        await dataManager._switchChain;
    });

    test('survive a first login', async () => {
        const { done, release } = await suspended(login(), socketA);
        sendUpdates(socketA);
        release();
        await done;
        expectUpdated();
    });

    test('survive a reconnect to the same character, even if that socket closes first', async () => {
        await dispatch('init_character_data', login(), socketA);
        const socketA2 = { id: 'A2', readyState: 1 };
        const { done, release } = await suspended(login(), socketA2);
        sendUpdates(socketA2);
        socketA2.readyState = 3;
        release();
        await done;
        expectUpdated();
    });

    test('are dropped for a second login of the same character, whose payload already has them', async () => {
        const first = await suspended(login(), socketA);
        dispatch('actions_updated', { endCharacterActions: [action(1, { isDone: true }), action(3)] }, socketA);

        // Action 3 finished in between, so the newer login lists only 2
        const socketA2 = { id: 'A2' };
        io.get.mockImplementationOnce(
            (_key, _store, fallback) => new Promise((resolve) => releases.push(() => resolve(fallback)))
        );
        const second = dispatch('init_character_data', login({ characterActions: [action(2)] }), socketA2);
        dispatch('actions_updated', { endCharacterActions: [action(4)] }, socketA2);

        first.release();
        await first.done;
        await vi.waitFor(() => expect(releases.length).toBe(2));
        releases[1]();
        await second;

        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([2, 4]);
    });

    test('are still released when an unreadable login arrives meanwhile', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { done, release } = await suspended(login(), socketA);
        const invalid = dispatch('init_character_data', { character: {} }, { id: 'X' });
        sendUpdates(socketA);
        release();
        await done;
        await invalid;
        error.mockRestore();

        expectUpdated();
        dispatch('actions_updated', { endCharacterActions: [action(2, { isDone: true })] }, socketA);
        expect(dataManager.getCurrentActions().map((row) => row.id)).toEqual([3]);
    });

    test("a reconnect still writes down the login's own shrine levels", async () => {
        await dispatch('init_character_data', login(), socketA);
        io.setJSON.mockClear();
        await dispatch('init_character_data', login({ guildBuildingLevelMap: { [SHRINE]: 6 } }), { id: 'A2' });

        expect(io.setJSON).toHaveBeenCalledTimes(1);
        const [key, record] = io.setJSON.mock.calls[0];
        expect(key).toBe('guildShrineLevels_a');
        expect(record.guildBuildingLevelMap).toEqual({ [SHRINE]: 6 });
    });
});

describe('a held message keeps the time it arrived', () => {
    const LOGIN = Date.parse('2026-12-21T10:00:00Z');

    afterEach(() => {
        vi.useRealTimers();
    });

    test('for the battle, the action unit and the lists it dates', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(LOGIN);
        await dispatch('init_character_data', initial('a'), socketA);

        let release;
        io.flush.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
        const socketB = { id: 'B' };
        const action = buildCharacterAction({ id: 1, characterID: 'b', currentCount: 0 });
        const done = dispatch('init_character_data', initial('b', { characterActions: [action] }), socketB);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));

        vi.setSystemTime(LOGIN + 1000);
        const players = [{ character: { id: 'b', name: 'Name b' } }, { character: { id: 'c', name: 'Name c' } }];
        dispatch('new_battle', { players, monsters: [] }, socketB);
        vi.setSystemTime(LOGIN + 2000);
        dispatch(
            'action_completed',
            buildActionCompleted({ endCharacterAction: { ...action, currentCount: 1 }, endCharacterSkills: [] }),
            socketB
        );
        dispatch('monsters_updated', { monsters: [] }, socketB);
        dispatch('collections_updated', { collections: [] }, socketB);

        vi.setSystemTime(LOGIN + 9000);
        release();
        await done;

        expect(dataManager.battleDataReceivedAt).toBe(LOGIN + 1000);
        expect(dataManager.getPartyMembers()).toMatchObject({ source: 'battle', updatedAt: LOGIN + 1000 });
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 1, 60)).toBe(7);
        expect(dataManager.getCharacterMonstersAt()).toBe(LOGIN + 2000);
        expect(dataManager.characterCollectionsAt).toBe(LOGIN + 2000);

        // A message handled as it comes is timed by the clock again
        dispatch('new_battle', { players, monsters: [] }, socketB);
        expect(dataManager.battleDataReceivedAt).toBe(LOGIN + 9000);
    });
});
