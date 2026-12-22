/**
 * What a login still being installed does to the listeners that subscribe to the hook themselves and read
 * dataManager in their handler. Every message goes through the real processMessage and the real data manager.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildActionCompleted } from '../__fixtures__/wire/action-completed.js';
import { buildCharacterAction } from '../__fixtures__/wire/character-actions.js';

const io = vi.hoisted(() => ({ flush: vi.fn(), get: vi.fn(), notify: vi.fn(() => ({ fired: true })) }));
vi.mock('./storage.js', () => ({
    default: {
        get: (...args) => io.get(...args),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (_key, _store, fallback) => fallback),
        setJSON: vi.fn(async () => true),
        flushAll: () => io.flush(),
    },
}));
vi.mock('./config.js', () => ({
    default: { getSetting: (key) => (key === 'notifiQueueThresholds' ? '' : true) },
}));
vi.mock('../features/notifications/notification-service.js', () => ({ default: { notify: io.notify } }));

import dataManager from './data-manager.js';
import webSocketHook from './websocket.js';
import { clockOffsetMs, resetServerClock } from './server-clock.js';
import emptyQueueNotification from '../features/notifications/empty-queue-notification.js';

const action = (id, overrides = {}) => buildCharacterAction({ id, characterID: 'a', ordinal: id, ...overrides });
const done = (id) => ({ endCharacterActions: [action(id, { isDone: true })] });
const login = (id, characterActions = [], overrides = {}) => ({
    character: { id, name: `Name ${id}` },
    characterSkills: [],
    characterItems: [],
    characterActions,
    characterQuests: [],
    myMarketListings: [],
    ...overrides,
});
const queue = () => dataManager.getCurrentActions().map((row) => row.id);

let releases;
let offs;

/** Deliver one message; the promise settles once every login so far has ended */
function send(type, data, socket) {
    webSocketHook.processMessage(JSON.stringify({ type, ...data }), socket);
    return dataManager._switchChain;
}

/** Subscribe as a feature does, and unsubscribe after the test */
function listen(type, handler, options) {
    webSocketHook.on(type, handler, options);
    offs.push(() => webSocketHook.off(type, handler));
}

/** Start a login that waits on the stored action boundary until its release is called */
async function suspended(id, actions, socket) {
    const index = releases.length;
    io.get.mockImplementationOnce(
        (_key, _store, fallback) => new Promise((resolve) => releases.push(() => resolve(fallback)))
    );
    const ended = send('init_character_data', login(id, actions), socket);
    await vi.waitFor(() => expect(releases.length).toBe(index + 1));
    return { ended, release: releases[index] };
}

/** Start a switch from `a` that waits on the departing character's flush */
async function switching(id, payload, socket) {
    const index = releases.length;
    io.flush.mockImplementationOnce(() => new Promise((resolve) => releases.push(resolve)));
    const ended = send('init_character_data', payload, socket);
    await vi.waitFor(() => expect(releases.length).toBe(index + 1));
    return { ended, release: releases[index] };
}

beforeEach(() => {
    releases = [];
    offs = [];
    io.flush.mockReset().mockResolvedValue(undefined);
    io.get.mockReset().mockImplementation(async (_key, _store, fallback) => fallback);
    io.notify.mockClear();
    dataManager.currentCharacterId = null;
    dataManager.currentCharacterName = null;
    dataManager.characterData = null;
    dataManager.characterActions = [];
    dataManager.activeSocket = null;
    dataManager.activeSocketCharacterId = null;
    dataManager._activeSocketAwaitingCharacter = false;
    dataManager._loginHold = null;
    dataManager.isCharacterSwitching = false;
    webSocketHook._hold = null;
    webSocketHook.processedMessages.clear();
    webSocketHook.recentActionCompleted.clear();
    resetServerClock();
});

afterEach(async () => {
    for (const release of releases) release();
    await dataManager._switchChain;
    for (const off of offs) off();
    emptyQueueNotification.disable();
    vi.useRealTimers();
});

