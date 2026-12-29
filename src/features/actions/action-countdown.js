/**
 * Action Countdown
 * Replaces the static time text on the action progress bar with a live countdown.
 * Syncs to the game's progress bar fill via scaleX transform.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import performanceMonitor from '../../utils/performance-monitor.js';

/**
 * How often the countdown checks the time left. The readout shows whole seconds, and tenths under one, and is
 * written only when that text changes; ten checks a second are what the last second needs.
 */
const TICK_MS = 100;

/** Longest the countdown runs on from one read of the fill before reading it again. */
const RESYNC_MS = 1000;

/** Below this many seconds the fill is read on every tick, so the next action's restart is seen at once. */
const LIVE_REMAINING_SECONDS = 0.15;

/**
 * A fresh read of the fill can sit a few milliseconds behind the clock's count. A rise smaller than this is
 * that noise and is not shown; a restart jumps by seconds.
 */
const READ_JITTER_SECONDS = 0.25;

/**
 * Events after which the game may have restarted or re-timed the bar: a different action, or a speed change
 * from gear, a loadout, a drink or a buff.
 */
const BAR_CHANGE_EVENTS = ['actions_updated', 'items_updated', 'consumables_updated', 'buffs_updated'];

/**
 * Sanity bounds on the bar's `--duration`, in seconds.
 *
 * The game's own floor is MIN_ACTION_TIME_SECONDS (3s) and no single action
 * runs for ten minutes, so a value outside this window is a corrupt custom
 * property rather than a slow craft. The floor sits well below the game's own
 * so a future balance change cannot make an honest bar look broken.
 */
const MIN_DURATION_SECONDS = 0.5;
const MAX_DURATION_SECONDS = 600;

/**
 * How far `--duration` may sit from the total the game printed on the bar
 * before the animation stops being believed. The larger of the two applies.
 *
 * 0.06s covers half a step of a one-decimal readout plus float slop, so a bar
 * rendered "8.5s" against a duration of 8.51764572272224 still agrees. The 5%
 * ratio absorbs a coarser rendering on a long action, and is still an order of
 * magnitude below the reported failure — a three-second animation sitting on a
 * twenty-eight-second action.
 */
const DURATION_TOLERANCE_SECONDS = 0.06;
const DURATION_TOLERANCE_RATIO = 0.05;

/**
 * Whether a `--duration` reading is a number an action could plausibly take.
 * @param {number} duration - Seconds, as parsed from the custom property
 * @returns {boolean} True when finite and inside the sanity bounds
 */
function isPlausibleDuration(duration) {
    return Number.isFinite(duration) && duration >= MIN_DURATION_SECONDS && duration <= MAX_DURATION_SECONDS;
}

/**
 * The total the game printed on the bar, in seconds.
 *
 * The bar prints in two forms and only one of them is a total. A short action
 * prints its whole length as one bare number — "8.5s". A long one prints how
 * far it has got and how long is left instead — "59% - 1m 28s", as seen on a
 * labyrinth combat room's bar — where neither number is a total: `parseFloat`
 * returns the percentage, and a rising percentage read as a count of seconds
 * disagrees with any honest `--duration`. The cross-check then refused the
 * animation on the ticks where the two had drifted apart and believed it on
 * the ones where they happened to be close, so the readout flapped between our
 * composite and the game's own text as the action ran.
 *
 * Nothing is reconstructed from the progress form. A total is derivable from a
 * rounded percentage and a rounded remainder, but only to several seconds
 * either way — and `--duration` is the exact number the fill is animating
 * against, so refusing the cross-check here leaves the readout agreeing with
 * the bar it sits on rather than with a reconstruction of it.
 *
 * @param {string} text - The readout's contents
 * @returns {number} Seconds, or NaN when the bar is not printing a total
 */
function parsePrintedTotal(text) {
    const match = /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/.exec(String(text || ''));
    return match ? parseFloat(match[1]) : NaN;
}

/**
 * The time left as the readout shows it: whole seconds, then tenths in the last second. Both round down, so
 * the figure only falls and "1.0s" never comes between "1s" and "0.9s".
 * @param {number} seconds - Time left, not negative
 * @returns {string} "7s" or "0.9s"
 */
