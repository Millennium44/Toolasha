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

const game = vi.hoisted(() => ({
    snapshots: [],
    settings: {},
    notified: [],
    store: new Map(),
    failStorage: false,
    fired: true,
    reason: undefined,
}));

// A fake storage with a real read-check-write fold, shared by every module instance in the test
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            if (game.failStorage) return null;
            // Lets a test change the world while a claim is in flight
            const hook = game.afterClaimWrite;
            const next = mutate(game.store.get(key), game.store.has(key));
            if (next === undefined) return { written: false, value: game.store.get(key) };
            game.store.set(key, next);
            if (hook && game.store.get(key) === next && Object.keys(next).length) {
                game.afterClaimWrite = null;
                hook();
            }
            return { written: true, value: next };
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => game.settings[key] ?? false },
}));

vi.mock('../notifications/notification-service.js', () => ({
    default: {
        notify: (eventKey, message, options) => {
            game.notified.push({ eventKey, message, setting: options?.setting });
            return { fired: game.fired, channels: game.fired ? ['toast'] : [], reason: game.reason };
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

// The cap is trusted (queue snapshots sync) unless a test says otherwise
vi.mock('./queue-cap-trust.js', () => ({ offlineCapTrusted: () => game.capTrusted !== false }));

const { default: queueAlerts, HIDDEN_CLAIM_DELAY_MS } = await import('./queue-alerts.js');

/** The test page's visibility: tabs read `document.hidden` when they run */
function setHidden(hidden) {
    globalThis.document = { hidden, addEventListener() {}, removeEventListener() {} };
}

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
    game.fired = true;
    game.reason = undefined;
    game.afterClaimWrite = null;
    game.settings = { notifications_otherCharacterIdle: true };
    queueAlerts.disable();
    queueAlerts.announced.clear();
    queueAlerts.claiming?.clear();
    delete globalThis.document;
});

describe('queue alerts', () => {
    test('announces a character whose queue has run out', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        await queueAlerts.check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].eventKey).toBe('character-idle:Alt');
        expect(game.notified[0].message).toContain('Alt');
        // What a held notice is re-checked against when the digest goes out
        expect(game.notified[0].setting).toBe('notifications_otherCharacterIdle');
    });

    test('an announcement that reached no channel gives the claim back and is retried', async () => {
        game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

        game.fired = false;
        await queueAlerts.check();
        expect(game.notified).toHaveLength(1);
        expect(queueAlerts.announced.size).toBe(0);
        expect(game.store.get('alertClaims') ?? [...game.store.values()][0] ?? {}).toEqual({});

        game.fired = true;
        await queueAlerts.check();
        expect(game.notified).toHaveLength(2);
        await queueAlerts.check();
        expect(game.notified).toHaveLength(2);
    });

    describe('the offline hour cap', () => {
        const HOUR = 3600_000;
        const longQueue = (extra = {}) => ({
            ...snapshot('Alt', { seconds: 30 * 3600, agoMs: 21 * HOUR }),
            offlineHourCap: 20,
            ...extra,
        });

        test('a queue longer than the cap is announced at the cap, as having stopped there', async () => {
            game.snapshots = [longQueue()];
            const [announced] = await queueAlerts.check();
            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('offline progress limit');
            expect(announced.idleSince).toBe(game.snapshots[0].timestamp + 20 * HOUR);
            await queueAlerts.check();
            expect(game.notified).toHaveLength(1);
        });

        test("the cap counts from this device's later look, so a character still played here is not announced", async () => {
            game.snapshots = [longQueue()];
            game.seen = { Alt: Date.now() - 60_000 };
            await queueAlerts.check();
            game.seen = undefined;
            expect(game.notified).toHaveLength(0);
        });

        test('without queue snapshot sync a character played on another device is not announced at the cap', async () => {
            game.snapshots = [longQueue()];
            game.capTrusted = false;
            await queueAlerts.check();
            game.capTrusted = undefined;
            expect(game.notified).toHaveLength(0);
        });

        test('without the field the same queue stays quiet until its work runs out', async () => {
            game.snapshots = [longQueue({ offlineHourCap: undefined })];
            await queueAlerts.check();
            expect(game.notified).toHaveLength(0);
        });

        test('a cap longer than the queue keeps the old message and the old claim key', async () => {
            const plain = snapshot('Alt', { seconds: 60, agoMs: HOUR });
            game.snapshots = [{ ...plain, offlineHourCap: 20 }];
            const [announced] = await queueAlerts.check();
            expect(announced.idleSince).toBe(plain.timestamp + 60_000);
            expect(game.notified[0].message).toContain('run out of queued actions');
            expect([...game.store.values()].flatMap((v) => Object.keys(v))).toContain(
                `character-idle:Alt:${plain.timestamp + 60_000}`
            );
        });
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

    test('the same idle spell re-dated by a tab that opened the character is not announced again', async () => {
        const alt = snapshot('Alt', { seconds: 60, agoMs: 3600_000 });
        game.snapshots = [alt];
        await queueAlerts.check();
        expect(game.notified).toHaveLength(1);

        // Another tab logs into Alt and writes its empty queue dated when it ran out (emptiedAtProjectedEnd)
        game.snapshots = [{ ...alt, timestamp: alt.timestamp + 60_000, actions: [], totalQueueSeconds: 0 }];
        await queueAlerts.check();

        expect(game.notified).toHaveLength(1);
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

        test('a losing tab retries each pass but never announces while the winner holds a fired claim', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            const tabB = await otherTab();

            await queueAlerts.check();
            await tabB.check();
            await tabB.check();

            expect(game.notified).toHaveLength(1);
            expect(tabB.announced.size).toBe(0);
        });

        test('a loser is not marked announced, so releasing the claim lets it win next pass', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            const tabB = await otherTab();

            await queueAlerts.check();
            expect(game.notified).toHaveLength(1);
            await tabB.check();
            expect(tabB.announced.size).toBe(0);

            // The winner's claim goes away (released) before B's next pass
            const claimsKey = [...game.store.keys()][0];
            game.store.set(claimsKey, {});
            await tabB.check();

            expect(game.notified).toHaveLength(2);
            expect(tabB.announced.size).toBe(1);
        });

        test('a cooldown refusal gives the claim back and the spell is announced once the cooldown ends', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            game.fired = false;
            game.reason = 'cooldown';

            await queueAlerts.check();
            expect(queueAlerts.announced.size).toBe(0);
            expect(Object.keys([...game.store.values()][0])).toHaveLength(0);

            game.fired = true;
            game.reason = undefined;
            await queueAlerts.check();

            expect(game.notified).toHaveLength(2);
            expect(queueAlerts.announced.size).toBe(1);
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

        test('a visible tab claims before a hidden tab that polled earlier', async () => {
            vi.useFakeTimers();
            try {
                game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
                const hiddenTab = await otherTab();
                setHidden(true);
                const hiddenRun = hiddenTab.check();
                setHidden(false);
                const visibleTab = await otherTab();
                const visibleRun = visibleTab.check();
                await vi.advanceTimersByTimeAsync(HIDDEN_CLAIM_DELAY_MS + 100);
                const [hiddenResult, visibleResult] = await Promise.all([hiddenRun, visibleRun]);

                expect(visibleResult).toHaveLength(1);
                expect(hiddenResult).toEqual([]);
                expect(game.notified).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test('with only hidden tabs, one claims after the delay', async () => {
            vi.useFakeTimers();
            try {
                game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
                const tabB = await otherTab();
                setHidden(true);
                const runs = [queueAlerts.check(), tabB.check()];
                await vi.advanceTimersByTimeAsync(HIDDEN_CLAIM_DELAY_MS - 100);
                expect(game.notified).toHaveLength(0);
                await vi.advanceTimersByTimeAsync(200);
                await Promise.all(runs);

                expect(game.notified).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test('a hidden tab that lost the claim does not retry the same spell', async () => {
            vi.useFakeTimers();
            try {
                game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
                setHidden(true);
                const run = queueAlerts.check();
                await vi.advanceTimersByTimeAsync(HIDDEN_CLAIM_DELAY_MS + 100);
                await run;
                await queueAlerts.check();
                await vi.advanceTimersByTimeAsync(HIDDEN_CLAIM_DELAY_MS + 100);

                expect(game.notified).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test('a hidden tab whose claim storage fails still announces after the delay', async () => {
            vi.useFakeTimers();
            try {
                game.failStorage = true;
                game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
                setHidden(true);
                const run = queueAlerts.check();
                await vi.advanceTimersByTimeAsync(HIDDEN_CLAIM_DELAY_MS + 100);
                await run;

                expect(game.notified).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test('claims older than a day are pruned by the next claim', async () => {
            const day = 24 * 3600_000;
            game.store.set('toolasha_local_alertClaims', { 'character-idle:Old:1': Date.now() - 2 * day });
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];

            await queueAlerts.check();

            expect(Object.keys(game.store.get('toolasha_local_alertClaims'))).toHaveLength(1);
        });

        test('a claim won while the setting is turned off is released, and the alert fires once when it is back on', async () => {
            game.snapshots = [snapshot('Alt', { seconds: 60, agoMs: 3600_000 })];
            game.afterClaimWrite = () => {
                game.settings.notifications_otherCharacterIdle = false;
            };

            await queueAlerts.check();

            expect(game.notified).toEqual([]);
            expect(game.store.get('toolasha_local_alertClaims')).toEqual({});
            expect(queueAlerts.announced.has('Alt')).toBe(false);

            game.settings.notifications_otherCharacterIdle = true;
            await queueAlerts.check();
            await queueAlerts.check();

            expect(game.notified).toHaveLength(1);
        });
    });
});