describe('a direct subscriber during a reconnect to the same character', () => {
    test('is told of the emptied queue: the empty queue notification fires', async () => {
        await send('init_character_data', login('a', [action(1)]), { id: 'A' });
        await emptyQueueNotification.initialize();

        const socket = { id: 'A2' };
        const { ended, release } = await suspended('a', [action(1)], socket);
        send('actions_updated', done(1), socket);
        release();
        await ended;

        expect(io.notify).toHaveBeenCalledTimes(1);
        expect(io.notify.mock.calls[0][1]).toBe('Your action queue is empty!');
    });

    test('sees each message once, in the order sent, against the state it left', async () => {
        await send('init_character_data', login('a', [action(50)]), { id: 'A' });
        const seen = [];
        listen('actions_updated', () => seen.push(['actions', queue()]));
        listen('battle_updated', (data) => seen.push(['tick', data.battleId, queue()]));
        listen('*', (data) => data.type !== 'init_character_data' && seen.push(['*', data.type]));

        const socket = { id: 'A2' };
        const { ended, release } = await suspended('a', [action(1), action(2), action(3)], socket);
        send('actions_updated', done(1), socket);
        send('battle_updated', { battleId: 7 }, socket);
        send('actions_updated', done(2), socket);
        expect(seen).toEqual([]);

        release();
        await ended;
        const expected = [
            ['actions', [2, 3]],
            ['*', 'actions_updated'],
            ['tick', 7, [2, 3]],
            ['*', 'battle_updated'],
            ['actions', [3]],
            ['*', 'actions_updated'],
        ];
        expect(seen).toEqual(expected);

        // And the hold is over
        send('actions_updated', done(3), socket);
        expect(seen.slice(expected.length)).toEqual([
            ['actions', []],
            ['*', 'actions_updated'],
        ]);
    });
});

describe('what a hold never keeps back', () => {
    test("another socket's messages, a login and the static game data", async () => {
        const old = { id: 'A' };
        await send('init_character_data', login('a'), old);
        const seen = [];
        listen('some_type', (data, context) => seen.push([data.n, context.socket]));
        listen('init_character_data', (data) => seen.push(data.character.id));
        listen('init_client_data', () => seen.push('client'));

        const socket = { id: 'A2' };
        const { ended, release } = await suspended('a', [action(1)], socket);
        send('some_type', { n: 1 }, old);
        send('some_type', { n: 2 }, null);
        send('some_type', { n: 3 }, socket);
        send('init_client_data', {}, socket);
        expect(seen).toEqual(['a', [1, old], [2, null], 'client']);

        release();
        await ended;
        expect(seen.slice(4)).toEqual([[3, socket]]);
    });

    test('a listener registered at arrival, which is not called again on release', async () => {
        const seen = [];
        listen('chat_message_received', (data) => seen.push(`now ${data.n}`), { atArrival: true });
        listen('chat_message_received', (data) => seen.push(`later ${data.n}`));

        const socket = { id: 'A' };
        const { ended, release } = await suspended('a', [action(1)], socket);
        send('chat_message_received', { n: 1 }, socket);
        expect(seen).toEqual(['now 1']);
        release();
        await ended;
        expect(seen).toEqual(['now 1', 'later 1']);

        send('chat_message_received', { n: 2 }, socket);
        expect(seen.slice(2)).toEqual(['now 2', 'later 2']);
    });
});

