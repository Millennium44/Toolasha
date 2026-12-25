/** @vitest-environment happy-dom
 *
 * Dragging a panel by its header, with whatever pointer the device has.
 *
 * Two things live here. The click-versus-drag distinction: `onDrop` is how a
 * panel records where it was put, and for the Treasure popup also how it is
 * told to stop following the chest dialog, so firing it on a press that never
 * moved silently pinned the popup. And the event model: every drag used mouse
 * events, and mousedown never fires on a touchscreen — every panel was simply
 * immovable on a phone. These tests drive the drags with pointer events and
 * would fail against the mouse-event code outright.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./panel-z-index.js', () => ({ bringPanelToFront: () => {} }));
vi.mock('./mobile.js', () => ({ hasCoarsePointer: vi.fn(() => false) }));

// The real one lives in IndexedDB; only the interaction stamp is wanted here
const grabbed = vi.hoisted(() => vi.fn());
vi.mock('./panel-geometry.js', () => ({ markPanelInteracted: grabbed }));

const { makeDraggable, makeResizable, panelHeightCap } = await import('./floating-panel.js');
const { hasCoarsePointer } = await import('./mobile.js');

let panel;
let handle;
let dropped;

beforeEach(() => {
    document.body.innerHTML = '<div id="panel"><div id="handle"></div></div>';
    panel = document.getElementById('panel');
    handle = document.getElementById('handle');
    panel.style.left = '100px';
    panel.style.top = '100px';
    dropped = vi.fn();
    makeDraggable(panel, handle, dropped);
});

const press = (x, y) => handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: x, clientY: y }));
const move = (x, y) => document.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y }));
const release = () => document.dispatchEvent(new MouseEvent('pointerup'));
const interrupt = () => document.dispatchEvent(new MouseEvent('pointercancel'));

describe('what counts as having been moved', () => {
    test('a drag reports where it ended', () => {
        press(120, 120);
        move(200, 180);
        release();

        expect(dropped).toHaveBeenCalledTimes(1);
        expect(panel.style.left).not.toBe('100px');
        expect(dropped.mock.calls[0][0]).toEqual({ left: panel.style.left, top: panel.style.top });
    });

    test('a click on the header is not a drag', () => {
        // It used to be. The Treasure popup reads `onDrop` as "stay here", so
        // one click on its header stopped it following the chest dialog.
        press(120, 120);
        release();

        expect(dropped).not.toHaveBeenCalled();
    });

    test('and a second press after a drag starts from not-moved again', () => {
        press(120, 120);
        move(200, 180);
        release();
        dropped.mockClear();

        press(220, 200);
        release();

        expect(dropped).not.toHaveBeenCalled();
    });

    test('a press on a control in the header does not drag at all', () => {
        handle.innerHTML = '<button id="close"></button>';
        document
            .getElementById('close')
            .dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, clientX: 1, clientY: 1 }));
        move(300, 300);
        release();

        expect(dropped).not.toHaveBeenCalled();
        expect(panel.style.left).toBe('100px');
    });
});

describe('a finger as the pointer', () => {
    test('the handle opts out of the browser scroll gesture', () => {
        // Without touch-action:none the browser claims the gesture for
        // scrolling and the pointermove stream ends after a few pixels
        expect(handle.style.touchAction).toBe('none');
    });

    test('an interrupted touch releases the panel rather than gluing it on', () => {
        // A system notification cancels the pointer instead of lifting it
        press(120, 120);
        interrupt();
        const before = panel.style.left;

        move(500, 500);

        expect(panel.style.left).toBe(before);
    });
});

describe('pointer capture, so a release outside the browser window still ends the drag', () => {
    // Without capture, a mouse button released while the cursor is outside the
    // browser window never reaches the document at all — no pointerup fires,
    // `dragging` stays true forever, and the panel keeps following every
    // pointermove for the rest of the session. Capturing the pointer on the
    // handle is what makes the browser still deliver that pointerup to it.
    test('taking hold of the header captures the pointer', () => {
        const capture = vi.spyOn(handle, 'setPointerCapture');

        press(120, 120);

        expect(capture).toHaveBeenCalled();
    });

    test('releasing ends the capture', () => {
        const release_ = vi.spyOn(handle, 'releasePointerCapture');

        press(120, 120);
        move(200, 180);
        release();

        expect(release_).toHaveBeenCalled();
    });

    test('a cancelled touch ends the capture too', () => {
        const release_ = vi.spyOn(handle, 'releasePointerCapture');

        press(120, 120);
        interrupt();

        expect(release_).toHaveBeenCalled();
    });

    test('the resize grip captures its own pointer the same way', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: 200, right: 400, bottom: 300 });
        makeResizable(panel, { minWidth: 100, minHeight: 50 });
        const grip = panel.lastElementChild;
        const capture = vi.spyOn(grip, 'setPointerCapture');

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));

        expect(capture).toHaveBeenCalled();
    });
});

describe('the resize grip', () => {
    test('resizes by pointer', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: 200, right: 400, bottom: 300 });
        makeResizable(panel, { minWidth: 100, minHeight: 50 });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 460, clientY: 330 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(panel.style.width).toBe('360px');
        expect(panel.style.height).toBe('230px');
    });

    test('a tap on the grip is not a resize: nothing is sized or saved', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: 200, right: 400, bottom: 300 });
        const onResize = vi.fn();
        makeResizable(panel, { minWidth: 100, minHeight: 50, onResize });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 401, clientY: 301 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(onResize).not.toHaveBeenCalled();
        expect(panel.style.width).toBe('');
    });

    test('the drag starts from the size on screen, with the caps still in place, and only then lifts them', () => {
        // A panel capped at 620px tall whose content is 900px: lifting the cap
        // before measuring made it jump to 900px the moment the grip was pressed
        let measured = 620;
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: measured });
        const onStart = vi.fn(() => {
            measured = 900;
        });
        makeResizable(panel, { minWidth: 100, minHeight: 50, onStart });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));
        expect(onStart).not.toHaveBeenCalled();
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 400, clientY: 310 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(onStart).toHaveBeenCalledWith(panel);
        expect(panel.style.height).toBe('630px');
    });

    test('a panel already smaller than the minimum never grows on a shrinking drag', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 480, height: 182 });
        makeResizable(panel, { minWidth: 360, minHeight: 240 });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 580, clientY: 282 }));
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 500, clientY: 202 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(panel.style.width).toBe('400px');
        expect(panel.style.height).toBe('182px');
    });

    test('a drag never stretches the panel past the window edge', () => {
        // Seen live: the queue monitor grew to a right edge of 2249 in a 2195-wide window
        Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
        panel.getBoundingClientRect = () => ({ left: 700, top: 600, width: 200, height: 100 });
        makeResizable(panel, { minWidth: 100, minHeight: 50 });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 900, clientY: 700 }));
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 1200, clientY: 1000 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(panel.style.width).toBe('300px');
        expect(panel.style.height).toBe('200px');
        Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });
    });

    test('a panel placed from the right edge is pinned by its left so the grip follows the pointer', () => {
        // Codex on #1014: the trial scoreboard opens at right: 24px, and growing it
        // moved its left edge while the grip stayed put under a moving finger
        panel.style.position = 'fixed';
        panel.style.right = '24px';
        panel.style.top = '80px';
        panel.getBoundingClientRect = () => ({ left: 500, top: 80, width: 300, height: 200 });
        makeResizable(panel, { minWidth: 100, minHeight: 50 });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 800, clientY: 280 }));
        expect(panel.style.right).toBe('24px');
        document.dispatchEvent(new MouseEvent('pointermove', { clientX: 850, clientY: 300 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(panel.style.left).toBe('500px');
        expect(panel.style.top).toBe('80px');
        expect(panel.style.right).toBe('auto');
        expect(panel.style.width).toBe('350px');
    });

    test('a tap never lifts the caps', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: 200 });
        const onStart = vi.fn();
        makeResizable(panel, { onStart });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));
        document.dispatchEvent(new MouseEvent('pointerup'));

        expect(onStart).not.toHaveBeenCalled();
    });

    test('a double-click on the grip calls onReset and the title says so', () => {
        const onReset = vi.fn();
        makeResizable(panel, { onReset });
        const grip = panel.lastElementChild;

        grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        expect(onReset).toHaveBeenCalledTimes(1);
        expect(grip.title).toBe('Drag to resize · double-click to reset size');
    });

    describe('a reset after the grip pinned a right-placed panel', () => {
        const place = () => {
            panel.style.position = 'fixed';
            panel.style.right = '60px';
            panel.style.bottom = '20px';
            panel.style.left = '';
            panel.style.top = '';
            panel.getBoundingClientRect = () => ({ left: 500, top: 300, width: 300, height: 200 });
            const onReset = vi.fn();
            makeResizable(panel, { minWidth: 100, minHeight: 50, onReset });
            return { grip: panel.lastElementChild, onReset };
        };
        const drag = (grip, dx = 50) => {
            grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 800, clientY: 500 }));
            document.dispatchEvent(new MouseEvent('pointermove', { clientX: 800 + dx, clientY: 520 }));
            document.dispatchEvent(new MouseEvent('pointerup'));
        };
        const reset = (grip) => grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        test('goes back to its right and bottom, with left and top cleared', () => {
            const { grip, onReset } = place();
            drag(grip);
            expect(panel.style.left).toBe('500px');

            reset(grip);

            expect(panel.style.right).toBe('60px');
            expect(panel.style.bottom).toBe('20px');
            expect(panel.style.left).toBe('');
            expect(panel.style.top).toBe('');
            expect(onReset).toHaveBeenCalledTimes(1);
        });

        test('still does after two drags, which never record the pinned values as the originals', () => {
            const { grip } = place();
            drag(grip);
            drag(grip, 30);

            reset(grip);

            expect(panel.style.right).toBe('60px');
            expect(panel.style.bottom).toBe('20px');
            expect(panel.style.left).toBe('');
        });

        test('leaves a panel the player moved by its header since the drag where it is', () => {
            const { grip } = place();
            drag(grip);
            panel.style.left = '640px';

            reset(grip);

            expect(panel.style.left).toBe('640px');
            expect(panel.style.top).toBe('300px');
            expect(panel.style.right).toBe('auto');
        });

        test('a reset with no drag before it changes no placement', () => {
            const { grip, onReset } = place();

            reset(grip);

            expect(panel.style.right).toBe('60px');
            expect(panel.style.bottom).toBe('20px');
            expect(panel.style.left).toBe('');
            expect(onReset).toHaveBeenCalledTimes(1);
        });

        test('restores before onReset runs, so an onReset that places the panel has the last word', () => {
            panel.style.position = 'fixed';
            panel.style.right = '60px';
            panel.getBoundingClientRect = () => ({ left: 500, top: 300, width: 300, height: 200 });
            makeResizable(panel, {
                onReset: () => {
                    panel.style.left = '10px';
                },
            });
            const grip = panel.lastElementChild;
            drag(grip);

            reset(grip);

            expect(panel.style.left).toBe('10px');
        });

        test('a second reset after the first does not restore again', () => {
            const { grip } = place();
            drag(grip);
            reset(grip);
            panel.style.left = '5px';
            panel.style.top = '6px';
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';

            reset(grip);

            expect(panel.style.left).toBe('5px');
        });
    });

    test('and is finger-sized on a coarse pointer', () => {
        // 14px is a mouse target; on a touchscreen the grip is the feature
        hasCoarsePointer.mockReturnValue(true);
        makeResizable(panel, {});

        expect(panel.lastElementChild.style.width).toBe('26px');
        hasCoarsePointer.mockReturnValue(false);
    });
});

describe('telling a slow geometry restore that it is out of date', () => {
    test('taking hold of the header stamps the panel', () => {
        grabbed.mockClear();

        press(120, 120);

        expect(grabbed).toHaveBeenCalledWith(panel);
    });

    test('a press on a control in the header is not taking hold of the panel', () => {
        grabbed.mockClear();

        const button = document.createElement('button');
        handle.appendChild(button);
        button.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 120, clientY: 120, bubbles: true }));

        expect(grabbed).not.toHaveBeenCalled();
    });

    test('taking hold of the resize grip stamps it too', () => {
        grabbed.mockClear();

        makeResizable(panel, {});
        const grip = panel.querySelector('.toolasha-resize-grip');
        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300 }));

        expect(grabbed).toHaveBeenCalledWith(panel);
    });
});

/**
 * A control sitting in a drag handle must keep receiving clicks.
 *
 * Starting a drag captures the pointer on the handle, and a captured pointer
 * makes the browser dispatch the resulting `click` at the capturing element
 * rather than the thing under the cursor — so a control inside a handle stops
 * being clickable at all. The profile card's "breakdown" link is a `<span>` in
 * the card's header, the header is the handle, and the old guard named only
 * `button, input, select`: pressing it dragged the card and the link did
 * nothing. These pin the rule that fixed it.
 */
