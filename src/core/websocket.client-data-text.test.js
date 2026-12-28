/**
 * The client data the simulator pages read is rebuilt from the data manager's parsed copy instead of
 * from kept message text. Every message goes through the real processMessage and the real data manager.
 * The game data here is made up.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildActionCompleted } from '../__fixtures__/wire/action-completed.js';
import { buildCharacterAction } from '../__fixtures__/wire/character-actions.js';

const page = vi.hoisted(() => {
    const listeners = {};
    globalThis.window = { addEventListener: (type, listener) => (listeners[type] = listener) };
    return { listeners };
});
vi.mock('./storage.js', () => ({
    default: {
        get: vi.fn(async (_key, _store, fallback) => fallback),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: vi.fn(async () => true),
        flushAll: vi.fn(async () => {}),
    },
}));
vi.mock('./config.js', () => ({ default: { getSetting: () => false } }));

import dataManager from './data-manager.js';
import webSocketHook from './websocket.js';

const PAYLOAD_KEY = 'toolasha_init_client_data';

/** A made-up init_client_data message; `name` carries characters the server may escape differently */
const clientMessage = (version, extra = {}) => ({
    type: 'init_client_data',
    versionTimestamp: version,
    levelExperienceTable: [0, 33, 76],
    itemDetailMap: {
        '/items/thing': { hrid: '/items/thing', name: 'Thing <a & b> \u2028 \u{1F600}', sortIndex: 1, sellPrice: 0 },
        '/items/thing_copy': { hrid: '/items/thing_copy', name: 'Thing <a & b> \u2028 \u{1F600}', sortIndex: 2 },
    },
    actionDetailMap: {
        '/actions/combat/nothing': {
            type: '/action_types/combat',
            sortIndex: 3,
            inputItems: [],
            combatZoneInfo: {
                isDungeon: false,
                fightInfo: {
                    randomSpawnInfo: { spawns: [{ combatMonsterHrid: '/monsters/blob' }] },
                    bossSpawns: [{ combatMonsterHrid: '/monsters/big_blob' }],
                },
            },
        },
    },
    combatMonsterDetailMap: { '/monsters/blob': { combatDetails: { defenseLevel: 1 }, abilities: [] } },
    ...extra,
});

const V1 = '2026-01-01T00:00:00.000000001Z';
const V2 = '2026-02-01T00:00:00Z';

let store;
let offs;
let errors;

const socket = { url: 'wss://api.milkywayidle.com/ws' };
const receive = (text) => webSocketHook.processMessage(text, socket);
const send = (type, data = {}) => receive(JSON.stringify({ type, ...data }));
const payloadWrites = () => globalThis.GM_setValue.mock.calls.filter(([key]) => key === PAYLOAD_KEY);
const allWrites = () => globalThis.GM_setValue.mock.calls.length;

/** Freeze a whole object graph: the modules are strict, so a later write to it throws */
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

/** Point the hook at a data manager, as the core library does through window.Toolasha.Core */
function reach(manager) {
    window.Toolasha = manager ? { Core: { dataManager: manager } } : undefined;
}

/** The text a tab without this message would hold: the game's stored copy */
function storedCopy(data) {
    globalThis.localStorageUtil = { getInitClientData: vi.fn(data) };
}

beforeEach(() => {
    store = {};
    offs = [];
    globalThis.GM_setValue = vi.fn((key, value) => {
        store[key] = value;
    });
    globalThis.GM_getValue = vi.fn((key, fallback) => (key in store ? store[key] : fallback));
    dataManager.initClientData = null;
    dataManager._clientDataFromWire = false;
    webSocketHook.pendingClientData = null;
    webSocketHook.processedMessages.clear();
    reach(dataManager);
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
    offs.forEach((off) => off());
    delete globalThis.GM_setValue;
    delete globalThis.GM_getValue;
    delete globalThis.localStorageUtil;
    vi.restoreAllMocks();
});

