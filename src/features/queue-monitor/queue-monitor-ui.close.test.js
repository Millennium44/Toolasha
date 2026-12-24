/** @vitest-environment happy-dom */

/**
 * The Queue Monitor's ✕: pressing it switches the panel's setting off (the feature's setting listener then
 * takes the panel down), and it neither collapses the panel nor starts a drag.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ ui: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1000,
        // What the feature's `queueMonitor` listener does when the setting goes off
        setSetting: vi.fn((key, value) => {
            if (key === 'queueMonitor' && value === false) world.ui?.disable();
        }),
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/storage.js', () => ({ default: { get: vi.fn(async () => false), set: vi.fn() } }));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: vi.fn(),
    unregisterFloatingPanel: vi.fn(),
    bringPanelToFront: vi.fn(),
}));
vi.mock('./queue-snapshot.js', () => ({
    default: { getOtherCharacterSnapshots: () => [], getSeenAt: () => 0, refresh: async () => {} },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    markPanelInteracted: vi.fn(),
    saveGeometry: vi.fn(async () => {}),
    clearGeometry: vi.fn(async () => {}),
    clearSize: vi.fn(async () => {}),
    restoreGeometry: vi.fn(async () => {}),
}));

const { default: ui } = await import('./queue-monitor-ui.js');
const config = (await import('../../core/config.js')).default;
const storage = (await import('../../core/storage.js')).default;
world.ui = ui;

const panel = () => document.getElementById('toolasha-queue-monitor');

beforeEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
});

afterEach(() => {
    ui.disable();
});

describe('queue monitor close button', () => {
    test('pressing ✕ switches the queueMonitor setting off and the panel goes away', async () => {
        await ui.initialize();
        expect(panel()).not.toBeNull();
        document.getElementById('toolasha-qm-close').click();
        expect(config.setSetting).toHaveBeenCalledWith('queueMonitor', false);
        expect(panel()).toBeNull();
    });

    test('✕ does not collapse the panel or save a collapse state', async () => {
        config.setSetting.mockImplementationOnce(() => {});
        await ui.initialize();
        document.getElementById('toolasha-qm-close').click();
        expect(storage.set).not.toHaveBeenCalledWith('queueMonitor_collapsed', expect.anything(), 'settings');
        expect(document.getElementById('toolasha-qm-toggle').textContent).toBe('−');
    });
});

describe('queue monitor header under a finger', () => {
    test('minimize and close are at least 28px each way', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        await ui.initialize();
        for (const id of ['toolasha-qm-toggle', 'toolasha-qm-close']) {
            const button = document.getElementById(id);
            expect([button.style.minWidth, button.style.minHeight]).toEqual(['28px', '28px']);
        }
        vi.unstubAllGlobals();
    });
});
