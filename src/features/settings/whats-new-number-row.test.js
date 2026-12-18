/**
 * The number rows of the what's new popup follow the Settings panel's rule for a typed value: a cleared box
 * never saves 0, and the setting's min and max are enforced.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { Window } from 'happy-dom';

// Same trick whats-new.test.js uses: register the DOM as globals rather than
// a file-level `@vitest-environment happy-dom` directive, so the
// virtual:fork-changelog / virtual:fork-overview modules still resolve.
const domWindow = new Window();
globalThis.window = domWindow;
globalThis.document = domWindow.document;

/** `settingId` -> stored value. What both config accessors read and write. */
const store = vi.hoisted(() => ({}));
/** Every `[id, value]` pair written through `setSetting`/`setSettingValue`, in order. */
const written = vi.hoisted(() => []);

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback = null) => (key in store ? store[key] : fallback),
        getSettingValue: (key, fallback = null) => (key in store ? store[key] : fallback),
        setSetting: (key, value) => {
            store[key] = value;
            written.push([key, value]);
        },
        setSettingValue: (key, value) => {
            store[key] = value;
            written.push([key, value]);
        },
        Z_FLOATING_PANEL: 1000,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => null,
        setJSON: async () => {},
        delete: async () => true,
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char-1',
    },
}));

vi.mock('virtual:fork-changelog', () => ({ default: '' }));
vi.mock('virtual:fork-overview', () => ({ default: '' }));

vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));

const openSettingsCalls = vi.hoisted(() => []);
vi.mock('../ui/command-palette.js', () => ({
    openSettings: async (...args) => {
        openSettingsCalls.push(args);
    },
}));

const { default: whatsNew } = await import('./whats-new.js');

beforeEach(() => {
    for (const key of Object.keys(store)) delete store[key];
    written.length = 0;
});

function typeInto(control, text) {
    control.value = text;
    control.dispatchEvent(new domWindow.Event('change'));
}

describe("a number row in the what's new popup", () => {
    // teaRecommendation_xpFloorPercent: min 50, max 100, default 95
    const ID = 'teaRecommendation_xpFloorPercent';

    test('a cleared box keeps the stored value instead of saving 0', () => {
        store[ID] = 80;
        const control = whatsNew._settingRow(ID, false).querySelector('input');
        typeInto(control, '');
        expect(written).toEqual([]);
        expect(String(control.value)).toBe('80');
    });

    test('a typed value is clamped to the setting min and max', () => {
        const control = whatsNew._settingRow(ID, false).querySelector('input');
        typeInto(control, '10');
        expect(store[ID]).toBe(50);
        typeInto(control, '500');
        expect(store[ID]).toBe(100);
        typeInto(control, '70');
        expect(store[ID]).toBe(70);
    });
});
