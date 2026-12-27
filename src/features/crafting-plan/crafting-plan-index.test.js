import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const PLAN = 'actionPanel_bestCraftingPlan';
const WALK = 'craftingPlan_guidedWalk';

const state = vi.hoisted(() => ({ settings: {}, changed: new Map(), loaded: new Set(), walkRunning: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        onSettingChange: (key, callback) => {
            state.changed.set(callback, key);
            return () => state.changed.delete(callback);
        },
        onSettingsLoaded: (callback) => {
            state.loaded.add(callback);
            return () => state.loaded.delete(callback);
        },
    },
}));
// The display's own gate and once-only guard, as in crafting-plan-display.js
vi.mock('./crafting-plan-display.js', () => {
    const display = {
        isInitialized: false,
        initialize: vi.fn(() => {
            if (state.settings['actionPanel_bestCraftingPlan']) display.isInitialized = true;
        }),
        ownsRunningWalk: () => false,
        disable: vi.fn(() => {
            display.isInitialized = false;
        }),
    };
    return { default: display };
});
vi.mock('./crafting-plan-walk.js', () => ({
    CRAFTING_PLAN_STARTER: 'crafting-plan',
    default: {
        initialize: () => {
            state.walkRunning = true;
        },
        disable: () => {
            state.walkRunning = false;
        },
    },
}));

const { default: display } = await import('./crafting-plan-display.js');
const { default: craftingPlan } = await import('./index.js');

const set = (key, value) => {
    state.settings[key] = value;
    for (const [callback, watched] of [...state.changed]) if (watched === key) callback(value);
};

describe('the plan panel follows its own setting while the guided walk keeps the feature running', () => {
    beforeEach(() => {
        state.settings = { [PLAN]: true, [WALK]: true };
    });
    afterEach(() => craftingPlan.disable());

    test('switched off, the plan goes and the walk stays', () => {
        craftingPlan.initialize();
        expect(display.isInitialized).toBe(true);

        set(PLAN, false);
        expect(display.isInitialized).toBe(false);
        expect(state.walkRunning).toBe(true);
    });

    test('switched on, the plan starts without a reload', () => {
        state.settings[PLAN] = false;
        craftingPlan.initialize();
        expect(display.isInitialized).toBe(false);

        set(PLAN, true);
        expect(display.isInitialized).toBe(true);
    });

    test('a whole settings reload is followed too', () => {
        craftingPlan.initialize();
        state.settings[PLAN] = false;
        state.loaded.forEach((callback) => callback());
        expect(display.isInitialized).toBe(false);
    });

    test('off, nothing is left listening, and a second start listens once', () => {
        craftingPlan.initialize();
        craftingPlan.initialize();
        expect(state.changed.size).toBe(1);
        craftingPlan.disable();
        expect(state.changed.size).toBe(0);
        expect(state.loaded.size).toBe(0);
        set(PLAN, true);
        expect(display.isInitialized).toBe(false);
    });
});
