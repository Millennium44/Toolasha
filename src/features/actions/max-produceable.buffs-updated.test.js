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
        getCharacterSkills: () => [],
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
        getSettingValue: (_k, fallback) => fallback,
        onSettingChange: (key, callback) => {
            (settingListeners[key] ??= []).push(callback);
        },
        offSettingChange: (key, callback) => {
            settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
        },
    },
}));
const market = vi.hoisted(() => ({ listeners: [] }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        fetch: async () => {},
        getPrice: () => null,
        on: (cb) => market.listeners.push(cb),
        off: (cb) => market.listeners.splice(market.listeners.indexOf(cb), 1),
    },
}));
vi.mock('./action-panel-sort.js', () => ({
    default: {
        initialize: async () => {
            if (world.gate) await world.gate;
        },
        updateProfit: () => {},
        updateExpPerHour: () => {},
        updateMaxProduceable: () => {},
        isPinned: () => false,
        triggerSort: () => {},
        registerPanel: () => {},
        unregisterPanel: () => {},
        clearAllPanels: () => {},
    },
}));
vi.mock('./action-filter.js', () => ({ default: { isFilterHidden: () => false } }));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('./production-profit.js', () => ({ calculateProductionProfit: async () => null }));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => null,
}));
vi.mock('../../utils/tea-parser.js', () => ({ parseArtisanBonus: () => 0, getDrinkConcentration: () => 0 }));
vi.mock('../../utils/action-panel-helper.js', () => ({
    onActionTile: () => {
        tiles.registered += 1;
        return () => {
            tiles.unregistered += 1;
        };
    },
    resolveActionTile: () => ({ actionHrid: null, actionDetails: null }),
}));

const maxProduceable = (await import('./max-produceable.js')).default;

const liveCount = (event) => (events.handlers[event] || []).length;

describe('buffs_updated redraws the tiles', () => {
    beforeEach(() => {
        maxProduceable.disable();
        world.gate = null;
        events.handlers = {};
        vi.useFakeTimers();
    });

    afterEach(() => {
        maxProduceable.disable();
        vi.useRealTimers();
    });

    test('a burst of buffs_updated triggers one debounced redraw', async () => {
        await maxProduceable.initialize();
        const redraw = vi.spyOn(maxProduceable, 'updateAllCounts').mockImplementation(async () => {});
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
        await maxProduceable.initialize();
        const redraw = vi.spyOn(maxProduceable, 'updateAllCounts').mockImplementation(async () => {});
        events.handlers.buffs_updated[0]({});
        maxProduceable.disable();
        expect(liveCount('buffs_updated')).toBe(0);
        vi.advanceTimersByTime(1000);
        expect(redraw).not.toHaveBeenCalled();
    });
});

describe('the hide-negative-profit setting redraws the tiles', () => {
    test('a toggle redraws, and disable() removes the listener', async () => {
        maxProduceable.disable();
        world.gate = null;
        await maxProduceable.initialize();
        const redraw = vi.spyOn(maxProduceable, 'updateAllCounts').mockImplementation(async () => {});
        const listeners = () => settingListeners.actionPanel_hideNegativeProfit || [];
        expect(listeners()).toHaveLength(1);

        listeners()[0](true);
        expect(redraw).toHaveBeenCalledTimes(1);

        maxProduceable.disable();
        expect(listeners()).toHaveLength(0);
        redraw.mockRestore();
    });
});

describe('a market price change redraws the tiles', () => {
    test('once per burst, and not after disable', async () => {
        maxProduceable.disable();
        world.gate = null;
        vi.useFakeTimers();
        await maxProduceable.initialize();
        const redraw = vi.spyOn(maxProduceable, 'updateAllCounts').mockImplementation(async () => {});
        try {
            expect(market.listeners).toHaveLength(1);
            market.listeners[0]({ full: true, keys: new Set() });
            market.listeners[0]({ full: false, keys: new Set(['/items/apple:0']) });
            vi.advanceTimersByTime(300);
            expect(redraw).toHaveBeenCalledTimes(1);
            maxProduceable.disable();
            expect(market.listeners).toHaveLength(0);
        } finally {
            redraw.mockRestore();
            vi.useRealTimers();
        }
    });
});
