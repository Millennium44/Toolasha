/**
 * @vitest-environment happy-dom
 *
 * Docking the overlay into the character column.
 *
 * Floating over the game is the wrong default for a panel that is always up:
 * whatever it covers is covered permanently, and moving it out of the way means
 * moving it somewhere else that is also in the way. Docked, it has its own space
 * and the tab body gives up the height — which only works if the column is
 * turned into a flex column while the panel is in it, and only stays working if
 * the panel is put back after React rebuilds that column.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const geometry = vi.hoisted(() => ({
    deferNextRestore: false,
    pending: [],
    restoreHeight: null,
    saved: {},
    saves: [],
}));
const rowValues = vi.hoisted(() => ({ values: {} }));

const dialog = vi.hoisted(() => ({ answer: null }));
const mobile = vi.hoisted(() => ({ mode: 'off' }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        // Only Mobile mode is read through this; 'off' keeps every desktop docking test on desktop
        getSettingValue: (key, fallback) => (key === 'mobileMode' ? mobile.mode : fallback),
        Z_HUD: 50,
        Z_FLOATING_PANEL: 1100,
        Z_POPUP: 9000,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => null,
        setJSON: async () => {},
        tryGetMany: async (keys) => new Map(keys.map((key) => [key, { found: false, value: null }])),
    },
}));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({ registerTimeout: () => {}, registerInterval: () => {}, clearAll: () => {} }),
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    markPanelInteracted: () => {},
    clampPanelToViewport: () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async (panel) => {
        if (geometry.restoreHeight) panel.style.height = geometry.restoreHeight;
        if (!geometry.deferNextRestore) return;
        geometry.deferNextRestore = false;
        await new Promise((resolve) => geometry.pending.push(resolve));
        panel.style.position = 'fixed';
        panel.style.top = '777px';
    },
    saveGeometry: async (key, value) => {
        geometry.saves.push(value);
        geometry.saved[key] = { ...geometry.saved[key], ...value };
    },
    clearGeometry: async () => {},
    clearSize: async () => {},
    allGeometry: async () => geometry.saved,
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
}));
vi.mock('../../utils/floating-panel.js', async (importActual) => ({
    panelHeightCap: (px, fraction = 0.8) =>
        `min(${px}px, calc(var(--toolasha-visual-viewport-height, 100vh) * ${fraction}))`,
    ...(await importActual()),
}));
vi.mock('../../utils/overlay-rows.js', async (importActual) => ({
    ...(await importActual()),
    registeredRows: () =>
        ['a', 'b', 'c', 'd', 'e'].map((key) => ({
            key,
            name: `Row ${key}`,
            render: (el) => {
                el.textContent = rowValues.values[key] ?? '';
            },
        })),
    resolveRows: (available, settings) => {
        const order = settings?.order || [];
        const byKey = new Map(available.map((row) => [row.key, row]));
        return order
            .filter((key) => byKey.has(key))
            .map((key) => ({ ...byKey.get(key), visible: settings.visible?.[key] === true }));
    },
    moveRow: (order) => order,
}));
vi.mock('../../utils/opanel-config.js', () => ({ fromOPanelConfig: () => null, toOPanelConfig: () => ({}) }));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => dialog.answer }));

const overlayPanel = (await import('./overlay-panel.js')).default;
overlayPanel.settingsUnread = false;

const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};
const ptr = (type, x, y) => new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });

afterEach(() => overlayPanel.hide());

describe('dragging the folded bar through the real makeDraggable', () => {
    test('a drag that starts on the summary text moves the panel and stays folded; a plain click unfolds', async () => {
        rowValues.values = { a: '10', b: '', c: '', d: '', e: '' };
        overlayPanel.settings.order = ['a'];
        overlayPanel.settings.visible = { a: true };
        overlayPanel.show();
        await flush();
        overlayPanel.panel.style.left = '100px';
        overlayPanel.panel.style.top = '100px';
        overlayPanel._setFolded(true);
        const text = overlayPanel.statusEl;

        text.dispatchEvent(ptr('pointerdown', 120, 110));
        document.dispatchEvent(ptr('pointermove', 170, 110));
        document.dispatchEvent(ptr('pointerup', 170, 110));
        text.dispatchEvent(ptr('click', 170, 110));
        expect(parseFloat(overlayPanel.panel.style.left)).not.toBe(100);
        expect(overlayPanel.folded).toBe(true);

        text.dispatchEvent(ptr('pointerdown', 120, 110));
        document.dispatchEvent(ptr('pointerup', 120, 110));
        text.dispatchEvent(ptr('click', 120, 110));
        expect(overlayPanel.folded).toBe(false);
    });

    test('the click lands on the header (pointer capture): a plain one unfolds, a drag or a button does not', async () => {
        rowValues.values = { a: '10', b: '', c: '', d: '', e: '' };
        overlayPanel.settings.order = ['a'];
        overlayPanel.settings.visible = { a: true };
        overlayPanel.show();
        await flush();
        overlayPanel._setFolded(true);
        const header = overlayPanel.headerEl;
        const text = overlayPanel.statusEl;

        // Dragged more than 4 px, click delivered to the header as the browser does after capture
        text.dispatchEvent(ptr('pointerdown', 120, 110));
        document.dispatchEvent(ptr('pointermove', 180, 110));
        document.dispatchEvent(ptr('pointerup', 180, 110));
        header.dispatchEvent(ptr('click', 180, 110));
        expect(overlayPanel.folded).toBe(true);

        // A header button's click is the button's
        const gear = [...header.querySelectorAll('button')].find((b) => b.textContent === '⚙');
        gear.dispatchEvent(ptr('click', 5, 5));
        expect(overlayPanel.folded).toBe(true);
        overlayPanel.closePicker();

        text.dispatchEvent(ptr('pointerdown', 120, 110));
        document.dispatchEvent(ptr('pointerup', 120, 110));
        header.dispatchEvent(ptr('click', 120, 110));
        expect(overlayPanel.folded).toBe(false);
    });
});
