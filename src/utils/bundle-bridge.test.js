/**
 * Tests for the bundle bridge.
 *
 * The one property every accessor must hold: with no namespace to read — no
 * window at all, or a window with no Toolasha on it — it answers null instead
 * of throwing. That is the contract that lets call sites run in tests, in
 * workers, and before the owning bundle has loaded.
 */
import { describe, test, expect, afterEach } from 'vitest';

import * as bridge from './bundle-bridge.js';

const accessors = Object.entries(bridge).filter(([, value]) => typeof value === 'function');

afterEach(() => {
    delete globalThis.window;
});

describe('bundle-bridge', () => {
    test('exports only functions', () => {
        expect(accessors.length).toBe(Object.keys(bridge).length);
        expect(accessors.length).toBeGreaterThan(0);
    });

    /**
     * Run every accessor with its own window, and collect the ones that answer wrongly.
     * @param {Function} setUp - Puts globalThis.window into the state under test
     * @param {Function} check - Asserts one accessor's answer
     */
    const everyAccessor = (setUp, check) => {
        const failures = [];
        let checked = 0;

        for (const [name] of accessors) {
            checked += 1;
            delete globalThis.window;
            try {
                setUp();
                check(name);
            } catch (error) {
                failures.push(`${name}(): ${error.message}`);
            } finally {
                delete globalThis.window;
            }
        }

        expect(failures).toEqual([]);
        expect(accessors.length).toBeGreaterThan(60);
        expect(checked).toBe(accessors.length);
    };

    test('every accessor is null with no window', () => {
        everyAccessor(
            () => {},
            (name) => expect(bridge[name]()).toBeNull()
        );
    });

    test('every accessor is null with a window but no namespace', () => {
        everyAccessor(
            () => {
                globalThis.window = {};
            },
            (name) => expect(bridge[name]()).toBeNull()
        );
    });

    test('every accessor is null with a namespace missing its target', () => {
        everyAccessor(
            () => {
                globalThis.window = { Toolasha: {} };
            },
            (name) => {
                if (name === 'toolashaRoot') {
                    expect(bridge.toolashaRoot()).toEqual({});
                } else {
                    expect(bridge[name]()).toBeNull();
                }
            }
        );
    });

    test('an accessor hands back the live module, not a copy', () => {
        const loadout = { getAllSnapshots: () => [] };
        globalThis.window = { Toolasha: { Combat: { loadoutSnapshot: loadout } } };
        expect(bridge.loadoutSnapshot()).toBe(loadout);
    });
});

describe('guildXpTracker() reads the live tracker, not its registration record', () => {
    test('the Guild key it reads is bound to the tracker singleton', async () => {
        const { readFileSync } = await import('node:fs');
        const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
        const bridgeSource = read('./bundle-bridge.js');
        const key = bridgeSource.match(/guildXpTracker\(\)\s*\{[\s\S]*?Guild\?\.(\w+)/)[1];
        const guild = read('../libraries/guild.js');
        const importLine = guild.split('\n').find((line) => line.includes("'../features/guild/guild-xp-tracker.js'"));
        // The default export is { name, initialize, cleanup, … } with none of getMemberMeta / getMemberList /
        // getCurrentWeekStartAt / onMetaChanged; only the named singleton has them
        expect(importLine).toContain(`{ guildXPTracker as ${key} }`);

        const { guildXPTracker } = await import('../features/guild/guild-xp-tracker.js');
        for (const method of ['getMemberMeta', 'getMemberList', 'getCurrentWeekStartAt', 'onMetaChanged']) {
            expect(typeof guildXPTracker[method]).toBe('function');
        }
    });
});

describe('tradeLedgerStore() reads the live store', () => {
    test('the Market key it reads is bound to the store singleton, which can report its repair count', async () => {
        const { readFileSync } = await import('node:fs');
        const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
        const key = read('./bundle-bridge.js').match(/tradeLedgerStore\(\)\s*\{[\s\S]*?Market\?\.(\w+)/)[1];
        const market = read('../libraries/market.js');
        const importLine = market.split('\n').find((line) => line.includes('trade-ledger-store.js'));
        // The default export of the file, published under the key the bridge reads
        expect(importLine).toContain(`import ${key} from`);
        expect(market).toMatch(new RegExp(`^\\s+${key},$`, 'm'));

        const { default: store } = await import('../features/market/trade-ledger-store.js');
        expect(typeof store.repairStats).toBe('function');
        expect(store.repairStats().runs).toBe(0);
    });

    test('hands back whatever the namespace holds', () => {
        const store = { repairStats: () => ({ charId: '1', runs: 0, cut: 0 }) };
        globalThis.window = { Toolasha: { Market: { tradeLedgerStore: store } } };
        expect(bridge.tradeLedgerStore()).toBe(store);
    });
});

describe('scrollPlannerInstance() reads the live planner, not its registration record', () => {
    test('the Market key it reads is bound to the planner singleton, which can say whether it is running', async () => {
        const { readFileSync } = await import('node:fs');
        const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
        const bridgeSource = read('./bundle-bridge.js');
        const key = bridgeSource.match(/scrollPlannerInstance\(\)\s*\{[\s\S]*?Market\?\.(\w+)/)[1];
        const market = read('../libraries/market.js');
        const importLine = market.split('\n').find((line) => line.includes('scroll-planner/scroll-planner.js'));
        // `Market.scrollPlanner` is the registry record { name, initialize, cleanup }; the chips need the singleton
        expect(importLine).toContain('scrollPlannerInstance');
        expect(key).toBe('scrollPlannerInstance');
        expect(market).toMatch(/^\s+scrollPlannerInstance,$/m);

        const { scrollPlannerInstance } = await import('../features/inventory/scroll-planner/scroll-planner.js');
        for (const method of ['isRunning', 'openWithSelection']) {
            expect(typeof scrollPlannerInstance[method]).toBe('function');
        }
        expect(scrollPlannerInstance.isRunning()).toBe(false);
    });

    test('hands back whatever the namespace holds', () => {
        const planner = { isRunning: () => true };
        globalThis.window = { Toolasha: { Market: { scrollPlannerInstance: planner } } };
        expect(bridge.scrollPlannerInstance()).toBe(planner);
    });
});
