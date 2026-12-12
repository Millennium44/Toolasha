/**
 * `labyrinth_updated` after login. The game replaces its whole labyrinth object from each message; the login
 * copy (`characterData.labyrinth`) has to follow it. Shapes from `src/__fixtures__/wire/labyrinth.js`.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { buildLabyrinthUpdated } from '../__fixtures__/wire/labyrinth.js';

let webSocketHandlers = new Map();

vi.mock('./websocket.js', () => {
    webSocketHandlers = new Map();

    return {
        default: {
            on: vi.fn((event, handler) => {
                webSocketHandlers.set(event, handler);
            }),
            off: vi.fn(),
            onSocketEvent: vi.fn(),
            offSocketEvent: vi.fn(),
            saveCombatSimSnapshot: vi.fn(() => true),
        },
    };
});

vi.mock('./storage.js', () => ({
    default: {
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: vi.fn(async () => true),
        get: vi.fn(async (_key, _store, fallback = null) => fallback),
        set: vi.fn(async () => true),
        flushAll: vi.fn(async () => {}),
    },
}));

const entry = () => buildLabyrinthUpdated('entry');
const exit = () => buildLabyrinthUpdated('exit');

const socketA = { url: 'wss://api.milkywayidle.com/ws', id: 'A' };
const socketB = { url: 'wss://api.milkywayidle.com/ws', id: 'B' };

const initPayload = (overrides = {}) => ({
    character: { id: 'char-1', name: 'Tester' },
    characterSkills: [],
    characterItems: [],
    characterActions: [],
    characterQuests: [],
    ...overrides,
});

async function login(socket, payload) {
    const { default: dataManager } = await import('./data-manager.js');
    dataManager.currentCharacterId = null;
    dataManager.currentCharacterName = null;
    dataManager.characterData = null;
    dataManager.activeSocket = null;
    dataManager.lastCharacterSwitchTime = 0;
    await webSocketHandlers.get('init_character_data')(initPayload(payload), { socket });
    return dataManager;
}

beforeEach(async () => {
    await import('./data-manager.js');
});

describe('labyrinth_updated', () => {
    test('the login copy follows a run starting, a tier change and the run ending', async () => {
        const dataManager = await login(socketA, {
            labyrinth: { isActive: false, torchItemHrid: '/items/basic_torch', roomData: [] },
        });
        const handler = webSocketHandlers.get('labyrinth_updated');

        handler(entry(), { socket: socketA });
        expect(dataManager.characterData.labyrinth.isActive).toBe(true);
        expect(dataManager.characterData.labyrinth.torchItemHrid).toBe('/items/expert_torch');

        handler(exit(), { socket: socketA });
        expect(dataManager.characterData.labyrinth.isActive).toBe(false);
        expect(dataManager.characterData.labyrinth.roomData).toEqual([]);
    });

    test('a null labyrinth is real data, and a message without one changes nothing', async () => {
        const dataManager = await login(socketA, { labyrinth: { isActive: true } });
        const handler = webSocketHandlers.get('labyrinth_updated');

        handler({ type: 'labyrinth_updated' }, { socket: socketA });
        handler(null, { socket: socketA });
        expect(dataManager.characterData.labyrinth).toEqual({ isActive: true });

        handler({ type: 'labyrinth_updated', labyrinth: null }, { socket: socketA });
        expect(dataManager.characterData.labyrinth).toBeNull();
    });

    test('a late update from the departing character socket does not reach the arriving character', async () => {
        await login(socketA, { labyrinth: { isActive: false } });
        const dataManager = await login(socketB, {
            character: { id: 'char-2', name: 'Two' },
            labyrinth: { isActive: false, currentFloor: 2 },
        });

        webSocketHandlers.get('labyrinth_updated')(entry(), { socket: socketA });
        expect(dataManager.characterData.labyrinth).toEqual({ isActive: false, currentFloor: 2 });

        // The new socket is bound, but the old character's data is still in hand
        dataManager.isCharacterSwitching = true;
        webSocketHandlers.get('labyrinth_updated')(entry(), { socket: socketB });
        dataManager.isCharacterSwitching = false;
        expect(dataManager.characterData.labyrinth).toEqual({ isActive: false, currentFloor: 2 });

        webSocketHandlers.get('labyrinth_updated')(entry(), { socket: socketB });
        expect(dataManager.characterData.labyrinth.isActive).toBe(true);
    });
});
