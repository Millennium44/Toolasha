/**
 * @vitest-environment happy-dom
 *
 * A panel unfolded into a window smaller than the one it was sized in.
 *
 * The geometry store is the real one over a stood-in database: the height a minimized panel springs back to
 * comes from it, and so does the clamp that has to follow.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const store = vi.hoisted(() => ({ data: new Map() }));
vi.mock('../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        getJSON: async (key, _store, fallback) =>
            store.data.has(key) ? JSON.parse(JSON.stringify(store.data.get(key))) : fallback,
        setJSON: async (key, value) => {
            store.data.set(key, JSON.parse(JSON.stringify(value)));
            return true;
        },
    },
}));
vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 30404, on: () => {}, off: () => {} },
}));

import { attachMinimize } from './panel-minimize.js';
import { restoreGeometry, _resetCaches } from './panel-geometry.js';

const HEADER_HEIGHT = 30;

/**
 * A fixed panel that measures as its inline styles say, which happy-dom would not.
 * @param {Object} style - Inline left, top, width and height
 * @returns {{panel: HTMLElement, header: HTMLElement, close: HTMLElement, body: HTMLElement}}
 */
function buildPanel(style) {
    const panel = document.createElement('div');
    Object.assign(panel.style, { position: 'fixed', ...style });
    const header = document.createElement('div');
    const close = document.createElement('button');
    header.appendChild(close);
    const body = document.createElement('div');
    const grip = document.createElement('div');
    grip.className = 'toolasha-resize-grip';
    panel.append(header, body, grip);
    document.body.appendChild(panel);

    panel.getBoundingClientRect = () => {
        const left = parseFloat(panel.style.left) || 0;
        const top = parseFloat(panel.style.top) || 0;
        const width = parseFloat(panel.style.width) || 0;
        // Folded, the panel is `height: auto` over a hidden body: the header strip
        const height = panel.style.height === 'auto' ? HEADER_HEIGHT : parseFloat(panel.style.height) || 0;
        return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
    };
    return { panel, header, close, body };
}

/**
 * Let the storage reads a panel starts on opening run out.
 * @returns {Promise<void>}
 */
async function settle() {
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

/** @returns {number} Where the panel's bottom edge is */
function bottomOf(panel) {
    return panel.getBoundingClientRect().bottom;
}

beforeEach(() => {
    store.data.clear();
    _resetCaches();
    window.innerWidth = 1600;
    window.innerHeight = 1000;
});

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

describe('a panel unfolds inside the window it is in', () => {
    test('saved tall on a desktop, reopened minimized on a short window: unfolds no taller than the window', async () => {
        store.data.set('panelGeometry', {
            watchlist: { left: 900, top: 60, width: 500, height: 900, collapsed: true },
            // A neighbor left minimized too, at a size that fits: it must come back at its own
            houses: { left: 40, top: 40, width: 400, height: 300, collapsed: true },
        });
        window.innerWidth = 800;
        window.innerHeight = 600;

        const { panel, header, close, body } = buildPanel({
            left: '170px',
            top: '170px',
            width: '500px',
            height: '400px',
        });
        const ctl = attachMinimize({ panel, header, body, panelKey: 'watchlist', beforeEl: close });
        restoreGeometry(panel, 'watchlist', { width: 380, height: 240 });
        await settle();
        expect(ctl.collapsed).toBe(true);

        ctl.button.click();

        expect(ctl.collapsed).toBe(false);
        expect(parseFloat(panel.style.height)).toBeLessThanOrEqual(600);
        expect(bottomOf(panel)).toBeLessThanOrEqual(600);
        expect(panel.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);

        const other = buildPanel({ left: '170px', top: '170px', width: '400px', height: '260px' });
        const otherCtl = attachMinimize({ ...other, panelKey: 'houses', beforeEl: other.close });
        restoreGeometry(other.panel, 'houses', { width: 380, height: 200 });
        await settle();
        otherCtl.button.click();
        expect(other.panel.style.height).toBe('300px');
        expect(other.panel.style.top).toBe('40px');
    });

    test('folded on a tall window, unfolded after the window shrank: comes back inside it', () => {
        const { panel, header, close, body } = buildPanel({
            left: '100px',
            top: '50px',
            width: '500px',
            height: '900px',
        });
        const ctl = attachMinimize({ panel, header, body, panelKey: 'watchlist', beforeEl: close, restore: false });

        ctl.button.click();
        expect(panel.style.height).toBe('auto');
        window.innerHeight = 600;

        ctl.button.click();

        expect(parseFloat(panel.style.height)).toBe(600);
        expect(bottomOf(panel)).toBeLessThanOrEqual(600);
    });

    test('a panel that fits unfolds to exactly the size and place it was folded at', () => {
        const { panel, header, close, body } = buildPanel({
            left: '100px',
            top: '50px',
            width: '500px',
            height: '420px',
        });
        const ctl = attachMinimize({ panel, header, body, panelKey: 'watchlist', beforeEl: close, restore: false });

        ctl.button.click();
        ctl.button.click();

        expect(panel.style.height).toBe('420px');
        expect(panel.style.left).toBe('100px');
        expect(panel.style.top).toBe('50px');
    });

    test('a panel centered by a transform is left to its own placement', () => {
        const { panel, header, close, body } = buildPanel({
            left: '50%',
            top: '50px',
            width: '500px',
            height: '900px',
        });
        panel.style.transform = 'translateX(-50%)';
        const ctl = attachMinimize({ panel, header, body, panelKey: 'watchlist', beforeEl: close, restore: false });

        ctl.button.click();
        window.innerHeight = 600;
        ctl.button.click();

        expect(panel.style.height).toBe('900px');
        expect(panel.style.left).toBe('50%');
    });

    test('a clamp that throws does not stop the panel unfolding', () => {
        const { panel, header, close, body } = buildPanel({
            left: '100px',
            top: '50px',
            width: '500px',
            height: '420px',
        });
        const onToggle = vi.fn();
        const ctl = attachMinimize({
            panel,
            header,
            body,
            panelKey: 'watchlist',
            beforeEl: close,
            restore: false,
            onToggle,
        });
        ctl.button.click();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        panel.getBoundingClientRect = () => {
            throw new Error('detached');
        };

        ctl.button.click();

        expect(ctl.collapsed).toBe(false);
        expect(onToggle).toHaveBeenLastCalledWith(false);
        expect(body.style.display).not.toBe('none');
    });
});
