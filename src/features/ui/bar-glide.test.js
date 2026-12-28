/** @vitest-environment happy-dom */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import domObserver from '../../core/dom-observer.js';
import barGlide, { parseWidth } from './bar-glide.js';

const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/147.0 Safari/537.36';
const STATIC = 'ProgressBar_innerBar__3Z_sf ProgressBar_staticProgress__3OPnv';
const ACTIVE = 'ProgressBar_innerBar__3Z_sf ProgressBar_active__Do7AF';

let animations;
let reducedMotion;
let userAgent;
let hidden;

/** A stand-in for Web Animations, which happy-dom does not have */
function animate(frames, timing) {
    const animation = {
        element: this,
        frames,
        timing,
        progress: 0,
        cancelled: false,
        effect: { getComputedTiming: () => ({ progress: animation.progress }) },
        cancel() {
            animation.cancelled = true;
            animation.oncancel?.();
        },
    };
    animations.push(animation);
    return animation;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A bar as the game builds it */
function mount(width, className = STATIC) {
    const outer = document.createElement('div');
    outer.className = 'ProgressBar_progressBar__Os8fm';
    outer.innerHTML = '<div class="ProgressBar_innerBarContainer__3WP-N"></div>';
    const bar = document.createElement('div');
    bar.className = className;
    if (width !== null) bar.style.width = width;
    outer.firstChild.append(bar);
    document.body.append(outer);
    return bar;
}

async function setWidth(bar, width) {
    bar.style.width = width;
    await flush();
}

const styleSheet = () => document.getElementById('toolasha-bar-glide');

beforeAll(() => {
    domObserver.start();
});
afterAll(() => domObserver.stop());

beforeEach(() => {
    animations = [];
    reducedMotion = false;
    userAgent = FIREFOX;
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(navigator, 'userAgent', 'get').mockImplementation(() => userAgent);
    vi.spyOn(window, 'matchMedia').mockImplementation(() => ({ matches: reducedMotion }));
    Element.prototype.animate = animate;
});

afterEach(() => {
    barGlide.disable();
    document.body.innerHTML = '';
    delete Element.prototype.animate;
    vi.restoreAllMocks();
});

describe('parseWidth', () => {
    it('reads % and px widths, and only the width property', () => {
        expect(parseWidth('width: 43%;')).toEqual({ value: 43, unit: '%' });
        expect(parseWidth('color: red; width: 12.5px')).toEqual({ value: 12.5, unit: 'px' });
        expect(parseWidth('width: 1e-05%;')).toEqual({ value: 0.00001, unit: '%' });
        expect(parseWidth('min-width: 10%; max-width: 90%;')).toBeNull();
    });

    it('gives null for a missing or unreadable width', () => {
        for (const style of [null, undefined, '', 'width: auto;', 'width: calc(50% - 2px);', 'width: -5%;']) {
            expect(parseWidth(style)).toBeNull();
        }
    });
});

describe('bar glide', () => {
    it('does nothing outside Firefox', async () => {
        userAgent = CHROME;
        const bar = mount('40%');
        barGlide.initialize();
        await setWidth(bar, '90%');
        expect(styleSheet()).toBeNull();
        expect(animations).toHaveLength(0);
    });

    it('takes the transition off by a style rule that reduced motion switches off', () => {
        barGlide.initialize();
        expect(styleSheet().textContent).toContain('not all and (prefers-reduced-motion: reduce)');
        expect(styleSheet().textContent).toContain(
            '[class*="ProgressBar_innerBar__"][class*="ProgressBar_staticProgress"]'
        );
    });

    it('changes no attribute, class, node or inline style of the bar', async () => {
        const bar = mount('20%');
        const before = bar.parentElement.parentElement.outerHTML;
        barGlide.initialize();
        const records = [];
        const watched = new MutationObserver((list) => records.push(...list));
        watched.observe(bar.parentElement.parentElement, { subtree: true, attributes: true, childList: true });
        await setWidth(bar, '80%');
        animations[0].onfinish();
        barGlide.disable();
        await flush();
        // The one record is the width this test wrote itself
        expect(records.map((r) => r.attributeName)).toEqual(['style']);
        expect(bar.parentElement.parentElement.outerHTML).toBe(before.replace('20%', '80%'));
        watched.disconnect();
    });

    it('slides a growing and a shrinking bar from the old width, 300 ms ease-out', async () => {
        const bar = mount('40%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        expect(animations[0].frames).toEqual([{ transform: 'scaleX(0.5)' }, { transform: 'scaleX(1)' }]);
        expect(animations[0].timing).toEqual({ duration: 300, easing: 'ease-out' });

        animations[0].onfinish();
        await setWidth(bar, '20%');
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(4)' });
        expect(bar.getAttribute('style')).toBe('width: 20%;');
    });

    it('does not slide a bar that has just been mounted, then slides its next change', async () => {
        barGlide.initialize();
        const bar = mount('40%');
        await flush();
        expect(animations).toHaveLength(0);
        await setWidth(bar, '80%');
        expect(animations).toHaveLength(1);
    });

    it('starts a change mid-slide from the width seen then', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        animations[0].progress = 0.5; // seen: 50%
        await setWidth(bar, '100%');
        expect(animations[0].cancelled).toBe(true);
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(0.5)' });
    });

    it('uses the old width when the last slide has finished', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        animations[0].progress = null;
        animations[0].onfinish();
        await setWidth(bar, '40%');
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(2)' });
        expect(barGlide.running.size).toBe(1);
    });

    it('animates the width itself to 0, which no scale can draw', async () => {
        const bar = mount('60%');
        barGlide.initialize();
        await setWidth(bar, '0%');
        expect(animations[0].frames).toEqual([{ width: '60%' }, { width: '0%' }]);
    });

    it('animates the width itself when the bar shrinks to a sliver', async () => {
        const bar = mount('90%');
        barGlide.initialize();
        await setWidth(bar, '1%');
        expect(animations[0].frames).toEqual([{ width: '90%' }, { width: '1%' }]);
    });

    it('grows from 0 with a scale of 0', async () => {
        const bar = mount('0%');
        barGlide.initialize();
        await setWidth(bar, '50%');
        expect(animations[0].frames[0]).toEqual({ transform: 'scaleX(0)' });
    });

    it('slides px widths, and not a change between px and %', async () => {
        const bar = mount('50px');
        barGlide.initialize();
        await setWidth(bar, '100px');
        expect(animations[0].frames[0]).toEqual({ transform: 'scaleX(0.5)' });
        await setWidth(bar, '40%');
        expect(animations).toHaveLength(1);
        expect(animations[0].cancelled).toBe(true);
    });

    it('does nothing for equal widths, and keeps a slide already running', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '20%');
        expect(animations).toHaveLength(0);

        await setWidth(bar, '80%');
        bar.style.width = '30%';
        bar.style.width = '80%';
        await flush();
        expect(animations).toHaveLength(1);
        expect(animations[0].cancelled).toBe(false);
    });

    it('takes the first old and the last new width of several writes in one task', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        bar.style.width = '90%';
        bar.style.width = '40%';
        await flush();
        expect(animations).toHaveLength(1);
        expect(animations[0].frames[0]).toEqual({ transform: 'scaleX(0.5)' });
    });

    it('does not slide from an unreadable width, or from no width to a px one', async () => {
        const odd = mount(null);
        odd.setAttribute('style', 'width: auto;');
        const bare = mount(null);
        const untouched = mount(null);
        barGlide.initialize();
        await setWidth(odd, '50%');
        await setWidth(bare, '50px');
        untouched.setAttribute('style', 'color: red;');
        await flush();
        expect(animations).toHaveLength(0);
    });

    it('slides from 100% when a static bar gets its first inline width', async () => {
        const bar = mount(null);
        barGlide.initialize();
        await setWidth(bar, '25%');
        expect(animations[0].frames[0]).toEqual({ transform: 'scaleX(4)' });
    });

    it('slides to 100% when the inline width of a static bar is removed', async () => {
        const gone = mount('20%');
        const emptied = mount('50%');
        barGlide.initialize();
        gone.removeAttribute('style');
        emptied.style.removeProperty('width');
        await flush();
        expect(animations.map((a) => a.frames[0])).toEqual([
            { transform: 'scaleX(0.2)' },
            { transform: 'scaleX(0.5)' },
        ]);
    });

    it('slides several bars changing at once, each from its own width', async () => {
        const first = mount('20%');
        const second = mount('20%');
        const third = mount('90%');
        barGlide.initialize();
        first.style.width = '40%';
        second.style.width = '80%';
        third.style.width = '45%';
        await flush();
        expect(animations.map((a) => a.element)).toEqual([first, second, third]);
        expect(animations.map((a) => a.frames[0].transform)).toEqual(['scaleX(0.5)', 'scaleX(0.25)', 'scaleX(2)']);
    });

    it('leaves a bar removed mid-slide alone, and forgets its animation when it ends', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        bar.remove();
        await setWidth(bar, '40%');
        expect(animations).toHaveLength(1);
        animations[0].onfinish();
        expect(barGlide.running.size).toBe(0);
    });

    it('never touches an active bar', async () => {
        const bar = mount(null, ACTIVE);
        barGlide.initialize();
        await setWidth(bar, '80%');
        await setWidth(bar, '20%');
        expect(animations).toHaveLength(0);
    });

    it('ends its slide when a bar turns active, and slides from 100% on turning static', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        bar.className = ACTIVE;
        bar.removeAttribute('style');
        await flush();
        expect(animations[0].cancelled).toBe(true);

        bar.className = STATIC;
        bar.style.width = '50%';
        await flush();
        expect(animations).toHaveLength(2);
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(2)' });
    });

    it('leaves the glide to the game under reduced motion', async () => {
        reducedMotion = true;
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        expect(animations).toHaveLength(0);
    });

    it('drops the slide when the tab is hidden and queues none while it is', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');

        hidden = true;
        document.dispatchEvent(new Event('visibilitychange'));
        expect(animations[0].cancelled).toBe(true);
        await setWidth(bar, '30%');
        await setWidth(bar, '60%');
        const fresh = mount('10%');
        await setWidth(fresh, '70%');

        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
        await flush();
        expect(animations).toHaveLength(1);
        expect(barGlide.running.size).toBe(0);
        expect(bar.style.width).toBe('60%');
        // The first change after the return slides from where the bar is, not from before
        await setWidth(bar, '30%');
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(2)' });
    });

    it('turns toward a new target when the same bar is reused mid-slide', async () => {
        const bar = mount('100%');
        barGlide.initialize();
        await setWidth(bar, '40%');
        animations[0].progress = 0.5; // seen: 70%
        // Another unit, or a new maximum: React writes the new fraction on the same node
        await setWidth(bar, '35%');
        expect(animations[0].cancelled).toBe(true);
        expect(animations[1].frames).toEqual([{ transform: 'scaleX(2)' }, { transform: 'scaleX(1)' }]);
        expect(barGlide.running.size).toBe(1);
    });

    it('does not slide the new bar of an action that replaced one mid-slide', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        await setWidth(bar, '80%');
        const container = bar.parentElement;
        const next = bar.cloneNode();
        next.style.width = '5%';
        container.replaceChildren(next);
        await flush();
        expect(animations).toHaveLength(1);
        await setWidth(next, '10%');
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(0.5)' });
    });

    it('removes everything on disable and works again after re-enable', async () => {
        const bar = mount('20%');
        barGlide.initialize();
        barGlide.initialize();
        await setWidth(bar, '80%');

        barGlide.disable();
        expect(animations[0].cancelled).toBe(true);
        expect(styleSheet()).toBeNull();
        await setWidth(bar, '30%');
        const late = mount('10%');
        await setWidth(late, '90%');
        expect(animations).toHaveLength(1);

        barGlide.initialize();
        await setWidth(bar, '60%');
        expect(animations).toHaveLength(2);
        expect(animations[1].frames[0]).toEqual({ transform: 'scaleX(0.5)' });
    });
});
