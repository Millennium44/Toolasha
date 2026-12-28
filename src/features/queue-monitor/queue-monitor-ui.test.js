/** @vitest-environment happy-dom */

/**
 * Tests for the floating Queue Monitor panel.
 *
 * Two things are worth guarding beyond the arithmetic:
 *
 * `initialize()` is not only called once. `character_initialized` fires on a
 * plain WebSocket reconnect to the same character, not only on a character
 * switch — and the entrypoint's own bootstrap path re-runs
 * `featureRegistry.initializeFeatures()` whenever that event's
 * `_isCharacterSwitch` flag is false, which it is on a reconnect just as it is
 * on first load. A feature whose `initialize()` is not idempotent double-arms
 * itself every time that happens; `queue-alerts.js` already guards this the
 * same way, this file did not.
 *
 * And a drag holds document-level `pointermove`/`pointerup` listeners for as
 * long as it lasts. If the panel is torn down mid-drag — the `queueMonitor`
 * setting flipped off while the user is dragging it — those listeners used to
 * survive the panel, each one then reaching into a `this.panel` that had just
 * been set to null.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { timeReadable } from '../../utils/formatters.js';

const game = vi.hoisted(() => ({
    handlers: new Map(),
    snapshots: [],
    hiddenRecord: {},
    failRead: false,
    failWrite: false,
}));

vi.mock('../../core/config.js', () => ({
    default: { Z_FLOATING_PANEL: 1000 },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => {
            if (!game.handlers.has(event)) game.handlers.set(event, new Set());
            game.handlers.get(event).add(handler);
        },
        off: (event, handler) => {
            game.handlers.get(event)?.delete(handler);
        },
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, _store, fallback) => {
            if (key === 'hiddenCharacters') {
                if (game.failRead) throw new Error('read failed');
                return game.hiddenRecord;
            }
            return fallback ?? false;
        }),
        set: vi.fn(),
        update: vi.fn(async (key, mutate) => {
            if (game.failWrite) return null;
            game.hiddenRecord = mutate(game.hiddenRecord, true);
            return { written: true, value: game.hiddenRecord };
        }),
    },
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: vi.fn(),
    clearGeometry: vi.fn(),
    clearSize: vi.fn(),
    restoreGeometry: vi.fn(async () => {}),
}));

vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: vi.fn(),
    unregisterFloatingPanel: vi.fn(),
    bringPanelToFront: vi.fn(),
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

const { default: queueMonitorUI } = await import('./queue-monitor-ui.js');

beforeEach(() => {
    document.body.innerHTML = '';
    game.handlers.clear();
    game.snapshots = [];
    game.hiddenRecord = {};
    game.failRead = false;
    game.failWrite = false;
    vi.useFakeTimers();
});

describe('snapshot freshness', () => {
    test('shows how recently each character snapshot was captured', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 12 * 60 * 1000,
                totalQueueSeconds: 3600,
                hasInfiniteAction: false,
                actions: [{ actionName: 'Milking', estimatedSeconds: 3600, isInfinite: false }],
            },
        ];

        await queueMonitorUI.initialize();

        expect(document.querySelector('.toolasha-qm-age')?.textContent).toBe('Updated 12m ago');
    });

    test('marks old snapshots as stale while retaining their precise age', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 26 * 60 * 60 * 1000,
                totalQueueSeconds: 3600,
                hasInfiniteAction: false,
                actions: [],
            },
        ];

        await queueMonitorUI.initialize();

        expect(document.querySelector('.toolasha-qm-age')?.textContent).toBe('Updated 1d 2h ago · stale');
    });

    test('untimed work ahead of an endless action shows ? not the endless mark', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Fighter',
                timestamp: Date.now() - 3 * 60 * 60 * 1000,
                totalQueueSeconds: 600,
                hasInfiniteAction: true,
                hasUnknownAction: true,
                actions: [
                    { actionName: 'Milking', estimatedSeconds: 600, isInfinite: false, hasMaxCount: true },
                    { actionName: 'Fly', estimatedSeconds: null, isInfinite: false, hasMaxCount: true },
                    { actionName: 'Foraging', estimatedSeconds: null, isInfinite: true, hasMaxCount: false },
                ],
            },
        ];

        await queueMonitorUI.initialize();

        const body = document.body.textContent;
        expect(body).toContain('?');
        expect(body).not.toContain('∞');
    });

    test('an endless-only queue still shows the endless mark', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 3 * 60 * 60 * 1000,
                totalQueueSeconds: 0,
                hasInfiniteAction: true,
                hasUnknownAction: false,
                actions: [{ actionName: 'Milking', estimatedSeconds: null, isInfinite: true }],
            },
        ];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).toContain('∞');
    });

    test('a queue with untimed counted work is never shown as done', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Fighter',
                timestamp: Date.now() - 3 * 60 * 60 * 1000,
                totalQueueSeconds: 600,
                hasInfiniteAction: false,
                hasUnknownAction: true,
                actions: [
                    { actionName: 'Milking', estimatedSeconds: 600, isInfinite: false, hasMaxCount: true },
                    { actionName: 'Fly', estimatedSeconds: null, isInfinite: false, hasMaxCount: true },
                ],
            },
        ];

        await queueMonitorUI.initialize();

        const body = document.body.textContent;
        expect(body).toContain('?');
        expect(body).not.toContain('Done');
    });

    test('a queue whose only action has no game data is not shown as Idle', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 60 * 1000,
                totalQueueSeconds: 0,
                hasInfiniteAction: false,
                hasUnknownAction: true,
                actions: [
                    {
                        actionName: '/actions/mystery/x',
                        estimatedSeconds: null,
                        isInfinite: false,
                        hasMaxCount: true,
                        currentCount: 0,
                        maxCount: 10,
                    },
                ],
            },
        ];

        await queueMonitorUI.initialize();

        const body = document.body.textContent;
        expect(body).not.toContain('Idle');
        expect(body).toContain('?');
    });

    test('an empty action list that still flags unknown work is not Idle', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 60 * 1000,
                totalQueueSeconds: 0,
                hasInfiniteAction: false,
                hasUnknownAction: true,
                actions: [],
            },
        ];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).not.toContain('Idle');
    });

    test('a mixed queue with an untimed placeholder still shows a lower bound', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now(),
                totalQueueSeconds: 3600,
                hasInfiniteAction: false,
                hasUnknownAction: true,
                actions: [
                    { actionName: 'Milking', estimatedSeconds: 3600, isInfinite: false, hasMaxCount: true },
                    { actionName: '/actions/mystery/x', estimatedSeconds: null, isInfinite: false, hasMaxCount: true },
                ],
            },
        ];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).toContain('≥ 1h');
    });

    const mixedSnapshot = (actions, total) => ({
        characterId: 'other',
        characterName: 'Alt Cow',
        timestamp: Date.now() - 30 * 60 * 1000,
        totalQueueSeconds: total,
        hasInfiniteAction: false,
        hasUnknownAction: true,
        actions,
    });
    const fight = { actionName: 'Fight', estimatedSeconds: null, isInfinite: false, hasMaxCount: true };
    const gather = (s) => ({ actionName: 'Gather', estimatedSeconds: s, isInfinite: false, hasMaxCount: true });

    test('once an untimed fight is running, the timed work behind it is a shrinking lower bound', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [mixedSnapshot([fight, gather(3600)], 3600)];

        await queueMonitorUI.initialize();

        // 30 min elapsed of 1 h of known work behind the fight
        expect(document.body.textContent).toContain('≥ 30m 00s');
        expect(document.body.textContent).not.toContain('Done');
        expect(document.body.textContent).not.toContain('Idle');
    });

    test('a lower bound that has shrunk to zero reads ?, grey, never Done or Idle', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [mixedSnapshot([fight, gather(600)], 600)];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).toContain('?');
        expect(document.body.textContent).not.toContain('≥');
        expect(document.body.textContent).not.toContain('Done');
        expect(document.body.textContent).not.toContain('Idle');
        expect(document.querySelector('[data-char-id="other"] span').style.background).toBe('#666');
    });

    test('timed work ahead of the untimed row still counts down, with the tail behind it whole', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        // 30 min elapsed of a 1 h prefix: 30 min left, plus the 1 h after the fight
        game.snapshots = [mixedSnapshot([gather(3600), fight, gather(3600)], 7200)];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).toContain('≥ 1h 30m');
    });

    test('past the timed prefix before the untimed row, the countdown continues as a lower bound', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        // 30 min elapsed: the 20 min of timed work before the fight is gone and the fight is running
        game.snapshots = [mixedSnapshot([gather(1200), fight, gather(3600)], 4800)];

        await queueMonitorUI.initialize();

        // 4800 s of known work minus 30 min elapsed
        expect(document.body.textContent).toContain('≥ 50m 00s');
        expect(document.body.textContent).not.toContain('Done');
    });

    test('the expanded rows behind a running untimed row say ? instead of a full length', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [mixedSnapshot([gather(1200), fight, gather(3600)], 4800)];
        await queueMonitorUI.initialize();
        queueMonitorUI._expandedChars.add('other');
        queueMonitorUI._updateDisplay();

        const text = document.body.textContent;
        expect(text).toContain('Done');
        expect(text).not.toContain('1h');
    });

    test('an all-timed queue still burns down by the full elapsed time', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [{ ...mixedSnapshot([gather(3600)], 3600), hasUnknownAction: false }];

        await queueMonitorUI.initialize();

        expect(document.body.textContent).toContain('30m');
        expect(document.body.textContent).not.toContain('≥');
    });
});

describe('the folded header status line', () => {
    const snap = (id, name, actions) => ({
        characterId: id,
        characterName: name,
        timestamp: Date.now() - 60 * 1000,
        totalQueueSeconds: actions.length ? 7200 : 0,
        hasInfiniteAction: false,
        actions,
    });
    const busy = [{ actionName: 'Milking', estimatedSeconds: 7200, isInfinite: false }];
    const line = () => document.querySelector('#toolasha-qm-status');
    const fold = () => document.querySelector('#toolasha-qm-toggle').click();

    test('counts the idle characters while folded, and hides while expanded', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [snap(1, 'A', busy), snap(2, 'B', []), snap(3, 'C', [])];
        await queueMonitorUI.initialize();
        expect(line().style.display).toBe('none');
        fold();
        expect(line().textContent).toBe('2 of 3 idle');
        expect(line().style.display).not.toBe('none');
        fold();
        expect(line().style.display).toBe('none');
        expect(document.body.textContent).not.toContain('could not be drawn');
    });

    test('says all busy, and says there are no characters when none is listed', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [snap(1, 'A', busy)];
        await queueMonitorUI.initialize();
        fold();
        expect(line().textContent).toBe('All 1 busy');
        game.snapshots = [];
        queueMonitorUI._updateDisplay();
        expect(line().textContent).toBe('No other characters');
    });

    test('a throwing read shows nothing', async () => {
        game.snapshots = [snap(1, 'A', busy)];
        await queueMonitorUI.initialize();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(queueMonitorUI, '_minimizedSummary').mockImplementation(() => {
            throw new Error('boom');
        });
        fold();
        expect(line().style.display).toBe('none');
        errors.mockRestore();
    });
});

afterEach(() => {
    queueMonitorUI.disable();
    vi.useRealTimers();
});

describe('the offline hour cap', () => {
    const HOUR = 3600;
    const capped = (agoHours, extra = {}) => ({
        characterId: 'other',
        characterName: 'Alt Cow',
        timestamp: Date.now() - agoHours * HOUR * 1000,
        totalQueueSeconds: 30 * HOUR,
        hasInfiniteAction: false,
        hasUnknownAction: false,
        offlineHourCap: 20,
        actions: [
            { actionName: 'Milking', estimatedSeconds: 10 * HOUR, isInfinite: false, hasMaxCount: false },
            { actionName: 'Foraging', estimatedSeconds: 20 * HOUR, isInfinite: false, hasMaxCount: false },
        ],
        ...extra,
    });

    beforeEach(() => {
        queueMonitorUI._expandedChars.clear();
    });

    test('past the cap the queue reads stopped at the offline limit, red, not Done', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(25)];
        await queueMonitorUI.initialize();
        const text = document.body.textContent;
        expect(text).toContain('Offline limit');
        expect(text).not.toContain('Done');
        expect(document.body.innerHTML).toContain('#e74c3c');
    });

    test('before the cap the time left counts down to the cap, not to the end of the work', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(18)];
        await queueMonitorUI.initialize();
        expect(document.body.textContent).toContain('2h');
        expect(document.body.textContent).not.toContain('12h');
    });

    test('the expanded rows stop at the cap: the row it cut keeps the work left', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(25)];
        await queueMonitorUI.initialize();
        queueMonitorUI._expandedChars.add('other');
        queueMonitorUI._updateDisplay();
        const text = document.body.textContent;
        // 20h run: Milking done, Foraging 10 of its 20 hours
        expect(text).toContain('Done');
        expect(text).toContain('10h');
    });

    test('a later look at the unchanged queue moves the cap later', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(20.5)];
        game.seen = { other: Date.now() - 19 * HOUR * 1000 };
        await queueMonitorUI.initialize();
        expect(document.body.textContent).not.toContain('Offline limit');
        game.seen = undefined;
    });

    test('without queue snapshot sync the cap is not applied: the work keeps counting', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(25)];
        game.capTrusted = false;
        await queueMonitorUI.initialize();
        game.capTrusted = undefined;
        expect(document.body.textContent).toContain('5h');
        expect(document.body.textContent).not.toContain('Offline limit');
    });

    test('without the field a long queue keeps counting the work, as before', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [capped(25, { offlineHourCap: undefined })];
        await queueMonitorUI.initialize();
        expect(document.body.textContent).toContain('5h');
        expect(document.body.textContent).not.toContain('Offline limit');
    });
});

describe('other tabs', () => {
    test('each tick re-reads the stored snapshots, so a character played in another tab reads fresh', async () => {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 'other',
                characterName: 'Alt Cow',
                timestamp: Date.now() - 18 * 24 * 60 * 60 * 1000,
                totalQueueSeconds: 0,
                hasInfiniteAction: true,
                actions: [{ actionName: 'Milking', isInfinite: true }],
            },
        ];
        game.refreshes = 0;
        await queueMonitorUI.initialize();
        expect(document.querySelector('.toolasha-qm-age')?.textContent).toContain('stale');

        // The other tab writes its entry; the next tick reads it
        game.snapshots = [{ ...game.snapshots[0], timestamp: Date.now() }];
        await vi.advanceTimersByTimeAsync(30_000);

        expect(game.refreshes).toBe(1);
        expect(document.querySelector('.toolasha-qm-age')?.textContent).not.toContain('stale');
    });
});

describe('initialize is idempotent', () => {
    test('a second initialize() without a disable() in between arms nothing new', async () => {
        await queueMonitorUI.initialize();
        const intervalCountAfterFirst = vi.getTimerCount();
        const listenersAfterFirst = game.handlers.get('character_initialized')?.size ?? 0;

        await queueMonitorUI.initialize();

        expect(vi.getTimerCount()).toBe(intervalCountAfterFirst);
        expect(game.handlers.get('character_initialized')?.size ?? 0).toBe(listenersAfterFirst);
        expect(listenersAfterFirst).toBe(1);
    });

    test('disable then initialize re-arms exactly one interval and one listener', async () => {
        await queueMonitorUI.initialize();
        queueMonitorUI.disable();
        await queueMonitorUI.initialize();

        expect(game.handlers.get('character_initialized')?.size ?? 0).toBe(1);
    });
});

describe('a drag torn down mid-gesture', () => {
    test('disable() removes the document-level drag listeners instead of leaking them', async () => {
        await queueMonitorUI.initialize();

        const header = document.querySelector('#toolasha-queue-monitor > div');
        header.dispatchEvent(new window.PointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true }));

        // The panel is mid-drag: disable it out from under the gesture, the
        // way switching the `queueMonitor` setting off would.
        expect(() => queueMonitorUI.disable()).not.toThrow();

        // A move that arrives after teardown must not throw reaching into the
        // now-null panel, and the panel element itself must be gone.
        expect(() =>
            document.dispatchEvent(new window.PointerEvent('pointermove', { clientX: 50, clientY: 50 }))
        ).not.toThrow();
        expect(document.querySelector('#toolasha-queue-monitor')).toBeNull();
    });
});

describe('hiding a character from the list', () => {
    const snapshot = (id, name, timestamp = Date.now() - 60 * 60 * 1000) => ({
        characterId: id,
        characterName: name,
        timestamp,
        totalQueueSeconds: 0,
        hasInfiniteAction: false,
        actions: [],
    });
    const press = async (selector) => {
        document.querySelector(selector).click();
        await vi.advanceTimersByTimeAsync(0);
    };

    test('the question takes a line of its own, only on the row asked about', async () => {
        game.snapshots = [snapshot(7, 'Alt Cow'), snapshot(8, 'Other Cow')];
        await queueMonitorUI.initialize();

        await press('[data-qm-hide="7"]');

        const question = document.querySelector('[data-qm-hide-yes="7"]').parentElement;
        expect(question.style.flexBasis).toBe('100%');
        expect(question.style.whiteSpace).toBe('');
        expect(document.querySelector('[data-char-id="7"]').style.flexWrap).toBe('wrap');
        expect(document.querySelector('[data-char-id="8"]').style.flexWrap).toBe('');
        await press('[data-qm-hide-no="7"]');
    });

    test('takes two presses; "No" hides nothing and the history is kept', async () => {
        game.snapshots = [snapshot(7, 'Alt Cow'), snapshot(8, 'Other Cow')];
        await queueMonitorUI.initialize();

        await press('[data-qm-hide="7"]');
        expect(document.body.textContent).toContain('History is kept');
        await press('[data-qm-hide-no="7"]');
        expect(game.hiddenRecord).toEqual({});
        expect(document.body.textContent).toContain('Alt Cow');

        await press('[data-qm-hide="7"]');
        await press('[data-qm-hide-yes="7"]');
        expect(Object.keys(game.hiddenRecord)).toEqual(['7']);
        expect(document.body.textContent).not.toContain('Alt Cow');
        expect(document.body.textContent).toContain('Other Cow');
        expect(document.body.textContent).toContain('1 hidden');
        // Nothing was deleted from the snapshots
        expect(game.snapshots).toHaveLength(2);
    });

    test('Show brings every hidden character back', async () => {
        game.snapshots = [snapshot(7, 'Alt Cow'), snapshot(8, 'Other Cow')];
        game.hiddenRecord = { 7: Date.now(), 8: Date.now() };
        await queueMonitorUI.initialize();
        await vi.advanceTimersByTimeAsync(0);
        expect(document.body.textContent).toContain('2 hidden');

        await press('[data-qm-show-hidden]');
        expect(game.hiddenRecord).toEqual({});
        expect(document.body.textContent).toContain('Alt Cow');
        expect(document.body.textContent).toContain('Other Cow');
        expect(document.body.textContent).not.toContain('hidden');
    });

    test('a character played since is listed again by itself', async () => {
        const hiddenAt = Date.now() - 30 * 60 * 1000;
        game.hiddenRecord = { 7: hiddenAt };
        game.snapshots = [snapshot(7, 'Alt Cow', hiddenAt + 60_000)];
        await queueMonitorUI.initialize();
        await vi.advanceTimersByTimeAsync(0);

        expect(document.body.textContent).toContain('Alt Cow');
    });

    test('a character played since with an unchanged queue is listed again (only the look is newer)', async () => {
        const hiddenAt = Date.now() - 30 * 60 * 1000;
        game.hiddenRecord = { 7: hiddenAt };
        game.snapshots = [snapshot(7, 'Alt Cow', hiddenAt - 3 * 60 * 60 * 1000)];
        game.seen = { 7: hiddenAt + 60_000 };
        await queueMonitorUI.initialize();
        await vi.advanceTimersByTimeAsync(0);

        expect(document.body.textContent).toContain('Alt Cow');
    });

    test('a row a sync pull wrote, with old activity, stays hidden', async () => {
        const hiddenAt = Date.now() - 30 * 60 * 1000;
        game.hiddenRecord = { 7: hiddenAt };
        // Written just now by a pull, but the snapshot itself and this device's last look are from before it
        // was hidden (a pull never records a look)
        game.snapshots = [snapshot(7, 'Alt Cow', hiddenAt - 3 * 60 * 60 * 1000)];
        game.seen = { 7: hiddenAt - 60_000 };
        await queueMonitorUI.initialize();
        await vi.advanceTimersByTimeAsync(0);

        expect(document.body.textContent).not.toContain('Alt Cow');
        expect(document.body.textContent).toContain('1 hidden');
    });

    test('a failed read of the record shows everyone', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        game.failRead = true;
        game.hiddenRecord = { 7: Date.now() };
        game.snapshots = [snapshot(7, 'Alt Cow')];
        await queueMonitorUI.initialize();
        await vi.advanceTimersByTimeAsync(0);

        expect(document.body.textContent).toContain('Alt Cow');
    });

    test('a failed write changes nothing on screen', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        game.failWrite = true;
        game.snapshots = [snapshot(7, 'Alt Cow')];
        await queueMonitorUI.initialize();

        await press('[data-qm-hide="7"]');
        await press('[data-qm-hide-yes="7"]');

        expect(document.body.textContent).toContain('Alt Cow');
        expect(document.body.textContent).not.toContain('hidden');
    });

    test('pressing the button does not expand the row', async () => {
        game.snapshots = [{ ...snapshot(7, 'Alt Cow'), actions: [{ actionName: 'Milking', estimatedSeconds: 60 }] }];
        await queueMonitorUI.initialize();
        await press('[data-qm-hide="7"]');
        expect(document.body.textContent).not.toContain('Milking');
    });
});

describe('an enhancing run past its estimate', () => {
    async function show(longestSeconds, hoursAgo) {
        vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
        game.snapshots = [
            {
                characterId: 7,
                characterName: 'Alt Cow',
                timestamp: Date.now() - hoursAgo * 3_600_000,
                totalQueueSeconds: 3600,
                hasInfiniteAction: false,
                hasUnknownAction: false,
                actions: [
                    {
                        actionName: 'Enhance',
                        hasMaxCount: false,
                        estimatedSeconds: 3600,
                        isInfinite: false,
                        longestSeconds,
                    },
                ],
            },
        ];
        queueMonitorUI._expandedChars.add('7');
        await queueMonitorUI.initialize();
        return document.body.textContent;
    }

    afterEach(() => {
        queueMonitorUI._expandedChars.clear();
        queueMonitorUI.disable();
    });

    test('says so instead of Done, and does not count as idle', async () => {
        const text = await show(null, 2);

        expect(text).not.toContain('Done');
        // On the character and on the row
        expect(text.match(/Past estimate/g)).toHaveLength(2);
        expect(queueMonitorUI._idleCount.idle).toBe(0);
    });

    test('says how much longer it can run at most, on hover and on the row', async () => {
        const text = await show(30 * 3600, 2);
        const badge = [...document.querySelectorAll('[title]')].find((el) => el.textContent === 'Past estimate');

        expect(badge.title).toContain(`up to ${timeReadable(28 * 3600)} more`);
        expect(text).toContain(`Past estimate, up to ${timeReadable(28 * 3600)} more`);
        document.body.innerHTML = '';
        queueMonitorUI.disable();
        expect(await show(null, 2)).toContain('Past estimate, no upper limit');
    });

    test('past three averages says probably done, and counts as idle', async () => {
        const text = await show(null, 4);

        expect(text).not.toContain('Past estimate');
        // On the character and on the row
        expect(text.match(/Probably done/g)).toHaveLength(2);
        expect(queueMonitorUI._idleCount.idle).toBe(1);
    });

    test('is Done once even its longest run would have ended', async () => {
        const text = await show(5400, 2);

        expect(text).not.toContain('Past estimate');
        expect(text).toContain('Done');
        expect(queueMonitorUI._idleCount.idle).toBe(1);
    });
});
