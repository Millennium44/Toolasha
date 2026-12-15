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

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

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
vi.mock('../../utils/floating-panel.js', () => ({
    panelHeightCap: (px, fraction = 0.8) =>
        `min(${px}px, calc(var(--toolasha-visual-viewport-height, 100vh) * ${fraction}))`,
    makeDraggable: () => () => {},
    makeResizable: () => () => {},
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
// These tests hand the panel its settings instead of having them read
overlayPanel.settingsUnread = false;

function buildColumn() {
    const management = document.createElement('div');
    management.id = 'management-root';
    management.className = 'CharacterManagement_characterManagement__test';
    const characterTabs = document.createElement('div');
    characterTabs.className = 'CharacterManagement_tabsComponentContainer__test';
    const component = document.createElement('div');
    component.className = 'TabsComponent_tabsComponent__test';
    const strip = document.createElement('div');
    strip.className = 'TabsComponent_tabsContainer__test';
    const tablist = document.createElement('div');
    tablist.setAttribute('role', 'tablist');
    const tab = document.createElement('button');
    tab.setAttribute('role', 'tab');
    tablist.appendChild(tab);
    strip.appendChild(tablist);
    const panels = document.createElement('div');
    panels.className = 'TabsComponent_tabPanelsContainer__test';
    component.append(strip, panels);
    characterTabs.appendChild(component);
    management.appendChild(characterTabs);
    document.body.appendChild(management);
    return component;
}

const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};
const foldButton = () =>
    [...overlayPanel.panel.querySelectorAll('button')].find((b) => ['—', '+'].includes(b.textContent));
const bar = () => overlayPanel.statusEl.textContent;

beforeEach(() => {
    geometry.saved = {};
    geometry.saves = [];
    geometry.restoreHeight = null;
    rowValues.values = { a: '10', b: '', c: '20 gold', d: '30', e: '40' };
    overlayPanel.settings.docked = false;
    overlayPanel.settings.dockHeightPx = null;
    overlayPanel.settings.locked = true;
    overlayPanel.settings.order = ['a', 'b', 'c', 'd', 'e'];
    overlayPanel.settings.visible = { a: true, b: true, c: true, d: true, e: true };
    overlayPanel.folded = false;
    overlayPanel.foldLoaded = false;
    overlayPanel.foldTouched = false;
    window.innerHeight = 900;
});

afterEach(() => {
    overlayPanel.hide();
    document.getElementById('management-root')?.remove();
});

describe('folding the overlay to its title bar', () => {
    test('the button sits right after the title and before lock, dock, gear and close', () => {
        overlayPanel.show();
        const labels = [...overlayPanel.headerEl.querySelectorAll('button')].map((b) => b.textContent);
        expect(labels.slice(0, 2)).toEqual(['—', '🔒']);
        expect(labels.slice(-1)).toEqual(['✕']);
    });

    test('folded floating: tiles hidden not destroyed, height drops to the bar, width and position kept', async () => {
        overlayPanel.show();
        await flush();
        overlayPanel.panel.style.height = '320px';
        overlayPanel.panel.style.width = '400px';
        overlayPanel.panel.style.left = '33px';
        const tilesBefore = overlayPanel.tiles.size;

        foldButton().click();
        expect(overlayPanel.panel.dataset.folded).toBe('true');
        expect(overlayPanel.scrollEl.style.display).toBe('none');
        expect(overlayPanel.panel.style.height).toBe('auto');
        expect(overlayPanel.panel.style.width).toBe('400px');
        expect(overlayPanel.panel.style.left).toBe('33px');
        expect(overlayPanel.tiles.size).toBe(tilesBefore);
        expect(foldButton().textContent).toBe('+');

        foldButton().click();
        expect(overlayPanel.panel.dataset.folded).toBe('false');
        expect(overlayPanel.scrollEl.style.display).toBe('');
        expect(overlayPanel.panel.style.height).toBe('320px');
        expect(foldButton().textContent).toBe('—');
    });

    test('the bar shows the first three tiles that have a value, in layout order, skipping a blank one', async () => {
        overlayPanel.show();
        await flush();
        foldButton().click();
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay · 10 · 20 gold · 30');

        overlayPanel.settings.order = ['e', 'd', 'c', 'b', 'a'];
        overlayPanel._renderBody();
        expect(bar()).toBe(' · 40 · 30 · 20 gold');
    });

    test('a tile that gets its value while folded joins the bar on the next draw', async () => {
        rowValues.values = { a: '', b: '', c: '', d: '', e: '' };
        overlayPanel.show();
        await flush();
        foldButton().click();
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay');

        rowValues.values.b = '7';
        overlayPanel._renderBody();
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay · 7');
    });

    test('no tiles at all: the bar is just the title', async () => {
        overlayPanel.settings.visible = {};
        overlayPanel.settings.order = [];
        overlayPanel.show();
        await flush();
        foldButton().click();
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay');
        expect(overlayPanel.panel.dataset.folded).toBe('true');
    });

    test('clicking the bar text unfolds; a click that ended a drag does not', async () => {
        overlayPanel.show();
        await flush();
        foldButton().click();

        const down = new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 });
        overlayPanel.titleGroup.dispatchEvent(down);
        overlayPanel.titleGroup.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 80, clientY: 40 }));
        expect(overlayPanel.folded).toBe(true);

        overlayPanel.statusEl.click();
        expect(overlayPanel.folded).toBe(false);
    });

    test('the fold is saved with the geometry and survives a reload while folded', async () => {
        overlayPanel.show();
        await flush();
        foldButton().click();
        expect(geometry.saved.overlayPanel.folded).toBe(true);

        // A reload: nothing in memory but what was stored
        overlayPanel.hide();
        overlayPanel.folded = false;
        overlayPanel.foldLoaded = false;
        overlayPanel.foldTouched = false;
        overlayPanel.show();
        await flush();
        expect(overlayPanel.panel.dataset.folded).toBe('true');
        expect(overlayPanel.scrollEl.style.display).toBe('none');
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay · 10 · 20 gold · 30');

        foldButton().click();
        expect(geometry.saved.overlayPanel.folded).toBe(false);
    });

    test('a press made before the stored value arrives outranks it', async () => {
        geometry.saved = { overlayPanel: { folded: true } };
        overlayPanel.show();
        // Not yet read: the player unfolds, which is the later word
        overlayPanel._setFolded(false);
        await flush();
        expect(overlayPanel.folded).toBe(false);
        expect(overlayPanel.panel.dataset.folded).toBe('false');
    });

    test('the saved height lands after a folded open: the panel stays folded and unfolds to it', async () => {
        geometry.saved = { overlayPanel: { folded: true } };
        geometry.deferNextRestore = true;
        overlayPanel.show();
        await flush();
        expect(overlayPanel.folded).toBe(true);
        overlayPanel.panel.style.height = '410px';
        geometry.pending.forEach((resolve) => resolve());
        await flush();
        expect(overlayPanel.panel.style.height).toBe('auto');
        foldButton().click();
        expect(overlayPanel.panel.style.height).toBe('410px');
    });

    test('docked: the bar is one row, the column gets its height back, and unfolding restores the fit', () => {
        const column = buildColumn();
        overlayPanel.settings.docked = true;
        overlayPanel.show();
        const host = overlayPanel.dockHost;
        expect(host).toBe(column);
        overlayPanel.panel.style.height = '300px';

        foldButton().click();
        expect(overlayPanel.panel.style.height).toBe('auto');
        expect(overlayPanel.panel.querySelector('[data-overlay-dock-bar]').style.display).toBe('none');

        overlayPanel._fitDock();
        expect(overlayPanel.panel.style.height).toBe('auto');

        foldButton().click();
        expect(overlayPanel.panel.style.height).not.toBe('auto');
        expect(overlayPanel.panel.querySelector('[data-overlay-dock-bar]').style.display).toBe('');
    });

    test('toggling the dock while folded rebuilds the panel still folded, both ways', async () => {
        const column = buildColumn();
        overlayPanel.show();
        await flush();
        foldButton().click();

        overlayPanel.toggleDock();
        expect(overlayPanel.panel.parentElement).toBe(column);
        expect(overlayPanel.panel.dataset.folded).toBe('true');
        expect(overlayPanel.panel.style.height).toBe('auto');
        expect(foldButton().textContent).toBe('+');
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay · 10 · 20 gold · 30');

        overlayPanel.toggleDock();
        expect(overlayPanel.panel.parentElement).toBe(document.body);
        expect(overlayPanel.panel.dataset.folded).toBe('true');
        expect(overlayPanel.panel.style.height).toBe('auto');

        foldButton().click();
        expect(overlayPanel.panel.style.height).not.toBe('auto');
    });

    test('folding does not change the column count (the hidden scroller measures zero)', async () => {
        overlayPanel.show();
        await flush();
        const columns = overlayPanel.columns;
        const applied = vi.spyOn(overlayPanel, '_refitPreset');
        foldButton().click();
        overlayPanel._onPanelResized();
        overlayPanel._onViewportChange();
        expect(overlayPanel.columns).toBe(columns);
        expect(applied).not.toHaveBeenCalled();
    });

    test('a layout switch while folded leaves it folded and keeps the fold in the stored geometry', async () => {
        overlayPanel.show();
        await flush();
        foldButton().click();
        await overlayPanel._applyLayout(
            {
                settings: { version: 2, order: ['d', 'e'], visible: { d: true, e: true }, columns: 2 },
                geometry: { left: 5 },
            },
            'Layout'
        );
        expect(overlayPanel.folded).toBe(true);
        expect(overlayPanel.panel.dataset.folded).toBe('true');
        expect(geometry.saved.overlayPanel.folded).toBe(true);
        expect(overlayPanel.titleGroup.textContent).toBe('Overlay · 30 · 40');
    });

    test('on a phone the same fold works, floating', async () => {
        mobile.mode = 'on';
        try {
            overlayPanel.show();
            await flush();
            foldButton().click();
            expect(overlayPanel.panel.dataset.folded).toBe('true');
            expect(overlayPanel.panel.style.height).toBe('auto');
        } finally {
            mobile.mode = 'off';
        }
    });

    test('a layout applied while folded stays header-only and unfolds to the layout height', async () => {
        overlayPanel.show();
        await flush();
        overlayPanel.panel.style.height = '320px';
        foldButton().click();

        geometry.restoreHeight = '555px';
        await overlayPanel._applyLayout(
            { settings: { version: 2, order: ['d'], visible: { d: true }, columns: 2 }, geometry: { height: 555 } },
            'Layout'
        );
        expect(overlayPanel.folded).toBe(true);
        expect(overlayPanel.panel.style.height).toBe('auto');

        foldButton().click();
        expect(overlayPanel.panel.style.height).toBe('555px');
    });

    test('Reset while folded stays header-only and unfolds to the default height', async () => {
        overlayPanel.show();
        await flush();
        overlayPanel.panel.style.height = '700px';
        foldButton().click();

        dialog.answer = 'reset';
        await overlayPanel._resetLayout();
        expect(overlayPanel.folded).toBe(true);
        expect(overlayPanel.panel.style.height).toBe('auto');

        foldButton().click();
        expect(overlayPanel.panel.style.height).toBe('320px');
    });
});