describe('client data bridged from the parsed copy', () => {
    test('the message text is not kept once the data manager holds the data', () => {
        receive(JSON.stringify(clientMessage(V1)));

        expect(dataManager.getInitClientData().versionTimestamp).toBe(V1);
        expect(webSocketHook.pendingClientData).toBeNull();
        expect(allWrites()).toBe(0);
    });

    test('after a session of messages the rebuilt text parses equal to the message', async () => {
        const freeze = () => deepFreeze(dataManager.getInitClientData());
        webSocketHook.on('init_client_data', freeze);
        offs.push(() => webSocketHook.off('init_client_data', freeze));
        // Spelled as a server may spell it, not as JSON.stringify would
        const original = JSON.stringify(clientMessage(V1))
            .replaceAll('<', '\\u003c')
            .replaceAll('&', '\\u0026')
            .replace('"sellPrice":0', '"sellPrice":0.0e0');

        receive(original);
        const action = buildCharacterAction({ id: 1, characterID: 'a', actionHrid: '/actions/combat/nothing' });
        send('init_character_data', {
            character: { id: 'a', name: 'Name a' },
            characterSkills: [],
            characterItems: [
                { id: 1, itemHrid: '/items/thing', itemLocationHrid: '/item_locations/inventory', count: 3 },
            ],
            characterActions: [action],
            characterQuests: [],
            myMarketListings: [],
        });
        await dataManager._switchChain;
        send('action_completed', buildActionCompleted({ endCharacterAction: action }));
        send('actions_updated', { endCharacterActions: [{ ...action, isDone: true }] });
        send('items_updated', { endCharacterItems: [] });
        send('new_battle', { players: [], monsters: [{ name: 'blob' }] });
        dataManager.getCombinedData();
        dataManager.getCombatZoneForMonster('/monsters/blob');
        expect(dataManager.getInitClientData()).toSatisfy(Object.isFrozen);
        expect(errors).not.toHaveBeenCalled();

        // Through the real caller: opening a simulator
        expect(dataManager.saveSimulatorSnapshot()).toBe(true);

        expect(store[PAYLOAD_KEY]).not.toBe(original);
        expect(JSON.parse(store[PAYLOAD_KEY])).toStrictEqual(JSON.parse(original));
        expect(store.toolasha_init_client_data_meta).toBeTruthy();

        const writes = payloadWrites().length;
        expect(webSocketHook.bridgeClientData()).toBe(false);
        expect(payloadWrites()).toHaveLength(writes);
    });

    test('a second message for the version already held is not kept either', () => {
        receive(JSON.stringify(clientMessage(V1)));
        webSocketHook.processedMessages.clear();
        receive(JSON.stringify(clientMessage(V1)));

        expect(webSocketHook.pendingClientData).toBeNull();
    });

    test('new data arriving mid-session is what the next opening writes', () => {
        receive(JSON.stringify(clientMessage(V1)));
        webSocketHook.bridgeClientData();

        receive(JSON.stringify(clientMessage(V2, { levelExperienceTable: [0, 40] })));

        expect(webSocketHook.pendingClientData).toBeNull();
        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(JSON.parse(store[PAYLOAD_KEY]).levelExperienceTable).toEqual([0, 40]);
    });

    test('a copy another tab stored, taken with no message here, is what the next opening writes', () => {
        receive(JSON.stringify(clientMessage(V1)));
        webSocketHook.bridgeClientData();
        storedCopy(() => clientMessage(V2));

        page.listeners.storage({ key: 'initClientData' });

        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(JSON.parse(store[PAYLOAD_KEY]).versionTimestamp).toBe(V2);
    });

    test('a truncated message leaves the held data to be written', () => {
        receive(JSON.stringify(clientMessage(V1)));
        receive(JSON.stringify(clientMessage(V2)).slice(0, -40));

        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(JSON.parse(store[PAYLOAD_KEY]).versionTimestamp).toBe(V1);
    });

    test('a truncated or missing stored payload is written again despite a matching fingerprint', () => {
        receive(JSON.stringify(clientMessage(V1)));
        webSocketHook.bridgeClientData();
        const full = store[PAYLOAD_KEY];

        store[PAYLOAD_KEY] = full.slice(0, 50);
        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(store[PAYLOAD_KEY]).toBe(full);

        delete store[PAYLOAD_KEY];
        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(store[PAYLOAD_KEY]).toBe(full);
    });

    test('a second tab holding the same data from the stored copy writes nothing', () => {
        receive(JSON.stringify(clientMessage(V1)));
        webSocketHook.bridgeClientData();
        const writes = allWrites();

        // The other tab: no message, its data manager read the game's stored copy
        webSocketHook.pendingClientData = null;
        const stored = clientMessage(V1);
        reach({ getInitClientData: () => stored });

        expect(webSocketHook.bridgeClientData()).toBe(false);
        expect(allWrites()).toBe(writes);
    });

    test('a message the data manager refuses is bridged from its text', () => {
        receive(JSON.stringify(clientMessage(V1)));
        const refused = JSON.stringify({ type: 'init_client_data', versionTimestamp: V2, itemDetailMap: {} });
        receive(refused);

        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(store[PAYLOAD_KEY]).toBe(refused);

        // Until the data manager moves on to something newer
        storedCopy(() => clientMessage('2026-03-01T00:00:00Z'));
        page.listeners.storage({ key: 'initClientData' });
        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(JSON.parse(store[PAYLOAD_KEY]).versionTimestamp).toBe('2026-03-01T00:00:00Z');
        expect(webSocketHook.pendingClientData).toBeNull();
    });

    test.each([
        ['cannot be reached', undefined],
        ['holds nothing', { getInitClientData: () => null }],
        ['holds an empty object', { getInitClientData: () => ({}) }],
        [
            'throws',
            {
                getInitClientData: () => {
                    throw new Error('no');
                },
            },
        ],
    ])('when the data manager %s, the message text is kept and written as before', (_label, manager) => {
        reach(manager);
        const original = JSON.stringify(clientMessage(V1));
        receive(original);

        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(store[PAYLOAD_KEY]).toBe(original);
        expect(webSocketHook.bridgeClientData()).toBe(false);
    });

    test('the stored copy is not read while the data manager holds the data', () => {
        receive(JSON.stringify(clientMessage(V2)));
        storedCopy(() => clientMessage(V1));

        webSocketHook.bridgeClientData();

        expect(globalThis.localStorageUtil.getInitClientData).not.toHaveBeenCalled();
        expect(JSON.parse(store[PAYLOAD_KEY]).versionTimestamp).toBe(V2);
    });

    test('with no message and nothing held, the stored copy is written as before', () => {
        storedCopy(() => clientMessage(V1));

        expect(webSocketHook.bridgeClientData()).toBe(true);
        expect(JSON.parse(store[PAYLOAD_KEY])).toStrictEqual(clientMessage(V1));
        expect(webSocketHook.bridgeClientData()).toBe(false);
    });

    test.each([
        ['no stored copy', () => null],
        ['an empty stored copy', () => ({})],
        ['a truncated stored copy', () => JSON.parse('{"type":"init_cl')],
    ])('with nothing held and %s, nothing is written', (_label, read) => {
        storedCopy(read);

        expect(webSocketHook.bridgeClientData()).toBe(false);
        expect(allWrites()).toBe(0);
    });
});
