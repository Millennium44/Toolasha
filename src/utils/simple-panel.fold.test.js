/** @vitest-environment happy-dom */

/** What a panel's fold looks like the next time it is opened, with the real minimize control. */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const geometry = vi.hoisted(() => ({ folded: {} }));
vi.mock('./panel-geometry.js', () => ({
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: () => {},
    saveCollapsed: async (key, collapsed) => {
        geometry.folded[key] = collapsed;
    },
    wasCollapsed: async (key) => Boolean(geometry.folded[key]),
    savedSize: async () => null,
    clampPanelToViewport: () => {},
    markPanelInteracted: () => {},
    clearSize: async () => {},
}));
vi.mock('../core/data-manager.js', () => ({ default: { on: () => {}, off: () => {} } }));

const { createPanel } = await import('./simple-panel.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const fold = () => document.querySelector('#toolasha-fold-panel [title="Minimize"]').click();
let panel;

beforeEach(async () => {
    geometry.folded = {};
    document.body.replaceChildren();
    panel = createPanel({ id: 'fold', title: 'Fold', size: { width: 300, height: 200 }, draw: () => {} });
    panel.show();
    await settle();
});

describe('a panel opened again', () => {
    test('is unfolded after a fold a caller made with minimize()', async () => {
        panel.minimize();
        expect(panel.isMinimized()).toBe(true);
        panel.hide();
        panel.show();
        await settle();
        expect(panel.isMinimized()).toBe(false);
    });

    test('keeps the fold the player made by hand', async () => {
        fold();
        panel.hide();
        panel.show();
        await settle();
        expect(panel.isMinimized()).toBe(true);
    });
});
