/**
 * State that used to stay wrong for the rest of the session with nothing on screen to say so.
 * Every test drives the real message handlers with the rows the game sends.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { buildItemsUpdated } from '../__fixtures__/wire/items-updated.js';

const io = vi.hoisted(() => ({ handlers: new Map(), flush: vi.fn() }));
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
        get: vi.fn(async (_key, _store, fallback) => fallback),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: vi.fn(async () => true),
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
