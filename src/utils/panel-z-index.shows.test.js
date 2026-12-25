/**
 * @vitest-environment happy-dom
 *
 * A panel that closes by hiding stays registered but measures as nothing while hidden, so a window resize
 * passes it by. Showing it again has to bring it back inside the window.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../core/config.js', () => ({ default: { Z_FLOATING_PANEL: 1100 } }));
vi.mock('./surface-marker.js', () => ({ markToolashaSurface: vi.fn() }));

const { registerFloatingPanel, unregisterFloatingPanel } = await import('./panel-z-index.js');

const settle = async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
};

/** A fixed panel whose rect follows its inline styles, as a browser's would */
function panel({ left, top, width = 380, height = 300, shown = 'flex' }) {
    const el = document.createElement('div');
    el.style.position = 'fixed';
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.display = 'none';
    el.getBoundingClientRect = () => {
        if (el.style.display === 'none') return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
        const x = parseFloat(el.style.left);
        const y = parseFloat(el.style.top);
        const w = parseFloat(el.style.width) || width;
        const h = parseFloat(el.style.height) || height;
        return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
    };
    el.show = () => (el.style.display = shown);
    el.hide = () => (el.style.display = 'none');
    document.body.appendChild(el);
    return el;
}

beforeEach(() => {
    document.body.innerHTML = '';
    window.happyDOM.setViewport({ width: 412, height: 800 });
});

describe.each(['flex', 'block', ''])('a panel shown with display "%s"', (shown) => {
    test('comes back inside a 412 px window', async () => {
        const el = panel({ left: 900, top: 700, shown });
        registerFloatingPanel(el);
        await settle();
        el.show();
        await settle();

        expect(el.style.left).toBe('32px');
        expect(el.style.top).toBe('500px');
        unregisterFloatingPanel(el);
    });
});

describe('clamp on show', () => {
    test('every reopening is checked, and a panel that fits is left alone', async () => {
        const el = panel({ left: 10, top: 10 });
        registerFloatingPanel(el);
        el.show();
        await settle();
        expect(el.style.left).toBe('10px');

        el.hide();
        await settle();
        el.style.left = '600px';
        el.show();
        await settle();
        expect(el.style.left).toBe('32px');
        unregisterFloatingPanel(el);
    });

    test('a small panel flush against the bottom right corner fits and does not move', async () => {
        const el = panel({ left: 262, top: 760, width: 150, height: 40 });
        registerFloatingPanel(el);
        el.show();
        await settle();
        el.hide();
        await settle();
        el.show();
        await settle();

        expect([el.style.left, el.style.top]).toEqual(['262px', '760px']);
        unregisterFloatingPanel(el);
    });

    test('a style change on a panel already on screen moves nothing', async () => {
        const el = panel({ left: 10, top: 10 });
        registerFloatingPanel(el);
        el.show();
        await settle();

        el.style.left = '300px';
        await settle();

        expect(el.style.left).toBe('300px');
        unregisterFloatingPanel(el);
    });

    test('clampOnShow: false and an unregistered panel are not touched', async () => {
        const own = panel({ left: 900, top: 10 });
        registerFloatingPanel(own, { clampOnShow: false });
        const gone = panel({ left: 900, top: 10 });
        registerFloatingPanel(gone);
        await settle();
        unregisterFloatingPanel(gone);
        own.show();
        gone.show();
        await settle();

        expect(own.style.left).toBe('900px');
        expect(gone.style.left).toBe('900px');
        unregisterFloatingPanel(own);
    });
});