function formatRemaining(seconds) {
    if (seconds >= 1) return `${Math.floor(seconds)}s`;
    return `${(Math.floor(seconds * 10) / 10).toFixed(1)}s`;
}

/**
 * Whether the readout holds the countdown's own composite ("7s / 8.5s"), as written by `_tick`.
 * @param {string} text - The readout's contents
 * @returns {boolean} True for our own text, false for anything the game printed
 */
function isOwnReadout(text) {
    return /^\d+(?:\.\d)?s \/ \d+(?:\.\d)?s$/.test(String(text || '').trim());
}

/**
 * The game's current-action area in the header, which holds the one bar this counts down.
 *
 * `ProgressBar_text` is the game's generic progress-bar class, not the action bar's: every combat
 * unit's ability-cast bar ("Auto Attack", "Entangle") carries it too. A guild trial's battle view in
 * Guild > In Progress draws a grid of them, and binding to whichever one appeared last left the
 * action bar frozen on its last readout while the countdown drove a cast bar.
 */
const ACTION_AREA_SELECTOR = '[class*="Header_currentAction"]';
const ACTION_BAR_TEXT_SELECTOR = `${ACTION_AREA_SELECTOR} [class*="ProgressBar_text"]`;

/**
 * Whether a progress-bar readout belongs to the action bar rather than another panel's bar.
 * @param {Element} el - A `ProgressBar_text` element
 * @returns {boolean} True when it sits in the header's current-action area
 */
function isActionBarText(el) {
    return !!el?.closest?.(ACTION_AREA_SELECTOR);
}

class ActionCountdown {
    constructor() {
        this.initialized = false;
        this.timerId = null;
        this.textEl = null;
        this.fillBar = null;
        this.totalTime = null;
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.actionCompletedHandler = null;
        this.lastCompletedAt = null;
        this.settingChangeHandler = null;
        this.cachedDuration = null;
        /**
         * The total the game itself printed on the bar, kept apart from
         * `totalTime` so the animation's `--duration` can be cross-checked
         * against a number the animation did not produce.
         * @type {number|null}
         */
        this.textTotalTime = null;
        /**
         * The last read of the animated fill, counted down from by the clock: the fill moves linearly over
         * `--duration`, and asking for its computed transform ten times a second forced a style recalculation
         * each time. Null when the next tick must read the fill.
         * @type {{at: number, remaining: number, fillBar: Element, written: string}|null}
         */
        this.anchor = null;
        /**
         * The time left last put on the readout and the total it counted to, so a read's noise cannot raise it.
         * @type {{remaining: number, total: number}|null}
         */
        this.lastShown = null;
        this.barChangeHandler = null;
    }

