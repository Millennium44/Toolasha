/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: vi.fn(async () => {}),
    wasCollapsed: vi.fn(async () => false),
    savedSize: vi.fn(async () => null),
}));

import { attachMinimize } from './panel-minimize.js';

function build(summary) {
    const panel = document.createElement('div');
    const header = document.createElement('div');
    const title = document.createElement('span');
    const close = document.createElement('button');
    header.append(title, close);
    const body = document.createElement('div');
    panel.append(header, body);
    document.body.appendChild(panel);
    const ctl = attachMinimize({ panel, header, body, panelKey: 'k', beforeEl: close, summary });
    const line = () => header.querySelector('.toolasha-minimize-summary');
    return { panel, header, title, close, ctl, line };
}

describe('attachMinimize summary', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
        vi.useRealTimers();
        document.body.replaceChildren();
    });

    test('shows the text while collapsed, between the title and the buttons, and hides it expanded', () => {
        const { ctl, line, title, close } = build(() => 'Running 42%');
        expect(line().style.display).toBe('none');
        ctl.setCollapsed(true);
        expect(line().textContent).toBe('Running 42%');
        expect(line().style.display).not.toBe('none');
        expect(line().previousSibling).toBe(title);
        expect(line().nextSibling).toBe(ctl.button);
        expect(ctl.button.nextSibling).toBe(close);
        ctl.setCollapsed(false);
        expect(line().style.display).toBe('none');
    });

    test('refreshes on the interval and through refreshSummary', () => {
        let text = 'a';
        const { ctl, line } = build(() => text);
        ctl.setCollapsed(true);
        text = 'b';
        vi.advanceTimersByTime(2000);
        expect(line().textContent).toBe('b');
        text = 'c';
        ctl.refreshSummary();
        expect(line().textContent).toBe('c');
    });

    test('null, empty and a throw show nothing and leave the header intact', () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const fn of [
            () => null,
            () => '  ',
            () => 7,
            () => {
                throw new Error('boom');
            },
        ]) {
            document.body.replaceChildren();
            const { ctl, line } = build(fn);
            ctl.setCollapsed(true);
            expect(line().style.display).toBe('none');
            expect(line().textContent).toBe('');
            expect(ctl.button.isConnected).toBe(true);
        }
        errors.mockRestore();
    });

    test('clicking the summary expands the panel', () => {
        const { ctl, line } = build(() => 'x');
        ctl.setCollapsed(true);
        line().click();
        expect(ctl.collapsed).toBe(false);
    });

    test('the interval stops on expand, on destroy and when the panel is removed', () => {
        const summary = vi.fn(() => 'x');
        const a = build(summary);
        a.ctl.setCollapsed(true);
        a.ctl.setCollapsed(false);
        summary.mockClear();
        vi.advanceTimersByTime(10000);
        expect(summary).not.toHaveBeenCalled();

        const b = build(summary);
        b.ctl.setCollapsed(true);
        b.ctl.destroy();
        summary.mockClear();
        vi.advanceTimersByTime(10000);
        expect(summary).not.toHaveBeenCalled();

        const c = build(summary);
        c.ctl.setCollapsed(true);
        c.panel.remove();
        vi.advanceTimersByTime(2000);
        summary.mockClear();
        vi.advanceTimersByTime(10000);
        expect(summary).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a panel without a summary option gets no line', () => {
        const { header, ctl } = build(undefined);
        ctl.setCollapsed(true);
        expect(header.querySelector('.toolasha-minimize-summary')).toBeNull();
        expect(() => ctl.refreshSummary()).not.toThrow();
    });
});

describe('attachMinimize summary on a phone-width viewport', () => {
    const realWidth = window.innerWidth;
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
        vi.useRealTimers();
        window.innerWidth = realWidth;
        document.body.replaceChildren();
    });

    // happy-dom does no layout, so this asserts the rules a browser lays out, not the measured widths
    test('wraps the status onto its own full-width row, clamped to two lines', () => {
        window.innerWidth = 412;
        const { ctl, line, header, close } = build(() => 'Latest trade: something long');
        ctl.setCollapsed(true);
        expect(header.style.flexWrap).toBe('wrap');
        expect(line().parentNode).toBe(header);
        expect(header.lastElementChild).toBe(line());
        expect(line().style.flex).toContain('100%');
        expect(line().style.whiteSpace).toBe('normal');
        // happy-dom rejects the -webkit-box display a browser accepts, so the clamp itself is not asserted
        expect(close.nextElementSibling).toBe(line());
        ctl.setCollapsed(false);
        expect(header.style.flexWrap).toBe('');
        expect(line().style.display).toBe('none');
    });

    test('desktop width keeps the single line between the title and the buttons', () => {
        window.innerWidth = 1280;
        const { ctl, line, header } = build(() => 'Running');
        ctl.setCollapsed(true);
        expect(header.style.flexWrap).toBe('');
        expect(line().style.whiteSpace).toBe('nowrap');
        expect(line().nextElementSibling).not.toBeNull();
        expect(line().style.display).toBe('');
    });
});
