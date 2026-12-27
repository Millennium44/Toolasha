/**
 * Tests for Feature Registry
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
    isCharacterSwitching: false,
    enabledFeatures: new Set(),
    settings: {},
    currentCharacterId: null,
    handlers: {},
    calls: [],
    anySettingListeners: [],
    settingsLoadedListeners: [],
}));

vi.mock('./config.js', () => ({
    default: {
        isFeatureEnabled: (key) => state.enabledFeatures.has(key),
        getSetting: (key) => state.settings[key] ?? false,
        clearSettingsCache: () => state.calls.push('clearCache'),
        loadSettings: async () => state.calls.push('loadSettings'),
        applyColorSettings: () => state.calls.push('applyColors'),
        onAnySettingChange: (callback) => {
            state.anySettingListeners.push(callback);
            return () => {
                state.anySettingListeners = state.anySettingListeners.filter((cb) => cb !== callback);
            };
        },
        onSettingsLoaded: (callback) => {
            state.settingsLoadedListeners.push(callback);
            return () => {
                state.settingsLoadedListeners = state.settingsLoadedListeners.filter((cb) => cb !== callback);
            };
        },
    },
}));

vi.mock('./data-manager.js', () => ({
    default: {
        getIsCharacterSwitching: () => state.isCharacterSwitching,
        getCurrentCharacterId: () => state.currentCharacterId,
        on: (event, handler) => {
            state.handlers[event] = handler;
        },
    },
}));

vi.mock('../utils/performance-monitor.js', () => ({
    default: {
        mark: vi.fn(),
        sinceBoot: () => 0,
        snapshot: vi.fn(),
    },
}));

const featureRegistry = (await import('./feature-registry.js')).default;

beforeEach(() => {
    state.isCharacterSwitching = false;
    state.enabledFeatures = new Set();
    state.settings = {};
    state.currentCharacterId = null;
    state.handlers = {};
    state.calls = [];
    state.anySettingListeners = [];
    state.settingsLoadedListeners = [];
    featureRegistry.replaceFeatures([]);
});

describe('initializeFeatures', () => {
    test('returns [] immediately during a character switch', async () => {
        state.isCharacterSwitching = true;
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: vi.fn() }]);
        const errors = await featureRegistry.initializeFeatures();
        expect(errors).toEqual([]);
        expect(featureRegistry.getFeature('a').initialize).not.toHaveBeenCalled();
    });

    test('skips features that are not enabled', async () => {
        const initialize = vi.fn();
        featureRegistry.replaceFeatures([{ key: 'disabled', name: 'Disabled', initialize }]);
        await featureRegistry.initializeFeatures();
        expect(initialize).not.toHaveBeenCalled();
    });

    test('initializes enabled features', async () => {
        state.enabledFeatures.add('enabled');
        const initialize = vi.fn();
        featureRegistry.replaceFeatures([{ key: 'enabled', name: 'Enabled', initialize }]);
        await featureRegistry.initializeFeatures();
        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('uses customCheck instead of config when provided', async () => {
        const initialize = vi.fn();
        featureRegistry.replaceFeatures([{ key: 'custom', name: 'Custom', initialize, customCheck: () => true }]);
        await featureRegistry.initializeFeatures();
        expect(initialize).toHaveBeenCalledTimes(1);
    });

    describe('setting: the gate derived from schema ids', () => {
        const run = async (entry) => {
            const initialize = vi.fn();
            featureRegistry.replaceFeatures([{ key: 'gated', name: 'Gated', initialize, ...entry }]);
            await featureRegistry.initializeFeatures();
            return initialize.mock.calls.length;
        };

        test('a single id opens the gate when that setting is on, and ignores the key switch', async () => {
            state.enabledFeatures.add('gated');
            expect(await run({ setting: 'a' })).toBe(0);
            state.settings.a = true;
            expect(await run({ setting: 'a' })).toBe(1);
        });

        test('an array opens the gate when any one id is on, and only then', async () => {
            expect(await run({ setting: ['a', 'b'] })).toBe(0);
            state.settings.b = true;
            expect(await run({ setting: ['a', 'b'] })).toBe(1);
            state.settings = { a: true };
            expect(await run({ setting: ['a', 'b'] })).toBe(1);
        });

        test('customCheck wins when both are given', async () => {
            state.settings.a = true;
            expect(await run({ setting: 'a', customCheck: () => false })).toBe(0);
        });
    });

    test('collects an error entry when a feature initializer throws, and continues to the next feature', async () => {
        state.enabledFeatures.add('broken');
        state.enabledFeatures.add('fine');
        const fineInit = vi.fn();
        featureRegistry.replaceFeatures([
            {
                key: 'broken',
                name: 'Broken',
                initialize: () => {
                    throw new Error('init failed');
                },
            },
            { key: 'fine', name: 'Fine', initialize: fineInit },
        ]);

        const errors = await featureRegistry.initializeFeatures();

        expect(errors).toHaveLength(1);
        expect(errors[0]).toEqual({ key: 'broken', name: 'Broken', reason: 'Initialization threw: init failed' });
        expect(fineInit).toHaveBeenCalledTimes(1);
    });

    test('awaits a rejecting async initializer and reports it as failed', async () => {
        state.enabledFeatures.add('rejects');
        featureRegistry.replaceFeatures([
            {
                key: 'rejects',
                name: 'Rejects',
                initialize: async () => {
                    throw new Error('async fail');
                },
            },
        ]);

        const errors = await featureRegistry.initializeFeatures();
        expect(errors[0].reason).toBe('Initialization threw: async fail');
    });
});

describe('concurrent features do not serialize', () => {
    /** A feature whose initialize parks on a promise the test resolves by hand. */
    function slowFeature(key, concurrent = true) {
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const startedAt = [];
        return {
            release,
            startedAt,
            entry: {
                key,
                name: key,
                concurrent,
                initialize: async () => {
                    startedAt.push(true);
                    await held;
                },
            },
        };
    }

    test('every enabled feature is started before any of them is waited on', async () => {
        // The point of the change: six features each parked on a storage read
        // used to cost the sum of those reads. Nothing here resolves until all
        // three have started, so this deadlocks if the loop awaits one at a time.
        const a = slowFeature('a');
        const b = slowFeature('b');
        const c = slowFeature('c');
        for (const key of ['a', 'b', 'c']) state.enabledFeatures.add(key);
        featureRegistry.replaceFeatures([a.entry, b.entry, c.entry]);

        const done = featureRegistry.initializeFeatures();
        await Promise.resolve();

        expect([a.startedAt.length, b.startedAt.length, c.startedAt.length]).toEqual([1, 1, 1]);

        a.release();
        b.release();
        c.release();
        await expect(done).resolves.toEqual([]);
    });

    test('a slow feature still holds up the resolve, so callers see a finished startup', async () => {
        const slow = slowFeature('slow');
        state.enabledFeatures.add('slow');
        featureRegistry.replaceFeatures([slow.entry]);

        let settled = false;
        const done = featureRegistry.initializeFeatures().then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        slow.release();
        await done;
        expect(settled).toBe(true);
    });

    test('a feature that has not opted in is still awaited before the next one starts', async () => {
        // Serial init is load-bearing where features race for the same endpoint
        // or inject into the same container, so overlapping is opt-in.
        const blocking = slowFeature('blocking', false);
        const behind = slowFeature('behind');
        state.enabledFeatures.add('blocking');
        state.enabledFeatures.add('behind');
        featureRegistry.replaceFeatures([blocking.entry, behind.entry]);

        const done = featureRegistry.initializeFeatures();
        await Promise.resolve();
        expect(behind.startedAt).toHaveLength(0);

        blocking.release();
        await vi.waitFor(() => expect(behind.startedAt).toHaveLength(1));
        behind.release();
        await done;
    });

    test('the synchronous half of each initializer still runs in registry order', async () => {
        // Ordering is what makes this safe: only the waiting overlaps.
        const order = [];
        for (const key of ['first', 'second', 'third']) state.enabledFeatures.add(key);
        featureRegistry.replaceFeatures([
            {
                key: 'first',
                name: 'First',
                concurrent: true,
                initialize: async () => {
                    order.push('first');
                    await Promise.resolve();
                    order.push('first:after');
                },
            },
            { key: 'second', name: 'Second', initialize: () => order.push('second') },
            {
                key: 'third',
                name: 'Third',
                concurrent: true,
                initialize: async () => {
                    order.push('third');
                },
            },
        ]);

        await featureRegistry.initializeFeatures();
        expect(order.slice(0, 3)).toEqual(['first', 'second', 'third']);
        expect(order).toContain('first:after');
    });

    test('a rejection from one feature does not stop the others from finishing', async () => {
        state.enabledFeatures.add('boom');
        state.enabledFeatures.add('ok');
        const okInit = vi.fn(async () => {});
        featureRegistry.replaceFeatures([
            {
                key: 'boom',
                name: 'Boom',
                concurrent: true,
                initialize: async () => {
                    throw new Error('nope');
                },
            },
            { key: 'ok', name: 'Ok', initialize: okInit },
        ]);

        const errors = await featureRegistry.initializeFeatures();
        expect(errors).toEqual([{ key: 'boom', name: 'Boom', reason: 'Initialization threw: nope' }]);
        expect(okInit).toHaveBeenCalledTimes(1);
    });

    test('failures come back in registry order however the promises settle', async () => {
        for (const key of ['early', 'late']) state.enabledFeatures.add(key);
        featureRegistry.replaceFeatures([
            {
                key: 'early',
                name: 'Early',
                concurrent: true,
                initialize: async () => {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    throw new Error('slow failure');
                },
            },
            {
                key: 'late',
                name: 'Late',
                concurrent: true,
                initialize: async () => {
                    throw new Error('fast failure');
                },
            },
        ]);

        const errors = await featureRegistry.initializeFeatures();
        expect(errors.map((error) => error.key)).toEqual(['early', 'late']);
    });
});