    initialize() {
        if (this.initialized) return;

        if (!this.settingChangeHandler) {
            this.settingChangeHandler = (enabled) => {
                if (enabled) {
                    // Do NOT force `this.initialized = false` here: config.setSetting()
                    // notifies on every call, even when the new value equals the old one
                    // (there is no old-vs-new guard in config.js), so a settings resave or
                    // import can deliver a second "enabled" notification with no
                    // "disabled" in between. Forcing the flag defeated initialize()'s own
                    // `if (this.initialized) return;` guard and re-ran every registration
                    // — a second 'action_completed' listener that disable() could no
                    // longer remove (this.actionCompletedHandler gets overwritten,
                    // orphaning the first one) and a leaked domObserver registration.
                    this.initialize();
                } else {
                    this.disable();
                }
            };
            config.onSettingChange('actionPanel_liveCountdown', this.settingChangeHandler);
        }

        if (!config.getSetting('actionPanel_liveCountdown')) return;

        this.actionCompletedHandler = () => this._onActionCompleted();
        dataManager.on('action_completed', this.actionCompletedHandler);
        this.barChangeHandler = () => {
            this.anchor = null;
        };
        for (const event of BAR_CHANGE_EVENTS) dataManager.on(event, this.barChangeHandler);

        this.unregisterObserver = domObserver.onClass('ActionCountdown', 'ProgressBar_text', (el) => {
            if (isActionBarText(el)) this._onProgressBarText(el);
        });

        // @run-at document-start: a progress bar rendered before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterReady = domObserver.onReady('ActionCountdownCatchUp', () => {
            const existing = document.querySelector(ACTION_BAR_TEXT_SELECTOR);
            if (existing) {
                this._onProgressBarText(existing);
            }
        });

        this.initialized = true;
    }

    _onProgressBarText(textEl) {
        this.textEl = textEl;
        this.fillBar = null;
        this.cachedDuration = null;
        this.anchor = null;
        this.lastShown = null;
        // A new readout starts from what it prints: the previous action's total belongs to a bar that is
        // gone, and carried over it drove a labyrinth room's bar from the skilling action before it
        this.totalTime = 0;
        this.textTotalTime = null;
        this._parseTotalTime();
        this._startLoop();
    }

    /**
     * Re-read the total the game printed on the bar.
     *
     * Our own readout is "7s / 8.5s", whose leading number is the time
     * REMAINING. Parsing that back walks the total down towards zero every time
     * this runs, and only `--duration` overwriting it on the next tick hid the
     * damage — the very crutch the cross-check below takes away. A total is a
     * bare number of seconds and nothing else: our own composite carries a
     * separator, and the game's own progress form carries a percentage — see
     * `parsePrintedTotal`, which refuses both.
     *
     * @param {HTMLElement} [span] - The readout, when the caller already has it
     */
    _parseTotalTime(span = this.textEl?.querySelector('span')) {
        if (!span) return;
        const text = span.textContent || '';
        const val = parsePrintedTotal(text);
        if (isNaN(val) || val <= 0) {
            // The game printed something that is not a total ("Automating...", "Traveling to Room", a
            // labyrinth room's "68% - 1m 54s"): stand down and leave its text alone until it prints one.
            // Keeping the last total wrote over the game's text with a countdown of the previous action
            // that ran to 0.0s and stayed there while the room's bar kept filling.
            if (!isOwnReadout(text)) {
                this.totalTime = 0;
                this.textTotalTime = null;
            }
            return;
        }
        // A new printed total means a new action, or the same one at a new
        // speed. Either way the cached `--duration` belongs to the old one,
        // and the cross-check would compare the new total against it.
        if (val !== this.textTotalTime) this.cachedDuration = null;
        this.totalTime = val;
        this.textTotalTime = val;
    }

    /**
     * Bind to the readout in the document now, when the one we hold is gone.
     *
     * The class watcher only hears about elements inserted by childList
     * mutations whose class is already set (it observes no attributes), so a
     * readout the game swaps or re-classes can go unreported while a visible
     * one exists. Looking it up directly is the backstop.
     * @returns {boolean} True when a connected readout is bound afterwards
     */
    _rebindTextEl() {
        if (this.textEl?.isConnected) return true;
        const found = document.querySelector(ACTION_BAR_TEXT_SELECTOR);
        if (!found) return false;
        this._onProgressBarText(found);
        return true;
    }

    _onActionCompleted() {
        this.lastCompletedAt = Date.now();
        // A stopped loop (or a readout the game replaced) restarts within one action
        if (!this.textEl?.isConnected && this._rebindTextEl()) return;
        // The bar's `--duration` only changes when a new action starts, so it is
        // re-read once here rather than on every tick
        this.cachedDuration = null;
        this.anchor = null;
        setTimeout(() => this._parseTotalTime(), 50);
    }

    /**
     * Find the animated inner bar element.
     * DOM: progressBar > innerBarContainer > innerBar (scaleX animated)
     */
    _findFillBar() {
        if (!this.textEl) return null;
        const parent = this.textEl.parentElement;
        if (!parent) return null;

        for (const child of parent.children) {
            if (child === this.textEl) continue;
            if (child.children.length > 0) {
                for (const grandchild of child.children) {
                    if (grandchild.className?.includes('innerBar')) {
                        return grandchild;
                    }
                }
            }
        }
        return null;
    }

    _startLoop() {
        if (this.timerId) return;
        // The finest step the readout shows is a tenth of a second, in the last
        // second, so ten checks a second is all it needs. A rAF loop re-armed every
        // frame woke the countdown 60–120 times a second to throw all but every
        // sixth wake-up away; a plain interval asks for exactly the ten it uses,
        // and a background tab gets the browser's own interval throttling for free.
        this.timerId = setInterval(() => this._tick(), TICK_MS);
        performanceMonitor.labelTimer(this.timerId, 'actionCountdown.tick');
        this._tick();
    }

    _stopLoop() {
        if (this.timerId) {
            clearInterval(this.timerId);
            this.timerId = null;
        }
    }

    _tick() {
        // The readout we hold left the DOM. Look for the one on screen before
        // giving up: the class watcher does not report every replacement.
        // Only when none exists does the loop end (the watcher and the next
        // action_completed restart it), so it never sleeps while a bar shows.
        if (!this.textEl || !this.textEl.isConnected) {
            if (this._rebindTextEl()) return;
            this._stopLoop();
            return;
        }

        // A background tab shows the readout to nobody, and each tick below
        // pays for a computed-style read of the animated bar. The browser
        // throttles the interval to about one wake a second back there; this
        // makes those wakes free, and the first visible tick repaints.
        if (document.hidden) {
            this.anchor = null;
            return;
        }

        const span = this.textEl.querySelector('span');
        if (!span) return;

        // Before the write below clobbers it. The printed total is what
        // `_durationTrusted` cross-checks the animation against, and it changes
        // whenever the action does — a different action, a speed drink landing
        // or expiring. `_onActionCompleted`'s 50 ms re-read races this tick and
        // loses about half the time, and once our own composite is in the span
        // there is nothing left to re-read: the total stayed at the previous
        // action's, the new `--duration` was refused for disagreeing with it,
        // and the readout froze at "0.0s / <old total>s" — the very symptom the
        // cross-check exists to stop. Reading here cannot race anything,
        // because this is the only thing that overwrites the span.
        this._parseTotalTime(span);

        // Nothing to count down from, and nothing to check the animation
        // against. A bar printing progress rather than a total spends the whole
        // action here (see `parsePrintedTotal`), so the read above has to come
        // first: gating on the total before re-reading it meant one such action
        // left the countdown asleep until an unrelated event woke it.
        if (!this.totalTime) return;

        if (!this.fillBar || !this.fillBar.isConnected) {
            this.fillBar = this._findFillBar();
            this.cachedDuration = null;
            this.anchor = null;
        }

        let remaining = this._anchoredRemaining(span);
        const anchored = remaining !== undefined;
        // A static bar's transform is only ever the slide of a width change (bar-glide.js)
        const animated = !this.fillBar?.getAttribute('class')?.includes('ProgressBar_staticProgress');
        if (!anchored && this.fillBar && animated) {
            const transform = getComputedStyle(this.fillBar).transform;
            if (transform && transform !== 'none') {
                const match = transform.match(/matrix\(([^)]+)\)/);
                if (match) {
                    const scaleX = parseFloat(match[1]);
                    const duration = this._readDuration();
                    if (this._durationTrusted(duration)) {
                        this.totalTime = duration;
                        remaining = duration * (1 - scaleX);
                    }
                }
            }
        }
        const readFromFill = !anchored && remaining !== undefined;

        if (remaining === undefined && this.lastCompletedAt) {
            const elapsed = (Date.now() - this.lastCompletedAt) / 1000;
            remaining = Math.max(0, this.totalTime - elapsed);
        }

        if (remaining !== undefined) {
            remaining = Math.max(0, remaining);
            const last = this.lastShown;
            const noise =
                last &&
                last.total === this.totalTime &&
                remaining > last.remaining &&
                remaining - last.remaining < READ_JITTER_SECONDS;
            const shown = noise ? last.remaining : remaining;
            this.lastShown = { remaining: shown, total: this.totalTime };
            const text = formatRemaining(shown) + ' / ' + this.totalTime.toFixed(1) + 's';
            // Only a change is written: each write replaces the text node and redraws the page
            if (span.textContent !== text) span.textContent = text;
            if (readFromFill) {
                this.anchor = { at: performance.now(), remaining, fillBar: this.fillBar, written: text };
            } else if (anchored) {
                this.anchor.written = text;
            }
        }
    }

    /**
     * The time left, counted from the last read of the fill, when that read still stands: the same fill bar,
     * the readout still holding what was written, the duration not dropped, read recently, and not at the end.
     * @param {Element} span - The readout
     * @returns {number|undefined} Seconds, or undefined when the fill must be read
     */
    _anchoredRemaining(span) {
        const anchor = this.anchor;
        if (!anchor) return undefined;
        const age = performance.now() - anchor.at;
        const remaining = anchor.remaining - age / 1000;
        const stands =
            this.cachedDuration !== null &&
            anchor.fillBar === this.fillBar &&
            age < RESYNC_MS &&
            remaining > LIVE_REMAINING_SECONDS &&
            span.textContent === anchor.written;
        if (stands) return remaining;
        this.anchor = null;
        return undefined;
    }

    /**
     * The bar's `--duration`, cached per action, refused when implausible.
     *
     * A NaN, zero, negative or absurd value is neither cached nor returned: the
     * caller falls through to the wall-clock countdown rather than dividing the
     * readout by nonsense.
     * @returns {number} Seconds, or NaN when the bar has none worth using
     */
    _readDuration() {
        if (this.cachedDuration !== null) return this.cachedDuration;
        const progressBar = this.fillBar?.parentElement?.parentElement;
        const duration = progressBar
            ? parseFloat(getComputedStyle(progressBar).getPropertyValue('--duration'))
            : this.totalTime;
        if (!isPlausibleDuration(duration)) return NaN;
        this.cachedDuration = duration;
        return duration;
    }

    /**
     * Whether the animation's own duration may drive the readout.
     *
     * `--duration` is the game's number, not ours, and it has been seen to
     * disagree with the action the server is actually running: a bar that fills
     * in three seconds and then holds full for twenty-five, because
     * `fill: forwards` parks it there until something restarts it. Adopting the
     * animation's total in that state made our readout repeat the wrong number,
     * and `duration * (1 - scaleX)` doubly wrong — scaleX races the same bad
     * clock.
     *
     * The total the game printed on the bar is the cross-check, because none of
     * it comes from the animation. Past the tolerance the animation is refused
     * and the caller falls back to the wall-clock countdown from that printed
     * total, which needs no animation at all. With no printed total on hand
     * there is nothing to cross-check against, and a plausible duration is
     * accepted exactly as before.
     *
     * @param {number} duration - What `_readDuration()` returned
     * @returns {boolean} True when the animation may be believed
     */
    _durationTrusted(duration) {
        if (!isPlausibleDuration(duration)) return false;
        if (!(this.textTotalTime > 0)) return true;
        const tolerance = Math.max(DURATION_TOLERANCE_SECONDS, this.textTotalTime * DURATION_TOLERANCE_RATIO);
        return Math.abs(duration - this.textTotalTime) <= tolerance;
    }

    disable() {
        try {
            this._stopLoop();
            if (this.textEl && this.totalTime) {
                const span = this.textEl.querySelector('span');
                if (span) {
                    span.textContent = this.totalTime.toFixed(1) + 's';
                }
            }
            if (this.actionCompletedHandler) {
                dataManager.off('action_completed', this.actionCompletedHandler);
                this.actionCompletedHandler = null;
            }
            if (this.barChangeHandler) {
                for (const event of BAR_CHANGE_EVENTS) dataManager.off(event, this.barChangeHandler);
                this.barChangeHandler = null;
            }
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }
            this.textEl = null;
            this.fillBar = null;
            this.totalTime = null;
            this.textTotalTime = null;
            this.cachedDuration = null;
            this.anchor = null;
            this.lastShown = null;
            this.lastCompletedAt = null;
            this.initialized = false;
        } catch (error) {
            console.error('[Action Bar Countdown] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const actionCountdown = new ActionCountdown();

export default actionCountdown;