test('a held message carries the time it arrived, and the server clock is read at arrival', async () => {
    const LOGIN = Date.parse('2026-12-21T10:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LOGIN);
    const times = [];
    listen('action_completed', (_data, context) => times.push([context.arrivedAt, webSocketHook.messageTime()]));

    const socket = { id: 'A' };
    const { ended, release } = await suspended('a', [action(1)], socket);
    vi.setSystemTime(LOGIN + 1000);
    const completed = (updatedAt, currentCount = 1) =>
        buildActionCompleted({
            endCharacterAction: action(1, { currentCount, updatedAt: new Date(updatedAt).toISOString() }),
            endCharacterSkills: [],
        });
    send('action_completed', completed(LOGIN + 1000), socket);
    expect(clockOffsetMs()).toBe(0);
    vi.setSystemTime(LOGIN + 9000);
    release();
    await ended;
    expect(times).toEqual([[LOGIN + 1000, LOGIN + 1000]]);

    // One handled as it comes is timed by the clock, and says nothing about being late
    send('action_completed', completed(LOGIN + 9000, 10), socket);
    expect(times[1]).toEqual([undefined, LOGIN + 9000]);
});

test('order books held during a login are dated when they arrived', async () => {
    const LOGIN = Date.parse('2026-12-21T10:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LOGIN);
    const socket = { id: 'A' };
    const { ended, release } = await suspended('a', [action(1)], socket);
    // Set again: waiting for the login moves the fake clock
    vi.setSystemTime(LOGIN + 1000);
    const book = { marketItemOrderBooks: { itemHrid: '/items/wine', orderBooks: [] } };
    send('market_item_order_books_updated', book, socket);
    vi.setSystemTime(LOGIN + 9000);
    release();
    await ended;
    expect(dataManager.getLastOrderBooksAt()).toBe(LOGIN + 1000);
});

describe('while held messages are being delivered', () => {
    test('one that arrives comes after those still waiting', async () => {
        const socket = { id: 'A' };
        const seen = [];
        listen('some_type', (data) => {
            seen.push(data.n);
            if (data.n === 1) send('some_type', { n: 4 }, socket);
        });

        const { ended, release } = await suspended('a', [action(1)], socket);
        for (const n of [1, 2, 3]) send('some_type', { n }, socket);
        release();
        await ended;
        expect(seen).toEqual([1, 2, 3, 4]);
    });

    test('a listener that throws does not cost the others or the rest', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const socket = { id: 'A' };
        const seen = [];
        listen('some_type', () => {
            throw new Error('feature bug');
        });
        listen('some_type', (data) => seen.push(data.n));

        const { ended, release } = await suspended('a', [action(1)], socket);
        for (const n of [1, 2]) send('some_type', { n }, socket);
        release();
        await ended;
        error.mockRestore();
        expect(seen).toEqual([1, 2]);
    });

    test('a login of the same character that starts then comes after the rest', async () => {
        const socket = { id: 'A' };
        const next = { id: 'A2' };
        const seen = [];
        listen('some_type', (data) => {
            seen.push(data.n);
            if (data.n === 1) {
                send('init_character_data', login('a', [action(9)]), next);
                send('some_type', { n: 3 }, next);
            }
        });

        const { ended, release } = await suspended('a', [action(1)], socket);
        for (const n of [1, 2]) send('some_type', { n }, socket);
        release();
        await ended;
        await dataManager._switchChain;
        expect(seen).toEqual([1, 2, 3]);
        expect(webSocketHook._hold).toBeNull();
    });
});

describe('against the listeners of the login itself', () => {
    /** Subscribe to a data manager event, and unsubscribe after the test */
    const on = (event, handler) => {
        dataManager.on(event, handler);
        offs.push(() => dataManager.off(event, handler));
    };

    test('held messages come after character_switched and character_initialized, even if one throws', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        on('character_switched', () => seen.push('switched'));
        on('character_initialized', () => {
            throw new Error('feature bug');
        });
        on('character_initialized', () => seen.push(['initialized', queue()]));
        listen('actions_updated', () => seen.push(['message', queue()]));
        on('actions_updated', () => seen.push(['event', queue()]));

        const socket = { id: 'B' };
        const { ended, release } = await switching('b', login('b', [action(1), action(2)]), socket);
        send('actions_updated', done(1), socket);
        release();
        await ended;
        await vi.waitFor(() => expect(seen).toHaveLength(4));
        error.mockRestore();
        expect(seen).toEqual(['switched', ['initialized', [1, 2]], ['message', [2]], ['event', [2]]]);
        expect(webSocketHook._hold).toBeNull();
    });

    test('one that arrives while they are waited for is held with the rest', async () => {
        const socket = { id: 'A' };
        const seen = [];
        listen('some_type', (data) => seen.push(data.n));
        on('character_initialized', () => {
            seen.push('initialized');
            send('some_type', { n: 2 }, socket);
        });
        const { ended, release } = await suspended('a', [action(1)], socket);
        send('some_type', { n: 1 }, socket);
        release();
        await ended;
        expect(seen).toEqual(['initialized', 1, 2]);
    });

    test.each(['a', 'b'])('a login of %s before they have run still delivers what a held, once', async (next) => {
        const seen = [];
        listen('some_type', (data) => seen.push([data.n, dataManager.getCurrentCharacterId()]));
        const socket = { id: 'A' };
        const { release } = await suspended('a', [action(1)], socket);
        send('some_type', { n: 1 }, socket);
        release();
        // Installed, with its listeners still to run
        for (let i = 0; i < 50 && !dataManager._loginHold?.installed; i++) await Promise.resolve();
        expect(dataManager._loginHold.installed).toBe(true);
        expect(seen).toEqual([]);

        const later = { id: 'later' };
        const last = send('init_character_data', login(next, [action(2)]), later);
        expect(seen).toEqual([[1, 'a']]);
        send('some_type', { n: 2 }, later);
        await last;
        expect(seen).toEqual([
            [1, 'a'],
            [2, next],
        ]);
        expect(webSocketHook._hold).toBeNull();
        expect(dataManager._loginHold).toBeNull();
    });
});

