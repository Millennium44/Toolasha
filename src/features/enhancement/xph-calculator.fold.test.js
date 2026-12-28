/** @vitest-environment happy-dom */

/** Folding the "Enhance any item" section of the Enhancing Calculator. */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const geometry = vi.hoisted(() => ({ records: {}, items: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => false,
        Z_FLOATING_PANEL: 1,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ itemDetailMap: geometry.items }) },
}));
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
    saveCollapsed: async (key, collapsed) => {
        geometry.records[key] = collapsed;
    },
    wasCollapsed: async (key) => Boolean(geometry.records[key]),
    savedSize: async () => null,
    restoreGeometry: async () => {},
}));

const { default: calc } = await import('./xph-calculator.js');

const $ = (id) => document.getElementById(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const folded = () => $('mwi-xph-item-body').style.display === 'none';

beforeEach(async () => {
    geometry.records = {};
    document.body.innerHTML = '';
    calc.initialize();
    await settle();
});
afterEach(() => calc.disable());

describe('folding "Enhance any item"', () => {
    test('opens expanded, as a button that says so', () => {
        const button = $('mwi-xph-item-fold');
        expect(button.tagName).toBe('BUTTON');
        expect(button.getAttribute('aria-expanded')).toBe('true');
        expect(folded()).toBe(false);
    });

    test('folds and unfolds, keeping what was typed and the result', () => {
        $('mwi-xph-item').value = 'nothing';
        $('mwi-xph-item-target').value = '9';
        $('mwi-xph-item-route').click();
        const result = $('mwi-xph-item-route-out').innerHTML;

        $('mwi-xph-item-fold').click();
        expect(folded()).toBe(true);
        expect($('mwi-xph-item-fold').getAttribute('aria-expanded')).toBe('false');

        $('mwi-xph-item-fold').click();
        expect(folded()).toBe(false);
        expect($('mwi-xph-item').value).toBe('nothing');
        expect($('mwi-xph-item-target').value).toBe('9');
        expect($('mwi-xph-item-route-out').innerHTML).toBe(result);
    });

    test('is remembered when the panel is built again', async () => {
        $('mwi-xph-item-fold').click();
        calc.disable();
        calc.initialize();
        await settle();
        expect(folded()).toBe(true);
        // Its own record, so the panel itself does not come back minimized
        expect(Object.keys(geometry.records)).toEqual(['mwi-xph-calc-panel-item-route']);
    });

    test('stays folded through minimizing and restoring the panel', () => {
        $('mwi-xph-item-fold').click();
        const minimize = document.querySelector('.toolasha-minimize-btn');
        minimize.click();
        minimize.click();
        expect(folded()).toBe(true);
        expect($('mwi-xph-item-fold').parentElement.style.display).not.toBe('none');
    });
});

describe('opening on one item from elsewhere', () => {
    const HOOD = '/items/acrobatic_hood';
    beforeEach(() => {
        geometry.items = {
            [HOOD]: { name: 'Acrobatic Hood', enhancementCosts: [{ itemHrid: '/items/x', count: 1 }] },
            '/items/log': { name: 'Log' },
        };
        calc.disable();
        calc.initialize();
    });
    afterEach(() => {
        geometry.items = {};
    });

    test('shows the panel, unfolds the section, fills the item from +0 and draws the route', async () => {
        $('mwi-xph-item-fold').click();
        $('mwi-xph-item-from').value = '3';
        calc.panel.style.display = 'none';
        calc.minimizeCtl.setCollapsed(true);
        expect(calc.openForItem(HOOD)).toBe('opened');
        expect(calc.panel.style.display).toBe('flex');
        expect(calc.minimizeCtl.collapsed).toBe(false);
        expect(folded()).toBe(false);
        expect($('mwi-xph-item').value).toBe('Acrobatic Hood');
        expect($('mwi-xph-item-from').value).toBe('0');
        expect($('mwi-xph-item-route-out').style.display).toBe('block');
        expect($('mwi-xph-item-route-out').textContent).not.toContain('pick it from the list');
    });

    test('aims at the level it is given, and keeps the one in the box without one', () => {
        $('mwi-xph-item-target').value = '6';
        calc.openForItem(HOOD, 10);
        expect($('mwi-xph-item-target').value).toBe('10');
        calc.openForItem(HOOD, 0);
        expect($('mwi-xph-item-target').value).toBe('10');
        calc.openForItem(HOOD);
        expect($('mwi-xph-item-target').value).toBe('10');
    });

    test('a remembered fold still being read does not close the section again', async () => {
        $('mwi-xph-item-fold').click();
        calc.disable();
        calc.initialize();
        calc.openForItem(HOOD);
        await settle();
        expect(folded()).toBe(false);
    });

    test('an item with no enhancement recipe, and a calculator that is off, open nothing', () => {
        expect(calc.openForItem('/items/log')).toBe('not-listed');
        expect(calc.panel.style.display).toBe('none');
        calc.disable();
        expect(calc.isAvailable()).toBe(false);
        expect(calc.openForItem(HOOD)).toBe('off');
    });
});
