import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    currentCharacterId: 'char1',
    actions: [],
    skills: [{ skillHrid: '/skills/milking', level: 10 }],
    equipment: [],
    itemDetailMap: { '/items/x': {} },
    actionDetails: {},
    stats: { totalEfficiency: 0, actionTime: 10 },
    storedKeys: [],
    stored: {},
    dmHandlers: {},
    calls: [],
    loadoutAsks: [],
    currentName: 'Me',
    switching: false,
    updateFails: false,
    updateCalls: 0,
    connected: true,
    offlineHourCap: undefined,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.currentCharacterId,
        getCurrentCharacterName: () => game.currentName,
        get isCharacterSwitching() {
            return game.switching;
        },
        getCurrentActions: () => game.actions,
        getSkills: () => game.skills,
        getEquipment: () => game.equipment,
        getInitClientData: () => ({ itemDetailMap: game.itemDetailMap }),
        getActionDetails: (hrid) => game.actionDetails[hrid],
        getOfflineHourCap: () => game.offlineHourCap ?? null,
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => game.connected } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        set: (key, value, _storeName) => {
            game.stored[key] = value;
            if (!game.storedKeys.includes(key)) game.storedKeys.push(key);
        },
        update: async (key, mutate) => {
            game.updateCalls += 1;
            if (game.updateFails) return null;
            const next = mutate(game.stored[key]);
            if (next === undefined) return { written: false, value: game.stored[key] };
            game.stored[key] = next;
            if (!game.storedKeys.includes(key)) game.storedKeys.push(key);
            return { written: true, value: next };
        },
        get: async (key) => game.stored[key],
        getAllKeys: async () => game.storedKeys,
        getAll: async () => {
            const result = {};
            for (const key of game.storedKeys) result[key] = game.stored[key];
            return result;
        },
        delete: async (key) => {
            delete game.stored[key];
            game.storedKeys = game.storedKeys.filter((k) => k !== key);
        },
    },
}));
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (details, options) => {
        game.calls.push({ details, options });
        return game.stats;
    },
}));

vi.mock('../../utils/action-context.js', () => ({
    resolveLoadoutContext: (type, id, options) => {
        game.loadoutAsks.push({ type, id, options });
        return { equipment: new Map([['loadout', id]]), drinks: [{ itemHrid: `/items/tea_${id}` }] };
    },
}));

// The cap is trusted (queue snapshots sync) unless a test says otherwise
vi.mock('./queue-cap-trust.js', () => ({ offlineCapTrusted: () => game.capTrusted !== false }));