describe('the folded bar on a phone-width viewport', () => {
    const realWidth = window.innerWidth;
    afterEach(() => {
        window.innerWidth = realWidth;
    });

    test('the status takes a full-width row of its own, two lines at most; unfolding puts it back', async () => {
        window.innerWidth = 412;
        overlayPanel.show();
        await flush();
        foldButton().click();
        const status = overlayPanel.statusEl;
        expect(overlayPanel.headerEl.style.flexWrap).toBe('wrap');
        expect(overlayPanel.titleGroup.style.display).toBe('contents');
        expect(status.style.flex).toContain('100%');
        expect(status.style.whiteSpace).toBe('normal');
        expect(status.style.order).toBe('9');

        foldButton().click();
        expect(overlayPanel.headerEl.style.flexWrap).toBe('');
        expect(overlayPanel.titleGroup.style.display).toBe('flex');
        expect(status.style.whiteSpace).toBe('nowrap');
        expect(status.style.display).toBe('none');
    });

    test('desktop width keeps the status beside the title, on one line', async () => {
        window.innerWidth = 1280;
        overlayPanel.show();
        await flush();
        foldButton().click();
        expect(overlayPanel.headerEl.style.flexWrap).toBe('');
        expect(overlayPanel.titleGroup.style.display).toBe('flex');
        expect(overlayPanel.statusEl.style.whiteSpace).toBe('nowrap');
    });
});