describe('getFeature / getAllFeatures / getFeaturesByCategory', () => {
    test('getFeature returns null for an unknown key', () => {
        expect(featureRegistry.getFeature('nonexistent')).toBeNull();
    });

    test('getFeature finds a registered feature by key', () => {
        featureRegistry.replaceFeatures([{ key: 'x', name: 'X', initialize: () => {} }]);
        expect(featureRegistry.getFeature('x').name).toBe('X');
    });

    test('getAllFeatures returns a copy, not the live array', () => {
        featureRegistry.replaceFeatures([{ key: 'x', name: 'X', initialize: () => {} }]);
        const list = featureRegistry.getAllFeatures();
        list.push({ key: 'y' });
        expect(featureRegistry.getAllFeatures()).toHaveLength(1);
    });

    test('getFeaturesByCategory filters by category', () => {
        featureRegistry.replaceFeatures([
            { key: 'a', name: 'A', category: 'market', initialize: () => {} },
            { key: 'b', name: 'B', category: 'combat', initialize: () => {} },
        ]);
        expect(featureRegistry.getFeaturesByCategory('market')).toHaveLength(1);
        expect(featureRegistry.getFeaturesByCategory('market')[0].key).toBe('a');
    });
});

describe('checkFeatureHealth — a throwing customCheck does not kill the pass', () => {
    test('a registry with one throwing customCheck still health-checks the rest', () => {
        state.enabledFeatures.add('fine');
        featureRegistry.replaceFeatures([
            {
                key: 'broken',
                name: 'Broken',
                initialize: () => {},
                healthCheck: () => false,
                customCheck: () => {
                    throw new Error('customCheck boom');
                },
            },
            { key: 'fine', name: 'Fine', initialize: () => {}, healthCheck: () => false },
        ]);

        // Must not throw — checkFeatureHealth runs in a detached setTimeout in
        // production, so an unguarded throw here becomes an unhandled rejection
        // that silently kills the whole health/retry pass.
        const failed = featureRegistry.checkFeatureHealth();

        expect(failed).toEqual([{ key: 'fine', name: 'Fine', reason: 'Health check returned false' }]);
    });
});

describe('checkFeatureHealth', () => {
    test('skips features with no healthCheck', () => {
        state.enabledFeatures.add('a');
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: () => {} }]);
        expect(featureRegistry.checkFeatureHealth()).toEqual([]);
    });

    test('skips disabled features even if they define healthCheck', () => {
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: () => {}, healthCheck: () => false }]);
        expect(featureRegistry.checkFeatureHealth()).toEqual([]);
    });

    test('reports a feature whose healthCheck returns false', () => {
        state.enabledFeatures.add('a');
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: () => {}, healthCheck: () => false }]);
        const failed = featureRegistry.checkFeatureHealth();
        expect(failed).toEqual([{ key: 'a', name: 'A', reason: 'Health check returned false' }]);
    });

    test('does not report a feature whose healthCheck returns true or null', () => {
        state.enabledFeatures.add('a');
        state.enabledFeatures.add('b');
        featureRegistry.replaceFeatures([
            { key: 'a', name: 'A', initialize: () => {}, healthCheck: () => true },
            { key: 'b', name: 'B', initialize: () => {}, healthCheck: () => null },
        ]);
        expect(featureRegistry.checkFeatureHealth()).toEqual([]);
    });

    test('reports a feature whose healthCheck throws', () => {
        state.enabledFeatures.add('a');
        featureRegistry.replaceFeatures([
            {
                key: 'a',
                name: 'A',
                initialize: () => {},
                healthCheck: () => {
                    throw new Error('check failed');
                },
            },
        ]);
        const failed = featureRegistry.checkFeatureHealth();
        expect(failed[0].reason).toBe('Health check error: check failed');
    });
});