const { default: queueSnapshot, mergeQueueSnapshots } = await import('./queue-snapshot.js');
const { mergeForKey, isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');

describe('queue snapshot', () => {
    beforeEach(() => {
        game.currentCharacterId = 'char1';
        game.actions = [];
        game.skills = [{ skillHrid: '/skills/milking', level: 10 }];
        game.actionDetails = {};
        game.stats = { totalEfficiency: 0, actionTime: 10 };
        game.storedKeys = [];
        game.stored = {};
        game.dmHandlers = {};
        game.calls = [];
        game.loadoutAsks = [];
        queueSnapshot.snapshots = new Map();
        queueSnapshot.persisted = new Map();
        queueSnapshot._boundOnSwitching = null;
        queueSnapshot._boundOnQueueChange = null;
        queueSnapshot._boundOnInit = null;
        queueSnapshot.seen = new Map();
        queueSnapshot._cancelRecord();
        clearInterval(queueSnapshot._heartbeat);
        queueSnapshot._heartbeat = null;
        game.currentName = 'Me';
        game.switching = false;
        game.updateFails = false;
        game.updateCalls = 0;
        game.connected = true;
        game.offlineHourCap = undefined;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a finite action estimates remaining seconds from stats and remaining count', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            {
                actionHrid: '/actions/milking/basic',
                isDone: false,
                hasMaxCount: true,
                maxCount: 100,
                currentCount: 50,
            },
        ];
        game.stats = { totalEfficiency: 0, actionTime: 10 };
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        // remaining 50, effectiveRate = 1, actionTime 10 -> 50 * 10 = 500
        expect(snapshot.actions[0].estimatedSeconds).toBe(500);
        expect(snapshot.totalQueueSeconds).toBe(500);
        expect(snapshot.hasInfiniteAction).toBe(false);
    });

    test('efficiency above zero speeds up the estimate proportionally', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: true, maxCount: 100, currentCount: 0 },
        ];
        // 100% efficiency -> effectiveRate 2, so half the items needed per cycle
        game.stats = { totalEfficiency: 100, actionTime: 10 };
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        expect(queueSnapshot.getSnapshot('char1').actions[0].estimatedSeconds).toBe(500);
    });

    test('a counted fight is left untimed and the snapshot says its end is unknown', async () => {
        // Its count is battles; charging the stats' action time per battle read a 20-battle
        // queue as a minute of work and let the idle alert fire on a character still fighting
        game.actionDetails['/actions/combat/fly'] = { name: 'Fly', type: '/action_types/combat' };
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            { actionHrid: '/actions/combat/fly', isDone: false, hasMaxCount: true, maxCount: 20, currentCount: 0 },
            {
                actionHrid: '/actions/milking/basic',
                isDone: false,
                hasMaxCount: true,
                maxCount: 10,
                currentCount: 0,
                ordinal: 1,
            },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        expect(snapshot.actions[0].estimatedSeconds).toBeNull();
        expect(snapshot.totalQueueSeconds).toBe(100);
        expect(snapshot.hasUnknownAction).toBe(true);
    });

    test('a counted action with no rate, or no details, is flagged unknown', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: true, maxCount: 10, currentCount: 0 },
        ];
        game.stats = null;
        queueSnapshot.initialize();
        await Promise.resolve();
        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });
        expect(queueSnapshot.getSnapshot('char1').hasUnknownAction).toBe(true);

        game.stats = { totalEfficiency: 0, actionTime: 10 };
        game.actionDetails = {};
        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });
        expect(queueSnapshot.getSnapshot('char1').hasUnknownAction).toBe(true);
    });

    test('a counted action with no game data stays in the list as an untimed placeholder', async () => {
        game.actions = [
            { actionHrid: '/actions/mystery/x', isDone: false, hasMaxCount: true, maxCount: 10, currentCount: 0 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        expect(snapshot.actions).toHaveLength(1);
        expect(snapshot.actions[0].estimatedSeconds).toBeNull();
        expect(snapshot.actions[0].actionName).toBe('/actions/mystery/x');
        expect(snapshot.hasUnknownAction).toBe(true);
        expect(snapshot.totalQueueSeconds).toBe(0);
    });

    test('an endless action with no game data counts as endless, not as an empty queue', async () => {
        game.actions = [{ actionHrid: '/actions/mystery/x', isDone: false, hasMaxCount: false }];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        expect(snapshot.actions).toHaveLength(1);
        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.hasUnknownAction).toBe(false);
    });

    test('untimed work behind an endless action is not flagged — nothing behind it runs', async () => {
        game.actionDetails['/actions/combat/fly'] = { name: 'Fly', type: '/action_types/combat' };
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: false, ordinal: 0 },
            { actionHrid: '/actions/combat/fly', isDone: false, hasMaxCount: true, maxCount: 20, ordinal: 1 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        expect(queueSnapshot.getSnapshot('char1').hasUnknownAction).toBe(false);
    });

    test('lists the queue in execution order, not the array’s insertion order', async () => {
        // A repeating action requeued to the front of the array with the
        // highest ordinal, ahead of the one actually running: the snapshot used
        // to list it first
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actionDetails['/actions/combat/fly'] = { name: 'Fly' };
        game.actions = [
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: false, ordinal: 8589934588 },
            { actionHrid: '/actions/combat/fly', isDone: false, hasMaxCount: false, ordinal: 0 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const hrids = queueSnapshot.getSnapshot('char1').actions.map((entry) => entry.actionHrid);
        expect(hrids).toEqual(['/actions/combat/fly', '/actions/milking/basic']);
    });

    test('an infinite action contributes no seconds but is flagged', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [{ actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: false }];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        expect(snapshot.actions[0].isInfinite).toBe(true);
        expect(snapshot.actions[0].estimatedSeconds).toBeNull();
        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.totalQueueSeconds).toBe(0);
    });

    test.each([false, true])('total stops at the unbounded action, with finite prefix: %s', async (withPrefix) => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        const counted = (ordinal, maxCount, currentCount = 0) => ({
            actionHrid: '/actions/milking/basic',
            isDone: false,
            hasMaxCount: true,
            ordinal,
            maxCount,
            currentCount,
        });
        // Insertion order differs from execution order. Keep the trailing action
        // in the saved details, but it cannot delay reaching the infinite one.
        game.actions = [
            counted(2, 60),
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: false, ordinal: 1 },
            ...(withPrefix ? [counted(0, 12, 6)] : []),
        ];

        await queueSnapshot._onCharacterSwitching({ oldId: 'char1', oldName: 'Someone' });

        const snapshot = queueSnapshot.getSnapshot('char1');
        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.totalQueueSeconds).toBe(withPrefix ? 60 : 0);
        expect(snapshot.actions.at(-1).estimatedSeconds).toBe(600);
        expect(snapshot.actions).toHaveLength(withPrefix ? 3 : 2);
        expect(game.stored.queueSnapshot_char1.totalQueueSeconds).toBe(withPrefix ? 60 : 0);
    });

    test('completed actions are excluded from the snapshot entirely', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [
            { actionHrid: '/actions/milking/basic', isDone: true, hasMaxCount: true, maxCount: 10, currentCount: 10 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        expect(queueSnapshot.getSnapshot('char1').actions).toHaveLength(0);
    });

    test('an action with no resolvable details is kept as a placeholder rather than crashing', async () => {
        game.actions = [
            { actionHrid: '/actions/unknown/x', isDone: false, hasMaxCount: true, maxCount: 1, currentCount: 0 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        expect(() => game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' })).not.toThrow();
        expect(queueSnapshot.getSnapshot('char1').actions).toHaveLength(1);
    });

    test('an event with no oldId is ignored', async () => {
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: null });

        expect(queueSnapshot.getSnapshot('char1')).toBeNull();
    });

    test('missing skills or item data aborts the snapshot without throwing', async () => {
        game.skills = null;
        queueSnapshot.initialize();
        await Promise.resolve();

        expect(() => game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' })).not.toThrow();
        expect(queueSnapshot.getSnapshot('char1')).toBeNull();
    });

    test('getOtherCharacterSnapshots excludes the currently active character', async () => {
        queueSnapshot.initialize();
        await Promise.resolve();
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [];

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'One' });
        game.dmHandlers.character_switching({ oldId: 'char2', oldName: 'Two' });

        game.currentCharacterId = 'char1';
        const others = queueSnapshot.getOtherCharacterSnapshots();

        expect(others.map((s) => s.characterId)).toEqual(['char2']);
    });

    test('deleteSnapshot removes it from memory and storage', async () => {
        queueSnapshot.initialize();
        await Promise.resolve();
        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'One' });
        expect(queueSnapshot.getSnapshot('char1')).not.toBeNull();

        await queueSnapshot.deleteSnapshot('char1');

        expect(queueSnapshot.getSnapshot('char1')).toBeNull();
        expect(game.stored['queueSnapshot_char1']).toBeUndefined();
    });

    test('loadSnapshots keeps the newer of two snapshots for the same character', async () => {
        game.stored['queueSnapshot_char1_old'] = {
            characterId: 'char1',
            timestamp: 100,
            actions: [],
            totalQueueSeconds: 1,
        };
        game.stored['queueSnapshot_char1_new'] = {
            characterId: 'char1',
            timestamp: 200,
            actions: [],
            totalQueueSeconds: 2,
        };
        game.storedKeys = ['queueSnapshot_char1_old', 'queueSnapshot_char1_new'];

        await queueSnapshot._loadSnapshots();

        expect(queueSnapshot.getSnapshot('char1').totalQueueSeconds).toBe(2);
    });

    describe('snapshots saved before hasUnknownAction existed', () => {
        const row = (actionHrid, estimatedSeconds, extra = {}) => ({
            actionHrid,
            actionName: actionHrid,
            maxCount: 10,
            currentCount: 0,
            hasMaxCount: true,
            estimatedSeconds,
            isInfinite: false,
            ...extra,
        });
        const load = async (snapshot) => {
            game.stored['queueSnapshot_char9'] = { characterId: 'char9', timestamp: 1, ...snapshot };
            game.storedKeys = ['queueSnapshot_char9'];
            await queueSnapshot._loadSnapshots();
            return queueSnapshot.getSnapshot('char9');
        };

        test('a counted fight ahead of everything is untimed and leaves the total', async () => {
            const snap = await load({
                actions: [row('/actions/combat/fly', 100), row('/actions/milking/basic', 30)],
                totalQueueSeconds: 130,
                hasInfiniteAction: false,
            });
            expect(snap.hasUnknownAction).toBe(true);
            expect(snap.totalQueueSeconds).toBe(30);
            expect(snap.actions[0].estimatedSeconds).toBeNull();
            expect(snap.actions[1].estimatedSeconds).toBe(30);
        });

        test('a fight behind the first endless row is untimed but the total and flag are left alone', async () => {
            const snap = await load({
                actions: [
                    row('/actions/milking/basic', 30),
                    row('/actions/foraging/x', null, { isInfinite: true, hasMaxCount: false, maxCount: null }),
                    row('/actions/combat/fly', 100),
                ],
                totalQueueSeconds: 30,
                hasInfiniteAction: true,
            });
            expect(snap.hasUnknownAction).toBe(false);
            expect(snap.totalQueueSeconds).toBe(30);
            expect(snap.actions[2].estimatedSeconds).toBeNull();
        });

        test('a fight found by action type, and three fights, all leave the total', async () => {
            game.actionDetails['/actions/dungeon/odd'] = { type: '/action_types/combat' };
            const snap = await load({
                actions: [
                    row('/actions/combat/fly', 100),
                    row('/actions/dungeon/odd', 50),
                    row('/actions/combat/bear', 25),
                ],
                totalQueueSeconds: 175,
            });
            expect(snap.totalQueueSeconds).toBe(0);
            expect(snap.actions.map((a) => a.estimatedSeconds)).toEqual([null, null, null]);
            expect(snap.hasUnknownAction).toBe(true);
        });

        test('an all-timed legacy queue is just marked as having no unknown work', async () => {
            const snap = await load({ actions: [row('/actions/milking/basic', 30)], totalQueueSeconds: 30 });
            expect(snap.hasUnknownAction).toBe(false);
            expect(snap.totalQueueSeconds).toBe(30);
        });

        test('a legacy untimed row before the first endless one sets the flag; an empty queue stays empty', async () => {
            const a = await load({ actions: [row('/actions/x/y', null)], totalQueueSeconds: 0 });
            expect(a.hasUnknownAction).toBe(true);
            const b = await load({ actions: [], totalQueueSeconds: 0 });
            expect(b.hasUnknownAction).toBe(false);
        });

        test('a snapshot that already carries the flag is not touched', async () => {
            const snap = await load({
                actions: [row('/actions/combat/fly', 100)],
                totalQueueSeconds: 100,
                hasUnknownAction: false,
            });
            expect(snap.totalQueueSeconds).toBe(100);
            expect(snap.actions[0].estimatedSeconds).toBe(100);
        });
    });

    test('the character_switching listener survives disable() (it must fire during feature teardown)', async () => {
        queueSnapshot.initialize();
        await Promise.resolve();

        queueSnapshot.disable();

        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
        game.actions = [];
        expect(() => game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'One' })).not.toThrow();
        expect(queueSnapshot.getSnapshot('char1')).not.toBeNull();
    });

    test('initialize does not double-register the switching listener', async () => {
        queueSnapshot.initialize();
        await Promise.resolve();
        const firstHandler = queueSnapshot._boundOnSwitching;

        queueSnapshot.initialize();
        await Promise.resolve();

        expect(queueSnapshot._boundOnSwitching).toBe(firstHandler);
    });

    describe('each tab records its own character', () => {
        const queued = (hrid = '/actions/milking/basic') => [
            { actionHrid: hrid, isDone: false, hasMaxCount: false, maxCount: 0, currentCount: 0 },
        ];
        const flush = async () => {
            await vi.advanceTimersByTimeAsync(5000);
        };

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(1_000_000);
            game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking' };
            game.actions = queued();
            // Features start after login; the tests below drive the events themselves
            game.currentCharacterId = null;
            queueSnapshot.initialize();
            game.currentCharacterId = 'char1';
        });

        test('initialize on a character already logged in records its running queue', async () => {
            queueSnapshot.initialize();
            await flush();
            expect(game.stored.queueSnapshot_char1).toMatchObject({ characterId: 'char1', hasInfiniteAction: true });
        });

        test('a running queue with no changes moves the device-only seen stamp each minute, not the snapshot', async () => {
            game.dmHandlers.character_initialized({});
            await flush();
            const written = game.stored.queueSnapshot_char1.timestamp;
            expect(written).toBe(1_005_000);

            await vi.advanceTimersByTimeAsync(60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(written);
            expect(game.stored.queueSeen_char1.seenAt).toBe(1_060_000);
            expect(queueSnapshot.getSeenAt('char1')).toBe(1_060_000);

            await vi.advanceTimersByTimeAsync(60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(written);
            expect(game.stored.queueSeen_char1.seenAt).toBe(1_120_000);
        });

        test('the synced snapshot is rewritten once it is an hour old, and when the queue shape changes', async () => {
            await flush();
            // Under the 60-min sync clean point an unchanged queue leaves the synced copy alone, so an idle
            // device's 15-min automatic push stays skippable
            await vi.advanceTimersByTimeAsync(60_000);
            const first = game.stored.queueSnapshot_char1.timestamp;
            await vi.advanceTimersByTimeAsync(50 * 60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(first);
            await vi.advanceTimersByTimeAsync(11 * 60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(first + 60 * 60_000 - 1);

            const before = game.stored.queueSnapshot_char1.timestamp;
            game.actions = queued('/actions/milking/other');
            game.dmHandlers.actions_updated({});
            await flush();
            expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(before);
            expect(game.stored.queueSnapshot_char1.actions[0].actionHrid).toBe('/actions/milking/other');
        });

        test('progress alone (a count moving) is not a change worth a write', async () => {
            game.dmHandlers.character_initialized({});
            game.actions = [
                {
                    actionHrid: '/actions/milking/basic',
                    isDone: false,
                    hasMaxCount: true,
                    maxCount: 100,
                    currentCount: 1,
                },
            ];
            await flush();
            const written = game.stored.queueSnapshot_char1.timestamp;
            // Six 10 s actions in the minute: the count moves at the rate the projection assumed, so the end holds
            game.actions[0].currentCount = 7;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(written);
        });

        test('a character switch always writes the departing reading, even over the same shape', async () => {
            game.dmHandlers.character_initialized({});
            await flush();
            const written = game.stored.queueSnapshot_char1.timestamp;
            await vi.advanceTimersByTimeAsync(60_000);
            await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });
            expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(written);
        });

        test('a disconnected tab records nothing on any path: not the beat, not a change, not login', async () => {
            game.connected = false;
            game.dmHandlers.actions_updated({});
            game.dmHandlers.character_initialized({});
            queueSnapshot.initialize();
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(game.stored).toEqual({});
        });

        test('a timer armed while connected writes nothing if the socket is gone when it fires', async () => {
            game.dmHandlers.actions_updated({});
            game.connected = false;
            await flush();
            expect(game.stored).toEqual({});
        });

        test('the seen stamps are read back from storage and never mistaken for snapshots', async () => {
            game.stored.queueSeen_char2 = { seenAt: 777 };
            game.stored.queueSnapshot_char2 = {
                characterId: 'char2',
                characterName: 'Alt',
                timestamp: 100,
                actions: [],
            };
            game.storedKeys = ['queueSeen_char2', 'queueSnapshot_char2'];
            await queueSnapshot.refresh();
            expect(queueSnapshot.getSeenAt('char2')).toBe(777);
            expect(queueSnapshot.getOtherCharacterSnapshots().map((x) => x.characterId)).toEqual(['char2']);
        });

        test('a write that failed is retried at the next record, not suppressed as already written', async () => {
            game.updateFails = true;
            game.dmHandlers.character_initialized({});
            await flush();
            expect(game.stored.queueSnapshot_char1).toBeUndefined();

            game.updateFails = false;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(game.stored.queueSnapshot_char1).toBeDefined();
        });

        test('a failed write of an empty queue is retried too, and a switch always reaches storage', async () => {
            game.actions = [];
            game.updateFails = true;
            game.dmHandlers.actions_updated({});
            await flush();
            expect(game.stored.queueSnapshot_char1).toBeUndefined();

            const calls = game.updateCalls;
            game.updateFails = false;
            await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });
            expect(game.updateCalls).toBe(calls + 1);
            expect(game.stored.queueSnapshot_char1.actions).toEqual([]);
        });

        describe('a counted action', () => {
            const counted = (currentCount) => [
                {
                    actionHrid: '/actions/milking/basic',
                    isDone: false,
                    hasMaxCount: true,
                    maxCount: 100,
                    currentCount,
                },
            ];

            test('cancelled and queued again with the same goal inside the debounce is a new reading', async () => {
                game.actions = counted(90);
                game.dmHandlers.character_initialized({});
                await flush();
                const first = game.stored.queueSnapshot_char1;
                expect(first.totalQueueSeconds).toBe(100);

                game.actions = counted(0);
                game.dmHandlers.actions_updated({});
                await flush();
                expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(first.timestamp);
                expect(game.stored.queueSnapshot_char1.totalQueueSeconds).toBe(1000);
            });

            test('an ordinary tick (count up, end steady) does not rewrite it', async () => {
                game.actions = counted(90);
                game.dmHandlers.character_initialized({});
                await flush();
                const first = game.stored.queueSnapshot_char1.timestamp;

                game.actions = counted(96);
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(first);
            });

            test('rate jitter inside a minute does not rewrite it', async () => {
                game.actions = counted(90);
                game.dmHandlers.character_initialized({});
                await flush();
                const first = game.stored.queueSnapshot_char1.timestamp;

                game.actions = counted(96);
                game.stats = { totalEfficiency: 0, actionTime: 11 };
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(first);
            });

            test('a speed-up that brings the end well forward is a new reading', async () => {
                game.actions = counted(0);
                game.dmHandlers.character_initialized({});
                await flush();
                const first = game.stored.queueSnapshot_char1;
                expect(first.totalQueueSeconds).toBe(1000);

                // Same queue, twice as fast: the end moves about eight minutes earlier, not ordinary jitter
                game.stats = { totalEfficiency: 0, actionTime: 5 };
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(first.timestamp);
                expect(game.stored.queueSnapshot_char1.totalQueueSeconds).toBe(500);
            });
        });

        describe("an enhancing row's longest run", () => {
            const ENHANCE = '/actions/enhancing/enhance';

            // A failed assertion must not leave the built snapshot mocked for the tests after it
            afterEach(() => vi.restoreAllMocks());

            /** The beat's reading of a row averaging 1000 s with `longest` seconds at worst, `spent` seconds in */
            async function beats(longestAt) {
                vi.setSystemTime(10_000_000);
                game.actionDetails[ENHANCE] = { name: 'Enhance', type: '/action_types/enhancing' };
                game.actions = [
                    { actionHrid: ENHANCE, isDone: false, hasMaxCount: true, maxCount: 500, currentCount: 0 },
                ];
                const started = Date.now();
                const build = queueSnapshot._buildSnapshot.bind(queueSnapshot);
                vi.spyOn(queueSnapshot, '_buildSnapshot').mockImplementation((...args) => {
                    const snapshot = build(...args);
                    const spent = (Date.now() - started) / 1000;
                    const longest = longestAt(spent);
                    snapshot.actions[0] = {
                        ...snapshot.actions[0],
                        estimatedSeconds: 1000 - spent,
                        ...(longest === undefined ? {} : { longestSeconds: longest }),
                    };
                    snapshot.totalQueueSeconds = 1000 - spent;
                    return snapshot;
                });
                queueSnapshot.initialize();
                await flush();
                game.dmHandlers.character_initialized({});
                await vi.advanceTimersByTimeAsync(5_000);
                return { first: game.stored.queueSnapshot_char1.timestamp };
            }

            test.each([
                ['a finite bound shrinking with the run', (spent) => 5000 - spent],
                ['no bound', () => null],
            ])('writes nothing on steady progress: %s', async (_name, longestAt) => {
                const { first } = await beats(longestAt);
                await vi.advanceTimersByTimeAsync(5 * 60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(first);
            });

            test.each([
                ['more bought', 5000, 9000],
                ['the bound going', 5000, null],
                ['a bound appearing', null, 5000],
            ])('is written at once when it changes: %s', async (_name, before, after) => {
                let bound = before;
                const { first } = await beats((spent) => (bound === null ? null : bound - spent));
                bound = after;
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBeGreaterThan(first);
                expect(game.stored.queueSnapshot_char1.actions[0].longestSeconds === null).toBe(after === null);
            });
        });

        test('a queue that ran out offline keeps its idle start when the first beat records it empty', async () => {
            // Saved two hours ago with ten minutes left: it emptied 1h50m ago
            vi.setSystemTime(10_000_000);
            const savedAt = 10_000_000 - 2 * 3_600_000;
            game.stored.queueSnapshot_char1 = {
                characterId: 'char1',
                characterName: 'Tester',
                timestamp: savedAt,
                actions: [{ actionHrid: '/actions/milking/basic', maxCount: 100, currentCount: 40, hasMaxCount: true }],
                totalQueueSeconds: 600,
                hasInfiniteAction: false,
                hasUnknownAction: false,
            };
            game.storedKeys = [...(game.storedKeys || []), 'queueSnapshot_char1'];
            game.actions = [];
            queueSnapshot.initialize();
            await flush();
            await vi.advanceTimersByTimeAsync(60_000);

            const stored = game.stored.queueSnapshot_char1;
            expect(stored.actions).toEqual([]);
            expect(stored.timestamp).toBe(savedAt + 600_000);
            expect(queueSnapshot.getSnapshot('char1').timestamp).toBe(savedAt + 600_000);

            // A later beat of the same empty queue leaves it there
            await vi.advanceTimersByTimeAsync(60_000);
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(savedAt + 600_000);
        });

        describe('the offline hour cap', () => {
            const HOUR = 3_600_000;
            const longQueue = (savedAt, extra = {}) => ({
                characterId: 'char1',
                characterName: 'Tester',
                timestamp: savedAt,
                actions: [{ actionHrid: '/actions/milking/basic', maxCount: 100, currentCount: 40, hasMaxCount: true }],
                totalQueueSeconds: 30 * 3600,
                hasInfiniteAction: false,
                hasUnknownAction: false,
                offlineHourCap: 20,
                ...extra,
            });

            test("a reading records the game's cap, and leaves the field out when the game has not sent one", async () => {
                game.offlineHourCap = 24;
                await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });
                expect(game.stored.queueSnapshot_char1.offlineHourCap).toBe(24);

                game.offlineHourCap = null;
                await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });
                expect(game.stored.queueSnapshot_char1).not.toHaveProperty('offlineHourCap');
            });

            test('a cap that appears or changes is written at once, not an hour on', async () => {
                game.dmHandlers.character_initialized({});
                await flush();
                expect(game.stored.queueSnapshot_char1).not.toHaveProperty('offlineHourCap');
                game.offlineHourCap = 20;
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.offlineHourCap).toBe(20);
                game.offlineHourCap = 22;
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.offlineHourCap).toBe(22);
            });

            test('a capped queue found empty is dated at the cap, the end the idle alert claimed', async () => {
                vi.setSystemTime(100 * HOUR);
                const savedAt = 100 * HOUR - 25 * HOUR;
                game.stored.queueSnapshot_char1 = longQueue(savedAt);
                game.storedKeys = ['queueSnapshot_char1'];
                game.actions = [];
                queueSnapshot.initialize();
                await flush();
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.actions).toEqual([]);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(savedAt + 20 * HOUR);
            });

            test("the re-dated end counts the cap from this device's later look at the queue", async () => {
                vi.setSystemTime(100 * HOUR);
                const savedAt = 100 * HOUR - 25 * HOUR;
                game.stored.queueSnapshot_char1 = longQueue(savedAt);
                game.stored.queueSeen_char1 = { seenAt: savedAt + 40 * 60_000 };
                game.storedKeys = ['queueSnapshot_char1', 'queueSeen_char1'];
                game.actions = [];
                queueSnapshot.initialize();
                await flush();
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(savedAt + 40 * 60_000 + 20 * HOUR);
            });

            test('without queue snapshot sync a long queue found empty keeps the uncapped end', async () => {
                vi.setSystemTime(100 * HOUR);
                const savedAt = 100 * HOUR - 31 * HOUR;
                game.stored.queueSnapshot_char1 = longQueue(savedAt);
                game.storedKeys = ['queueSnapshot_char1'];
                game.actions = [];
                game.capTrusted = false;
                queueSnapshot.initialize();
                await flush();
                await vi.advanceTimersByTimeAsync(60_000);
                game.capTrusted = undefined;
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(savedAt + 30 * HOUR);
            });

            test("without the field a long queue found empty keeps today's uncapped end", async () => {
                vi.setSystemTime(100 * HOUR);
                const savedAt = 100 * HOUR - 31 * HOUR;
                const { offlineHourCap: _drop, ...old } = longQueue(savedAt);
                game.stored.queueSnapshot_char1 = old;
                game.storedKeys = ['queueSnapshot_char1'];
                game.actions = [];
                queueSnapshot.initialize();
                await flush();
                await vi.advanceTimersByTimeAsync(60_000);
                expect(game.stored.queueSnapshot_char1.timestamp).toBe(savedAt + 30 * HOUR);
            });
        });

        test('initialize on a logged-in character with an empty queue writes nothing', async () => {
            game.actions = [];
            queueSnapshot.initialize();
            await flush();
            expect(game.stored).toEqual({});
        });

        test('a queue change writes after the debounce, and a burst does not push it back', async () => {
            game.dmHandlers.actions_updated({});
            await vi.advanceTimersByTimeAsync(2000);
            game.dmHandlers.actions_updated({});
            await vi.advanceTimersByTimeAsync(2500);
            expect(game.stored.queueSnapshot_char1).toBeUndefined();

            await vi.advanceTimersByTimeAsync(1000);
            expect(game.stored.queueSnapshot_char1).toMatchObject({
                characterId: 'char1',
                characterName: 'Me',
                hasInfiniteAction: true,
            });
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(1_000_000 + 5000);
        });

        test('login records a running queue but not an empty one', async () => {
            game.dmHandlers.character_initialized({});
            await flush();
            expect(game.stored.queueSnapshot_char1).toBeDefined();

            game.stored = {};
            game.storedKeys = [];
            queueSnapshot.snapshots = new Map();
            queueSnapshot.persisted = new Map();
            game.actions = [];
            game.dmHandlers.character_initialized({});
            await flush();
            expect(game.stored.queueSnapshot_char1).toBeUndefined();
        });

        test('a newer stored entry from another tab is never replaced by an older write', async () => {
            game.stored.queueSnapshot_char1 = {
                characterId: 'char1',
                characterName: 'Me',
                timestamp: 5_000_000,
                actions: [{ actionName: 'Other tab', isInfinite: true }],
                totalQueueSeconds: 0,
                hasInfiniteAction: true,
            };
            game.dmHandlers.actions_updated({});
            await flush();

            expect(game.stored.queueSnapshot_char1.timestamp).toBe(5_000_000);
            expect(queueSnapshot.getSnapshot('char1').timestamp).toBe(5_000_000);
        });

        test('an older stored entry never replaces a newer one in memory on refresh', async () => {
            queueSnapshot.snapshots.set('char2', { characterId: 'char2', timestamp: 900, actions: [{}] });
            game.stored.queueSnapshot_char2 = { characterId: 'char2', timestamp: 100, actions: [] };
            game.storedKeys = ['queueSnapshot_char2'];
            await queueSnapshot.refresh();
            expect(queueSnapshot.getSnapshot('char2').timestamp).toBe(900);

            game.stored.queueSnapshot_char2 = { characterId: 'char2', timestamp: 2000, actions: [] };
            await queueSnapshot.refresh();
            expect(queueSnapshot.getSnapshot('char2').timestamp).toBe(2000);
        });

        test("another tab's write shows up in getOtherCharacterSnapshots after a refresh", async () => {
            expect(queueSnapshot.getOtherCharacterSnapshots()).toEqual([]);
            game.stored.queueSnapshot_char2 = {
                characterId: 'char2',
                characterName: 'Alt',
                timestamp: Date.now(),
                actions: [{}],
                totalQueueSeconds: 0,
            };
            game.storedKeys = ['queueSnapshot_char2'];
            await queueSnapshot.refresh();
            expect(queueSnapshot.getOtherCharacterSnapshots().map((x) => x.characterId)).toEqual(['char2']);
        });

        test('a switch mid-debounce writes the departing character only, nothing for the arriving one', async () => {
            game.dmHandlers.actions_updated({});
            await vi.advanceTimersByTimeAsync(2000);

            await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });
            game.currentCharacterId = 'char2';
            game.currentName = 'Alt';
            game.actions = queued('/actions/milking/other');
            await flush();

            expect(Object.keys(game.stored)).toEqual(['queueSnapshot_char1']);
            expect(game.stored.queueSnapshot_char1.characterName).toBe('Me');
        });

        test('a timer that fires after the character changed writes nothing for either', async () => {
            game.dmHandlers.actions_updated({});
            game.currentCharacterId = 'char2';
            await flush();
            expect(game.stored).toEqual({});
        });

        test('nothing is written while a switch is in progress', async () => {
            game.switching = true;
            game.dmHandlers.actions_updated({});
            await flush();
            expect(game.stored).toEqual({});
        });

        test('a queue that empties is recorded, but empty over empty keeps the earlier time', async () => {
            game.dmHandlers.actions_updated({});
            await flush();
            game.actions = [];
            game.dmHandlers.actions_updated({});
            await flush();
            const emptied = game.stored.queueSnapshot_char1;
            expect(emptied.actions).toEqual([]);

            game.dmHandlers.actions_updated({});
            await flush();
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(emptied.timestamp);
        });

        test('leaving a character whose empty queue is already stored keeps the stored idle start in memory', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
            const ranOut = Date.now() - 3 * 3600_000;
            const stored = {
                characterId: 'char1',
                characterName: 'Me',
                timestamp: ranOut,
                actions: [],
                totalQueueSeconds: 0,
                hasInfiniteAction: false,
                hasUnknownAction: false,
            };
            game.stored.queueSnapshot_char1 = stored;
            game.storedKeys.push('queueSnapshot_char1');
            queueSnapshot.initialize();
            await queueSnapshot.whenLoaded();

            game.actions = [];
            await game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Me', newId: 'char2' });

            // Nothing was written (empty over empty), so the idle start is still when it ran out, in memory too
            expect(game.stored.queueSnapshot_char1.timestamp).toBe(ranOut);
            expect(queueSnapshot.getSnapshot('char1').timestamp).toBe(ranOut);
        });

        test('a failed storage write leaves the in-memory entry and does not throw', async () => {
            game.updateFails = true;
            game.dmHandlers.actions_updated({});
            await flush();
            expect(queueSnapshot.getSnapshot('char1')).not.toBeNull();
            expect(game.stored.queueSnapshot_char1).toBeUndefined();
        });

        test('recording survives disable() and is registered once across re-initialize', async () => {
            queueSnapshot.disable();
            const handler = queueSnapshot._boundOnQueueChange;
            queueSnapshot.initialize();
            expect(queueSnapshot._boundOnQueueChange).toBe(handler);
            game.dmHandlers.actions_updated({});
            await flush();
            expect(game.stored.queueSnapshot_char1).toBeDefined();
        });
    });

    test('each alchemy action is measured from its own item level, enhanced or not', async () => {
        game.itemDetailMap = { '/items/low': { itemLevel: 10 }, '/items/high': { itemLevel: 100 } };
        game.actionDetails['/actions/alchemy/coinify'] = { name: 'Coinify', type: '/action_types/alchemy' };
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking', type: '/action_types/milking' };
        const alchemy = (hash) => ({
            actionHrid: '/actions/alchemy/coinify',
            primaryItemHash: hash,
            isDone: false,
            hasMaxCount: true,
            maxCount: 100,
            currentCount: 0,
        });
        game.actions = [
            alchemy('/item_locations/inventory::/items/low::0'),
            alchemy('161296::/item_locations/inventory::/items/high::5'),
            { actionHrid: '/actions/milking/basic', isDone: false, hasMaxCount: true, maxCount: 5, currentCount: 0 },
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        expect(game.calls.map((c) => c.options.levelRequirementOverride)).toEqual([10, 100, undefined]);
    });

    test('a row is timed on the loadout it was queued under, as the action bar times it', async () => {
        game.actionDetails['/actions/milking/basic'] = { name: 'Basic Milking', type: '/action_types/milking' };
        const row = (extra) => ({
            actionHrid: '/actions/milking/basic',
            isDone: false,
            hasMaxCount: true,
            maxCount: 5,
            currentCount: 0,
            ...extra,
        });
        game.actions = [
            row({ id: 'a', ordinal: 0, characterLoadoutID: 7 }),
            row({ id: 'b', ordinal: 1, characterLoadoutID: 0 }),
            row({ id: 'c', ordinal: 2 }),
        ];
        queueSnapshot.initialize();
        await Promise.resolve();

        game.dmHandlers.character_switching({ oldId: 'char1', oldName: 'Someone' });

        expect(game.loadoutAsks.map((a) => a.id)).toEqual([7, 0]);
        expect(game.calls[0].options.equipment.get('loadout')).toBe(7);
        expect(game.calls[0].options.actionContext.drinks).toEqual([{ itemHrid: '/items/tea_7' }]);
        expect(game.calls[2].options.actionContext).toBeNull();
    });
});

