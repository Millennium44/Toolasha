/** @vitest-environment happy-dom
 *
 * The shell three guided walks share, and the two things it was taught to hold
 * still.
 *
 * Both are opt-in, and that is the point of most of what is here: the reroll
 * walk and the Consumables Buy-all draw their own labels of their own widths
 * and were not asking for either. A widget that quietly changed shape in a
 * feature nobody was looking at is exactly the regression this file exists to
 * refuse.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 9000,
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        setSetting: vi.fn(),
    },
}));
vi.mock('../core/storage.js', () => ({ default: { get: async () => null, set: async () => true } }));

const { createFloatingWidget, widgetNumberRow } = await import('./floating-widget.js');
const { default: mockConfig } = await import('../core/config.js');

describe('text-appearance', () => {
    test('the widget is marked as a surface, so the text size and font reach it', () => {
        expect(createFloatingWidget({ id: 'marked' }).element.getAttribute('data-toolasha-surface')).toBe('panel');
    });
});

describe('by default the shell is exactly what it was', () => {
    test('the status line still sizes itself to its text', () => {
        const widget = createFloatingWidget({ id: 'plain' });

        expect(widget.status.style.maxWidth).toBe('340px');
        expect(widget.status.style.width).toBe('');
        expect(widget.status.style.flex).toBe('');
    });

    test('the main button is a plain button holding plain text', () => {
        const widget = createFloatingWidget({ id: 'plain' });

        expect(widget.main.style.display).toBe('');
        expect(widget.main.children.length).toBe(0);

        widget.setMainLabel('▶ Next: Cheese (12 left)');

        // What `main.textContent = …` did, so the two walks that write the
        // label straight onto the button are untouched either way
        expect(widget.main.textContent).toBe('▶ Next: Cheese (12 left)');
        expect(widget.main.children.length).toBe(0);
    });

    test('the row is still status, extras, main, gear, close', () => {
        const widget = createFloatingWidget({ id: 'plain' });

        expect([...widget.row.children]).toEqual([
            widget.status,
            widget.extras,
            widget.main,
            widget.gear,
            widget.close,
        ]);
    });
});

describe('a status line asked to hold one width', () => {
    test('takes a fixed slot instead of a maximum', () => {
        const widget = createFloatingWidget({ id: 'fixed', statusWidth: '340px' });

        expect(widget.status.style.width).toBe('340px');
        expect(widget.status.style.flex).toBe('1 1 0px');
        expect(widget.status.style.maxWidth).toBe('340px');
        // Still one line with an ellipsis — the fold-out is the caller's job
        expect(widget.status.style.whiteSpace).toBe('nowrap');
        expect(widget.status.style.textOverflow).toBe('ellipsis');
    });
});

describe('a strip on a phone-width screen', () => {
    // Pinned by its right edge, a row wider than the screen ran off the left
    // edge: the Bulk Sell strip (~620px) put its status line at -245px on a
    // 390px phone. happy-dom does no layout, so this pins the declarations; the
    // fit was measured in Firefox, Chromium and WebKit at 360 and 390px wide,
    // and 1280px unchanged.
    test('is never wider than the screen less its anchor and a gutter', () => {
        const widget = createFloatingWidget({ id: 'narrow', statusWidth: '340px' });

        expect(widget.element.style.maxWidth).toBe('calc(100vw - 32px)');
        expect(widget.element.style.boxSizing).toBe('border-box');
    });

    test('the row wraps as a last resort, once the controls alone overrun the strip', () => {
        const widget = createFloatingWidget({ id: 'narrow', statusWidth: '340px' });

        // At 280px wide the controls pushed ⚙ and ✕ out of the capped strip
        expect(widget.row.style.flexWrap).toBe('wrap');
    });

    test('the status line is what gives up the width', () => {
        const widget = createFloatingWidget({ id: 'narrow', statusWidth: '340px' });

        expect(widget.status.style.minWidth).toBe('0');
        expect(widget.status.style.flexShrink).toBe('1');
    });
});

describe('a main button sized to the widest label it will ever carry', () => {
    const LABELS = ['▶ Bulk Sell', '⏭ Skip', '▶ Next'];

    test('carries all of them at once, in one grid cell, showing none until told', () => {
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: LABELS });

        expect(widget.main.style.display).toBe('grid');
        expect([...widget.main.children].map((span) => span.dataset.label)).toEqual(LABELS);
        // All stacked in the same cell, so the button is as wide as the widest
        expect([...widget.main.children].every((span) => span.style.gridArea === '1 / 1')).toBe(true);
        expect([...widget.main.children].every((span) => span.style.visibility === 'hidden')).toBe(true);
    });

    test('showing a label hides the others and leaves the reservation alone', () => {
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: LABELS });

        widget.setMainLabel('⏭ Skip');
        expect([...widget.main.children].filter((span) => span.style.visibility === 'visible')).toHaveLength(1);
        expect(widget.main.querySelector('[data-label="⏭ Skip"]').style.visibility).toBe('visible');

        widget.setMainLabel('▶ Next');
        expect(widget.main.querySelector('[data-label="⏭ Skip"]').style.visibility).toBe('hidden');
        expect(widget.main.querySelector('[data-label="▶ Next"]').style.visibility).toBe('visible');
        expect(widget.main.children.length).toBe(LABELS.length);
    });

    test('a label nobody declared is added to the reservation rather than dropped', () => {
        // A new walk state must never leave the button blank, and must never
        // leave it a width the declared labels did not account for
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: LABELS });

        widget.setMainLabel('⏸ Paused');

        expect(widget.main.children.length).toBe(LABELS.length + 1);
        expect(widget.main.querySelector('[data-label="⏸ Paused"]').style.visibility).toBe('visible');

        widget.setMainLabel('▶ Next');
        widget.setMainLabel('⏸ Paused');

        // Declared once, not once per press
        expect(widget.main.children.length).toBe(LABELS.length + 1);
    });

    test('a passing label asked to be kept holds its width until a label that does not ask', () => {
        const widget = createFloatingWidget({ id: 'w', mainLabels: ['✔ Confirm', '▶ Next'] });
        const places = () => [...widget.main.children].map((span) => span.dataset.label);
        const shown = () =>
            [...widget.main.children].filter((span) => span.style.visibility === 'visible').map((s) => s.dataset.label);
        widget.setMainLabel('Cancel old 55 @ 132,000', { passing: true, keep: true });
        widget.setMainLabel('Collect 55', { passing: true, keep: true });
        widget.setMainLabel('Collect 55', { passing: true, keep: true });
        expect(shown()).toEqual(['Collect 55']);
        widget.setMainLabel('✔ Confirm', { keep: true });
        expect(shown()).toEqual(['✔ Confirm']);
        expect(places()).toEqual(['✔ Confirm', '▶ Next', 'Cancel old 55 @ 132,000', 'Collect 55']);
        widget.setMainLabel('▶ Next');
        expect(places()).toEqual(['✔ Confirm', '▶ Next']);
    });

    test('a passing label takes no lasting place', () => {
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: LABELS });

        widget.setMainLabel('Cancel old 55 @ 132,000', { passing: true });
        widget.setMainLabel('Cancel old 40 @ 135,000', { passing: true });
        expect(widget.main.children.length).toBe(LABELS.length + 1);
        const shown = [...widget.main.children].filter((span) => span.style.visibility === 'visible');
        expect(shown.map((span) => span.dataset.label)).toEqual(['Cancel old 40 @ 135,000']);

        widget.setMainLabel('▶ Next');
        expect([...widget.main.children].map((span) => span.dataset.label)).toEqual(LABELS);
        expect(widget.main.querySelector('[data-label="▶ Next"]').style.visibility).toBe('visible');
    });

    test('a declared label set as passing keeps its place', () => {
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: LABELS });
        widget.setMainLabel(LABELS[0], { passing: true });
        widget.setMainLabel('▶ Next');
        expect([...widget.main.children].map((span) => span.dataset.label)).toEqual(LABELS);
    });

    test('an empty list is no reservation at all', () => {
        const widget = createFloatingWidget({ id: 'reserved', mainLabels: [] });

        widget.setMainLabel('▶ Go');

        expect(widget.main.style.display).toBe('');
        expect(widget.main.textContent).toBe('▶ Go');
    });
});

describe('a placed widget and the window', () => {
    const viewport = (width, height) => {
        window.innerWidth = width;
        window.innerHeight = height;
        window.dispatchEvent(new Event('resize'));
    };
    const at = (widget) => [widget.element.style.left, widget.element.style.top];
    let widget;

    /** A 300x40 strip, laid out where its own styles put it */
    function place(options) {
        widget = createFloatingWidget({ id: 'placed', ...options });
        const { element } = widget;
        Object.defineProperty(element, 'offsetWidth', { value: 300 });
        Object.defineProperty(element, 'offsetHeight', { value: 40 });
        element.getBoundingClientRect = () => ({
            left: parseFloat(element.style.left),
            top: parseFloat(element.style.top),
        });
        document.body.appendChild(element);
        return element;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        viewport(1200, 800);
    });
    afterEach(() => {
        widget.remove();
        vi.useRealTimers();
        viewport(1024, 768);
    });

    test('it is brought back inside when the window shrinks', () => {
        place({ position: { left: 880, top: 740 } });
        vi.runAllTimers();
        expect(at(widget)).toEqual(['880px', '740px']);

        viewport(700, 400);
        expect(at(widget)).toEqual(['400px', '360px']);
    });

    test('one never placed keeps to its right edge, and a removed one stops listening', () => {
        const element = place({ right: '24px' });
        viewport(700, 400);
        expect(element.style.left).toBe('');
        expect(element.style.right).toBe('24px');

        element.style.left = '900px';
        element.style.top = '10px';
        widget.remove();
        viewport(600, 400);
        expect(element.style.left).toBe('900px');
    });

    test('pressing its background without dragging does not save where a small window put it', () => {
        const onMove = vi.fn();
        const element = place({ position: { left: 880, top: 740 }, onMove });
        vi.runAllTimers();
        viewport(700, 400);

        const press = (type, target, x, y) =>
            target.dispatchEvent(new PointerEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true }));
        press('pointerdown', element, 410, 370);
        press('pointerup', document, 410, 370);
        expect(onMove).not.toHaveBeenCalled();

        press('pointerdown', element, 410, 370);
        press('pointermove', document, 210, 170);
        press('pointerup', document, 210, 170);
        expect(onMove).toHaveBeenCalledWith({ left: 200, top: 160 });
    });
});

describe('a number row in the settings drawer', () => {
    function edit(typed) {
        mockConfig.setSetting.mockClear();
        const onChange = vi.fn();
        const row = widgetNumberRow({ key: 'buyAbove', fallback: 25, label: 'Buy above', onChange });
        const input = row.querySelector('input');
        input.value = typed;
        input.dispatchEvent(new Event('change'));
        return { input, onChange };
    }

    test('a typed number is saved', () => {
        const { onChange } = edit('40');
        expect(mockConfig.setSetting).toHaveBeenCalledWith('buyAbove', 40);
        expect(onChange).toHaveBeenCalledWith(40);
    });

    test('0 is saved, because it is how a rule is turned off', () => {
        edit('0');
        expect(mockConfig.setSetting).toHaveBeenCalledWith('buyAbove', 0);
    });

    test('a cleared field puts the old value back instead of turning the rule off', () => {
        const { input, onChange } = edit('');
        expect(mockConfig.setSetting).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
        expect(input.value).toBe('25');
    });
});
