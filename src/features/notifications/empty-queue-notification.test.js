import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    thresholds: '',
    actions: [],
    wsHandlers: {},
    dmHandlers: {},
    notified: [],
    fired: true,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => (key === 'notifiQueueThresholds' ? game.thresholds : game.setting) },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.actions,
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('./notification-service.js', () => ({
    default: {
        notify: (key, message) => {
            game.notified.push({ key, message });
            return { fired: game.fired };
        },
    },
}));

const mod = await import('./empty-queue-notification.js');
const emptyQueueNotification = mod.default;
const { parseQueueThresholds } = mod;

describe('empty queue notification', () => {
    beforeEach(async () => {
        game.setting = true;
        game.thresholds = '';
        game.actions = [];
        game.wsHandlers = {};
        game.dmHandlers = {};
        game.notified = [];
        game.fired = true;
        emptyQueueNotification.disable();
        await emptyQueueNotification.initialize();
    });

    test('disabled by setting, initialize wires nothing', async () => {
        emptyQueueNotification.disable();
        game.setting = false;
        await emptyQueueNotification.initialize();

        expect(game.wsHandlers.actions_updated).toBeUndefined();
    });

    test('notifies exactly on the not-empty-to-empty transition', () => {
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(0);

        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toEqual([{ key: 'empty-queue', message: 'Your action queue is empty!' }]);
    });

    test('a queue refilled while offline: the first empty after the reconnect is announced again', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(1);

        // Refilled elsewhere while the tab was away; only the login payload says so
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.init_character_data({ characterActions: game.actions });

        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(2);
    });

    test('a queue that ran out while offline is announced once the reconnect data is installed', () => {
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.actions_updated({});

        game.wsHandlers.init_character_data({ characterActions: [] });
        game.actions = [];
        game.dmHandlers.character_initialized({});
        game.dmHandlers.character_initialized({});

        expect(game.notified).toEqual([{ key: 'empty-queue', message: 'Your action queue is empty!' }]);
    });

    test('a reconnect into a still-empty queue does not repeat the announcement', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        game.wsHandlers.init_character_data({ characterActions: [] });
        game.dmHandlers.character_initialized({});
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(1);
    });

    test('refilling while the notice is switched off does not leave it silenced once switched on', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(1);

        game.setting = false;
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.actions_updated({});

        game.setting = true;
        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(2);
    });

    test('staying empty across multiple updates only notifies once', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        game.wsHandlers.actions_updated({});
        game.wsHandlers.actions_updated({});

        expect(game.notified).toHaveLength(1);
    });

    test('starting already empty notifies on the very first update', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});

        expect(game.notified).toHaveLength(1);
    });

    test('refilling the queue and emptying it again notifies a second time', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.actions_updated({});
        game.actions = [];
        game.wsHandlers.actions_updated({});

        expect(game.notified).toHaveLength(2);
    });

    test('a notice that reached no channel is retried on the next update, not lost for the session', () => {
        game.fired = false;
        game.actions = [{ actionHrid: '/actions/foraging/x' }];
        game.wsHandlers.actions_updated({});

        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(1);

        // Still empty, still nothing delivered — the transition flag must not
        // have been marked seen for a notice nobody saw
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(2);

        game.fired = true;
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(3);

        // Delivered: further updates on the same empty queue are the ordinary
        // one-notification-per-emptying case again
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(3);
    });

    test('the setting is re-checked per event, not only at initialize', () => {
        game.setting = false;
        game.actions = [];
        game.wsHandlers.actions_updated({});

        expect(game.notified).toHaveLength(0);
    });

    test('a character switch tears down listeners and resets the empty-state flag', () => {
        game.actions = [];
        game.wsHandlers.actions_updated({});
        expect(game.notified).toHaveLength(1);

        game.dmHandlers.character_switching();

        expect(game.wsHandlers.actions_updated).toBeUndefined();
        expect(game.dmHandlers.character_switching).toBeUndefined();
    });

    describe('queue count thresholds', () => {
        const q = (n) => Array.from({ length: n }, (_, i) => ({ actionHrid: `/actions/a/${i}` }));
        const start = async (thresholds, count, empty = false) => {
            emptyQueueNotification.disable();
            game.setting = empty;
            game.thresholds = thresholds;
            game.actions = q(count);
            game.notified = [];
            await emptyQueueNotification.initialize();
        };
        const update = (n) => {
            game.actions = q(n);
            game.wsHandlers.actions_updated({});
        };

        test('parsing drops blanks, non-integers, negatives, zero and duplicates', () => {
            expect(parseQueueThresholds(' 10, 5,,x,-3,2.5,0,5, 07 ')).toEqual([5, 7, 10]);
            expect(parseQueueThresholds(undefined)).toEqual([]);
        });

        test('fires once when the count falls to a threshold, with the current count', async () => {
            await start('5', 8);
            update(6);
            expect(game.notified).toHaveLength(0);
            update(5);
            expect(game.notified).toEqual([
                { key: 'queue-threshold', message: 'Your action queue is down to 5 actions.' },
            ]);
            update(4);
            expect(game.notified).toHaveLength(1);
        });

        test('crossing several thresholds in one update gives one notice; going back up re-arms', async () => {
            await start('5,4', 6);
            update(3);
            expect(game.notified).toHaveLength(1);
            update(8);
            update(4);
            expect(game.notified).toHaveLength(2);
        });

        test('stands alone, without the empty queue setting, and never alerts at 0 for a 0 entry', async () => {
            await start('0,3', 4);
            update(0);
            expect(game.notified).toEqual([
                { key: 'queue-threshold', message: 'Your action queue is down to 0 actions.' },
            ]);
        });

        test('with both on, emptying through a threshold gives only the empty-queue notice', async () => {
            await start('1,5', 6, true);
            update(0);
            expect(game.notified.map((n) => n.key)).toEqual(['empty-queue']);
            update(4);
            update(1);
            expect(game.notified.map((n) => n.key)).toEqual(['empty-queue', 'queue-threshold']);
        });

        test('a login or reconnect reseeds: a shorter or longer queue is not a drop', async () => {
            await start('5', 9);
            game.wsHandlers.init_character_data({ characterActions: q(3) });
            update(3);
            update(2);
            expect(game.notified).toHaveLength(0);
            game.wsHandlers.init_character_data({ characterActions: q(9) });
            update(5);
            expect(game.notified).toHaveLength(1);
        });

        test('a queue not yet loaded is not low: no seed means no alert', async () => {
            await start('5', 9);
            game.wsHandlers.init_character_data({});
            update(2);
            expect(game.notified).toHaveLength(0);
            update(1);
            expect(game.notified).toHaveLength(0);
        });

        test('clearing the setting mid-session stops it, and re-enabling does not alert on a stale length', async () => {
            await start('5', 8);
            game.thresholds = '';
            update(9);
            game.thresholds = '5';
            update(4);
            expect(game.notified).toHaveLength(1);
        });

        test('a character switch tears it down', async () => {
            await start('5', 8);
            game.dmHandlers.character_switching();
            expect(game.wsHandlers.actions_updated).toBeUndefined();
            expect(game.wsHandlers.init_character_data).toBeUndefined();
        });

        test('an undelivered notice is retried on the next update', async () => {
            await start('5', 8);
            game.fired = false;
            update(5);
            update(5);
            expect(game.notified).toHaveLength(2);
            game.fired = true;
            update(5);
            update(5);
            expect(game.notified).toHaveLength(3);
        });

        test('a field of only ignored entries still wires up, so correcting it later works without a reload', async () => {
            await start('0', 8);
            expect(game.wsHandlers.actions_updated).toBeDefined();
            game.thresholds = '5';
            update(5);
            expect(game.notified).toEqual([
                { key: 'queue-threshold', message: 'Your action queue is down to 5 actions.' },
            ]);
        });

        test('nothing is wired when both settings are off', async () => {
            emptyQueueNotification.disable();
            game.setting = false;
            game.thresholds = '';
            await emptyQueueNotification.initialize();
            expect(game.wsHandlers.actions_updated).toBeUndefined();
        });
    });
});
