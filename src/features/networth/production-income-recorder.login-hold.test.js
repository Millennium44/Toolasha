/**
 * Income completed while a login is still being installed. The message goes through the real processMessage,
 * the real data manager and the real recorder; only storage and prices are stand-ins.
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildActionCompleted } from '../../__fixtures__/wire/action-completed.js';
import { buildCharacterAction } from '../../__fixtures__/wire/character-actions.js';

const io = vi.hoisted(() => ({ get: vi.fn(), load: vi.fn(), save: vi.fn() }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: (...args) => io.get(...args),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: vi.fn(async () => true),
        flushAll: vi.fn(async () => true),
        isQuotaExceeded: () => false,
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../utils/market-data.js', () => ({ getItemPrice: () => 100 }));
vi.mock('../../utils/chunked-history.js', async (importOriginal) => ({
    ...(await importOriginal()),
    createChunkedHistory: () => ({ load: io.load, save: io.save, forget: () => {} }),
}));

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import recorder from './production-income-recorder.js';

const CHEESE = '/actions/cheesesmithing/cheese';
const crafting = (currentCount) =>
    buildCharacterAction({
        id: 1,
        characterID: 'a',
        actionHrid: CHEESE,
        currentCount,
        hasMaxCount: true,
        maxCount: 10,
    });
const login = (currentCount) => ({
    character: { id: 'a', name: 'A' },
    characterSkills: [],
    characterItems: [],
    characterActions: [crafting(currentCount)],
    characterQuests: [],
    myMarketListings: [],
});
const completed = (currentCount) =>
    buildActionCompleted({ endCharacterAction: crafting(currentCount), endCharacterSkills: [], endCharacterItems: [] });

/** Long enough for every deferred event and for the slow read below */
const settle = async () => {
    await dataManager._switchChain;
    await new Promise((resolve) => setTimeout(resolve, 30));
};
const send = (type, data, socket) => webSocketHook.processMessage(JSON.stringify({ type, ...data }), socket);
/** What the panel reads: the days in memory, or the saved ones after a login let go of them */
const actionsRecorded = async () => (await recorder.load()).reduce((sum, row) => sum + row.actions, 0);
let saved;

beforeEach(async () => {
    saved = [];
    io.save.mockReset().mockImplementation(async (_id, rows) => {
        saved = structuredClone(rows);
        return true;
    });
    io.get.mockReset().mockImplementation(async (_key, _store, fallback) => fallback);
    io.load.mockReset().mockImplementation(async () => structuredClone(saved));
    vi.spyOn(dataManager, 'getActionDetails').mockReturnValue({
        type: '/action_types/cheesesmithing',
        outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        inputItems: [],
    });
    send('init_character_data', login(3), { id: 'A' });
    await settle();
    await recorder.initialize();
});

afterEach(async () => {
    await settle();
    recorder.cleanup();
    recorder._forget();
    vi.restoreAllMocks();
});

/** Reconnect; the action's last completion arrives before the login is installed */
async function reconnect() {
    let install;
    io.get.mockImplementationOnce((_key, _store, fallback) => new Promise((r) => (install = () => r(fallback))));
    const socket = { id: 'A2' };
    // Five completions passed while the connection was down; the login already counts them
    send('init_character_data', login(8), socket);
    await vi.waitFor(() => expect(install).toBeTypeOf('function'));
    send('action_completed', completed(9), socket);
    install();
    await settle();
    return socket;
}

test('is recorded when the saved days are still being read', async () => {
    recorder._forget();
    io.load.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return structuredClone(saved);
    });
    await reconnect();
    expect(await actionsRecorded()).toBe(1);
});

test('is recorded once, without the actions the login already counts', async () => {
    const socket = await reconnect();
    expect(await actionsRecorded()).toBe(1);

    send('action_completed', completed(10), socket);
    await settle();
    expect(await actionsRecorded()).toBe(2);
});
