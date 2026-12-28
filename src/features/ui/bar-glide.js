/**
 * Bar glide
 *
 * The game slides its stat bars with `transition: width .3s ease-out`. In
 * Firefox a width transition repaints the whole page on every frame. In Firefox
 * only, a style rule takes that transition off, the width changes at once, and
 * the difference is slid with a `scaleX` animation, which the compositor runs:
 * same start, end, duration and curve.
 *
 * The bar is the game's: its nodes, attributes and inline width are only read.
 * No layout is read either: the old width comes from the mutation record, the new one from the style, and the
 * width seen mid-slide from the running animation's own progress.
 *
 * Left as the game does it: other browsers, and `prefers-reduced-motion` (the
 * game has no rule of its own for it, so those players see its glide). A hidden
 * tab gets no slide: the width is simply set.
 * Not copied from CSS: a transition reversed mid-way runs a shortened duration;
 * here it takes the full 300 ms.
 */

import domObserver from '../../core/dom-observer.js';
import { addStyles, removeStyles } from '../../utils/dom.js';

const STYLE_ID = 'toolasha-bar-glide';
/** Double underscore: `ProgressBar_innerBarContainer__x` must not match. */
const BAR_CLASS = 'ProgressBar_innerBar__';
const STATIC_CLASS = 'ProgressBar_staticProgress';
const TIMING = { duration: 300, easing: 'ease-out' };
/**
 * Beyond this old/new ratio (and at a new width of 0, which no scale can draw)
 * the width itself is animated, as the game does.
 */
const MAX_SCALE = 20;

const CSS = `
    @media not all and (prefers-reduced-motion: reduce) {
        [class*="${BAR_CLASS}"][class*="${STATIC_CLASS}"] {
            transition: none !important;
        }
    }
`;

/**
 * The inline width declared in a style attribute.
 * @param {string|null} style - The attribute's text
 * @returns {{value: number, unit: string}|null} Null when absent or not a plain % or px length
 */
export function parseWidth(style) {
    const match = /(?:^|;)\s*width\s*:\s*(\d*\.?\d+(?:e[+-]?\d+)?)(%|px)\s*(?:;|$)/i.exec(style ?? '');
    if (!match) return null;
    return { value: Number(match[1]), unit: match[2] };
}

/** What the game's base class gives an inner bar with no inline width */
const BASE_WIDTH = { value: 100, unit: '%' };

/**
 * The widths a change went between. A side with no inline width at all has the
 * base class's 100%, which CSS glides from and to when the other side is a %.
 * @param {string|null} oldStyle - The style attribute before
 * @param {string|null} newStyle - The style attribute now
 * @returns {Array<{value: number, unit: string}|null>} [old, next]; null when unreadable
 */
function widthsOf(oldStyle, newStyle) {
    const sides = [oldStyle, newStyle].map((style) => ({
        width: parseWidth(style),
        absent: !/(?:^|;)\s*width\s*:/i.test(style ?? ''),
    }));
    return sides.map((side, i) => {
        if (side.width || !side.absent) return side.width;
        const other = sides[1 - i];
        return other.absent || other.width?.unit === '%' ? BASE_WIDTH : null;
    });
}

