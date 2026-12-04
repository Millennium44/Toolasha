/**
 * A game patch changes the static game data. The game sends the new copy as an `init_client_data` message when the
 * version it stored is older than the server's (the first load after a patch), and stores it only after Toolasha has
 * already read the old stored copy at startup. Seen live on the test server on 2026-12-04: every Toolasha tab held
 * versionTimestamp 2026-11-20T14:50:44Z, with no Elder Dragon, while the game in the same pages ran on the
 * 2026-12-04T05:50:49Z data. The game's handler stores the message object itself (`ya.updateInitClientData(e)`), so the
 * message is the full data, with `type: 'init_client_data'` and `versionTimestamp` beside the detail maps.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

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

const OLD_VERSION = '2026-11-20T14:50:44Z';
const NEW_VERSION = '2026-12-04T05:50:49Z';

/** A combat zone as `actionDetailMap` carries it */
const zone = (name, sortIndex, spawns, bosses = []) => ({
    hrid: `/actions/combat/${name}`,
    type: '/action_types/combat',
    name,
    sortIndex,
    combatZoneInfo: {
        isDungeon: false,
        fightInfo: {
            randomSpawnInfo: { spawns: spawns.map((m) => ({ combatMonsterHrid: `/monsters/${m}` })) },
            bossSpawns: bosses.map((m) => ({ combatMonsterHrid: `/monsters/${m}` })),
        },
    },
});

/** The message the game sends (and stores): the full client data plus its type */
const clientData = (versionTimestamp, { dragon = false } = {}) => ({
    type: 'init_client_data',
    versionTimestamp,
    itemDetailMap: {
        '/items/cheese': { hrid: '/items/cheese', name: 'Cheese' },
        ...(dragon ? { '/items/dragon_scale_coffee': { hrid: '/items/dragon_scale_coffee', name: 'Coffee' } } : {}),
    },
    actionDetailMap: {
        '/actions/combat/fly': zone('fly', 1, ['fly'], ['jerry']),
        ...(dragon ? { '/actions/combat/dragon_lair': zone('dragon_lair', 40, ['drake'], ['elder_dragon']) } : {}),
    },
    combatMonsterDetailMap: {
        '/monsters/fly': { hrid: '/monsters/fly', name: 'Fly' },
        ...(dragon ? { '/monsters/elder_dragon': { hrid: '/monsters/elder_dragon', name: 'Elder Dragon' } } : {}),
    },
});

let dataManager;
let stored;
let listeners = [];

/** The game's own util, as the page exposes it */
const installGameUtil = () => {
    globalThis.localStorageUtil = { getInitClientData: () => stored };
};

const deliver = (data) => webSocketHandlers.get('init_client_data')(data, { socket: null });

beforeEach(async () => {
    vi.useFakeTimers();
    ({ default: dataManager } = await import('./data-manager.js'));
    stored = clientData(OLD_VERSION);
    installGameUtil();
    dataManager.initClientData = null;
    dataManager._clientDataFromWire = false;
    expect(dataManager.tryLoadStaticData()).toBe(true);
});

afterEach(() => {
    for (const listener of listeners) dataManager.off('client_data_updated', listener);
    listeners = [];
    dataManager.cleanupIntervals();
    delete globalThis.localStorageUtil;
    vi.useRealTimers();
});

/**
 * Listen for the update event, counting deliveries.
 * @returns {Array<Object>} Each payload delivered
 */
function listen() {
    const seen = [];
    const listener = (payload) => seen.push(payload);
    dataManager.on('client_data_updated', listener);
    listeners.push(listener);
    return seen;
}

