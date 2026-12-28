/** @vitest-environment happy-dom */

/** The palette's "Labyrinth Run Forecast" command, run through the registry it is registered in */

import { describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({
    panel: null,
    buildPanel: vi.fn(),
    showForecast: vi.fn(),
    reopenWhenReady: vi.fn(),
    destroy: vi.fn(),
}));
const commands = vi.hoisted(() => new Map());

vi.mock('./lab-sim-ui.js', () => ({ default: ui }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('./combat-sim-runner.js', () => ({ cancelSimulation: () => {} }));
vi.mock('./sim-tab-button.js', () => ({ createSimTabButton: () => null, removeSimTabStyleIfUnused: () => {} }));
vi.mock('../../utils/command-registry.js', () => ({
    registerCommand: (command) => commands.set(command.name, command),
    unregisterCommand: (name) => commands.delete(name),
}));

const { default: labSim } = await import('./lab-sim.js');

describe('the Labyrinth Run Forecast command', () => {
    it('builds the panel and opens its Run tab, and goes away with the feature', () => {
        labSim.initialize();
        commands.get('Labyrinth Run Forecast').run();
        expect(ui.buildPanel).toHaveBeenCalled();
        expect(ui.showForecast).toHaveBeenCalled();

        labSim.disable();
        expect(commands.has('Labyrinth Run Forecast')).toBe(false);
    });
});
