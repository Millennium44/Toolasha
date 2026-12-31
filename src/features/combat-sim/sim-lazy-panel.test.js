/** @vitest-environment happy-dom */

/**
 * The Combat Sim and Lab Sim panels are built the first time something asks for them, not at login.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const ui = vi.hoisted(() => {
    const make = () => {
        const fake = {
            panel: null,
            builds: 0,
            buildPanel: vi.fn(() => {
                if (fake.panel) return;
                fake.builds += 1;
                fake.panel = {};
            }),
            toggle: vi.fn(),
            show: vi.fn(),
            openPreconfigured: vi.fn(),
            destroy: vi.fn(() => {
                fake.panel = null;
            }),
            reopenWhenReady: vi.fn(),
        };
        return fake;
    };
    return { combat: make(), lab: make(), commands: {} };
});

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: () => true,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('./combat-sim-ui.js', () => ({ default: ui.combat }));
vi.mock('./lab-sim-ui.js', () => ({ default: ui.lab }));
vi.mock('./combat-sim-runner.js', () => ({ cancelSimulation: () => {}, isSimulationInFlight: () => false }));
vi.mock('./all-zones-runner.js', () => ({ cancelAllZonesSimulation: () => {} }));
vi.mock('./labyrinth-sim-cache.js', () => ({ cancelSimulation: () => {} }));
vi.mock('./loadout-sim-button.js', () => ({ watchLoadoutModals: () => () => {} }));
vi.mock('../../utils/command-registry.js', () => ({
    registerCommand: (command) => {
        ui.commands[command.name] = command;
    },
    unregisterCommand: () => {},
}));

const { default: combatSim } = await import('./combat-sim.js');
const { default: labSim } = await import('./lab-sim.js');

beforeEach(() => {
    for (const fake of [ui.combat, ui.lab]) {
        fake.panel = null;
        fake.builds = 0;
        vi.clearAllMocks();
    }
});

afterEach(() => {
    combatSim.disable();
    labSim.disable();
});

describe('the sim panels', () => {
    test('are not built at login, and are built once by the first open', () => {
        combatSim.initialize();
        labSim.initialize();
        expect(ui.combat.builds).toBe(0);
        expect(ui.lab.builds).toBe(0);

        for (const name of ['Combat Simulator', 'Lab Simulator']) {
            ui.commands[name].run();
            ui.commands[name].run();
        }
        expect(ui.combat.builds).toBe(1);
        expect(ui.lab.builds).toBe(1);
        expect(ui.combat.toggle).toHaveBeenCalledTimes(2);
        expect(ui.lab.toggle).toHaveBeenCalledTimes(2);
    });

    test('a labyrinth tile builds the Lab Sim and hands it the request', () => {
        labSim.initialize();

        document.dispatchEvent(new CustomEvent('mwi-labsim-open', { detail: { roomLevel: 40 } }));

        expect(ui.lab.builds).toBe(1);
        expect(ui.lab.openPreconfigured).toHaveBeenCalledWith({ roomLevel: 40 });
        // Once built the panel has its own listener, so the feature leaves later requests to it
        document.dispatchEvent(new CustomEvent('mwi-labsim-open', { detail: { roomLevel: 60 } }));
        expect(ui.lab.openPreconfigured).toHaveBeenCalledTimes(1);
    });

    test('a Combat Sim left open is still offered its reopen, and not once switched off', () => {
        combatSim.initialize();
        const [stillWanted] = ui.combat.reopenWhenReady.mock.calls[0];
        expect(stillWanted()).toBe(true);

        combatSim.disable();
        expect(stillWanted()).toBe(false);
    });

    test('a Lab Sim left open is still offered its reopen, and not once switched off', () => {
        labSim.initialize();
        const [stillWanted] = ui.lab.reopenWhenReady.mock.calls[0];
        expect(stillWanted()).toBe(true);

        labSim.disable();
        expect(stillWanted()).toBe(false);
        document.dispatchEvent(new CustomEvent('mwi-labsim-open', { detail: {} }));
        expect(ui.lab.builds).toBe(0);
    });
});