const barGlide = {
    observer: null,
    unregister: null,
    onVisibility: null,
    /** bar -> { animation, from, to, unit } for its latest slide */
    slides: new WeakMap(),
    /** Animations not yet finished, for disable() */
    running: new Set(),

    initialize() {
        if (this.observer) return;
        if (!navigator.userAgent.includes('Firefox/') || typeof Element.prototype.animate !== 'function') return;

        addStyles(CSS, STYLE_ID);
        this.observer = new MutationObserver((records) => this._onChange(records));
        this.unregister = domObserver.onClass('BarGlide', BAR_CLASS, (bar) => this._watch(bar));
        document.querySelectorAll(`[class*="${BAR_CLASS}"]`).forEach((bar) => this._watch(bar));
        // A slide under way when the tab is hidden would still be there, half done, on return
        this.onVisibility = () => {
            if (document.hidden) this._cancelAll();
        };
        document.addEventListener('visibilitychange', this.onVisibility);
    },

    /**
     * Watch one bar. Active bars are watched too: React reuses the node when a
     * bar turns static, which adds nothing for the dom observer to report.
     * @param {Element} bar - An inner bar
     * @private
     */
    _watch(bar) {
        if (!this.observer) return;
        this.observer.observe(bar, {
            attributes: true,
            attributeFilter: ['style', 'class'],
            attributeOldValue: true,
        });
    },

    /**
     * One batch, before paint. The first style record of a bar holds the width it
     * had; its style now holds the width it gets.
     * @param {MutationRecord[]} records - The batch
     * @private
     */
    _onChange(records) {
        const bars = new Map();
        for (const record of records) {
            const bar = record.target;
            if (!bars.has(bar)) bars.set(bar, undefined);
            if (record.attributeName === 'style' && bars.get(bar) === undefined) bars.set(bar, record.oldValue);
        }

        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        for (const [bar, oldStyle] of bars) {
            // An active bar runs the game's own transform animation, which a script animation would override
            if (reduced || !bar.getAttribute('class')?.includes(STATIC_CLASS)) {
                this._cancel(bar);
                continue;
            }
            if (oldStyle !== undefined && bar.isConnected) this._slide(bar, oldStyle);
        }
    },

    /**
     * Slide a static bar from the width seen now to its new one.
     * @param {Element} bar - The bar
     * @param {string|null} oldStyle - The style attribute it had
     * @private
     */
    _slide(bar, oldStyle) {
        const [old, next] = widthsOf(oldStyle, bar.getAttribute('style'));
        if (!old || !next) {
            this._cancel(bar);
            return;
        }
        // A zero is the same width in either unit
        const sameUnit = old.unit === next.unit || old.value === 0 || next.value === 0;
        if (sameUnit && old.value === next.value) return;

        const from = this._seenWidth(bar) ?? old.value;
        this._cancel(bar);
        // Hidden, nothing is drawn: a slide would only be waiting when the tab returns
        if (document.hidden || !sameUnit || from === next.value) return;

        const scale = from / next.value;
        const frames =
            next.value > 0 && scale <= MAX_SCALE
                ? [{ transform: `scaleX(${scale})` }, { transform: 'scaleX(1)' }]
                : [{ width: `${from}${old.unit}` }, { width: `${next.value}${next.unit}` }];
        const animation = bar.animate(frames, TIMING);
        this.slides.set(bar, { animation, from, to: next.value });
        this.running.add(animation);
        animation.onfinish = animation.oncancel = () => this.running.delete(animation);
    },

    /**
     * The width on screen while a slide runs, without forcing layout.
     * @param {Element} bar - The bar
     * @returns {number|null} Null when no slide is running
     * @private
     */
    _seenWidth(bar) {
        const slide = this.slides.get(bar);
        if (!slide || !this.running.has(slide.animation)) return null;
        // Already eased: the curve is on the effect, not on a keyframe
        const progress = slide.animation.effect?.getComputedTiming().progress;
        if (progress === null || progress === undefined) return null;
        return slide.from + (slide.to - slide.from) * progress;
    },

    /**
     * @param {Element} bar - The bar whose slide ends now
     * @private
     */
    _cancel(bar) {
        const slide = this.slides.get(bar);
        if (!slide) return;
        this.slides.delete(bar);
        this.running.delete(slide.animation);
        slide.animation.cancel();
    },

    /** @private */
    _cancelAll() {
        for (const animation of this.running) animation.cancel();
        this.running.clear();
    },

    disable() {
        if (this.onVisibility) document.removeEventListener('visibilitychange', this.onVisibility);
        this.onVisibility = null;
        this.unregister?.();
        this.unregister = null;
        this.observer?.disconnect();
        this.observer = null;
        this._cancelAll();
        this.slides = new WeakMap();
        removeStyles(STYLE_ID);
    },

    cleanup() {
        this.disable();
    },
};

export default barGlide;
