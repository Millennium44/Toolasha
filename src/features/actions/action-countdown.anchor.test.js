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
const OFF_GRID_MS = 37;
/** Set by a test to make reads of the fill sit this far behind the clock */
let lagMs = 0;
const filled = () => Math.min(1, Math.max(0, Date.now() - lagMs - bar.startedAt) / 1000 / bar.duration);
const restart = (duration = bar.duration) => {
    bar.duration = duration;
    // Off the 100 ms tick grid, so no tick lands on a whole second where float noise picks the side
    bar.startedAt = Date.now() - OFF_GRID_MS;
};
/** What a read of the fill on this very tick would print */
const truth = () => {
    const left = Math.max(0, bar.duration - (Date.now() - bar.startedAt) / 1000);
    const shown = left >= 1 ? `${Math.trunc(left)}` : `0.${Math.trunc(left * 10)}`;
    return `${shown}s / ${bar.duration.toFixed(1)}s`;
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
        lagMs = 0;
        vi.stubGlobal('getComputedStyle', (el) => {
            if (el.className.includes('innerBar__')) {
                reads += 1;
                return { transform: `matrix(${filled()}, 0, 0)` };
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

    /** Seconds shown, read back from "7s / 8.5s" */
    const left = (text) => parseFloat(text);

    /** Count one whole action, from the restart to the parked 0.0s */
    function countAction(duration) {
        restart(duration);
        const span = start();
        const shown = [span.textContent, ...run(span, Math.ceil(duration * 10) + 5).shown];
        return { span, shown };
    }

    test.each([
        [3, 13],
        [8.5, 19],
        [20, 30],
    ])('a whole %s s action is written at most %s times and never goes up', (duration, most) => {
        const { shown } = countAction(duration);
        expect(writes).toBeLessThanOrEqual(most);
        expect(shown.map(left)).toEqual(shown.map(left).sort((a, b) => b - a));
        expect(shown.at(-1)).toBe(`0.0s / ${duration.toFixed(1)}s`);
    });

    test('the last second turns to tenths, with no "1.0s" between "1s" and "0.9s"', () => {
        const { shown } = countAction(3);
        const distinct = [...new Set(shown)].map((text) => text.split(' / ')[0]);
        const tenths = ['0.9s', '0.8s', '0.7s', '0.6s', '0.5s', '0.4s', '0.3s', '0.2s', '0.1s', '0.0s'];
        expect(distinct).toEqual(['2s', '1s', ...tenths]);
    });

    test('an action restarting mid-way shows the full time again at once', () => {
        const span = start();
        run(span, 43);
        expect(span.textContent).toBe('3s / 8.0s');
        handlers.actions_updated({});
        restart(8);
        run(span, 1);
        expect(span.textContent).toBe('7s / 8.0s');
    });

    test('a read a few ms behind the clock does not take the figure back up a second', () => {
        const span = start();
        run(span, 10);
        expect(span.textContent).toBe('6s / 8.0s');
        // The next read lands just short of the clock, on the other side of the whole second
        lagMs = 150;
        handlers.actions_updated({});
        run(span, 1);
        expect(span.textContent).toBe('6s / 8.0s');
    });

    test('a new total is followed even when it sits just above the figure shown', () => {
        const span = start();
        run(span, 20);
        expect(span.textContent).toBe('5s / 8.0s');
        restart(6.2);
        span.textContent = '6.2s';
        run(span, 1);
        expect(span.textContent).toBe('6s / 6.2s');
    });

    test('its own whole-second readout is never read back as a total', () => {
        const span = start();
        span.textContent = '4s / 8.0s';
        actionCountdown._parseTotalTime(span);
        expect(actionCountdown.textTotalTime).toBe(8);
    });

    test('stopping drops every listener', () => {
        start();
        actionCountdown.disable();
        expect(Object.keys(handlers).filter((key) => key !== 'classCallback')).toEqual([]);
    });
});
