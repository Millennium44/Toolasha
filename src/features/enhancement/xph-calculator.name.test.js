/** @vitest-environment happy-dom */

/** The panel's player-visible name, and that Ctrl+K still finds it by its old words. */

import { describe, test, expect, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => false,
        Z_FLOATING_PANEL: 1,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => ({ itemDetailMap: {} }) } }));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    markPanelInteracted: () => {},
    clampPanelToViewport: () => {},
    saveGeometry: async () => {},
    clearSize: async () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async () => {},
}));

const { default: calc } = await import('./xph-calculator.js');
const { registeredCommands } = await import('../../utils/command-registry.js');
const { filterCommands } = await import('../ui/command-palette.js');

afterEach(() => calc.disable());

describe('the Enhancing Calculator name', () => {
    test('the injected button and the panel title use it', () => {
        document.body.innerHTML = '<div class="EnhancingPanel_enhancingPanel"></div>';
        calc.initialize();
        expect(document.querySelector('.mwi-xph-calc-btn').textContent).toBe('Enhance Calc');
        expect(document.getElementById('mwi-xph-calc-panel').textContent).toContain('Enhancing Calculator');
    });

    test.each(['enhancing calc', 'xph', 'XP/hr', 'any item'])('Ctrl+K finds it by "%s"', (query) => {
        calc.initialize();
        // The palette searches the name and the hint of a registered command
        const commands = registeredCommands().map(({ name, hint }) => ({
            label: name,
            search: `${name} ${hint}`.toLowerCase(),
        }));
        expect(filterCommands(commands, query).map((command) => command.label)).toContain('Enhancing Calculator');
    });
});
