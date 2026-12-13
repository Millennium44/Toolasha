/**
 * Tests for the alt-has-stopped alert.
 *
 * The thing worth guarding is that it says something exactly once. The check
 * runs every minute against snapshots that do not change while you are away, so
 * a missing edge means the same character is announced sixty times an hour —
 * and the announcement is a desktop notification, which makes that the kind of
 * bug people uninstall over.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ snapshots: [], settings: {}, notified: [], store: new Map(), failStorage: false }));

// A fake storage with a real read-check-write fold, shared by every module instance in the test
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            if (game.failStorage) return null;
            const next = mutate(game.store.get(key), game.store.has(key));
            if (next === undefined) return { written: false, value: game.store.get(key) };
            game.store.set(key, next);
            return { written: true, value: next };
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => game.settings[key] ?? false },
}));

vi.mock('../notifications/notification-service.js', () => ({
    default: {
        notify: (eventKey, message) => {
            game.notified.push({ eventKey, message });
            return { fired: true, channels: ['toast'] };
        },
    },
}));

vi.mock('./queue-snapshot.js', () => ({
    default: {
        getOtherCharacterSnapshots: () => game.snapshots,
        getSeenAt: (id) => game.seen?.[id] || 0,
        refresh: async () => {
            game.refreshes = (game.refreshes || 0) + 1;
        },
    },
}));

const { default: queueAlerts } = await import('./queue-alerts.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A character that queued `seconds` of work `agoMs` ago */
function snapshot(characterId, { seconds, agoMs, infinite = false }) {
    return {
        characterId,
        characterName: characterId,
        timestamp: Date.now() - agoMs,
        actions: [{ actionName: 'Chopping' }],
        totalQueueSeconds: seconds,
        hasInfiniteAction: infinite,
    };
}

beforeEach(() => {
    game.snapshots = [];
    game.notified = [];
    game.store.clear();
    game.failStorage = false;
    game.settings = { notifications_otherCharacterIdle: true };
    queueAlerts.disable();
    queueAlerts.announced.clear();
});

describe('queue alerts', () => {
    test('announces a character whose queue has run out', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        await queueAlerts.check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].eventKey).toBe('character-idle:Alt');
        expect(game.notified[0].message).toContain('Alt');
    });

    test('says it once, however many times the poll runs', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        await queueAlerts.check();
        await queueAlerts.check();
        await queueAlerts.check();

        expect(game.notified).toHaveLength(1);
    });

    test('stays quiet about a character still working through its queue', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 86400, agoMs: 60_000 })];

        await queueAlerts.check();

        expect(game.notified).toEqual([]);
    });

    test('never announces a character running something unbounded', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 0, agoMs: 86400_000, infinite: true })];

        await queueAlerts.check();

        expect(game.notified).toEqual([]);
    });

    test('a newer snapshot makes the same character announceable again', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
        await queueAlerts.check();
        expect(game.notified).toHaveLength(1);

        // You switched to that character, queued more, and switched away again
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 1800_000 })];
        await queueAlerts.check();

        expect(game.notified).toHaveLength(2);
    });

    test('the setting off means no check at all', async () => {
        game.settings.notifications_otherCharacterIdle = false;
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        expect(await queueAlerts.check()).toEqual([]);
        expect(game.notified).toEqual([]);
    });

    test('initialize does nothing while the setting is off', async () => {
        game.settings.notifications_otherCharacterIdle = false;
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        queueAlerts.initialize();

        expect(game.notified).toEqual([]);
        queueAlerts.disable();
    });

    test('initialize checks immediately, for an alt that stopped while the page was shut', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        queueAlerts.initialize();
        await flush();

        expect(game.notified).toHaveLength(1);
        queueAlerts.disable();
    });

    test('a disable and re-initialize (character switch) does not re-announce', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
        queueAlerts.initialize();
        await flush();
        expect(game.notified).toHaveLength(1);

        queueAlerts.disable();
        queueAlerts.initialize();
        await flush();
        await flush();

        expect(game.notified).toHaveLength(1);
        queueAlerts.disable();
    });

    test('each poll re-reads the stored snapshots before judging them', async () => {
        vi.useFakeTimers();
        game.refreshes = 0;
        queueAlerts.initialize();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(game.refreshes).toBe(1);
        queueAlerts.disable();
        vi.useRealTimers();
    });

    describe('one tab announces', () => {
        /** A second tab: a fresh module instance, sharing the same storage */
        async function otherTab() {
            vi.resetModules();
            return (await import('./queue-alerts.js')).default;
        }

        test('two tabs on one device announce a stopped alt once', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            const tabB = await otherTab();

            await queueAlerts.check();
            await tabB.check();

            expect(game.notified).toHaveLength(1);
        });

        test('two tabs checking at the same moment still announce once', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            const tabB = await otherTab();

            await Promise.all([queueAlerts.check(), tabB.check()]);

            expect(game.notified).toHaveLength(1);
        });

        test('a reload (fresh module state, same storage) does not re-announce the same spell', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            await queueAlerts.check();
            const reloaded = await otherTab();

            await reloaded.check();

            expect(game.notified).toHaveLength(1);
        });

        test('a new idle spell is announced again after a reload', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            await queueAlerts.check();
            const reloaded = await otherTab();

            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 1800_000 })];
            await reloaded.check();

            expect(game.notified).toHaveLength(2);
        });

        test('two idle alts are claimed separately', async () => {
            game.snapshots = [
                snapshot('Alt', { seconds: 60, agoMs: 3600_000 }),
                snapshot('Other', { seconds: 60, agoMs: 3600_000 }),
            ];
            const tabB = await otherTab();
            await queueAlerts.check();
            await tabB.check();

            expect(game.notified.map((n) => n.eventKey).sort()).toEqual(['character-idle:Alt', 'character-idle:Other']);
        });

        test('a storage failure still announces', async () => {
            game.failStorage = true;
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

            await queueAlerts.check();

            expect(game.notified).toHaveLength(1);
        });

        test('claims older than a day are pruned by the next claim', async () => {
            const day = 24 * 3600_000;
            game.store.set('toolasha_local_alertClaims', { 'character-idle:Old:1': Date.now() - 2 * day });
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

            await queueAlerts.check();

            expect(Object.keys(game.store.get('toolasha_local_alertClaims'))).toHaveLength(1);
        });
    });
});