describe('mergeQueueSnapshots', () => {
    const snap = (timestamp, extra = {}) => ({ characterId: 'c', timestamp, actions: [], ...extra });

    test('the newer reading wins whole, whichever side holds it', () => {
        const older = snap(100, { totalQueueSeconds: 1 });
        const newer = snap(200, { totalQueueSeconds: 2 });
        expect(mergeQueueSnapshots(older, newer)).toBe(newer);
        expect(mergeQueueSnapshots(newer, older)).toBe(newer);
    });

    test('a tie goes to the incoming copy, per the registry contract', () => {
        const a = snap(100, { totalQueueSeconds: 1 });
        const b = snap(100, { totalQueueSeconds: 2 });
        expect(mergeQueueSnapshots(a, b)).toBe(b);
    });

    test('a missing or malformed side never wins over a real one', () => {
        const real = snap(100);
        expect(mergeQueueSnapshots(real, null)).toBe(real);
        expect(mergeQueueSnapshots(null, real)).toBe(real);
        expect(mergeQueueSnapshots(real, snap(undefined))).toBe(real);
        expect(mergeQueueSnapshots(snap(undefined), real)).toBe(real);
        expect(mergeQueueSnapshots(real, 'junk')).toBe(real);
    });

    test('is registered live-safe for queueSnapshot_ keys and not for the device-only seen keys', () => {
        expect(mergeForKey('queueSnapshots', 'queueSnapshot_123')?.merge).toBeTypeOf('function');
        expect(mergeForKey('queueSnapshots', 'queueSnapshot_123').merge({ timestamp: 5 }, { timestamp: 1 })).toEqual({
            timestamp: 5,
        });
        expect(isLiveSafeKey('queueSnapshots', 'queueSnapshot_123')).toBe(true);
        expect(mergeForKey('queueSnapshots', 'queueSeen_123')).toBeNull();
    });
});
