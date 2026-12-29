/**
 * @vitest-environment happy-dom
 *
 * Trade History Display — the "Last: Buy … | Sell …" chip appended to the marketplace's own nav
 * row (`MarketplacePanel_marketNavButtonContainer`).
 *
 * That row also holds the game's own buttons and may carry another script's bar; the chip must
 * hold its own size rather than get squeezed into wrapping when the row is crowded.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { NAV_ROW_WRAP_STYLE_ID, OUR_NAV_ROW_ITEMS } from '../../utils/market-nav-row.js';

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: () => 'instant',
        onSettingChange: () => () => {},
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, getLastOrderBooks: () => null },
}));

vi.mock('./trade-history.js', () => ({
    default: { getHistory: () => null },
}));

const { default: tradeHistoryDisplay, tradePriceTitle } = await import('./trade-history-display.js');

/** Draw the marketplace nav row the way the game does. */
function drawNavRow() {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketNavButtonContainer__d">
            <button>Refresh</button>
        </div>
    `;
}

describe('Last: buy/sell chip', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('cannot shrink or wrap in the shared nav row', () => {
        drawNavRow();
        tradeHistoryDisplay.currentOrderBookData = {
            orderBooks: [{ asks: [{ price: 100 }], bids: [{ price: 90 }] }],
        };

        tradeHistoryDisplay.updateDisplay(null, { buy: 90, sell: 100 });

        const chip = document.querySelector('.mwi-trade-history');
        expect(chip).not.toBeNull();
        expect(chip.style.flexShrink).toBe('0');
        expect(chip.style.whiteSpace).toBe('nowrap');
    });

    // On a phone-width marketplace our nowrap items overran the row and squeezed the game's own
    // buttons until their labels were cut off (measured in Firefox, Chromium and WebKit); the row
    // wraps instead. happy-dom does no layout, so this pins the declaration.
    test('lets the row wrap rather than squeeze the game buttons, and stops on disable', () => {
        drawNavRow();
        tradeHistoryDisplay.currentOrderBookData = {
            orderBooks: [{ asks: [{ price: 100 }], bids: [{ price: 90 }] }],
        };

        tradeHistoryDisplay.updateDisplay(null, { buy: 90, sell: 100 });

        // happy-dom cannot parse a relative `:has(> …)`; evaluate the installed rule the way a
        // browser would: the row wraps while it has a direct child that is one of ours.
        const rowWraps = (row) =>
            Boolean(document.getElementById(NAV_ROW_WRAP_STYLE_ID)) &&
            [...row.children].some((child) => OUR_NAV_ROW_ITEMS.some((sel) => child.matches(sel)));
        const row = document.querySelector('.mwi-trade-history').parentElement;
        expect(rowWraps(row)).toBe(true);
        // Nothing written onto the game's own row, so disable has nothing to undo
        expect(row.style.flexWrap).toBe('');

        tradeHistoryDisplay.disable();
        expect(rowWraps(row)).toBe(false);
        expect(row.style.flexWrap).toBe('');
    });

    test('the tooltip says how old each recorded price is', () => {
        const now = 1_800_000_000_000;
        expect(tradePriceTitle('buy', now - 5 * 60_000, now)).toBe('Your last buy price — recorded 5m ago');
        expect(tradePriceTitle('sell', null, now)).toBe('Your last sell price');
    });
});

describe('one row or two', () => {
    const ROW = '[class*="MarketplacePanel_marketNavButtonContainer"]';
    let frames;
    let observers;
    // What the mocked layout does with each form: does it wrap below the first line?
    let layout;

    beforeEach(() => {
        frames = [];
        observers = [];
        class FakeObserver {
            constructor(callback) {
                this.callback = callback;
                this.live = false;
                observers.push(this);
            }
            observe() {
                this.live = true;
            }
            disconnect() {
                this.live = false;
            }
        }
        vi.stubGlobal('ResizeObserver', class extends FakeObserver {});
        vi.stubGlobal('MutationObserver', class extends FakeObserver {});
        vi.stubGlobal('requestAnimationFrame', (callback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            const rect = (top, width, height) => ({ top, width, height, bottom: top + height });
            if (this.matches(ROW)) return rect(0, layout.width, 80);
            if (!this.matches('.mwi-trade-history')) return rect(10, 100, 30);
            const wraps = this.dataset.mwiForm === 'stack' ? layout.stackWraps : layout.rowWraps;
            // Centered on the first line it starts above the other items; wrapped, under them
            return rect(wraps ? 44 : 0, 150, this.dataset.mwiForm === 'stack' ? 50 : 30);
        });
        drawNavRow();
        tradeHistoryDisplay.currentOrderBookData = {
            orderBooks: [{ asks: [{ price: 100 }], bids: [{ price: 90 }] }],
        };
    });

    afterEach(() => {
        tradeHistoryDisplay.disable();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        document.body.innerHTML = '';
    });

    const runFrames = () => frames.splice(0).forEach((frame) => frame());
    const chip = () => document.querySelector('.mwi-trade-history');
    const resize = () => observers.filter((o) => o.live).forEach((o) => o.callback([]));
    const BOTH = { buy: 90, sell: 100 };

    test.each([
        ['one row fits', { width: 600, rowWraps: false, stackWraps: false }, BOTH, 'row'],
        ['only two rows fit', { width: 600, rowWraps: true, stackWraps: false }, BOTH, 'stack'],
        ['neither fits', { width: 600, rowWraps: true, stackWraps: true }, BOTH, 'row'],
        ['one price only', { width: 600, rowWraps: true, stackWraps: false }, { buy: 90 }, 'row'],
        ['no width', { width: 0, rowWraps: true, stackWraps: false }, BOTH, 'row'],
        ['the row widens again', { width: 600, rowWraps: true, stackWraps: false }, BOTH, 'stack', 'row'],
    ])('%s', (_name, given, history, form, widened) => {
        layout = given;
        tradeHistoryDisplay.updateDisplay(null, history);
        runFrames();

        expect(chip().dataset.mwiForm).toBe(form);
        expect(chip().textContent.includes('Last Buy')).toBe(form === 'stack');

        // Its own change of height is no reason to measure again
        const drawn = chip().firstChild;
        resize();
        runFrames();
        expect(chip().firstChild).toBe(drawn);

        if (widened) {
            // A redraw at the same width starts in the form last measured
            tradeHistoryDisplay.updateDisplay(null, history);
            expect(chip().dataset.mwiForm).toBe(form);
            runFrames();
            layout = { width: 900, rowWraps: false, stackWraps: false };
            resize();
            runFrames();
            expect(chip().dataset.mwiForm).toBe(widened);
        }
    });

    test('disable drops the observers', () => {
        layout = { width: 600, rowWraps: false, stackWraps: false };
        tradeHistoryDisplay.updateDisplay(null, BOTH);
        expect(observers.filter((o) => o.live)).toHaveLength(2);

        tradeHistoryDisplay.disable();

        expect(observers.filter((o) => o.live)).toHaveLength(0);
    });
});