describe('init_client_data after a game patch', () => {
    test('startup holds the stored, pre-patch copy', () => {
        expect(dataManager.getInitClientData().versionTimestamp).toBe(OLD_VERSION);
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(999);
    });

    test('a newer version replaces the data whole, rebuilds the monster index and fires the event once', () => {
        const seen = listen();
        const patched = clientData(NEW_VERSION, { dragon: true });

        deliver(patched);

        expect(dataManager.getInitClientData()).toBe(patched);
        expect(dataManager.getItemDetails('/items/dragon_scale_coffee')).toEqual(
            patched.itemDetailMap['/items/dragon_scale_coffee']
        );
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(40);
        expect(dataManager.isBossMonster('/monsters/elder_dragon')).toBe(true);
        // Still indexed from the new copy, not lost in the swap
        expect(dataManager.getMonsterSortIndex('/monsters/fly')).toBe(1);

        vi.runAllTimers();
        expect(seen).toEqual([{ previousVersion: OLD_VERSION, versionTimestamp: NEW_VERSION }]);
    });

    test('the same version again changes nothing and fires nothing', () => {
        const seen = listen();
        const held = dataManager.getInitClientData();

        deliver(clientData(OLD_VERSION, { dragon: true }));

        expect(dataManager.getInitClientData()).toBe(held);
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(999);
        vi.runAllTimers();
        expect(seen).toEqual([]);
    });

    test.each([
        ['null', null],
        ['an empty object', {}],
        ['no version', { ...clientData(NEW_VERSION, { dragon: true }), versionTimestamp: undefined }],
        ['an empty item map', { ...clientData(NEW_VERSION, { dragon: true }), itemDetailMap: {} }],
        ['no action map', { ...clientData(NEW_VERSION, { dragon: true }), actionDetailMap: undefined }],
    ])('a malformed payload (%s) keeps the old data and indexes', (_label, payload) => {
        const seen = listen();
        const held = dataManager.getInitClientData();
        const heldIndex = dataManager.monsterSortIndexMap;

        deliver(payload);

        expect(dataManager.getInitClientData()).toBe(held);
        expect(dataManager.monsterSortIndexMap).toBe(heldIndex);
        expect(dataManager.getMonsterSortIndex('/monsters/fly')).toBe(1);
        vi.runAllTimers();
        expect(seen).toEqual([]);
    });

    test('a payload whose index cannot be built keeps the old data and the old index together', () => {
        const seen = listen();
        const held = dataManager.getInitClientData();
        const broken = clientData(NEW_VERSION, { dragon: true });
        broken.actionDetailMap['/actions/combat/dragon_lair'].combatZoneInfo.fightInfo.bossSpawns = [null];

        deliver(broken);

        expect(dataManager.getInitClientData()).toBe(held);
        expect(dataManager.getMonsterSortIndex('/monsters/fly')).toBe(1);
        expect(dataManager.getMonsterSortIndex('/monsters/drake')).toBe(999);
        vi.runAllTimers();
        expect(seen).toEqual([]);
    });

    test('a later read of the stored copy never trades the wire copy down', () => {
        const patched = clientData(NEW_VERSION, { dragon: true });
        deliver(patched);

        // The game failed to store the multi-MB copy, so localStorage still holds the old one
        expect(dataManager.tryLoadStaticData()).toBe(true);

        expect(dataManager.getInitClientData()).toBe(patched);
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(40);
    });

    test('a message that arrives before the stored copy could be read is taken, and stops the startup poll', () => {
        dataManager.initClientData = null;
        stored = {};
        dataManager.initialize();
        expect(dataManager.loadRetryInterval).not.toBeNull();
        const seen = listen();
        const patched = clientData(NEW_VERSION, { dragon: true });

        deliver(patched);

        expect(dataManager.getInitClientData()).toBe(patched);
        expect(dataManager.loadRetryInterval).toBeNull();
        stored = clientData(OLD_VERSION);
        vi.advanceTimersByTime(2000);
        expect(dataManager.getInitClientData()).toBe(patched);
        expect(seen).toEqual([{ previousVersion: null, versionTimestamp: NEW_VERSION }]);
    });
});

describe('another tab stores the patched data', () => {
    /**
     * Install the storage watcher against a stand-in window, as the constructor does in a page.
     * @returns {Function} The `storage` listener
     */
    function watch() {
        let listener = null;
        globalThis.window = { addEventListener: (type, fn) => type === 'storage' && (listener = fn) };
        try {
            dataManager._watchStoredClientData();
        } finally {
            delete globalThis.window;
        }
        return listener;
    }

    test("the game's key being rewritten swaps in the stored copy and fires the event once", () => {
        const onStorage = watch();
        const seen = listen();
        stored = clientData(NEW_VERSION, { dragon: true });

        onStorage({ key: 'initClientData' });

        expect(dataManager.getInitClientData()).toBe(stored);
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(40);
        vi.runAllTimers();
        expect(seen).toEqual([{ previousVersion: OLD_VERSION, versionTimestamp: NEW_VERSION }]);
    });

    test('an older stored copy is ignored: the held data is never traded down', () => {
        const patched = clientData(NEW_VERSION, { dragon: true });
        deliver(patched);
        const onStorage = watch();
        const seen = listen();
        stored = clientData(OLD_VERSION);

        onStorage({ key: 'initClientData' });

        expect(dataManager.getInitClientData()).toBe(patched);
        expect(dataManager.getMonsterSortIndex('/monsters/elder_dragon')).toBe(40);
        vi.runAllTimers();
        expect(seen).toEqual([]);
    });

    test("versions are compared as dates, so the game's nanosecond timestamps still order correctly", () => {
        // As strings "...49.874059347Z" sorts before "...49Z" ('.' < 'Z'); as dates it is later
        deliver(clientData('2026-12-04T05:50:49Z', { dragon: true }));
        const onStorage = watch();

        stored = clientData('2026-12-04T05:50:49.874059347Z');
        onStorage({ key: 'initClientData' });
        expect(dataManager.getInitClientData()).toBe(stored);
        const held = stored;

        // An earlier fraction of the same second is still older
        stored = clientData('2026-12-04T05:50:49.5Z');
        onStorage({ key: 'initClientData' });
        expect(dataManager.getInitClientData()).toBe(held);
    });

    test('any other key is ignored without reading the stored copy', () => {
        const onStorage = watch();
        const read = vi.spyOn(globalThis.localStorageUtil, 'getInitClientData');
        const held = dataManager.getInitClientData();

        onStorage({ key: 'chatDragSize' });

        expect(read).not.toHaveBeenCalled();
        expect(dataManager.getInitClientData()).toBe(held);
    });

    test('a stored copy that cannot be read keeps the held data', () => {
        const onStorage = watch();
        const held = dataManager.getInitClientData();
        stored = {};

        onStorage({ key: 'initClientData' });

        expect(dataManager.getInitClientData()).toBe(held);
    });
});
