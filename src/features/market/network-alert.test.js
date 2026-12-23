/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ on: true, changed: null, header: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => world.on,
        onSettingChange: (_key, callback) => {
            world.changed = callback;
            return () => {
                world.changed = null;
            };
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _class, callback) => {
            world.header = callback;
            return () => {};
        },
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));

const { default: networkAlert } = await import('./network-alert.js');

/** Draw the game's header afresh, as a screen change does */
function drawHeader() {
    document.body.innerHTML = '<div><div class="Header_totalLevel__x"></div></div>';
    world.header?.(document.querySelector('.Header_totalLevel__x'));
}

/** @returns {string|null} The alert's text, or null while it is not on screen */
function shown() {
    const alert = document.querySelector('.mwi-network-alert');
    return alert && alert.style.display !== 'none' ? alert.textContent : null;
}

/** Flip the setting the way the settings panel does */
function setSetting(on) {
    world.on = on;
    world.changed?.(on);
}

describe('network alert', () => {
    beforeEach(() => {
        world.on = true;
        document.body.innerHTML = '';
        networkAlert.initialize();
    });

    afterEach(() => {
        networkAlert.hide();
        networkAlert.disable();
        vi.restoreAllMocks();
    });

    test('stays up when the game redraws its header, and goes once prices load', () => {
        drawHeader();
        networkAlert.show('No prices');
        expect(shown()).toBe('No prices');

        drawHeader();
        expect(shown()).toBe('No prices');

        networkAlert.hide();
        expect(shown()).toBeNull();
        drawHeader();
        expect(shown()).toBeNull();
    });

    test('a failure from before the header was drawn shows once it is', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        networkAlert.show('No prices');
        drawHeader();
        expect(shown()).toBe('No prices');
    });

    test('switching the setting off takes it down, and back on brings it back', () => {
        drawHeader();
        networkAlert.show('No prices');
        setSetting(false);
        expect(shown()).toBeNull();
        drawHeader();
        expect(shown()).toBeNull();
        setSetting(true);
        expect(shown()).toBe('No prices');
    });
});