describe('how a hold ends', () => {
    test('a second login of the same character delivers what the first held, once, before itself', async () => {
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        const ownSocket = (context) => dataManager.isFromActiveSocket(context);
        listen('loot_opened', (data, context) => seen.push([data.openedItem.count, ownSocket(context)]));
        listen('chat_message_received', (data) => seen.push(data.message.m));
        listen('init_character_data', () => seen.push('login'));

        const socket = { id: 'S1' };
        const first = await suspended('a', [action(1)], socket);
        send('loot_opened', { openedItem: { itemHrid: '/items/large_treasure_chest', count: 3 } }, socket);
        send('chat_message_received', { message: { m: 'hello' } }, socket);
        expect(seen).toEqual(['login']);

        const second = send('init_character_data', login('a', [action(2)]), { id: 'S2' });
        const expected = ['login', [3, true], 'hello', 'login'];
        expect(seen).toEqual(expected);
        first.release();
        await second;
        expect(seen).toEqual(expected);
    });

    test('a second login of a character the switch has not reached yet drops what the first held', async () => {
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        listen('loot_opened', (data) => seen.push([data.n, dataManager.getCurrentCharacterId()]));

        const { release } = await switching('b', login('b'), { id: 'B1' });
        send('loot_opened', { n: 1 }, dataManager.activeSocket);
        const socket = { id: 'B2' };
        const last = send('init_character_data', login('b', [action(1)]), socket);
        send('loot_opened', { n: 2 }, socket);
        release();
        await last;
        expect(seen).toEqual([[2, 'b']]);
    });

    test('the older state never outlasts the second login', async () => {
        const seen = [];
        listen('actions_updated', () => seen.push(queue()));
        const first = await suspended('a', [action(1), action(2)], { id: 'A' });
        send('actions_updated', done(1), dataManager.activeSocket);

        const socket = { id: 'A2' };
        const second = send('init_character_data', login('a', [action(2), action(3)]), socket);
        send('actions_updated', done(2), socket);
        first.release();
        await second;
        // The first login's own update, then the second's, on the second's queue
        expect(seen).toEqual([[2], [3]]);
        expect(queue()).toEqual([3]);
    });

    test('a switch on to a third character never delivers the second one’s messages', async () => {
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        listen('some_type', (data) => seen.push([data.n, dataManager.getCurrentCharacterId()]));

        const socketB = { id: 'B' };
        const { release } = await switching('b', login('b'), socketB);
        send('some_type', { n: 1 }, socketB);
        const socketC = { id: 'C' };
        const last = send('init_character_data', login('c'), socketC);
        send('some_type', { n: 2 }, socketC);
        release();
        await last;
        expect(seen).toEqual([[2, 'c']]);
    });

    test('a login that throws after its character is in place still delivers, once', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        listen('some_type', (data) => seen.push([data.n, dataManager.getCurrentCharacterId()]));

        const socket = { id: 'B' };
        const { ended, release } = await switching('b', login('b', null), socket);
        send('some_type', { n: 1 }, socket);
        release();
        await ended;
        expect(error).toHaveBeenCalled();
        error.mockRestore();
        expect(seen).toEqual([[1, 'b']]);
        send('some_type', { n: 2 }, socket);
        expect(seen[1]).toEqual([2, 'b']);
    });

    test('a login that throws while the departing character is still in place drops them', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        listen('some_type', (data) => seen.push(data.n));
        const emit = vi.spyOn(dataManager, 'emit').mockImplementationOnce(() => {
            throw new Error('teardown failed');
        });

        const socket = { id: 'B' };
        const { ended, release } = await switching('b', login('b'), socket);
        send('some_type', { n: 1 }, socket);
        release();
        await ended;
        emit.mockRestore();
        error.mockRestore();
        expect(dataManager.getCurrentCharacterId()).toBe('a');
        expect(seen).toEqual([]);
        expect(webSocketHook._hold).toBeNull();
    });

    test('a storage read that fails still delivers', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const seen = [];
        listen('actions_updated', () => seen.push(queue()));
        let fail;
        io.get.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
        const socket = { id: 'A' };
        const ended = send('init_character_data', login('a', [action(1), action(2)]), socket);
        await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
        send('actions_updated', done(1), socket);
        fail(new Error('read timed out'));
        await ended;
        error.mockRestore();
        expect(seen).toEqual([[2]]);
    });

    test('a listener torn down with the departing character gets nothing of the arriving one', async () => {
        await send('init_character_data', login('a'), { id: 'A' });
        const seen = [];
        const handler = (data) => seen.push(data.n);
        listen('some_type', handler);
        const teardown = () => webSocketHook.off('some_type', handler);
        dataManager.on('character_switching', teardown);
        offs.push(() => dataManager.off('character_switching', teardown));

        const socket = { id: 'B' };
        const { ended, release } = await switching('b', login('b'), socket);
        send('some_type', { n: 1 }, socket);
        release();
        await ended;
        expect(seen).toEqual([]);
    });

    test('one that never ends keeps only the newest messages', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const seen = [];
        listen('some_type', (data) => seen.push(data.n));
        const socket = {};
        const hold = webSocketHook.holdMessages(socket);
        for (let n = 0; n < 5003; n++) send('some_type', { n }, socket);
        expect(error).toHaveBeenCalledTimes(1);
        error.mockRestore();
        hold.release();
        expect(seen).toHaveLength(5000);
        expect(seen[0]).toBe(3);
    });
});
