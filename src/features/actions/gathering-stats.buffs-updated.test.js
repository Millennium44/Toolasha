/**
 * @vitest-environment happy-dom
 *
 * A buffs_updated message (house upgrade, seal used, guild or achievement buff) changes the
 * tile figures, so the tiles redraw once, debounced; disable() removes the listener.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    /** Held open to park initialize() inside the sort manager's read */
    gate: null,
    characterId: 'char1',
}));

/** Every live dataManager listener, by event, so leaks are countable. */
const events = vi.hoisted(() => ({ handlers: {} }));
/** How many tile observers are registered and how many have been dropped. */
const tiles = vi.hoisted(() => ({ registered: 0, unregistered: 0 }));
const settingListeners = vi.hoisted(() => ({}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getActionDetails: () => null,
        getInventory: () => [],
        on: (event, handler) => {
            (events.handlers[event] ??= []).push(handler);
        },
        off: (event, handler) => {
            events.handlers[event] = (events.handlers[event] || []).filter((h) => h !== handler);
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        onSettingChange: (key, callback) => {
            (settingListeners[key] ??= []).push(callback);
        },
        offSettingChange: (key, callback) => {
            settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
        },
    },
}));
vi.mock('./action-panel-sort.js', () => ({
    default: {
        initialize: async () => {
            if (world.gate) await world.gate;
        },
        clearAllPanels: () => {},
        unregisterPanel: () => {},
    },
}));
vi.mock('./action-filter.js', () => ({ default: {} }));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => null,
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    onActionTile: () => {
        tiles.registered += 1;
        return () => {
            tiles.unregistered += 1;
        };
    },
    resolveActionTile: () => ({ actionHrid: null, actionDetails: null }),
}));

const gatheringStats = (await import('./gathering-stats.js')).default;

const liveCount = (event) => (events.handlers[event] || []).length;

describe('buffs_updated redraws the tiles', () => {
    beforeEach(() => {
        gatheringStats.disable();
        world.gate = null;
        events.handlers = {};
        vi.useFakeTimers();
    });

    afterEach(() => {
        gatheringStats.disable();
        vi.useRealTimers();
    });

    test('a burst of buffs_updated triggers one debounced redraw', async () => {
        await gatheringStats.initialize();
        const redraw = vi.spyOn(gatheringStats, 'updateAllStats').mockImplementation(async () => {});
        expect(liveCount('buffs_updated')).toBe(1);

        for (const handler of events.handlers.buffs_updated) {
            handler({});
            handler({});
            handler({});
        }
        expect(redraw).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(redraw).toHaveBeenCalledTimes(1);
    });

    test('disable removes the listener and cancels a pending redraw', async () => {
        await gatheringStats.initialize();
        const redraw = vi.spyOn(gatheringStats, 'updateAllStats').mockImplementation(async () => {});
        events.handlers.buffs_updated[0]({});
        gatheringStats.disable();
        expect(liveCount('buffs_updated')).toBe(0);
        vi.advanceTimersByTime(1000);
        expect(redraw).not.toHaveBeenCalled();
    });
});
