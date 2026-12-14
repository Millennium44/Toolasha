/**
 * @vitest-environment happy-dom
 *
 * Reset layout and the overlay's saved geometry.
 *
 * The overlay's record holds where the panel was dragged to and how big it was resized. Reset puts the size
 * back to the opening one and leaves the panel where it stands, so it may forget only the size: forgetting the
 * whole record left the panel in place until the next load, which then opened it at the default corner.
 *
 * The geometry store is the real one over a stood-in database, since what is left in storage is the point.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: new Map(), transactions: [] }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: () => 'off', Z_HUD: 50, Z_FLOATING_PANEL: 1100, Z_POPUP: 9000 },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key) => (store.data.has(key) ? JSON.parse(JSON.stringify(store.data.get(key))) : null),
        tryGetMany: async (keys) => {
            // One transaction however many keys it carries, which is what the
            // panel's start-up read is counted on
            store.transactions.push([...keys]);
            return new Map(
                keys.map((key) => [
                    key,
                    store.data.has(key)
                        ? { found: true, value: JSON.parse(JSON.stringify(store.data.get(key))) }
                        : { found: false, value: null },
                ])
            );
        },
        setJSON: async (key, value) => {
            store.data.set(key, JSON.parse(JSON.stringify(value)));
            return true;
        },
        tryGet: async (key) =>
            store.data.has(key)
                ? { found: true, value: JSON.parse(JSON.stringify(store.data.get(key))) }
                : { found: false, value: null },
        set: async (key, value) => {
            store.data.set(key, JSON.parse(JSON.stringify(value)));
            return true;
        },
    },
}));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({ registerTimeout: () => {}, registerInterval: () => {}, clearAll: () => {} }),
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
    PANEL_Z_CAP: 1199,
}));
vi.mock('../../utils/floating-panel.js', () => ({
    panelHeightCap: (px, fraction = 0.8) =>
        `min(${px}px, calc(var(--toolasha-visual-viewport-height, 100vh) * ${fraction}))`,
    makeDraggable: () => () => {},
    makeResizable: () => () => {},
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_scoped`,
    readScopedCheckedFrom: async () => ({ ok: true, value: null }),
    readScoped: async () => null,
    writeScoped: async () => {},
}));
/** What the confirm dialog answers */
const dialog = vi.hoisted(() => ({ answer: null }));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => dialog.answer }));

// The real registry is module-level and has no way to take a row back out, so a
// row registered inside one test is offered to every test after it — which is
// two extra chips in the popover and a `chipState()` nobody wrote an
// expectation for. Only the list is stood in for; every rule about rows
// (`resolveRows`, the empty-tile policy) is the real one.
const registry = vi.hoisted(() => ({ rows: [] }));
vi.mock('../../utils/overlay-rows.js', async (importActual) => ({
    ...(await importActual()),
    registeredRows: () => [...registry.rows],
}));

const overlayPanel = (await import('./overlay-panel.js')).default;
const { saveGeometry, saveCollapsed, allGeometry, _resetCaches } = await import('../../utils/panel-geometry.js');

/**
 * Let every promise a call started run out.
 * @returns {Promise<void>}
 */
async function settle() {
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

/** @returns {Object} The geometry map as stored */
function stored() {
    return store.data.get('panelGeometry') || {};
}

beforeEach(() => {
    store.data.clear();
    _resetCaches();
    dialog.answer = null;
    document.body.replaceChildren();
    window.innerWidth = 1600;
    window.innerHeight = 1000;

    registry.rows = [
        { key: 'dps', name: 'DPS', defaultVisible: true, render: (el) => (el.textContent = 'dps') },
        { key: 'luck', name: 'Luck', defaultVisible: true, render: (el) => (el.textContent = 'luck') },
    ];
    overlayPanel.settings = {
        visible: { dps: true, luck: true },
        order: ['luck', 'dps'],
        zoom: {},
        locked: true,
        textScale: 100,
        open: false,
        docked: false,
        dockHeightPx: null,
    };
    overlayPanel.savedLayouts = [];
    overlayPanel.undoState = null;
});

afterEach(() => {
    overlayPanel.hide();
});

describe('Reset layout forgets the size, not where the panel was dragged to', () => {
    test('the stored position stays, the stored size goes, and other panels are untouched', async () => {
        // Dragged, then resized, with a neighbor's record beside it (two panels, both moved)
        await saveGeometry('overlayPanel', { left: 640, top: 310 });
        await saveGeometry('overlayPanel', { width: 900, height: 620 });
        await saveGeometry('watchlist', { left: 12, top: 34, width: 500, height: 400 });
        await saveCollapsed('watchlist', true);

        overlayPanel.show();
        await settle();
        expect(overlayPanel.panel.style.left).toBe('640px');
        expect(overlayPanel.panel.style.width).toBe('900px');

        dialog.answer = 'reset';
        await overlayPanel._resetLayout();
        await settle();

        // On screen the panel has not moved, only gone back to its opening size
        expect(overlayPanel.panel.style.left).toBe('640px');
        expect(overlayPanel.panel.style.top).toBe('310px');
        expect(overlayPanel.panel.style.width).toBe('480px');

        // So storage has to agree, or the next load opens it at the default corner instead
        expect(stored().overlayPanel).toEqual({ left: 640, top: 310 });
        expect((await allGeometry()).overlayPanel).toEqual({ left: 640, top: 310 });
        expect(stored().watchlist).toEqual({ left: 12, top: 34, width: 500, height: 400, collapsed: true });
    });

    test('the next open lands where the panel was left, at the opening size', async () => {
        await saveGeometry('overlayPanel', { left: 640, top: 310, width: 900, height: 620 });
        overlayPanel.show();
        await settle();
        dialog.answer = 'reset';
        await overlayPanel._resetLayout();
        await settle();

        // A reload: nothing in memory, only what was stored
        overlayPanel.hide();
        _resetCaches();
        overlayPanel.show();
        await settle();

        expect(overlayPanel.panel.style.left).toBe('640px');
        expect(overlayPanel.panel.style.top).toBe('310px');
        expect(overlayPanel.panel.style.width).not.toBe('900px');
    });

    test('a panel never moved or resized has nothing to forget', async () => {
        overlayPanel.show();
        await settle();
        dialog.answer = 'reset';
        await overlayPanel._resetLayout();
        await settle();

        expect(stored().overlayPanel).toBeUndefined();
    });

    test('declining the dialog forgets nothing', async () => {
        await saveGeometry('overlayPanel', { left: 640, top: 310, width: 900, height: 620 });
        overlayPanel.show();
        await settle();
        dialog.answer = null;
        await overlayPanel._resetLayout();
        await settle();

        expect(stored().overlayPanel).toEqual({ left: 640, top: 310, width: 900, height: 620 });
    });
});
