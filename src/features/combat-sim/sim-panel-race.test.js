/** @vitest-environment happy-dom */

/**
 * The sim panels are built the first time something asks for them, so the player can act before what the panel
 * remembers has been read back. Real UIs, real feature modules and the real panel-geometry.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => {
    const state = { values: {}, gate: null };
    const wait = async () => {
        if (state.gate) await state.gate;
    };
    // What a read finds is what was stored when it was asked for, as on a real transaction
    const snapshot = (key) => (key in state.values ? structuredClone(state.values[key]) : null);
    const found = (value) => (value === null ? { found: false, value: null } : { found: true, value });
    state.api = {
        get: async (key, _store, fallback) => {
            const value = snapshot(key);
            await wait();
            return value === null ? fallback : value;
        },
        tryGet: async (key) => {
            const value = snapshot(key);
            await wait();
            return found(value);
        },
        getJSON: async (key, store, fallback) => state.api.get(key, store, fallback),
        setJSON: async (key, value) => state.api.set(key, value),
        getMany: async (keys) => {
            const values = new Map(keys.map((key) => [key, snapshot(key)]));
            await wait();
            return values;
        },
        tryGetMany: async (keys) => {
            const values = new Map(keys.map((key) => [key, found(snapshot(key))]));
            await wait();
            return values;
        },
        set: async (key, value) => {
            state.values[key] = structuredClone(value);
            return true;
        },
        delete: async (key) => {
            delete state.values[key];
            return true;
        },
        update: async (key, mutate) => {
            const value = mutate(snapshot(key) ?? undefined, key in state.values);
            if (value === undefined) return { written: false, value: snapshot(key) };
            state.values[key] = structuredClone(value);
            return { written: true, value };
        },
    };
    return state;
});

vi.mock('../../core/storage.js', () => ({ default: store.api }));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 100,
        getSetting: (key) => key === 'combatSim' || key === 'labSim',
        getSettingValue: (_key, fallback) => fallback,
        setSetting: () => {},
        setSettingValue: () => {},
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        offSettingsLoaded: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }),
        getItemDetails: () => null,
        getCommunityBuffLevel: () => 0,
        getSkills: () => [],
        getInventory: () => [],
        getCurrentCharacterId: () => 'me',
        getCurrentCharacterGameMode: () => 'standard',
        characterItems: [],
        characterEquipment: new Map(),
        characterData: { characterAbilities: [] },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getLabyrinthMonsters: () => [
        { hrid: '/monsters/abyssal', name: 'Abyssal' },
        { hrid: '/monsters/mimic', name: 'Mimic' },
    ],
}));
vi.mock('./sim-editor.js', () => ({
    SimEditor: class {
        constructor() {
            this.ready = false;
        }
        initEditor() {
            this.ready = true;
        }
        isInitialized() {
            return this.ready;
        }
        applyLoadoutByName() {}
        rebuild() {}
        destroy() {}
        cleanup() {}
        reset() {}
        getEditedDTOs() {
            return null;
        }
    },
}));

const { default: labSimUI } = await import('./lab-sim-ui.js');
const { default: combatSimUI } = await import('./combat-sim-ui.js');
const { default: labSim } = await import('./lab-sim.js');
const { default: combatSim } = await import('./combat-sim.js');
const geometry = await import('../../utils/panel-geometry.js');

const flush = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const pick = (ui, selector, value) => {
    const el = ui.panel.querySelector(selector);
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
};

beforeEach(() => {
    store.values = {};
    store.gate = null;
    geometry._resetCaches?.();
    // As on a fresh page: nothing seen in storage yet
    combatSimUI._storedValues?.clear();
    labSimUI._storedValues?.clear();
    labSimUI._viewChoices = { wide: null, narrow: null };
});

afterEach(async () => {
    await flush();
    labSim.disable();
    combatSim.disable();
    labSimUI.destroy();
    combatSimUI.destroy();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

const openTile = (detail) => document.dispatchEvent(new CustomEvent('mwi-labsim-open', { detail }));

describe('a sim panel built by the first thing that asks for it', () => {
    test.each([
        ['a labyrinth tile', () => {}],
        ['the Lab Sim button, then a tile', () => labSim._toggle()],
    ])('%s keeps the tile monster and level, and shows the panel once', async (_name, first) => {
        const show = vi.spyOn(labSimUI, 'show');
        labSim.initialize();
        first();
        openTile({ monsterHrid: '/monsters/mimic', roomLevel: 140 });
        await flush();
        expect(labSimUI.panel.querySelector('#mwi-labsim-monster').value).toBe('/monsters/mimic');
        expect(labSimUI.panel.querySelector('#mwi-labsim-level').value).toBe('140');
        expect(show).toHaveBeenCalledTimes(1);
    });

    test('the chosen monster stays chosen when the panel is closed and opened again', async () => {
        labSim.initialize();
        labSim._toggle();
        await flush();
        pick(labSimUI, '#mwi-labsim-monster', '/monsters/mimic');
        labSimUI.hide();
        labSimUI.show();
        expect(labSimUI.panel.querySelector('#mwi-labsim-monster').value).toBe('/monsters/mimic');
    });

    test('the first open of the Combat Sim shows it once', async () => {
        const show = vi.spyOn(combatSimUI, 'show');
        combatSim.initialize();
        combatSim._toggle();
        await flush();
        expect(show).toHaveBeenCalledTimes(1);
    });
});