describe('retryFailedFeatures', () => {
    beforeEach(() => {
        // A failure is only ever reported for a feature whose gate was open
        state.enabledFeatures.add('a');
    });

    test('does not retry a feature switched off since it failed', async () => {
        state.enabledFeatures.delete('a');
        const initialize = vi.fn();
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize, healthCheck: () => false }]);

        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'a', name: 'A' }]);

        expect(initialize).not.toHaveBeenCalled();
        expect(stillFailed).toEqual([]);
    });

    test('re-runs initialize and reports still-failing features via a false health check', async () => {
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: vi.fn(), healthCheck: () => false }]);
        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'a', name: 'A' }]);
        expect(stillFailed).toEqual([{ key: 'a', name: 'A', reason: 'Retried, but its health check still fails' }]);
    });

    test('does not report a feature that recovers on retry', async () => {
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: vi.fn(), healthCheck: () => true }]);
        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'a', name: 'A' }]);
        expect(stillFailed).toEqual([]);
    });

    test('reports a feature whose retry itself throws', async () => {
        featureRegistry.replaceFeatures([
            {
                key: 'a',
                name: 'A',
                initialize: () => {
                    throw new Error('still broken');
                },
            },
        ]);
        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'a', name: 'A' }]);
        expect(stillFailed[0].reason).toBe('Retry threw: still broken');
    });

    test('skips a failed feature that is no longer in the registry', async () => {
        featureRegistry.replaceFeatures([]);
        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'gone', name: 'Gone' }]);
        expect(stillFailed).toEqual([]);
    });

    test('does not initialize features into a character switch that started mid-retry', async () => {
        // retryFailedFeatures always runs off a setTimeout (the entrypoint's
        // 1000ms retry delay), which is a window for a switch to start before
        // it fires — the same race initializeFeatures already guards against.
        state.isCharacterSwitching = true;
        const initialize = vi.fn();
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize }]);

        const stillFailed = await featureRegistry.retryFailedFeatures([{ key: 'a', name: 'A' }]);

        expect(initialize).not.toHaveBeenCalled();
        expect(stillFailed).toEqual([]);
    });
});

describe('replaceFeatures', () => {
    test('replaces the registry contents entirely', () => {
        featureRegistry.replaceFeatures([{ key: 'a', name: 'A', initialize: () => {} }]);
        featureRegistry.replaceFeatures([{ key: 'b', name: 'B', initialize: () => {} }]);
        expect(featureRegistry.getAllFeatures().map((f) => f.key)).toEqual(['b']);
    });
});

describe('setupCharacterSwitchHandler — serialized lifecycle', () => {
    /** Register one enabled feature that logs its disable/initialize into state.calls */
    function oneFeature() {
        state.enabledFeatures = new Set(['x']);
        const initialize = vi.fn(() => state.calls.push('init:x'));
        const disable = vi.fn(() => state.calls.push('disable:x'));
        featureRegistry.replaceFeatures([{ key: 'x', name: 'X', initialize, disable }]);
        return { initialize, disable };
    }

    test('clears the cache, tears down, reloads settings, then re-inits — in that order', async () => {
        vi.useFakeTimers();
        state.currentCharacterId = 'B';
        oneFeature();

        featureRegistry.setupCharacterSwitchHandler();
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        await vi.advanceTimersByTimeAsync(100);

        // Cleanup finished before reinit started — no overlap
        expect(state.calls).toEqual(['clearCache', 'disable:x', 'loadSettings', 'applyColors', 'init:x']);
        vi.useRealTimers();
    });

    test('a reinit a newer switch has superseded does not re-initialize', async () => {
        // The current character is B, but this character_switched is for A — a
        // stale event a newer switch overtook. Without the target-id check the old
        // handler would init A over B; now it aborts.
        vi.useFakeTimers();
        state.currentCharacterId = 'B';
        const { initialize } = oneFeature();

        featureRegistry.setupCharacterSwitchHandler();
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'A' });
        await vi.advanceTimersByTimeAsync(100);

        expect(initialize).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    test('a second switch in flight is not dropped', async () => {
        // The old boolean guard returned early on the second character_switched
        // while the first reinit was still running, dropping it. Serialized, both
        // run.
        vi.useFakeTimers();
        state.currentCharacterId = 'B';
        const { initialize } = oneFeature();

        featureRegistry.setupCharacterSwitchHandler();
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        await vi.advanceTimersByTimeAsync(200);

        expect(initialize).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    test('a rapid burst tears the layer down once and re-initializes once, for the settling character', async () => {
        // A→B→C clicked through faster than the reinit for B can run. Every
        // switch still emits both events — data-manager no longer drops them —
        // so the coalescing has to happen here: one teardown, and one reinit
        // for C, the character still current when the burst settles.
        vi.useFakeTimers();
        state.currentCharacterId = 'C';
        const { initialize, disable } = oneFeature();

        featureRegistry.setupCharacterSwitchHandler();
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'C' });
        await vi.advanceTimersByTimeAsync(200);

        expect(disable).toHaveBeenCalledTimes(1);
        expect(initialize).toHaveBeenCalledTimes(1);
        // Settings were reloaded once, for C, before C's features came up
        expect(state.calls).toEqual(['clearCache', 'clearCache', 'disable:x', 'loadSettings', 'applyColors', 'init:x']);
        vi.useRealTimers();
    });

    test('reports a switch-init failure to the recovery callback instead of discarding it', async () => {
        // Before this, initializeFeatures()'s return value was thrown away on
        // the switch path — a feature that threw here was silently dead until
        // a page reload, unlike boot, which gets a health check + retry + report.
        vi.useFakeTimers();
        state.currentCharacterId = 'B';
        state.enabledFeatures = new Set(['broken']);
        featureRegistry.replaceFeatures([
            {
                key: 'broken',
                name: 'Broken',
                initialize: () => {
                    throw new Error('switch init failed');
                },
            },
        ]);

        const onInitFailures = vi.fn();
        featureRegistry.setupCharacterSwitchHandler(onInitFailures);
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        await vi.advanceTimersByTimeAsync(100);

        expect(onInitFailures).toHaveBeenCalledTimes(1);
        expect(onInitFailures.mock.calls[0][0]).toEqual([
            { key: 'broken', name: 'Broken', reason: 'Initialization threw: switch init failed' },
        ]);
        vi.useRealTimers();
    });

    test('the switch after a burst gets a real teardown again', async () => {
        vi.useFakeTimers();
        state.currentCharacterId = 'C';
        const { disable } = oneFeature();

        featureRegistry.setupCharacterSwitchHandler();
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'C' });
        await vi.advanceTimersByTimeAsync(200);

        // Burst over, layer back up for C — a later switch must tear it down
        state.currentCharacterId = 'D';
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'D' });
        await vi.advanceTimersByTimeAsync(200);

        expect(disable).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });
});

