/**
 * Blocking or unblocking a player after login (#1151). The game replaces its whole block list from each
 * `character_blocks_updated`, so the login copy has to follow it. Wire shapes live-probed on the test server:
 * `{"type":"character_blocks_updated","blockedCharacterMap":{"32326":"MillenniumIC3"}}`, then `{}` on the unblock.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

let webSocketHandlers = new Map();

vi.mock('./websocket.js', () => {
    webSocketHandlers = new Map();

    return {
        default: {
            on: vi.fn((event, handler) => {
                webSocketHandlers.set(event, handler);
            }),
            off: vi.fn((event, handler) => {
                if (webSocketHandlers.get(event) === handler) {
                    webSocketHandlers.delete(event);
                }
            }),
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

const blocks = (map) => ({ type: 'character_blocks_updated', blockedCharacterMap: map });

/**
 * Log in on `socket`, with `payload` merged over a minimal login.
 * @param {Object} socket - Socket the init arrives on
 * @param {Object} payload - Fields of `init_character_data`
 * @returns {Promise<Object>} The data manager
 */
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

describe('character_blocks_updated', () => {
    test('a block, then an unblock, replace the list the readers see', async () => {
        const dataManager = await login(socketA, { blockedCharacterMap: { 5: 'Old' } });
        expect(dataManager.getBlockedCharacterMap()).toEqual({ 5: 'Old' });

        webSocketHandlers.get('character_blocks_updated')(blocks({ 32326: 'MillenniumIC3' }), { socket: socketA });
        expect(dataManager.getBlockedCharacterMap()).toEqual({ 32326: 'MillenniumIC3' });

        webSocketHandlers.get('character_blocks_updated')(blocks({}), { socket: socketA });
        expect(dataManager.getBlockedCharacterMap()).toEqual({});
    });

    test('a login with no block list yet follows a first block', async () => {
        const dataManager = await login(socketA, {});
        expect(dataManager.getBlockedCharacterMap()).toEqual({});

        webSocketHandlers.get('character_blocks_updated')(blocks({ 7: 'Pest' }), { socket: socketA });
        expect(dataManager.getBlockedCharacterMap()).toEqual({ 7: 'Pest' });
    });

    test('a late update from the departing character socket does not set the arriving character list', async () => {
        await login(socketA, { blockedCharacterMap: { 5: 'OldCharsBlock' } });
        const dataManager = await login(socketB, {
            character: { id: 'char-2', name: 'Two' },
            blockedCharacterMap: { 9: 'TwoBlocks' },
        });
        webSocketHandlers.get('character_blocks_updated')(blocks({ 5: 'OldCharsBlock', 6: 'Late' }), {
            socket: socketA,
        });
        expect(dataManager.getBlockedCharacterMap()).toEqual({ 9: 'TwoBlocks' });

        webSocketHandlers.get('character_blocks_updated')(blocks({ 9: 'TwoBlocks', 10: 'Fresh' }), {
            socket: socketB,
        });
        expect(dataManager.getBlockedCharacterMap()).toEqual({ 9: 'TwoBlocks', 10: 'Fresh' });
    });

    test('a message without a map, or with a malformed one, leaves the list alone', async () => {
        const dataManager = await login(socketA, { blockedCharacterMap: { 5: 'Old' } });
        const handler = webSocketHandlers.get('character_blocks_updated');

        handler({ type: 'character_blocks_updated' }, { socket: socketA });
        handler(blocks(['x']), { socket: socketA });
        handler(blocks(null), { socket: socketA });
        handler(null, { socket: socketA });

        expect(dataManager.getBlockedCharacterMap()).toEqual({ 5: 'Old' });
    });
});