describe('a press aimed at a control in the handle is not a drag', () => {
    const pressOn = (el, x = 200, y = 200) =>
        el.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: x, clientY: y, bubbles: true }));

    // Whether the press started a drag. Judged by the interaction stamp, which
    // `onPointerDown` writes only once it has decided this is a drag — the
    // panel's own position cannot say, since a zero-sized rect in this
    // environment makes the computed offset cancel the movement exactly.
    const dragStarted = () => {
        const started = grabbed.mock.calls.length > 0;
        move(300, 300);
        release();
        return started;
    };

    beforeEach(() => grabbed.mockClear());

    test('a span that styles itself as clickable is a control, not drag surface', () => {
        handle.innerHTML = '<span id="link" style="cursor: pointer;">breakdown</span>';
        pressOn(document.getElementById('link'));
        expect(dragStarted()).toBe(false);
    });

    test('a control nested inside a clickable span counts too', () => {
        handle.innerHTML = '<span style="cursor: pointer;"><span id="inner">x</span></span>';
        pressOn(document.getElementById('inner'));
        expect(dragStarted()).toBe(false);
    });

    test('a real button is still a control', () => {
        handle.innerHTML = '<button id="btn">x</button>';
        pressOn(document.getElementById('btn'));
        expect(dragStarted()).toBe(false);
    });

    test('anything marked as not-drag-surface is a control whatever it looks like', () => {
        handle.innerHTML = '<span id="tagged" data-drag-ignore="">x</span>';
        pressOn(document.getElementById('tagged'));
        expect(dragStarted()).toBe(false);
    });

    test('the bare handle still drags', () => {
        press(200, 200);
        expect(dragStarted()).toBe(true);
    });

    test('a handle that styles itself as a pointer still drags', () => {
        // The walk stops at the handle, so a handle's own cursor cannot disarm it
        handle.style.cursor = 'pointer';
        press(200, 200);
        expect(dragStarted()).toBe(true);
    });

    test('plain text in the handle still drags', () => {
        handle.innerHTML = '<span id="label" style="cursor: move;">Build Score</span>';
        pressOn(document.getElementById('label'));
        expect(dragStarted()).toBe(true);
    });
});

