/** @vitest-environment happy-dom
 *
 * The fill is read when the bar may have changed, and counted down by the clock in between. The readout must
 * say what a read on every tick would say.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, onSettingChange: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _cls, callback) => {
            handlers.classCallback = callback;
            return () => {};
        },
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => {
            handlers[event] = handler;
        },
        off: (event) => {
            delete handlers[event];
        },
    },
}));

const actionCountdown = (await import('./action-countdown.js')).default;

/** The game's animation: a linear fill over `duration` seconds, restarted at will */
const bar = { startedAt: 0, duration: 8 };
const restart = (duration = bar.duration) => {
    bar.duration = duration;
    bar.startedAt = Date.now();
};
/** What a read of the fill on this very tick would print */
const truth = () => {
    const scaleX = Math.min(1, (Date.now() - bar.startedAt) / 1000 / bar.duration);
    return `${Math.max(0, bar.duration * (1 - scaleX)).toFixed(1)}s / ${bar.duration.toFixed(1)}s`;
};

let reads;
let writes;

/** @returns {HTMLElement} The readout's span, on a freshly mounted bar */
function mount() {
    document.body.innerHTML =
        '<div class="Header_currentAction__a"><div class="ProgressBar_progressBar__a">' +
        '<div class="ProgressBar_innerBarContainer__a"><div class="ProgressBar_innerBar__a"></div></div>' +
        `<div class="ProgressBar_text__a"><span>${bar.duration}s</span></div></div></div>`;
    const span = document.querySelector('span');
    let proto = Object.getPrototypeOf(span);
    while (!Object.getOwnPropertyDescriptor(proto, 'textContent')) proto = Object.getPrototypeOf(proto);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'textContent');
    Object.defineProperty(span, 'textContent', {
        configurable: true,
        get: () => descriptor.get.call(span),
        set: (value) => {
            writes += 1;
            descriptor.set.call(span, value);
        },
    });
    return span;
}

/** Run `ticks` ticks, returning what the readout showed after each and what it should have */
function run(span, ticks) {
    const shown = [];
    const expected = [];
    for (let i = 0; i < ticks; i++) {
        vi.advanceTimersByTime(100);
        shown.push(span.textContent);
        expected.push(truth());
    }
    return { shown, expected };
}

describe('the countdown between reads of the fill', () => {
    let hidden;

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
        reads = 0;
        writes = 0;
        vi.stubGlobal('getComputedStyle', (el) => {
            if (el.className.includes('innerBar__')) {
                reads += 1;
                return {
                    transform: `matrix(${Math.min(1, (Date.now() - bar.startedAt) / 1000 / bar.duration)}, 0, 0)`,
                };
            }
            return { getPropertyValue: () => `${bar.duration}` };
        });
        hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        restart(8);
    });

    afterEach(() => {
        actionCountdown.disable();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const start = () => {
        const span = mount();
        actionCountdown.initialize();
        return span;
    };

    test('every tick of a whole action reads as a live read would, from about one read a second', () => {
        const span = start();
        const { shown, expected } = run(span, 75);
        expect(shown).toEqual(expected);
        // 76 reads before: one per tick
        expect(reads).toBeLessThanOrEqual(9);
    });

    test('a finished bar is read every tick until it restarts, and is written once', () => {
        const span = start();
        run(span, 85);
        const before = writes;
        run(span, 10);
        expect(writes).toBe(before);

        restart(8);
        const { shown, expected } = run(span, 20);
        expect(shown).toEqual(expected);
    });

    test.each(['action_completed', 'actions_updated', 'items_updated', 'consumables_updated', 'buffs_updated'])(
        'a bar restarted with the same duration shows at once after %s',
        (event) => {
            const span = start();
            run(span, 23);
            handlers[event]({});
            restart(8);
            const { shown, expected } = run(span, 15);
            expect(shown).toEqual(expected);
        }
    );

    test('a speed change mid-action that the game prints shows on the next tick', () => {
        const span = start();
        run(span, 23);
        restart(6.4);
        span.textContent = '6.4s';
        const { shown, expected } = run(span, 15);
        expect(shown).toEqual(expected);
    });

    test('a replaced bar is read on the next tick', () => {
        const span = start();
        run(span, 23);
        restart(5);
        const next = mount();
        handlers.classCallback(document.querySelector('[class*="ProgressBar_text"]'));
        const { shown, expected } = run(next, 1);
        expect(shown).toEqual(expected);
        expect(span.isConnected).toBe(false);
    });

    test('a fill element swapped under the same readout is read on the next tick', () => {
        const span = start();
        run(span, 23);
        const fill = document.querySelector('[class*="innerBar__"]');
        fill.replaceWith(fill.cloneNode());
        const before = reads;
        run(span, 1);
        expect(reads).toBe(before + 1);
    });

    test('a tab hidden and shown again reads the fill before writing', () => {
        const span = start();
        run(span, 13);
        hidden.mockReturnValue(true);
        vi.advanceTimersByTime(300);
        restart(8);
        hidden.mockReturnValue(false);
        const { shown, expected } = run(span, 5);
        expect(shown).toEqual(expected);
    });

    test('a restart nothing reports is picked up within a second', () => {
        const span = start();
        run(span, 23);
        restart(8);
        run(span, 10);
        expect(span.textContent).toBe(truth());
    });

    test('stopping drops every listener', () => {
        start();
        actionCountdown.disable();
        expect(Object.keys(handlers).filter((key) => key !== 'classCallback')).toEqual([]);
    });
});
