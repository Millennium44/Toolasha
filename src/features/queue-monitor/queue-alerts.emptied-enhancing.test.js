/**
 * An alt's enhancing queue is announced idle at its likely end, then opened, found empty and re-dated to its average
 * end. That is one idle spell: it is announced once, in the same tab and after a reload. The snapshot, the alert and
 * the claim are all the real ones.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';

const game = vi.hoisted(() => ({
    currentCharacterId: 'char1',
    stored: {},
    handlers: {},
    notified: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.currentCharacterId,
        getCurrentCharacterName: () => 'Me',
        isCharacterSwitching: false,
        getCurrentActions: () => [],
        getSkills: () => [],
        getEquipment: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDetails: () => null,
        getOfflineHourCap: () => null,
        on: (event, handler) => {
            game.handlers[event] = handler;
        },
        off: () => {},
    },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../notifications/notification-service.js', () => ({
    default: {
        notify: (_key, message) => {
            game.notified.push(message);
            return { fired: true };
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        set: async (key, value) => {
            game.stored[key] = value;
        },
        get: async (key) => game.stored[key],
        update: async (key, mutate) => {
            const next = mutate(game.stored[key]);
            if (next === undefined) return { written: false, value: game.stored[key] };
            game.stored[key] = next;
            return { written: true, value: next };
        },
        getAllKeys: async () => Object.keys(game.stored),
        getAll: async () => ({ ...game.stored }),
        delete: async (key) => {
            delete game.stored[key];
        },
    },
}));
vi.mock('./queue-cap-trust.js', () => ({ offlineCapTrusted: () => true }));

const { default: queueSnapshot } = await import('./queue-snapshot.js');
const { default: queueAlerts } = await import('./queue-alerts.js');

const SAVED = 1_000_000_000;

afterEach(() => {
    queueAlerts.disable();
    vi.useRealTimers();
});

describe('an emptied enhancing queue', () => {
    test('is one idle spell however its date is written', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(SAVED);
        game.stored.queueSnapshot_char2 = {
            characterId: 'char2',
            characterName: 'Alt',
            timestamp: SAVED,
            actions: [{ actionHrid: '/actions/enhancing/enhance', estimatedSeconds: 600, longestSeconds: null }],
            totalQueueSeconds: 600,
            hasInfiniteAction: false,
            hasUnknownAction: false,
        };
        await queueSnapshot.whenLoaded();

        // Past three averages: announced
        vi.setSystemTime(SAVED + 1_900_000);
        expect(await queueAlerts.check()).toHaveLength(1);

        // The alt is played, its queue reads empty, and it is left again
        game.currentCharacterId = 'char2';
        queueSnapshot.initialize();
        await vi.advanceTimersByTimeAsync(60_000);
        await queueSnapshot._onCharacterSwitching({ oldId: 'char2', oldName: 'Alt' });
        game.currentCharacterId = 'char1';
        expect(game.stored.queueSnapshot_char2.actions).toEqual([]);
        // Dated by the average end
        expect(game.stored.queueSnapshot_char2.timestamp).toBe(SAVED + 600_000);

        vi.setSystemTime(SAVED + 2_100_000);
        expect(await queueAlerts.check()).toEqual([]);
        // A reload reads the record back from storage
        queueAlerts.announced.clear();
        queueSnapshot.snapshots.clear();
        await queueSnapshot._loadSnapshots();
        expect(queueSnapshot.getSnapshot('char2').idleClaimEnd).toBe(SAVED + 1_800_000);
        expect(await queueAlerts.check()).toEqual([]);
        expect(game.notified).toHaveLength(1);
    });
});