describe('a second finger does not take over a drag or resize', () => {
    const fire = (type, id, x, y, target = document) => {
        const e = new MouseEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true });
        Object.defineProperty(e, 'pointerId', { value: id });
        target.dispatchEvent(e);
    };

    test('only the owning finger moves and ends a drag', () => {
        fire('pointerdown', 1, 120, 120, handle);
        fire('pointermove', 1, 140, 140);
        expect(panel.style.left).toBe('20px');

        fire('pointermove', 2, 500, 600);
        expect(panel.style.left).toBe('20px');
        fire('pointerup', 2, 500, 600);
        fire('pointercancel', 2, 500, 600);
        expect(dropped).not.toHaveBeenCalled();

        fire('pointermove', 1, 150, 150);
        expect(panel.style.left).toBe('30px');
        fire('pointerup', 1, 150, 150);
        expect(dropped).toHaveBeenCalledTimes(1);
    });

    test('a second finger pressing the handle does not restart the drag', () => {
        fire('pointerdown', 1, 120, 120, handle);
        fire('pointerdown', 2, 300, 300, handle);
        fire('pointermove', 1, 140, 140);
        expect(panel.style.left).toBe('20px');
    });

    test('only the owning finger resizes and ends a resize', () => {
        panel.getBoundingClientRect = () => ({ left: 100, top: 100, width: 300, height: 200, right: 400, bottom: 300 });
        const onResize = vi.fn();
        makeResizable(panel, { minWidth: 100, minHeight: 50, onResize });
        const grip = panel.lastElementChild;

        fire('pointerdown', 1, 400, 300, grip);
        fire('pointermove', 2, 10, 10);
        expect(panel.style.width).toBe('');
        fire('pointerup', 2, 10, 10);
        expect(onResize).not.toHaveBeenCalled();

        fire('pointermove', 1, 460, 330);
        expect(panel.style.width).toBe('360px');
        fire('pointerup', 1, 460, 330);
        expect(onResize).toHaveBeenCalledTimes(1);
    });
});

