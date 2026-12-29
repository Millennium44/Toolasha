/**
 * Income completed while a login is still being installed. The message goes through the real processMessage,
 * the real data manager and the real recorder; only storage and prices are stand-ins.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
const login = (currentCount, id = 'a') => ({
    character: { id, name: id.toUpperCase() },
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
    await vi.waitFor(async () => expect(await actionsRecorded()).toBe(1));
});

test('is recorded once, without the actions the login already counts', async () => {
    const socket = await reconnect();
    await vi.waitFor(async () => expect(await actionsRecorded()).toBe(1));

    send('action_completed', completed(10), socket);
    await vi.waitFor(async () => expect(await actionsRecorded()).toBe(2));
});

describe('a login while a completion waits on the saved days', () => {
    let reads;
    const readAtOnce = () => io.load.mockImplementation(async () => structuredClone(saved));
    const nthRead = async (n) => {
        await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(n));
        return reads[n - 1];
    };
    const relogin = async (data) => {
        const socket = { id: `again-${reads.length}-${data.character.id}` };
        send('init_character_data', data, socket);
        await settle();
        return socket;
    };
    const finished = () => vi.waitFor(() => expect(recorder._pending.size).toBe(0));

    /** Completion 9 delivered, its read of the saved days held open */
    beforeEach(async () => {
        reads = [];
        recorder._forget();
        io.load.mockImplementation(
            () =>
                new Promise((resolve, reject) => {
                    reads.push({ land: () => resolve(structuredClone(saved)), fail: reject });
                })
        );
        await reconnect();
        await nthRead(1);
    });

    test('records it once when the login already counts it', async () => {
        await relogin(login(9));
        readAtOnce();
        reads[0].land();
        await finished();
        expect(await actionsRecorded()).toBe(1);
    });

    test('leaves it to the next delta when the login does not count it', async () => {
        const socket = await relogin(login(8));
        readAtOnce();
        reads[0].land();
        await finished();
        expect(await actionsRecorded()).toBe(0);

        send('action_completed', completed(10), socket);
        await vi.waitFor(async () => expect(await actionsRecorded()).toBe(2));
    });

    test('leaves it out when the login carries an offline summary', async () => {
        await relogin({ ...login(12), offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }] });
        readAtOnce();
        reads[0].land();
        await finished();
        expect(await actionsRecorded()).toBe(0);
    });

    test('records it once after two logins', async () => {
        await relogin(login(9));
        reads[0].land();
        const second = await nthRead(2);
        await relogin(login(9));
        second.land();
        const third = await nthRead(3);
        readAtOnce();
        third.land();
        await finished();
        expect(await actionsRecorded()).toBe(1);
    });

    test('saves nothing under another character, or after coming back', async () => {
        await relogin({ ...login(0, 'b'), characterActions: [] });
        await relogin(login(9));
        readAtOnce();
        reads[0].land();
        await finished();
        expect(io.save).not.toHaveBeenCalled();
    });

    test('saves nothing when the second read fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await relogin(login(9));
        reads[0].land();
        (await nthRead(2)).fail(new Error('read failed'));
        await finished();
        expect(io.save).not.toHaveBeenCalled();
    });
});