describe('the startup-complete signal', () => {
    /**
     * A registry instance nobody else in this file has run yet, so its gate is
     * still closed. The mocks above are module-level and survive resetModules.
     * @returns {Promise<Object>} A fresh feature-registry default export
     */
    const freshRegistry = async () => {
        vi.resetModules();
        const fresh = (await import('./feature-registry.js')).default;
        fresh.replaceFeatures([]);
        return fresh;
    };

    /**
     * Whether a promise has already resolved, without waiting on it.
     * @param {Promise<*>} promise - The promise to probe
     * @returns {Promise<boolean>} True if it settled within a few microtasks
     */
    const hasResolved = async (promise) => {
        const pendingMarker = Symbol('pending');
        return (await Promise.race([promise, Promise.resolve(pendingMarker)])) !== pendingMarker;
    };

    test('is closed until feature startup has run', async () => {
        const fresh = await freshRegistry();

        expect(fresh.isStartupComplete()).toBe(false);
        expect(await hasResolved(fresh.whenStartupComplete())).toBe(false);
    });

    test('opens when startup finishes', async () => {
        const fresh = await freshRegistry();
        fresh.replaceFeatures([{ key: 'a', name: 'A', initialize: vi.fn() }]);
        state.enabledFeatures = new Set(['a']);

        await fresh.initializeFeatures();

        expect(fresh.isStartupComplete()).toBe(true);
        expect(await hasResolved(fresh.whenStartupComplete())).toBe(true);
    });

    test('opens even when startup returns early because a switch is under way', async () => {
        // Nothing is initializing, so there is nothing for a waiter to wait for
        const fresh = await freshRegistry();
        state.isCharacterSwitching = true;

        await fresh.initializeFeatures();

        expect(fresh.isStartupComplete()).toBe(true);
    });

    test('opens even when a feature initializer throws', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fresh = await freshRegistry();
        fresh.replaceFeatures([
            {
                key: 'broken',
                name: 'Broken',
                initialize: () => {
                    throw new Error('nope');
                },
            },
        ]);
        state.enabledFeatures = new Set(['broken']);

        await fresh.initializeFeatures();

        expect(fresh.isStartupComplete()).toBe(true);
    });

    test('closes again while a character switch re-initialises, and reopens after', async () => {
        // The once-only latch left every batch after the first completely
        // ungated: `initializeFeatures()` runs again on `character_switched`,
        // and background work handed over during it went straight back to
        // competing with the arriving character's storage reads.
        const fresh = await freshRegistry();
        await fresh.initializeFeatures();
        expect(fresh.isStartupComplete()).toBe(true);

        let release;
        fresh.replaceFeatures([
            {
                key: 'slow',
                name: 'Slow',
                concurrent: true,
                initialize: () =>
                    new Promise((resolve) => {
                        release = resolve;
                    }),
            },
        ]);
        state.enabledFeatures = new Set(['slow']);

        const second = fresh.initializeFeatures();
        const waiter = fresh.whenStartupComplete();
        expect(fresh.isStartupComplete()).toBe(false);
        expect(await hasResolved(waiter)).toBe(false);

        release();
        await second;

        expect(fresh.isStartupComplete()).toBe(true);
        expect(await hasResolved(waiter)).toBe(true);
    });

    test('stays open across a character switch rather than re-arming', async () => {
        // A waiter arriving later must not be parked on the next startup: the
        // re-init after a switch can return early and never complete.
        const fresh = await freshRegistry();
        await fresh.initializeFeatures();
        state.isCharacterSwitching = true;
        await fresh.initializeFeatures();

        expect(fresh.isStartupComplete()).toBe(true);
        expect(await hasResolved(fresh.whenStartupComplete())).toBe(true);
    });
});

