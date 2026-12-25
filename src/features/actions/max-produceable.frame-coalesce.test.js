/** @vitest-environment happy-dom */

// Mocks as in max-produceable.test.js; this file covers the frame work of the font fit.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    actionDetails: {},
    actionDetailMap: {},
    inventory: [],
    itemDetailMap: {},
    drinkSlots: [],
}));

const settings = vi.hoisted(() => ({
    values: {},
}));

const sortCalls = vi.hoisted(() => ({
    triggerSort: 0,
    registerPanel: 0,
}));

const buffs = vi.hoisted(() => ({
    artisanBonus: 0,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetailMap, actionDetailMap: game.actionDetailMap }),
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => game.drinkSlots,
        setScrollSimulation: () => {},
        clearScrollSimulation: () => {},
        isBuffBeingSimulated: () => false,
        on: () => {},
        off: () => {},
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {} },
}));

// Real subscribe/unsubscribe bookkeeping, unlike a no-op stub, so a test can
// prove a disable+initialize cycle does not accumulate listeners.
const settingListeners = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings.values[key] ?? true,
        getSettingValue: (_k, fallback) => fallback,
        onSettingChange: (key, callback) => {
            (settingListeners[key] ??= []).push(callback);
            return () => {
                settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
            };
        },
        offSettingChange: (key, callback) => {
            settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
        },
        COLOR_BORDER: '#333',
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_WARNING: '#ff0',
        SCRIPT_COLOR_ALERT: '#fa0',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, fetch: async () => {}, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./action-panel-sort.js', () => ({
    default: {
        initialize: async () => {},
        updateProfit: () => {},
        updateExpPerHour: () => {},
        updateMaxProduceable: () => {},
        isPinned: () => false,
        triggerSort: () => {
            sortCalls.triggerSort += 1;
        },
        registerPanel: () => {
            sortCalls.registerPanel += 1;
        },
        unregisterPanel: () => {},
        clearAllPanels: () => {},
    },
}));

vi.mock('./action-filter.js', () => ({
    default: { isFilterHidden: () => false },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('./production-profit.js', () => ({ calculateProductionProfit: async () => null }));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => null,
}));

vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: () => buffs.artisanBonus,
    getDrinkConcentration: () => 0,
}));

const maxProduceable = (await import('./max-produceable.js')).default;

/** Animation frames queued and never run, as in a hidden tab */
let frames = [];

function addTile() {
    const panel = document.createElement('div');
    const display = document.createElement('div');
    display.innerHTML = '<div class="mwi-action-stat-line"><span>Can produce: 12</span></div>';
    panel.append(display);
    document.body.append(panel);
    return { panel, display };
}

describe('max produceable frame work while no frame runs', () => {
    beforeEach(() => {
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (callback) => {
            frames.push(callback);
            return frames.length;
        });
    });
    afterEach(() => {
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    test('repeated fits and layout syncs of a tile queue one frame each', () => {
        const { panel, display } = addTile();
        for (let i = 0; i < 5; i += 1) {
            maxProduceable.fitLineFontSizes(panel, display);
            maxProduceable.scheduleStatsLayoutSync(panel, display);
        }
        expect(frames.length).toBe(2);

        // After the frames run, a new request queues again
        const queued = frames;
        frames = [];
        for (const frame of queued) frame();
        frames = [];
        maxProduceable.fitLineFontSizes(panel, display);
        expect(frames.length).toBe(1);
    });

    test('a hidden tile is revealed without zero-width retries', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { panel, display } = addTile();
        panel.style.display = 'none';
        display.style.visibility = 'hidden';
        maxProduceable.fitLineFontSizes(panel, display);

        let ran = 0;
        for (let round = 0; round < 6; round += 1) {
            const queued = frames;
            frames = [];
            for (const frame of queued) frame();
            ran += queued.length;
            vi.advanceTimersByTime(100);
        }

        expect(ran).toBe(1);
        expect(display.style.visibility).toBe('');
        expect(vi.getTimerCount()).toBe(0);
    });
});
