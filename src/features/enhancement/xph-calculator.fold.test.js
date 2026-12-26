/** @vitest-environment happy-dom */

/** Folding the "Enhance any item" section of the Enhancing Calculator. */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const geometry = vi.hoisted(() => ({ records: {} }));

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
