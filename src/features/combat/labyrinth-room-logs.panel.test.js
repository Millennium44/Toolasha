/**
 * @vitest-environment happy-dom
 *
 * The room logs panel must stay where its header can be reached: after a drag out of the window, a window
 * narrowed to a phone, and both of those while it was closed.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_k, d) => d, Z_FLOATING_PANEL: 1100 },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async () => null,
        set: async () => true,
        getJSON: async () => ({}),
        setJSON: async () => {},
        ready: Promise.resolve(),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => null,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
const { labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');

const panel = () => document.getElementById('mwi-lab-logs-panel');
const header = () => panel().firstElementChild;
const px = (value, fallback) => (value.endsWith('px') ? parseFloat(value) : fallback);

/** happy-dom lays nothing out: the box is read back from the inline placement, 340x300 at the right edge */
function measure() {
    const el = panel();
    el.getBoundingClientRect = () => {
        const shown = el.style.display !== 'none';
        const width = shown ? 340 : 0;
        const height = shown ? 300 : 0;
        const left = px(el.style.left, window.innerWidth - 14 - width);
        const top = px(el.style.top, 90);
        return { left, top, width, height, right: left + width, bottom: top + height };
    };
}

const resizeTo = (width, height) => {
    window.happyDOM.setViewport({ width, height });
    window.dispatchEvent(new Event('resize'));
};

const pointer = (target, type, x, y) =>
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));

function drag(fromX, fromY, toX, toY) {
    pointer(header(), 'pointerdown', fromX, fromY);
    pointer(document, 'pointermove', toX, toY);
    pointer(document, 'pointerup', toX, toY);
}

beforeEach(async () => {
    await labyrinthRoomLogs.disable();
    document.body.innerHTML = '';
    window.happyDOM.setViewport({ width: 1920, height: 1000 });
    labyrinthRoomLogs.togglePanel();
    measure();
});

describe('labyrinth room logs panel stays reachable', () => {
    test('a drag past the top of the window leaves the header on screen', () => {
        drag(1600, 100, 1600, -500);

        expect(parseFloat(panel().style.top)).toBeGreaterThanOrEqual(0);
    });

    test('a window narrowed to a phone brings the open panel back inside it', async () => {
        drag(1600, 100, 1500, 100);
        resizeTo(412, 800);
        await new Promise((resolve) => setTimeout(resolve, 250));

        expect(parseFloat(panel().style.left) + 340).toBeLessThanOrEqual(412);
    });

    test('a panel closed before the window narrowed opens inside it', () => {
        drag(1600, 100, 1500, 100);
        labyrinthRoomLogs.togglePanel();
        resizeTo(412, 800);
        labyrinthRoomLogs.togglePanel();

        expect(parseFloat(panel().style.left) + 340).toBeLessThanOrEqual(412);
    });

    test('a press on the "All rooms" text is not taken as a drag', () => {
        const label = [...panel().querySelectorAll('label')].find((el) => el.textContent.includes('All rooms'));
        const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
        label.dispatchEvent(down);

        expect(down.defaultPrevented).toBe(false);
    });

    test('disable stops the header listening', async () => {
        const oldHeader = header();
        const oldPanel = panel();
        await labyrinthRoomLogs.disable();
        pointer(oldHeader, 'pointerdown', 1600, 100);
        pointer(document, 'pointermove', 100, 100);
        pointer(document, 'pointerup', 100, 100);

        expect(oldPanel.style.left).toBe('');
    });
});