describe('a setting switched on mid-session', () => {
    /**
     * A registry nobody else in this file has started. Startup is left to the test.
     * @returns {Promise<Object>} A fresh feature-registry default export
     */
    const freshRegistry = async () => {
        vi.resetModules();
        const fresh = (await import('./feature-registry.js')).default;
        fresh.replaceFeatures([]);
        return fresh;
    };

    /**
     * What config does when the player changes a setting: tell every any-key listener.
     * @param {string} key - Setting key, doubling as the feature key it gates
     * @param {boolean} enabled - New value
     * @returns {void}
     */
    const changeSetting = (key, enabled) => {
        if (enabled) state.enabledFeatures.add(key);
        else state.enabledFeatures.delete(key);
        for (const listener of [...state.anySettingListeners]) listener(key, enabled);
    };

    /**
     * Let the queued pass, and anything it awaits, run out.
     * @returns {Promise<void>}
     */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test('starts a feature whose gate was closed at startup', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();
        expect(initialize).not.toHaveBeenCalled();

        changeSetting('late', true);
        await settle();

        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('a setting: gate starts live on a switch-on and, with liveStop, stops live on a switch-off', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        const disable = vi.fn();
        fresh.replaceFeatures([
            { key: 'gated', name: 'Gated', initialize, disable, setting: ['a', 'b'], liveStop: true },
        ]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();
        expect(initialize).not.toHaveBeenCalled();

        state.settings.b = true;
        for (const listener of [...state.anySettingListeners]) listener('b', true);
        await settle();
        expect(initialize).toHaveBeenCalledTimes(1);

        state.settings.b = false;
        for (const listener of [...state.anySettingListeners]) listener('b', false);
        await settle();
        expect(disable).toHaveBeenCalledTimes(1);
    });

    test('several changes in one tick start it once', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        fresh.replaceFeatures([
            { key: 'late', name: 'Late', initialize, customCheck: () => state.enabledFeatures.has('a') },
        ]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        changeSetting('a', true);
        changeSetting('b', true);
        changeSetting('c', true);
        await settle();

        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('a change landing while a slow start is in flight does not start it a second time', async () => {
        const fresh = await freshRegistry();
        let release;
        const initialize = vi.fn(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        fresh.replaceFeatures([{ key: 'slow', name: 'Slow', initialize }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        changeSetting('slow', true);
        await settle();
        changeSetting('unrelated', true);
        await settle();
        release();
        await settle();

        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('leaves a running feature alone on an unrelated change', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        state.enabledFeatures = new Set(['running']);
        fresh.replaceFeatures([{ key: 'running', name: 'Running', initialize }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();
        expect(initialize).toHaveBeenCalledTimes(1);

        changeSetting('unrelated', true);
        await settle();

        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('does not disable a feature whose gate closes', async () => {
        const fresh = await freshRegistry();
        const disable = vi.fn();
        state.enabledFeatures = new Set(['running']);
        fresh.replaceFeatures([{ key: 'running', name: 'Running', initialize: vi.fn(), disable }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        changeSetting('running', false);
        await settle();

        expect(disable).not.toHaveBeenCalled();
    });

    describe('liveStop — a feature that opts into being disabled live', () => {
        test('a liveStop feature started at boot is disabled when its gate closes, and re-started when it reopens', async () => {
            const fresh = await freshRegistry();
            const initialize = vi.fn();
            const disable = vi.fn();
            state.enabledFeatures = new Set(['stoppable']);
            fresh.replaceFeatures([{ key: 'stoppable', name: 'Stoppable', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();
            expect(initialize).toHaveBeenCalledTimes(1);

            changeSetting('stoppable', false);
            await settle();
            expect(disable).toHaveBeenCalledTimes(1);

            changeSetting('stoppable', true);
            await settle();
            expect(initialize).toHaveBeenCalledTimes(2);
        });

        test('a non-liveStop feature is not disabled when its gate closes', async () => {
            const fresh = await freshRegistry();
            const disable = vi.fn();
            state.enabledFeatures = new Set(['running']);
            fresh.replaceFeatures([{ key: 'running', name: 'Running', initialize: vi.fn(), disable }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            changeSetting('running', false);
            await settle();

            expect(disable).not.toHaveBeenCalled();
        });

        test('does not disable before startup completes', async () => {
            const fresh = await freshRegistry();
            const initialize = vi.fn();
            const disable = vi.fn();
            fresh.replaceFeatures([{ key: 'stoppable', name: 'Stoppable', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();

            // Startup has not run yet, so the feature was never started, but a
            // setting change queued before it must not run a stop pass early.
            changeSetting('stoppable', false);
            await settle();
            expect(disable).not.toHaveBeenCalled();
        });

        test('does not disable during a character switch', async () => {
            const fresh = await freshRegistry();
            const initialize = vi.fn();
            const disable = vi.fn();
            state.enabledFeatures = new Set(['stoppable']);
            fresh.replaceFeatures([{ key: 'stoppable', name: 'Stoppable', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            state.isCharacterSwitching = true;
            changeSetting('stoppable', false);
            await settle();

            expect(disable).not.toHaveBeenCalled();
        });

        test('does not disable a feature whose start is still in flight', async () => {
            const fresh = await freshRegistry();
            let release;
            const initialize = vi.fn(
                () =>
                    new Promise((resolve) => {
                        release = resolve;
                    })
            );
            const disable = vi.fn();
            fresh.replaceFeatures([{ key: 'slow', name: 'Slow', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            // Opens the gate and starts the slow initializer, still in flight.
            changeSetting('slow', true);
            await settle();
            expect(initialize).toHaveBeenCalledTimes(1);

            // The gate closes again before that start has settled; the stop
            // pass triggered by this change must leave it alone.
            changeSetting('slow', false);
            await settle();
            expect(disable).not.toHaveBeenCalled();

            release();
            await settle();
        });

        test('a re-enable during a slow live-stop disable starts only after that disable has finished', async () => {
            const fresh = await freshRegistry();
            const order = [];
            let finishDisable;
            const initialize = vi.fn(() => {
                order.push('initialize');
            });
            const disable = vi.fn(
                () =>
                    new Promise((resolve) => {
                        order.push('disable:begin');
                        finishDisable = () => {
                            order.push('disable:end');
                            resolve();
                        };
                    })
            );
            state.enabledFeatures = new Set(['slowStop']);
            fresh.replaceFeatures([{ key: 'slowStop', name: 'SlowStop', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            changeSetting('slowStop', false);
            await settle();
            expect(order).toEqual(['initialize', 'disable:begin']);

            // Switched straight back on while the disable is still tearing the old instance down
            changeSetting('slowStop', true);
            await settle();
            expect(initialize).toHaveBeenCalledTimes(1);

            finishDisable();
            await settle();
            await settle();
            expect(order).toEqual(['initialize', 'disable:begin', 'disable:end', 'initialize']);
        });

        test('a failing disable is reported through noteDisableFailure and does not stop the pass', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const fresh = await freshRegistry();
            const failingDisable = vi.fn(() => {
                throw new Error('teardown failed');
            });
            const otherInitialize = vi.fn();
            const otherDisable = vi.fn();
            state.enabledFeatures = new Set(['broken', 'other']);
            fresh.replaceFeatures([
                { key: 'broken', name: 'Broken', initialize: vi.fn(), disable: failingDisable, liveStop: true },
                { key: 'other', name: 'Other', initialize: otherInitialize, disable: otherDisable, liveStop: true },
            ]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            changeSetting('broken', false);
            changeSetting('other', false);
            await settle();

            expect(failingDisable).toHaveBeenCalledTimes(1);
            expect(otherDisable).toHaveBeenCalledTimes(1);
            expect(fresh.getDisableFailures()).toContain('broken');
        });
    });

    describe('a character switch landing while a live start is in flight', () => {
        test('a switch during the startup batch waits for its start and stops the batch', async () => {
            vi.useFakeTimers();
            try {
                const fresh = await freshRegistry();
                state.currentCharacterId = 'A';
                state.enabledFeatures = new Set(['first', 'second']);
                const order = [];
                let releaseFirst;
                const first = vi.fn(() => {
                    order.push('first:init');
                    if (first.mock.calls.length > 1) return undefined;
                    return new Promise((resolve) => {
                        releaseFirst = () => {
                            order.push('first:built');
                            resolve();
                        };
                    });
                });
                const second = vi.fn();
                fresh.replaceFeatures([
                    { key: 'first', name: 'First', initialize: first, disable: () => order.push('first:disable') },
                    { key: 'second', name: 'Second', initialize: second },
                ]);
                fresh.setupCharacterSwitchHandler();

                const boot = fresh.initializeFeatures();
                await vi.advanceTimersByTimeAsync(0);
                state.isCharacterSwitching = true;
                const teardown = state.handlers.character_switching();
                await vi.advanceTimersByTimeAsync(0);
                expect(order).toEqual(['first:init']);

                releaseFirst();
                await teardown;
                expect(await boot).toEqual([]);
                expect(order).toEqual(['first:init', 'first:built', 'first:disable']);
                expect(second).not.toHaveBeenCalled();

                state.isCharacterSwitching = false;
                state.currentCharacterId = 'B';
                state.handlers.character_switched({ newId: 'B' });
                await vi.advanceTimersByTimeAsync(100);
                expect(first).toHaveBeenCalledTimes(2);
                expect(second).toHaveBeenCalledTimes(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test.each([
            ['while the switch settles', 10],
            ['once the switch has finished', 100],
        ])('a startup batch asked for %s leaves the features to its re-init', async (_when, askedAt) => {
            vi.useFakeTimers();
            try {
                // Startup reads A's settings before it asks for its batch; the player moves on to B meanwhile
                const fresh = await freshRegistry();
                state.currentCharacterId = 'A';
                state.enabledFeatures = new Set(['panel']);
                const initialize = vi.fn();
                fresh.replaceFeatures([{ key: 'panel', name: 'Panel', initialize, disable: vi.fn() }]);
                fresh.setupCharacterSwitchHandler();

                state.isCharacterSwitching = true;
                await state.handlers.character_switching();
                state.isCharacterSwitching = false;
                state.currentCharacterId = 'B';
                state.handlers.character_switched({ newId: 'B' });
                await vi.advanceTimersByTimeAsync(askedAt);
                expect(await fresh.initializeFeatures()).toEqual([]);
                await vi.advanceTimersByTimeAsync(100);

                expect(initialize).toHaveBeenCalledTimes(1);
                expect(fresh.isStartupComplete()).toBe(true);
            } finally {
                vi.useRealTimers();
            }
        });

        test('the teardown waits for the start, so it takes down what the start built', async () => {
            const fresh = await freshRegistry();
            state.currentCharacterId = 'A';
            const order = [];
            let release;
            const initialize = vi.fn(() => {
                order.push('init:begin');
                return new Promise((resolve) => {
                    release = () => {
                        order.push('init:end');
                        resolve();
                    };
                });
            });
            const disable = vi.fn(() => order.push('disable'));
            fresh.replaceFeatures([{ key: 'slow', name: 'Slow', initialize, disable, liveStop: true }]);
            fresh.setupCharacterSwitchHandler();
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            changeSetting('slow', true);
            await settle();
            expect(order).toEqual(['init:begin']);

            const teardown = state.handlers.character_switching();
            await settle();
            expect(disable).not.toHaveBeenCalled();

            release();
            await teardown;
            expect(order).toEqual(['init:begin', 'init:end', 'disable']);
        });

        test('a start that never settles holds the teardown only for a bounded time', async () => {
            vi.useFakeTimers();
            try {
                const fresh = await freshRegistry();
                state.currentCharacterId = 'A';
                const disable = vi.fn();
                fresh.replaceFeatures([
                    { key: 'stuck', name: 'Stuck', initialize: () => new Promise(() => {}), disable },
                ]);
                fresh.setupCharacterSwitchHandler();
                fresh.setupLiveFeatureStart();
                await fresh.initializeFeatures();

                changeSetting('stuck', true);
                await vi.advanceTimersByTimeAsync(0);
                const teardown = state.handlers.character_switching();
                await vi.advanceTimersByTimeAsync(0);
                expect(disable).not.toHaveBeenCalled();

                await vi.advanceTimersByTimeAsync(10_000);
                await teardown;
                expect(disable).toHaveBeenCalledTimes(1);
            } finally {
                vi.useRealTimers();
            }
        });

        describe('a start that outlives the teardown and settles afterwards', () => {
            /**
             * Run a whole switch to `B` on fake timers, past the in-flight wait.
             * @returns {Promise<void>}
             */
            const switchToB = async () => {
                const teardown = state.handlers.character_switching();
                await vi.advanceTimersByTimeAsync(6_000);
                await teardown;
                state.currentCharacterId = 'B';
                state.handlers.character_switched({ newId: 'B' });
                await vi.advanceTimersByTimeAsync(100);
            };

            /**
             * A feature whose `initialize()` hangs until `release()` is called.
             * @returns {{initialize: Function, release: Function}}
             */
            const slowStart = () => {
                const resolvers = [];
                const initialize = vi.fn(() => new Promise((resolve) => resolvers.push(resolve)));
                return { initialize, release: () => resolvers.shift()() };
            };

            test('a live start is disabled once it settles, for an arriving character without it', async () => {
                vi.useFakeTimers();
                try {
                    const fresh = await freshRegistry();
                    state.currentCharacterId = 'A';
                    const { initialize, release } = slowStart();
                    const disable = vi.fn();
                    fresh.replaceFeatures([{ key: 'slow', name: 'Slow', initialize, disable, liveStop: true }]);
                    fresh.setupCharacterSwitchHandler();
                    fresh.setupLiveFeatureStart();
                    await fresh.initializeFeatures();

                    changeSetting('slow', true);
                    await vi.advanceTimersByTimeAsync(0);
                    state.enabledFeatures.delete('slow'); // B has it off
                    await switchToB();
                    expect(disable).toHaveBeenCalledTimes(1);

                    release();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                } finally {
                    vi.useRealTimers();
                }
            });

            /**
             * Set up character A with `slow` live-started and hanging, then switch to B with it on.
             * B's re-init queues its start of `slow` behind A's; with `builtByB`, that queued
             * start's wait runs out and B builds its own instance on top.
             * @param {Function} initialize - `slow`'s initializer
             * @param {{builtByB?: boolean}} [options]
             * @returns {Promise<{fresh: Object, disable: Function}>}
             */
            const lateStartIntoB = async (initialize, { builtByB = false } = {}) => {
                const fresh = await freshRegistry();
                state.currentCharacterId = 'A';
                const disable = vi.fn();
                fresh.replaceFeatures([{ key: 'slow', name: 'Slow', initialize, disable, liveStop: true }]);
                fresh.setupCharacterSwitchHandler();
                fresh.setupLiveFeatureStart();
                await fresh.initializeFeatures();
                changeSetting('slow', true);
                await vi.advanceTimersByTimeAsync(0);
                await switchToB();
                if (builtByB) await vi.advanceTimersByTimeAsync(5_000);
                return { fresh, disable };
            };

            /**
             * An initializer whose first call (A's) hangs until `releaseA()`; later calls return at once.
             * @returns {{initialize: Function, releaseA: Function}}
             */
            const slowFirstStart = () => {
                const handle = { releaseA: null };
                handle.initialize = vi.fn(() =>
                    handle.initialize.mock.calls.length === 1
                        ? new Promise((resolve) => {
                              handle.releaseA = resolve;
                          })
                        : undefined
                );
                return handle;
            };

            test('the arriving character start queues behind it and begins after its disable', async () => {
                vi.useFakeTimers();
                try {
                    const handle = slowFirstStart();
                    const { disable } = await lateStartIntoB(handle.initialize);
                    expect(handle.initialize).toHaveBeenCalledTimes(1);
                    expect(disable).toHaveBeenCalledTimes(1);

                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);
                    expect(disable.mock.invocationCallOrder[1]).toBeLessThan(
                        handle.initialize.mock.invocationCallOrder[1]
                    );

                    // Counted as started once: a live pass leaves it, switching it off stops it once
                    changeSetting('unrelated', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);
                    changeSetting('slow', false);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(3);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('an instance the arriving character already built is torn down with it and restarted once', async () => {
                vi.useFakeTimers();
                try {
                    const handle = slowFirstStart();
                    const { disable } = await lateStartIntoB(handle.initialize, { builtByB: true });
                    expect(handle.initialize).toHaveBeenCalledTimes(2);
                    expect(disable).toHaveBeenCalledTimes(1);

                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);

                    changeSetting('unrelated', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);
                    changeSetting('slow', false);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(3);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('the restart waits for the own start of the arriving character to settle', async () => {
                vi.useFakeTimers();
                try {
                    const { initialize, release } = slowStart();
                    const { disable } = await lateStartIntoB(initialize, { builtByB: true });
                    expect(initialize).toHaveBeenCalledTimes(2);

                    release(); // A's
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(1);
                    expect(initialize).toHaveBeenCalledTimes(2);

                    release(); // B's
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                    expect(initialize).toHaveBeenCalledTimes(3);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('switched off by the arriving character meanwhile, it is disabled and not restarted', async () => {
                vi.useFakeTimers();
                try {
                    const handle = slowFirstStart();
                    const { disable } = await lateStartIntoB(handle.initialize, { builtByB: true });
                    // The stop pass skips it: A's live start still holds it in flight
                    changeSetting('slow', false);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(1);

                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);

                    // Not left counted as started: switching it on starts it once
                    changeSetting('slow', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('a teardown landing during the restart leaves the feature down', async () => {
                vi.useFakeTimers();
                try {
                    const handle = slowFirstStart();
                    const { fresh, disable } = await lateStartIntoB(handle.initialize, { builtByB: true });
                    let releaseDisable;
                    disable.mockImplementationOnce(
                        () =>
                            new Promise((resolve) => {
                                releaseDisable = resolve;
                            })
                    );

                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2); // the restart's, still running

                    await fresh.disableAllFeatures();
                    expect(disable).toHaveBeenCalledTimes(3);
                    releaseDisable();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('a switch whose start gives up on the restart disable at the cap is restarted once it ends', async () => {
                vi.useFakeTimers();
                try {
                    const handle = slowFirstStart();
                    const { disable } = await lateStartIntoB(handle.initialize, { builtByB: true });
                    let releaseDisable;
                    disable.mockImplementationOnce(
                        () =>
                            new Promise((resolve) => {
                                releaseDisable = resolve;
                            })
                    );
                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2); // the restart's, still running

                    // Switch to C: its teardown and its queued start both give up at the cap
                    const teardown = state.handlers.character_switching();
                    await vi.advanceTimersByTimeAsync(6_000);
                    await teardown;
                    expect(disable).toHaveBeenCalledTimes(3);
                    state.currentCharacterId = 'C';
                    state.handlers.character_switched({ newId: 'C' });
                    await vi.advanceTimersByTimeAsync(5_100);
                    expect(handle.initialize).toHaveBeenCalledTimes(3); // C's, built under the disable

                    releaseDisable();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(4);
                    expect(handle.initialize).toHaveBeenCalledTimes(4);

                    changeSetting('unrelated', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(4);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('the arriving re-init waits for a late disable still running when it reaches the key', async () => {
                vi.useFakeTimers();
                try {
                    const fresh = await freshRegistry();
                    state.currentCharacterId = 'A';
                    const handle = slowFirstStart();
                    let releaseDisable = null;
                    const disable = vi.fn(() =>
                        disable.mock.calls.length === 2
                            ? new Promise((resolve) => {
                                  releaseDisable = resolve;
                              })
                            : undefined
                    );
                    fresh.replaceFeatures([
                        { key: 'slow', name: 'Slow', initialize: handle.initialize, disable, liveStop: true },
                    ]);
                    fresh.setupCharacterSwitchHandler();
                    fresh.setupLiveFeatureStart();
                    await fresh.initializeFeatures();
                    changeSetting('slow', true);
                    await vi.advanceTimersByTimeAsync(0);

                    // Teardown gives up on A's start; A settles before B's re-init begins
                    const teardown = state.handlers.character_switching();
                    await vi.advanceTimersByTimeAsync(6_000);
                    await teardown;
                    handle.releaseA();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2); // A's late disable, suspended

                    state.currentCharacterId = 'B';
                    state.handlers.character_switched({ newId: 'B' });
                    await vi.advanceTimersByTimeAsync(100);
                    expect(handle.initialize).toHaveBeenCalledTimes(1);

                    releaseDisable();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);
                    expect(disable).toHaveBeenCalledTimes(2);
                } finally {
                    vi.useRealTimers();
                }
            });

            /**
             * A's live start outlives the teardown and settles before B's re-init; its late
             * disable (the second disable call) then hangs past the cap, so B's queued start
             * stops waiting and builds B's instance while that disable is still suspended.
             * @returns {Promise<{handle: Object, disable: Function, releaseDisable: Function}>}
             */
            const staleDisableUnderB = async () => {
                const fresh = await freshRegistry();
                state.currentCharacterId = 'A';
                const handle = slowFirstStart();
                const pending = { release: null };
                const disable = vi.fn(() =>
                    disable.mock.calls.length === 2
                        ? new Promise((resolve) => {
                              pending.release = resolve;
                          })
                        : undefined
                );
                fresh.replaceFeatures([
                    { key: 'slow', name: 'Slow', initialize: handle.initialize, disable, liveStop: true },
                ]);
                fresh.setupCharacterSwitchHandler();
                fresh.setupLiveFeatureStart();
                await fresh.initializeFeatures();
                changeSetting('slow', true);
                await vi.advanceTimersByTimeAsync(0);

                const teardown = state.handlers.character_switching();
                await vi.advanceTimersByTimeAsync(6_000);
                await teardown;
                handle.releaseA();
                await vi.advanceTimersByTimeAsync(0);
                expect(disable).toHaveBeenCalledTimes(2); // A's late disable, suspended

                state.currentCharacterId = 'B';
                state.handlers.character_switched({ newId: 'B' });
                await vi.advanceTimersByTimeAsync(100);
                expect(handle.initialize).toHaveBeenCalledTimes(1);
                await vi.advanceTimersByTimeAsync(5_000);
                expect(handle.initialize).toHaveBeenCalledTimes(2); // B's, built under the disable
                expect(disable).toHaveBeenCalledTimes(2);
                return { handle, disable, releaseDisable: () => pending.release() };
            };

            test('an instance built under a late disable that outlived the cap is restarted once it ends', async () => {
                vi.useFakeTimers();
                try {
                    const { handle, disable, releaseDisable } = await staleDisableUnderB();

                    // The late disable resumes and clears B's instance; it is rebuilt for B
                    releaseDisable();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(3);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);
                    expect(disable.mock.invocationCallOrder[2]).toBeLessThan(
                        handle.initialize.mock.invocationCallOrder[2]
                    );

                    // Counted as started once: a live pass leaves it, switching it off stops it once
                    changeSetting('unrelated', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);
                    changeSetting('slow', false);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(4);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('switched off meanwhile, an instance built under a late disable is left down', async () => {
                vi.useFakeTimers();
                try {
                    const { handle, disable, releaseDisable } = await staleDisableUnderB();
                    // The stop pass skips it: A's live start still holds it in flight
                    changeSetting('slow', false);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);

                    releaseDisable();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(3);
                    expect(handle.initialize).toHaveBeenCalledTimes(2);

                    // Not left counted as started: switching it on starts it once
                    changeSetting('slow', true);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(handle.initialize).toHaveBeenCalledTimes(3);
                } finally {
                    vi.useRealTimers();
                }
            });

            test('a retry is disabled once it settles, and the rest of its list is dropped', async () => {
                vi.useFakeTimers();
                try {
                    const fresh = await freshRegistry();
                    state.currentCharacterId = 'A';
                    state.enabledFeatures = new Set(['slow', 'other']);
                    const { initialize, release } = slowStart();
                    const disable = vi.fn();
                    const otherInit = vi.fn();
                    fresh.replaceFeatures([
                        { key: 'slow', name: 'Slow', initialize: vi.fn(), disable },
                        { key: 'other', name: 'Other', initialize: otherInit },
                    ]);
                    fresh.setupCharacterSwitchHandler();
                    await fresh.initializeFeatures();
                    fresh.getFeature('slow').initialize = initialize;
                    otherInit.mockClear();

                    const retrying = fresh.retryFailedFeatures([
                        { key: 'slow', name: 'Slow' },
                        { key: 'other', name: 'Other' },
                    ]);
                    await vi.advanceTimersByTimeAsync(0);
                    state.enabledFeatures = new Set(['other']); // B has slow off
                    await switchToB();
                    expect(disable).toHaveBeenCalledTimes(1);
                    expect(otherInit).toHaveBeenCalledTimes(1); // B's re-init

                    release();
                    const stillFailed = await retrying;
                    await vi.advanceTimersByTimeAsync(0);
                    expect(disable).toHaveBeenCalledTimes(2);
                    expect(otherInit).toHaveBeenCalledTimes(1);
                    expect(stillFailed).toEqual([]);
                } finally {
                    vi.useRealTimers();
                }
            });
        });
    });

    describe('the failed-feature retry', () => {
        test('a feature stopped live before its retry is not started behind the stop', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const fresh = await freshRegistry();
            let fail = true;
            const initialize = vi.fn(() => {
                if (fail) throw new Error('panel not drawn yet');
            });
            const disable = vi.fn();
            state.enabledFeatures = new Set(['flaky']);
            fresh.replaceFeatures([{ key: 'flaky', name: 'Flaky', initialize, disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            const failures = await fresh.initializeFeatures();
            expect(failures.map((f) => f.key)).toEqual(['flaky']);

            // Switched off inside the recovery routine's delay
            changeSetting('flaky', false);
            await settle();
            expect(disable).toHaveBeenCalledTimes(1);

            fail = false;
            await fresh.retryFailedFeatures(failures);
            expect(initialize).toHaveBeenCalledTimes(1);

            // Switched back on: started exactly once more, not stacked on a retry
            changeSetting('flaky', true);
            await settle();
            expect(initialize).toHaveBeenCalledTimes(2);
        });

        test('a feature switched off while its retry is in flight is stopped once the retry lands', async () => {
            const fresh = await freshRegistry();
            let release;
            const initialize = vi.fn(
                () =>
                    new Promise((resolve) => {
                        release = resolve;
                    })
            );
            const disable = vi.fn();
            state.enabledFeatures = new Set(['flaky']);
            fresh.replaceFeatures([{ key: 'flaky', name: 'Flaky', initialize: vi.fn(), disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();
            fresh.getFeature('flaky').initialize = initialize;

            const retrying = fresh.retryFailedFeatures([{ key: 'flaky', name: 'Flaky' }]);
            changeSetting('flaky', false);
            await settle();
            expect(disable).not.toHaveBeenCalled();

            release();
            await retrying;
            await settle();
            expect(disable).toHaveBeenCalledTimes(1);
        });

        test('retries nothing while a switch has the layer down', async () => {
            vi.useFakeTimers();
            const fresh = await freshRegistry();
            state.currentCharacterId = 'B';
            state.enabledFeatures = new Set(['flaky']);
            const initialize = vi.fn();
            fresh.replaceFeatures([{ key: 'flaky', name: 'Flaky', initialize }]);
            fresh.setupCharacterSwitchHandler();
            await fresh.initializeFeatures();
            initialize.mockClear();

            try {
                // Teardown done, switching flag already down, re-init still settling
                await state.handlers.character_switching();
                await fresh.retryFailedFeatures([{ key: 'flaky', name: 'Flaky' }]);

                expect(initialize).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('a whole-map settings load outside a switch', () => {
        /**
         * What config does after `loadSettings()` replaces the map: no
         * any-setting change, only the settings-loaded channel.
         * @returns {void}
         */
        const bulkLoad = () => {
            for (const listener of [...state.settingsLoadedListeners]) listener();
        };

        test('starts a feature the loaded map switches on', async () => {
            const fresh = await freshRegistry();
            const initialize = vi.fn();
            fresh.replaceFeatures([{ key: 'restored', name: 'Restored', initialize }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            state.enabledFeatures.add('restored');
            bulkLoad();
            await settle();

            expect(initialize).toHaveBeenCalledTimes(1);
        });

        test('stops a liveStop feature the loaded map switches off', async () => {
            const fresh = await freshRegistry();
            const disable = vi.fn();
            state.enabledFeatures = new Set(['dropped']);
            fresh.replaceFeatures([{ key: 'dropped', name: 'Dropped', initialize: vi.fn(), disable, liveStop: true }]);
            fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();

            state.enabledFeatures.delete('dropped');
            bulkLoad();
            await settle();

            expect(disable).toHaveBeenCalledTimes(1);
        });

        test('the uninstall function stops listening to loads too', async () => {
            const fresh = await freshRegistry();
            const initialize = vi.fn();
            fresh.replaceFeatures([{ key: 'restored', name: 'Restored', initialize }]);
            const uninstall = fresh.setupLiveFeatureStart();
            await fresh.initializeFeatures();
            uninstall();

            state.enabledFeatures.add('restored');
            bulkLoad();
            await settle();

            expect(initialize).not.toHaveBeenCalled();
            expect(state.settingsLoadedListeners).toHaveLength(0);
        });
    });

    test('starts nothing before startup has completed, and startup does not then start it twice', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize }]);
        fresh.setupLiveFeatureStart();

        changeSetting('late', true);
        await settle();
        expect(initialize).not.toHaveBeenCalled();

        await fresh.initializeFeatures();
        await settle();

        expect(initialize).toHaveBeenCalledTimes(1);
    });

    test('starts nothing while a character switch is in progress', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        state.isCharacterSwitching = true;
        changeSetting('late', true);
        await settle();

        expect(initialize).not.toHaveBeenCalled();
    });

    test('starts nothing while a switch has the layer down, and the re-init starts it once', async () => {
        vi.useFakeTimers();
        const fresh = await freshRegistry();
        state.currentCharacterId = 'B';
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize }]);
        fresh.setupCharacterSwitchHandler();
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        // Teardown done and data-manager's switching flag already down; the
        // re-init is still waiting out its settle delay
        await state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        changeSetting('late', true);
        await vi.advanceTimersByTimeAsync(0);
        expect(initialize).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(100);

        expect(initialize).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });

    test('a change that lands while the re-init is past its feature is picked up once it finishes', async () => {
        vi.useFakeTimers();
        const fresh = await freshRegistry();
        state.currentCharacterId = 'B';
        const late = vi.fn();
        let release;
        fresh.replaceFeatures([
            { key: 'late', name: 'Late', initialize: late },
            {
                key: 'slow',
                name: 'Slow',
                initialize: () =>
                    new Promise((resolve) => {
                        release = resolve;
                    }),
            },
        ]);
        state.enabledFeatures = new Set(['slow']);
        fresh.setupCharacterSwitchHandler();
        fresh.setupLiveFeatureStart();
        const boot = fresh.initializeFeatures();
        release();
        await boot;

        // The re-init has gone past `late` (off) and is parked on `slow`
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        await vi.advanceTimersByTimeAsync(100);
        changeSetting('late', true);
        await vi.advanceTimersByTimeAsync(0);
        expect(late).not.toHaveBeenCalled();

        release();
        await vi.advanceTimersByTimeAsync(0);

        expect(late).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });

    test('after a switch has taken the layer down, a change can start a feature again', async () => {
        vi.useFakeTimers();
        const fresh = await freshRegistry();
        state.currentCharacterId = 'B';
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize, disable: vi.fn() }]);
        fresh.setupCharacterSwitchHandler();
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        // Off across the switch, so the re-init leaves it down
        state.handlers.character_switching();
        state.handlers.character_switched({ newId: 'B' });
        await vi.advanceTimersByTimeAsync(100);
        expect(initialize).not.toHaveBeenCalled();

        changeSetting('late', true);
        await vi.advanceTimersByTimeAsync(0);

        expect(initialize).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });

    test('an entry with isRunning is started again after its module stopped itself', async () => {
        const fresh = await freshRegistry();
        let running = false;
        const initialize = vi.fn(() => {
            running = true;
        });
        state.enabledFeatures = new Set(['selfStopping']);
        fresh.replaceFeatures([{ key: 'selfStopping', name: 'Self-stopping', initialize, isRunning: () => running }]);
        fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();

        // The module's own listener takes it down when its switch goes off
        running = false;
        changeSetting('selfStopping', false);
        await settle();
        expect(initialize).toHaveBeenCalledTimes(1);

        changeSetting('selfStopping', true);
        await settle();
        changeSetting('unrelated', true);
        await settle();

        expect(initialize).toHaveBeenCalledTimes(2);
    });

    test('reports a failed start to the recovery routine, shaped like a startup failure', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fresh = await freshRegistry();
        fresh.replaceFeatures([
            {
                key: 'broken',
                name: 'Broken',
                initialize: async () => {
                    throw new Error('late init failed');
                },
            },
        ]);
        const onInitFailures = vi.fn();
        fresh.setupLiveFeatureStart(onInitFailures);
        await fresh.initializeFeatures();

        changeSetting('broken', true);
        await settle();

        expect(onInitFailures).toHaveBeenCalledWith([
            { key: 'broken', name: 'Broken', reason: 'Initialization threw: late init failed' },
        ]);
        // Recorded as started, like a startup failure: retrying is the recovery
        // routine's job, not every later setting change's
        changeSetting('unrelated', true);
        await settle();
        expect(onInitFailures).toHaveBeenCalledTimes(1);
    });

    test('uninstalling stops it listening', async () => {
        const fresh = await freshRegistry();
        const initialize = vi.fn();
        fresh.replaceFeatures([{ key: 'late', name: 'Late', initialize }]);
        const uninstall = fresh.setupLiveFeatureStart();
        await fresh.initializeFeatures();
        uninstall();

        changeSetting('late', true);
        await settle();

        expect(initialize).not.toHaveBeenCalled();
    });
});