describe('panelHeightCap', () => {
    test('caps against the visible viewport, never a vh unit', () => {
        // `80vh` is what eight panels each said instead, and it is the bug:
        // the layout viewport does not shrink for the on-screen keyboard, so a
        // panel sized off it hides its own footer underneath the keyboard.
        const value = panelHeightCap(520);

        expect(value).toBe('min(520px, calc(var(--toolasha-visual-viewport-height, 100vh) * 0.8))');
        expect(value).not.toContain('80vh');
    });

    test('a panel that wants a different share of the screen says so', () => {
        expect(panelHeightCap(600, 0.82)).toBe(
            'min(600px, calc(var(--toolasha-visual-viewport-height, 100vh) * 0.82))'
        );
    });
});

describe('a size reset keeps the panel inside the window', () => {
    const viewport = (w, h) => {
        vi.stubGlobal('innerWidth', w);
        vi.stubGlobal('innerHeight', h);
    };
    afterEach(() => vi.unstubAllGlobals());
    const setup = ({ left, top, width, height }) => {
        panel.style.position = 'fixed';
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
        const onReset = vi.fn(() => {
            // The default size is bigger than the shrunk one, growing from the same left/top
            panel.getBoundingClientRect = () => ({
                left: parseFloat(panel.style.left),
                top: parseFloat(panel.style.top),
                width,
                height,
            });
        });
        makeResizable(panel, { onReset });
        return panel.lastElementChild;
    };
    const reset = (grip) => grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

    test('moves a panel whose default size overhangs the right edge left (412 px phone)', () => {
        viewport(412, 924);
        const grip = setup({ left: 93, top: 100, width: 379, height: 600 });
        reset(grip);
        expect(parseFloat(panel.style.left)).toBe(33);
        expect(parseFloat(panel.style.left) + 379).toBeLessThanOrEqual(412);
        expect(panel.style.top).toBe('100px');
    });

    test('moves it up when the bottom overhangs, and never past the top-left corner', () => {
        viewport(412, 500);
        const grip = setup({ left: 10, top: 300, width: 379, height: 600 });
        reset(grip);
        expect(panel.style.top).toBe('0px');
        expect(panel.style.left).toBe('10px');
    });

    test('leaves a panel that fits where it is', () => {
        viewport(1280, 900);
        const grip = setup({ left: 93, top: 100, width: 379, height: 600 });
        reset(grip);
        expect(panel.style.left).toBe('93px');
        expect(panel.style.top).toBe('100px');
    });
});

describe('a drag carried out of the browser window', () => {
    const move = (x, y) => document.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y }));

    test.each([
        ['above', [200, -900]],
        ['below', [200, 9000]],
        ['left', [-900, 200]],
        ['right', [9000, 200]],
        ['past a corner', [-900, -900]],
    ])('%s leaves the header on screen', (_side, [x, y]) => {
        press(10, 8);
        move(x, y);
        document.dispatchEvent(new MouseEvent('pointerup'));

        const { left, top } = dropped.mock.calls.at(-1)[0];
        // The grabbed point stays inside the window, and the top edge is never above it
        const grabX = parseFloat(left) + 10;
        expect(grabX).toBeGreaterThanOrEqual(0);
        expect(grabX).toBeLessThan(window.innerWidth);
        expect(parseFloat(top)).toBeGreaterThanOrEqual(0);
        expect(parseFloat(top)).toBeLessThan(window.innerHeight);
    });
});
