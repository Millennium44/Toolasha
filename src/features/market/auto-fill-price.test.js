/**
 * @vitest-environment happy-dom
 *
 * Filling a listing price the market will actually admit. The failure that
 * matters: the best standing offer sits outside the game's daily tradable
 * band (a stale order from before the band moved), and matching it fills a
 * price nobody can trade against.
 *
 * The price row itself: since the marketplace rework the center cell is a
 * plain `priceDisplay` div until the player clicks it — there is no `<input>`
 * to write in the common case — flanked by `-`/`+` step buttons and, when the
 * item has a stated band, `Min`/`Max` bound buttons. Fixtures below mirror
 * that shape rather than the pre-rework "always an `<input>`" one.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// Captures the callback `setupSettingListener()` registers at module load, so
// tests can fire it exactly as `config` would on a live setting change.
const settingListeners = vi.hoisted(() => new Map());
const domObserverCalls = vi.hoisted(() => ({ registered: 0, unregistered: 0 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(() => true),
        getSettingValue: vi.fn((_key, fallback) => fallback),
        onSettingChange: vi.fn((key, callback) => {
            settingListeners.set(key, callback);
            return () => settingListeners.delete(key);
        }),
    },
}));
// What the game has sent: the last order-book push and the character's own listings
const game = vi.hoisted(() => ({ books: null, listings: [], values: null }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getLastOrderBooks: () => game.books,
        getMarketListings: () => [...game.listings],
        getMarketItemValues: () => game.values,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => {
            domObserverCalls.registered += 1;
            return () => {
                domObserverCalls.unregistered += 1;
            };
        },
    },
}));

import config from '../../core/config.js';
import { buildOrderBooksUpdated, buildPlacedListing } from '../../__fixtures__/wire/market.js';
import { _resetMarketValues, adoptStoredRangeState, refreshMarketValues } from '../../utils/market-values.js';
import autoFillPrice, { tradableRangeFrom, clampToRange } from './auto-fill-price.js';

describe('reading the tradable range off the modal', () => {
    test('suffixed bounds parse to real numbers', () => {
        expect(tradableRangeFrom('Tradable range: 307M – 375M')).toEqual({ min: 307_000_000, max: 375_000_000 });
        expect(tradableRangeFrom('Tradable range: 1.5K – 2K')).toEqual({ min: 1500, max: 2000 });
    });

    test('plain and separator-formatted bounds parse too', () => {
        expect(tradableRangeFrom('Tradable range: 1,200 – 1,800')).toEqual({ min: 1200, max: 1800 });
    });

    test('a hyphen instead of an en-dash still reads', () => {
        expect(tradableRangeFrom('Tradable range: 100 - 200')).toEqual({ min: 100, max: 200 });
    });

    test('a modal stating no range yields null rather than a guess', () => {
        expect(tradableRangeFrom('Price (Best Buy Offer: 300,000,000)')).toBeNull();
        expect(tradableRangeFrom('')).toBeNull();
        expect(tradableRangeFrom(null)).toBeNull();
    });

    test('an inverted band is treated as unreadable', () => {
        expect(tradableRangeFrom('Tradable range: 400M – 300M')).toBeNull();
        // An item with no value yet: held to it, every price would be 0
        expect(tradableRangeFrom('Tradable range: 0 – 0')).toBeNull();
    });
});

describe('clamping the filled price', () => {
    const range = { min: 307_000_000, max: 375_000_000 };

    test('a stale best offer under the floor lands on the floor', () => {
        // The reported case: best buy offer 300M against a 307M–375M band
        expect(clampToRange(300_000_000, range)).toBe(307_000_000);
    });

    test('a price over the ceiling lands on the ceiling', () => {
        expect(clampToRange(400_000_000, range)).toBe(375_000_000);
    });

    test('a price inside the band is left exactly as filled', () => {
        expect(clampToRange(310_000_000, range)).toBe(310_000_000);
        expect(clampToRange(307_000_000, range)).toBe(307_000_000);
        expect(clampToRange(375_000_000, range)).toBe(375_000_000);
    });
});

describe('the one-shot is spent on work done, not on a modal being seen', () => {
    /**
     * A Sell Listing modal. `withControls` false is the half-committed shell the
     * observer can catch: header present, price controls not yet rendered.
     * @param {boolean} withControls - Whether the Best Price label exists yet
     * @returns {{modal: HTMLElement, clicks: string[]}}
     */
    const orderModal = (withControls) => {
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div class="MarketplacePanel_header__yahJo">Sell Listing</div>
            ${withControls ? '<span class="MarketplacePanel_bestPrice__1qP2x">Best Sell: 994,000</span>' : ''}`;
        const clicks = [];
        const label = modal.querySelector('span[class*="MarketplacePanel_bestPrice"]');
        if (label) label.addEventListener('click', () => clicks.push('best-price'));
        return { modal, clicks };
    };

    beforeEach(() => {
        autoFillPrice.processedModals = new WeakSet();
        autoFillPrice.timerRegistry.clearAll();
    });

    test('a fire before the price controls exist does not burn the one chance', () => {
        const early = orderModal(false);
        autoFillPrice.handleOrderModal(early.modal);
        expect(autoFillPrice.processedModals.has(early.modal)).toBe(false);

        // The same modal, now fully committed
        const label = document.createElement('span');
        label.className = 'MarketplacePanel_bestPrice__1qP2x';
        label.textContent = 'Best Sell: 994,000';
        let clicked = 0;
        label.addEventListener('click', () => (clicked += 1));
        early.modal.appendChild(label);

        autoFillPrice.handleOrderModal(early.modal);
        expect(clicked).toBe(1);

        // And not again
        autoFillPrice.handleOrderModal(early.modal);
        expect(clicked).toBe(1);
    });

    test('an hourglass listing keeps the patient out-of-band price chosen from the order book', () => {
        const patient = orderModal(true);
        const notice = document.createElement('div');
        notice.className = 'MarketplacePanel_priceFeedback__j1JbB MarketplacePanel_notice__2lMgw';
        notice.textContent = 'Estimated wait: 6 hours';
        patient.modal.appendChild(notice);

        autoFillPrice.handleOrderModal(patient.modal);

        expect(patient.clicks).toEqual([]);
        expect(autoFillPrice.processedModals.has(patient.modal)).toBe(true);
    });

    test('the hourglass price survives the notice going away once the player edits it', () => {
        const patient = orderModal(true);
        const notice = document.createElement('div');
        notice.className = 'MarketplacePanel_priceFeedback__j1JbB MarketplacePanel_notice__2lMgw';
        patient.modal.appendChild(notice);
        autoFillPrice.handleOrderModal(patient.modal);

        // The player nudges the price back inside the band; the game drops the
        // notice and the observer fires again on the re-render
        notice.remove();
        autoFillPrice.handleOrderModal(patient.modal);

        expect(patient.clicks).toEqual([]);
    });

    test('a notice committed after the shell, with the price controls, is still honoured', () => {
        const patient = orderModal(false);
        autoFillPrice.handleOrderModal(patient.modal);
        expect(autoFillPrice.processedModals.has(patient.modal)).toBe(false);

        let clicked = 0;
        const label = document.createElement('span');
        label.className = 'MarketplacePanel_bestPrice__1qP2x';
        label.textContent = 'Best Sell: 994,000';
        label.addEventListener('click', () => (clicked += 1));
        const notice = document.createElement('div');
        notice.className = 'MarketplacePanel_priceFeedback__j1JbB MarketplacePanel_notice__2lMgw';
        patient.modal.append(label, notice);
        autoFillPrice.handleOrderModal(patient.modal);

        expect(clicked).toBe(0);
        expect(autoFillPrice.processedModals.has(patient.modal)).toBe(true);
    });
});

describe('a normal listing with some other feedback element is still filled', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        autoFillPrice.processedModals = new WeakSet();
        autoFillPrice.clampState = new WeakMap();
    });

    afterEach(() => {
        autoFillPrice.timerRegistry.clearAll();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test.each([
        ['a price feedback that is not the notice', 'MarketplacePanel_priceFeedback__j1JbB'],
        ['a notice that is not price feedback', 'MarketplacePanel_notice__2lMgw'],
        ['no feedback element at all', null],
    ])('%s: fills from Best Sell and clamps into the band', (_label, feedbackClass) => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
        });
        const best = document.createElement('div');
        best.innerHTML = 'Best Sell: <span class="MarketplacePanel_bestPrice__1qP2x">100,000,000</span>';
        best.querySelector('span').addEventListener('click', () => clicks.push('best-price'));
        modal.appendChild(best);
        if (feedbackClass) {
            const feedback = document.createElement('div');
            feedback.className = feedbackClass;
            modal.appendChild(feedback);
        }

        autoFillPrice.handleOrderModal(modal);
        vi.advanceTimersByTime(200);

        expect(clicks).toEqual(['best-price', 'Max']);
    });
});

/**
 * A marketplace order modal shaped like the game's real price row: a
 * `MarketplacePanel_input` center cell holding either a live `<input>` (once
 * the player has clicked into it) or, the default, a `priceDisplay` div —
 * flanked by `-`/`+` step buttons and, when the modal states a band, `Min`/
 * `Max` bound buttons. `withMultiplier` also splices the shortcuts feature's
 * own `mwi-mp-multiplier` ÷2/×2 wrappers onto either end of the row, exactly
 * where `injectMultiplierButtons` in marketplace-shortcuts.js puts them.
 * @param {Object} [options]
 * @param {string} [options.header] - Modal header text
 * @param {string} [options.rangeText] - The "Tradable range: ..." line, or '' for none
 * @param {string|number} options.price - The price shown, editing or not
 * @param {boolean} [options.editing] - Render a live `<input>` instead of the display div
 * @param {boolean} [options.hasBounds] - Whether Min/Max buttons exist
 * @param {boolean} [options.withMultiplier] - Splice in the ÷2/×2 wrappers
 * @returns {{modal: HTMLElement, clicks: string[], input: HTMLInputElement|null,
 *   priceDisplay: HTMLElement|null, rangeEl: HTMLElement|null,
 *   setDisplayed: (value: string) => void}}
 */
function orderModalWithPriceRow({
    header = 'Sell Listing',
    rangeText = '',
    price,
    editing = false,
    hasBounds = true,
    withMultiplier = false,
} = {}) {
    const minCell = hasBounds ? '<div class="MarketplacePanel_buttonContainer__min"><button>Min</button></div>' : '';
    const maxCell = hasBounds ? '<div class="MarketplacePanel_buttonContainer__max"><button>Max</button></div>' : '';
    const divCell = withMultiplier
        ? '<div class="MarketplacePanel_buttonContainer__div mwi-mp-multiplier"><button>÷2</button></div>'
        : '';
    const mulCell = withMultiplier
        ? '<div class="MarketplacePanel_buttonContainer__mul mwi-mp-multiplier"><button>×2</button></div>'
        : '';
    const centerCell = editing
        ? `<div class="MarketplacePanel_input__ctr"><input value="${price}"></div>`
        : `<div class="MarketplacePanel_input__ctr"><div class="MarketplacePanel_priceDisplay__ctr">${price}</div></div>`;

    const modal = document.createElement('div');
    modal.innerHTML = `
        <div class="MarketplacePanel_header__yahJo">${header}</div>
        <span class="range">${rangeText}</span>
        <div class="MarketplacePanel_inputContainer__1qP2x">
            <div class="MarketplacePanel_priceInputs__1qP2x">
                ${divCell}${minCell}
                <div class="MarketplacePanel_buttonContainer__dec"><button>-</button></div>
                ${centerCell}
                <div class="MarketplacePanel_buttonContainer__inc"><button>+</button></div>
                ${maxCell}${mulCell}
            </div>
        </div>`;
    document.body.appendChild(modal);

    const clicks = [];
    const buttonNamed = (text) =>
        Array.from(modal.querySelectorAll('button')).find((b) => b.textContent.trim() === text) || null;
    ['Min', '-', '+', 'Max', '÷2', '×2'].forEach((text) => {
        buttonNamed(text)?.addEventListener('click', () => clicks.push(text));
    });

    return {
        modal,
        clicks,
        input: modal.querySelector('input'),
        priceDisplay: modal.querySelector('div[class*="MarketplacePanel_priceDisplay"]'),
        rangeEl: modal.querySelector('.range'),
        setDisplayed(value) {
            const display = modal.querySelector('div[class*="MarketplacePanel_priceDisplay"]');
            if (display) display.textContent = value;
            const input = modal.querySelector('input');
            if (input) input.value = value;
        },
    };
}

describe("clamping a price by pressing the game's own bound buttons", () => {
    afterEach(() => {
        autoFillPrice.clampState = new WeakMap();
        document.body.innerHTML = '';
    });

    test('a displayed price above the ceiling clicks Max once', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);
    });

    test('a displayed price below the floor clicks Min', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '50,000,000',
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Min']);
    });

    test('a displayed price inside the band is left alone', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '70,000,000',
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual([]);
    });

    test('a focused edit-mode input is left alone even when out of range', () => {
        const { modal, input, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
            editing: true,
        });
        input.focus();
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual([]);
    });

    test('an out-of-range edit-mode input that is not focused is still clamped by button', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
            editing: true,
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);
    });

    test('no Min/Max buttons means no press, even out of range', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
            hasBounds: false,
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual([]);
    });

    test('the bound button is still found past the ÷2/×2 multiplier wrappers', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
            withMultiplier: true,
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);
    });

    test("the game's own exact bound, still outside a range parsed from rounded text, is not re-pressed", () => {
        const { modal, clicks, setDisplayed } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);

        // The game settles on its own exact ceiling; the rounded range text
        // still calls this "above 77.8M"
        setDisplayed('77,841,234');
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);

        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);
    });

    test('a later change to a different out-of-range price presses again', () => {
        const { modal, clicks, setDisplayed } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 63.8M – 77.8M',
            price: '100,000,000',
        });
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max']);

        setDisplayed('77,841,234');
        autoFillPrice.clampPriceToTradableRange(modal); // captures the produced price
        expect(clicks).toEqual(['Max']);

        // A best-price refill (or a band re-render after an enhancement-level
        // change) lands on a new, different out-of-range price
        setDisplayed('90,000,000');
        autoFillPrice.clampPriceToTradableRange(modal);
        expect(clicks).toEqual(['Max', 'Max']);
    });
});

describe('the clamp stays live on the interval while the modal is open', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        autoFillPrice.timerRegistry.clearAll();
        autoFillPrice.clampState = new WeakMap();
    });

    afterEach(() => {
        autoFillPrice.timerRegistry.clearAll();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('a displayed price above the ceiling is clicked to Max on the first tick', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
        });
        autoFillPrice.watchPriceBand(modal);
        vi.advanceTimersByTime(300);
        expect(clicks).toEqual(['Max']);
    });

    test('the produced price is not re-pressed on later ticks', () => {
        const { modal, clicks, setDisplayed } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
        });
        autoFillPrice.watchPriceBand(modal);
        vi.advanceTimersByTime(300);
        expect(clicks).toEqual(['Max']);

        setDisplayed('18,432,109');
        vi.advanceTimersByTime(900); // three more ticks: capture, then two no-ops
        expect(clicks).toEqual(['Max']);
    });

    test('a focused input is never touched by the interval', () => {
        const { modal, input, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
            editing: true,
        });
        input.focus();
        autoFillPrice.watchPriceBand(modal);
        vi.advanceTimersByTime(900);
        expect(clicks).toEqual([]);
    });

    test('a price the player typed outside the band is left there', () => {
        const { modal, input, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
            editing: true,
        });
        autoFillPrice.playerPricedModals = new WeakSet();
        autoFillPrice.watchPriceBand(modal);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        vi.advanceTimersByTime(900);
        expect(clicks).toEqual([]);
    });

    test("Toolasha's own button presses do not count as the player's edit", () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
        });
        autoFillPrice.playerPricedModals = new WeakSet();
        autoFillPrice.watchPriceBand(modal);
        modal.querySelector('div[class*="MarketplacePanel_priceInputs"] button').click();
        clicks.length = 0;
        vi.advanceTimersByTime(300);
        expect(clicks).toEqual(['Max']);
    });

    test('a closed modal stops being watched', () => {
        const { modal, clicks } = orderModalWithPriceRow({
            rangeText: 'Tradable range: 15.1M – 18.4M',
            price: '20,000,000',
        });
        autoFillPrice.watchPriceBand(modal);
        modal.remove();
        vi.advanceTimersByTime(900);
        expect(clicks).toEqual([]);
    });
});

describe('adjustPrice presses the step button matching the strategy, not an index', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        config.getSettingValue.mockImplementation((_key, fallback) => fallback);
    });

    test('buy outbid presses +', () => {
        config.getSettingValue.mockImplementation((key) => (key === 'market_autoFillBuyStrategy' ? 'outbid' : 'match'));
        const { modal, clicks } = orderModalWithPriceRow({ header: 'Buy Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, true, false);
        expect(clicks).toEqual(['+']);
    });

    test('buy undercut presses -', () => {
        config.getSettingValue.mockImplementation((key) =>
            key === 'market_autoFillBuyStrategy' ? 'undercut' : 'match'
        );
        const { modal, clicks } = orderModalWithPriceRow({ header: 'Buy Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, true, false);
        expect(clicks).toEqual(['-']);
    });

    test('buy match presses nothing', () => {
        config.getSettingValue.mockImplementation((key) => (key === 'market_autoFillBuyStrategy' ? 'match' : 'match'));
        const { modal, clicks } = orderModalWithPriceRow({ header: 'Buy Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, true, false);
        expect(clicks).toEqual([]);
    });

    test('sell undercut presses -', () => {
        config.getSettingValue.mockImplementation((key) =>
            key === 'market_autoFillSellStrategy' ? 'undercut' : 'match'
        );
        const { modal, clicks } = orderModalWithPriceRow({ header: 'Sell Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, false, true);
        expect(clicks).toEqual(['-']);
    });

    test('sell match presses nothing', () => {
        config.getSettingValue.mockImplementation((key) => (key === 'market_autoFillSellStrategy' ? 'match' : 'match'));
        const { modal, clicks } = orderModalWithPriceRow({ header: 'Sell Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, false, true);
        expect(clicks).toEqual([]);
    });

    test.each([
        ['buy', 'optimistic', { profitCalc_patientTickBuy: true }, ['+']],
        ['buy', 'optimistic', { profitCalc_patientTickBuy: false }, []],
        // An instant side has no tick to take, even with its tick left on
        ['buy', 'hybrid', { profitCalc_patientTickBuy: true }, []],
        ['sell', 'optimistic', { profitCalc_patientTickSell: true }, ['-']],
        ['sell', 'optimistic', { profitCalc_patientTickSell: false }, []],
        ['sell', 'conservative', { profitCalc_patientTickSell: true }, []],
    ])('follow: %s on %s with %o presses %o', (side, mode, ticks, expected) => {
        const values = {
            market_autoFillBuyStrategy: 'follow',
            market_autoFillSellStrategy: 'follow',
            profitCalc_pricingMode: mode,
            ...ticks,
        };
        config.getSettingValue.mockImplementation((key, fallback) => values[key] ?? fallback);
        const { modal, clicks } = orderModalWithPriceRow({
            header: side === 'buy' ? 'Buy Listing' : 'Sell Listing',
            price: '1,000',
        });
        autoFillPrice.adjustPrice(modal, side === 'buy', side === 'sell');
        expect(clicks).toEqual(expected);
    });

    test('buy outbid presses + with the ÷2/×2 multiplier wrappers present', () => {
        config.getSettingValue.mockImplementation((key) => (key === 'market_autoFillBuyStrategy' ? 'outbid' : 'match'));
        const { modal, clicks } = orderModalWithPriceRow({
            header: 'Buy Listing',
            price: '1,000',
            withMultiplier: true,
        });
        autoFillPrice.adjustPrice(modal, true, false);
        expect(clicks).toEqual(['+']);
    });

    test('sell undercut presses - with the ÷2/×2 multiplier wrappers present', () => {
        config.getSettingValue.mockImplementation((key) =>
            key === 'market_autoFillSellStrategy' ? 'undercut' : 'match'
        );
        const { modal, clicks } = orderModalWithPriceRow({
            header: 'Sell Listing',
            price: '1,000',
            withMultiplier: true,
        });
        autoFillPrice.adjustPrice(modal, false, true);
        expect(clicks).toEqual(['-']);
    });
});

describe('the auto-fill strategies both default to matching the best price', () => {
    afterEach(() => {
        config.getSettingValue.mockImplementation((_key, fallback) => fallback);
    });

    test('the buy strategy falls back to match, not outbid, when nothing is saved', () => {
        const { modal } = orderModalWithPriceRow({ header: 'Buy Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, true, false);
        expect(config.getSettingValue).toHaveBeenCalledWith('market_autoFillBuyStrategy', 'match');
    });

    test('the sell strategy still falls back to match when nothing is saved', () => {
        const { modal } = orderModalWithPriceRow({ header: 'Sell Listing', price: '1,000' });
        autoFillPrice.adjustPrice(modal, false, true);
        expect(config.getSettingValue).toHaveBeenCalledWith('market_autoFillSellStrategy', 'match');
    });
});

describe('toggling fillMarketOrderPrice mid-session', () => {
    afterEach(() => {
        // Leave the singleton the way every other describe block in this file
        // expects to find it: not mid-session-initialized.
        autoFillPrice.disable();
    });

    test('a setting change reaches the feature: the listener registered at module load', () => {
        expect(settingListeners.has('fillMarketOrderPrice')).toBe(true);
        expect(typeof settingListeners.get('fillMarketOrderPrice')).toBe('function');
    });

    test('turning the setting on starts the feature without a reload', () => {
        settingListeners.get('fillMarketOrderPrice')(true);

        expect(autoFillPrice.isInitialized).toBe(true);
        expect(autoFillPrice.isActive).toBe(true);
    });

    test('turning the setting off stops the feature immediately, not at the next reload', () => {
        settingListeners.get('fillMarketOrderPrice')(true);

        settingListeners.get('fillMarketOrderPrice')(false);

        expect(autoFillPrice.isInitialized).toBe(false);
        expect(autoFillPrice.isActive).toBe(false);
    });

    test('turning it back on resumes filling', () => {
        settingListeners.get('fillMarketOrderPrice')(true);
        settingListeners.get('fillMarketOrderPrice')(false);

        settingListeners.get('fillMarketOrderPrice')(true);

        expect(autoFillPrice.isInitialized).toBe(true);
        expect(autoFillPrice.isActive).toBe(true);
    });

    test('the DOM observer registration is torn down when the setting turns off', () => {
        const registeredBefore = domObserverCalls.registered;
        const unregisteredBefore = domObserverCalls.unregistered;

        settingListeners.get('fillMarketOrderPrice')(true);
        expect(domObserverCalls.registered).toBe(registeredBefore + 1);

        settingListeners.get('fillMarketOrderPrice')(false);
        expect(domObserverCalls.unregistered).toBe(unregisteredBefore + 1);
    });
});

describe('the best order is your own listing', () => {
    const ITEM = '/items/cheese';

    beforeEach(() => {
        vi.useFakeTimers();
        autoFillPrice.processedModals = new WeakSet();
        config.getSettingValue.mockImplementation((key, fallback) => {
            if (key === 'market_autoFillSellStrategy') return 'undercut';
            if (key === 'market_autoFillBuyStrategy') return 'outbid';
            return fallback;
        });
    });

    afterEach(() => {
        autoFillPrice.timerRegistry.clearAll();
        vi.useRealTimers();
        config.getSettingValue.mockImplementation((_key, fallback) => fallback);
        game.books = null;
        game.listings = [];
        document.body.innerHTML = '';
    });

    const row = (listingId, price, quantity = 5) => ({ listingId, price, quantity });
    const own = (id, overrides = {}) =>
        buildPlacedListing({ id, itemHrid: ITEM, price: 724, orderQuantity: 91007, filledQuantity: 3, ...overrides });

    /** Send a book with the given asks and bids per enhancement level */
    const sendBook = (levels, itemHrid = ITEM) => {
        game.books = buildOrderBooksUpdated({
            marketItemOrderBooks: {
                itemHrid,
                orderBooks: levels.map((level) => ({ asks: [], bids: [], ...level })),
            },
        });
    };

    /**
     * Open a listing form the way the observer hands it over, and report which step buttons were pressed.
     * @param {'buy'|'sell'} side
     * @param {Object} [options]
     * @param {number|null} [options.level] - The form's Enhancement Level field, null for none
     */
    const openForm = (side, { level = null, mark = () => {} } = {}) => {
        const { modal, clicks } = orderModalWithPriceRow({
            header: side === 'sell' ? 'Sell Listing' : 'Buy Listing',
            price: '724',
        });
        const levelField =
            level === null
                ? ''
                : `<div><div>Enhancement Level</div><div><input type="text" value="${level}"></div></div>`;
        modal.insertAdjacentHTML(
            'afterbegin',
            `<div class="Item_itemContainer__x"><svg><use href="/static/media/items_sprite.svg#cheese"></use></svg></div>
            ${levelField}
            <div>Best ${side === 'sell' ? 'Sell' : 'Buy'} Offer:
                <span class="MarketplacePanel_bestPrice__1qP2x">724</span></div>`
        );

        mark(modal);
        autoFillPrice.handleOrderModal(modal);
        vi.advanceTimersByTime(200);
        return clicks;
    };

    const SIDES = [
        ['sell', 'asks', true, '-', 960],
        ['buy', 'bids', false, '+', 500],
    ];

    describe.each(SIDES)('%s listing', (side, key, isSell, step, nextPrice) => {
        const mine = (id, overrides = {}) => own(id, { isSell, ...overrides });

        test('own order alone at the best price is matched', () => {
            sendBook([{ [key]: [row(590115, 724, 91004), row(960001, nextPrice)] }]);
            game.listings = [mine(590115)];
            expect(openForm(side)).toEqual([]);
        });

        test('several own orders at the best price are all matched', () => {
            sendBook([{ [key]: [row(1, 724), row(2, 724), row(3, 724)] }]);
            game.listings = [mine(1), mine(2), mine(3)];
            expect(openForm(side)).toEqual([]);
        });

        test('another player at the same price still gets stepped past', () => {
            sendBook([{ [key]: [row(1, 724), row(2, 724)] }]);
            game.listings = [mine(1)];
            expect(openForm(side)).toEqual([step]);
        });

        test('own listing second best keeps the step', () => {
            sendBook([{ [key]: [row(2, 724), row(1, nextPrice)] }]);
            game.listings = [mine(1, { price: nextPrice })];
            expect(openForm(side)).toEqual([step]);
        });

        test('own listing at another enhancement level does not count', () => {
            sendBook([{ [key]: [row(1, 724)] }, {}, {}, {}, {}, { [key]: [row(2, 724)] }]);
            game.listings = [mine(1)];
            expect(openForm(side, { level: 5 })).toEqual([step]);
        });

        test("the form's level is read, not level 0", () => {
            sendBook([{ [key]: [row(2, 724)] }, {}, {}, {}, {}, { [key]: [row(1, 724)] }]);
            game.listings = [mine(1, { enhancementLevel: 5 })];
            expect(openForm(side, { level: 5 })).toEqual([]);
        });

        test.each([
            ['at the badge level is matched', 5, []],
            ['only at +0 keeps the step', 0, [step]],
        ])('with no level field on the form, own best %s', (_name, ownLevel, expected) => {
            document.body.innerHTML =
                '<div class="MarketplacePanel_currentItem__x"><div class="Item_enhancementLevel__x">+5</div></div>';
            const levels = [{ [key]: [row(2, 724)] }, {}, {}, {}, {}, { [key]: [row(3, 724)] }];
            levels[ownLevel] = { [key]: [row(1, 724)] };
            sendBook(levels);
            game.listings = [mine(1, { enhancementLevel: ownLevel })];
            expect(openForm(side)).toEqual(expected);
        });

        test.each([
            ['cancelled with a refund still to claim', { status: '/market_listing_status/cancelled' }],
            ['filled and uncollected', { status: '/market_listing_status/filled', filledQuantity: 91007 }],
        ])('an own listing that is %s does not count', (_name, overrides) => {
            sendBook([{ [key]: [row(1, 724)] }]);
            game.listings = [mine(1, overrides)];
            expect(openForm(side)).toEqual([step]);
        });

        test('a book for another item keeps the step', () => {
            sendBook([{ [key]: [row(1, 724)] }], '/items/milk');
            game.listings = [mine(1)];
            expect(openForm(side)).toEqual([step]);
        });

        test('no book keeps the step', () => {
            game.listings = [mine(1)];
            expect(openForm(side)).toEqual([step]);
        });

        test('an empty side keeps the step', () => {
            game.listings = [mine(1)];
            sendBook([{}]);
            expect(openForm(side)).toEqual([step]);
        });

        test('a row without an id at the best price keeps the step', () => {
            game.listings = [mine(1)];
            sendBook([{ [key]: [row(1, 724), { price: 724, quantity: 2 }] }]);
            expect(openForm(side)).toEqual([step]);
        });

        test('a full window of own rows at the best price may hide others, so the step stays', () => {
            const rows = Array.from({ length: 20 }, (_, index) => row(index + 1, 724));
            sendBook([{ [key]: rows }]);
            game.listings = rows.map(({ listingId }) => mine(listingId));
            expect(openForm(side)).toEqual([step]);
        });
    });

    test("buy undercut leaves your own best bid's price too", () => {
        config.getSettingValue.mockImplementation((key) =>
            key === 'market_autoFillBuyStrategy' ? 'undercut' : 'match'
        );
        sendBook([{ bids: [row(1, 724)] }]);
        game.listings = [own(1, { isSell: false })];
        expect(openForm('buy')).toEqual([]);
    });

    test('follow on Patient \u22121 matches your own best ask', () => {
        const values = {
            market_autoFillSellStrategy: 'follow',
            profitCalc_pricingMode: 'optimistic',
            profitCalc_patientTickSell: true,
        };
        config.getSettingValue.mockImplementation((key, fallback) => values[key] ?? fallback);
        sendBook([{ asks: [row(1, 724)] }]);
        game.listings = [own(1)];
        expect(openForm('sell')).toEqual([]);

        game.listings = [];
        autoFillPrice.processedModals = new WeakSet();
        document.body.innerHTML = '';
        expect(openForm('sell')).toEqual(['-']);
    });

    test('with auto-fill off (Iron Cow locks it) no form is watched at all', () => {
        config.getSetting.mockReturnValue(false);
        const registered = domObserverCalls.registered;
        expect(autoFillPrice.isInitialized).toBe(false);
        autoFillPrice.initialize();
        expect(autoFillPrice.isInitialized).toBe(false);
        expect(domObserverCalls.registered).toBe(registered);
        config.getSetting.mockReturnValue(true);
    });

    test.each([
        ['does not step onto the best buy offer', 723, []],
        ['with room above the best buy offer steps', 700, ['-']],
    ])('a Bulk Sell listing %s', (_case, bid, pressed) => {
        sendBook([{ asks: [row(1, 724)], bids: [row(2, bid)] }]);
        const mark = (modal) => (modal.dataset.mwiBulkSell = '1');
        expect(openForm('sell', { mark })).toEqual(pressed);
    });

    test('a Bulk Sell listing goes in beside the player’s own when another seller ties it, any other form a step under', () => {
        sendBook([{ asks: [row(1, 724), row(9, 724)], bids: [row(2, 700)] }]);
        game.listings = [
            {
                id: 9,
                isSell: true,
                status: '/market_listing_status/active',
                itemHrid: '/items/cheese',
                enhancementLevel: 0,
                orderQuantity: 5,
                filledQuantity: 0,
                price: 724,
            },
        ];
        const mark = (modal) => (modal.dataset.mwiBulkSell = '1');
        expect(openForm('sell', { mark })).toEqual([]);
        expect(openForm('sell')).toEqual(['-']);
    });

    test.each([
        ['no book at all', () => {}],
        ['no sell offer', () => sendBook([{ bids: [row(2, 700)] }])],
    ])('a Bulk Sell listing with %s steps as any other form does', (_case, arrange) => {
        arrange();
        const mark = (modal) => (modal.dataset.mwiBulkSell = '1');
        expect(openForm('sell', { mark })).toEqual(['-']);
    });
});

describe('a sell form whose price nothing backs up, while the price ranges are off', () => {
    const ITEM = '/items/cheese';
    const NOTE = '.mwi-sell-price-note';

    beforeEach(() => {
        vi.useFakeTimers();
        autoFillPrice.processedModals = new WeakSet();
        game.values = { marketValuesVersion: 1, marketItemValues: { [ITEM]: { 0: 1000, 3: 5000 } } };
        refreshMarketValues(0);
        adoptStoredRangeState(true, Date.now());
    });
    afterEach(() => {
        autoFillPrice.timerRegistry.clearAll();
        vi.useRealTimers();
        _resetMarketValues();
        game.books = null;
        game.values = null;
        document.body.innerHTML = '';
    });

    const sendBook = (levels, itemHrid = ITEM) => {
        const orderBooks = levels.map(([ask, bid]) => ({
            asks: ask ? [{ listingId: 1, price: ask, quantity: 5 }] : [],
            bids: bid ? [{ listingId: 2, price: bid, quantity: 5 }] : [],
        }));
        game.books = { marketItemOrderBooks: { itemHrid, orderBooks } };
    };
    const openForm = (side = 'Sell', level = 0, prepare = () => {}) => {
        const { modal, clicks } = orderModalWithPriceRow({ header: `${side} Listing`, price: '3' });
        modal.insertAdjacentHTML(
            'afterbegin',
            `<div class="Item_itemContainer__x"><svg><use href="/static/media/items_sprite.svg#cheese"></use></svg></div>
            <div><div>Enhancement Level</div><div><input type="text" value="${level}"></div></div>
            <div>Best ${side} Offer: <span class="MarketplacePanel_bestPrice__1qP2x">3</span></div>`
        );
        prepare(modal);
        autoFillPrice.handleOrderModal(modal);
        vi.advanceTimersByTime(200);
        return { modal, clicks };
    };

    test('a lone low ask is followed as before, and the form says so in the words Bulk Sell uses', () => {
        sendBook([[3, null]]);
        const { modal, clicks } = openForm();
        expect(modal.querySelector(NOTE).textContent).toBe(
            '⚠ The lowest sell offer is far below the usual price: check the price before you sell.'
        );
        // Nothing is pressed or disabled for it
        expect(clicks).toEqual([]);
        expect(modal.querySelectorAll('button:disabled')).toHaveLength(0);
        vi.advanceTimersByTime(3000);
        expect(modal.querySelectorAll(NOTE)).toHaveLength(1);
    });

    describe('set to undercut', () => {
        beforeEach(() => {
            autoFillPrice.pastLowAskFills = new WeakMap();
            autoFillPrice.playerPricedModals = new WeakSet();
            config.getSettingValue.mockImplementation((key, fallback) =>
                key === 'market_autoFillSellStrategy' ? 'undercut' : fallback
            );
        });
        afterEach(() => {
            config.getSettingValue.mockImplementation((_key, fallback) => fallback);
            game.listings = [];
        });

        const SKIPPED = '⚠ A far lower sell offer was skipped: check the price before you sell.';
        const asksBook = (...sides) => {
            const orderBooks = sides.map((asks) => ({
                asks: asks.map((price, i) => ({ listingId: 10 + i, price, quantity: 5 })),
                bids: [],
            }));
            game.books = { marketItemOrderBooks: { itemHrid: ITEM, orderBooks } };
        };
        /** Give the form the game's price control: text until clicked, and a draft becomes the price on Enter */
        const openLive = () => {
            const center = (modal) => modal.querySelector('.MarketplacePanel_input__ctr');
            const draw = (modal, price) => {
                center(modal).innerHTML = `<div class="MarketplacePanel_priceDisplay__ctr">${price}</div>`;
                center(modal).firstChild.addEventListener('click', () => {
                    center(modal).innerHTML = `<input value="${price}">`;
                });
            };
            const { modal, clicks } = openForm('Sell', 0, (form) => {
                draw(form, 3);
                center(form).addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') draw(form, center(form).querySelector('input').value);
                });
            });
            vi.advanceTimersByTime(300);
            const priced = () => center(modal).querySelector('.MarketplacePanel_priceDisplay__ctr')?.textContent;
            return { modal, clicks, priced, draw: (price) => draw(modal, price) };
        };
        const mine = (id) => ({
            id,
            status: '/market_listing_status/active',
            isSell: true,
            orderQuantity: 5,
            filledQuantity: 0,
        });

        test.each([
            ['3 then 990', [3, 990], [], '988'],
            ['3, 4, 5 then 990', [3, 4, 5, 990], [], '988'],
            ['only 3', [3], [], '1000'],
            ['my own at 3', [3, 990], [10], '988'],
            ['my own at 3 and at 990', [3, 990], [10, 11], '990'],
        ])('asks %s: the form goes in past the low ones, and says so', (_label, asks, own, price) => {
            asksBook(asks);
            game.listings = own.map(mine);
            const { modal, clicks, priced } = openLive();
            expect(priced()).toBe(price);
            expect(clicks).toEqual([]);
            expect(modal.querySelector(`${NOTE} span`).textContent).toBe(SKIPPED);
        });

        test('a price the player typed stays, and so does one they went back to the best offer for', () => {
            asksBook([3, 990]);
            const { modal, priced, draw } = openLive();
            draw(3);
            vi.advanceTimersByTime(3000);
            expect(priced()).toBe('3');
            expect(modal.querySelector(NOTE).textContent).toMatch(/lowest sell offer is far below/);

            const typed = openLive();
            typed.modal
                .querySelector('.MarketplacePanel_priceDisplay__ctr')
                .dispatchEvent(new KeyboardEvent('keydown', { key: '7', bubbles: true }));
            typed.draw(7);
            // Another level, so the fill would have its turn again
            asksBook([3, 990], [], [], [3, 5100]);
            typed.modal.querySelector('input').value = '3';
            vi.advanceTimersByTime(3000);
            expect(typed.priced()).toBe('7');
        });

        test('a level whose lowest offer is far too low is filled past it when the form changes to it', () => {
            asksBook([1000], [], [], [3, 5100]);
            const { modal, priced, draw } = openLive();
            modal.querySelector('input').value = '3';
            draw(3);
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('5000');
        });

        const setSkip = (on) =>
            config.getSetting.mockImplementation((key) => (key === 'market_skipLowSellOffers' ? on : true));
        const button = (modal) => modal.querySelector(`${NOTE} button`);
        const line = (modal) => modal.querySelector(`${NOTE} span`).textContent;
        const LOW = '⚠ The lowest sell offer is far below the usual price: check the price before you sell.';

        test('with price checks off the lowest offer is undercut as ever, with no note, skip setting or not', () => {
            config.getSetting.mockImplementation((key) => key !== 'market_priceChecks');
            asksBook([3, 990]);
            const { modal, clicks } = openLive();
            expect(clicks).toEqual(['-']);
            expect(modal.querySelector(NOTE)).toBeNull();
        });

        test('with the skip setting off the lowest offer is undercut as ever, with the plain warning', () => {
            setSkip(false);
            asksBook([3, 990]);
            const { modal, clicks, priced } = openLive();
            expect(clicks).toEqual(['-']);
            expect(priced()).toBe('3');
            expect(line(modal)).toBe(LOW);
            expect(button(modal)).toBeNull();
            setSkip(true);
        });

        test.each([
            ['another’s offer at 990', [990, 1000], [], '988'],
            ['my own lowest', [990, 1000], [10], '990'],
        ])('nothing was skipped (%s): no button', (_label, asks, own) => {
            asksBook(asks);
            game.listings = own.map(mine);
            const { modal } = openLive();
            expect(button(modal)).toBeNull();
        });

        test('the button fills the undercut of the skipped offer, which stays while the watcher runs', () => {
            asksBook([300, 990]);
            const { modal, priced } = openLive();
            expect(priced()).toBe('988');
            expect(button(modal).textContent).toBe('Use 299');
            expect(button(modal).type).toBe('button');
            button(modal).click();
            vi.advanceTimersByTime(3000);
            expect(priced()).toBe('299');
            expect(line(modal)).toBe(LOW);
            expect(button(modal)).toBeNull();
            expect(autoFillPrice.playerPricedModals.has(modal)).toBe(false);
        });

        test('my own skipped offer is matched, not undercut', () => {
            asksBook([300, 990]);
            game.listings = [mine(10)];
            const { modal, priced } = openLive();
            button(modal).click();
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('300');
        });

        test('a book that moved between drawing and pressing redraws the button and fills nothing', () => {
            asksBook([300, 990]);
            const { modal, priced } = openLive();
            asksBook([200, 990]);
            button(modal).click();
            expect(priced()).toBe('988');
            expect(button(modal).textContent).toBe('Use 199');
            button(modal).click();
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('199');
        });

        test('another level is guarded again, and so is the first one on the way back', () => {
            asksBook([300, 990], [], [], [300, 5100]);
            const { modal, priced, draw } = openLive();
            button(modal).click();
            vi.advanceTimersByTime(900);
            modal.querySelector('input').value = '3';
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('5000');
            expect(button(modal)).not.toBeNull();
            modal.querySelector('input').value = '0';
            draw(3);
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('988');
        });

        test('the setting switched off while the button shows takes it away, and on again guards again', () => {
            asksBook([300, 990]);
            const { modal, priced, draw } = openLive();
            setSkip(false);
            vi.advanceTimersByTime(300);
            expect(button(modal)).toBeNull();
            expect(line(modal)).toBe(LOW);
            expect(priced()).toBe('988');
            draw(3);
            vi.advanceTimersByTime(900);
            expect(priced()).toBe('3');
            setSkip(true);
        });

        test('a fill set to match skips nothing, so there is no button', () => {
            config.getSettingValue.mockImplementation((_key, fallback) => fallback);
            asksBook([300, 990]);
            const { modal, priced } = openLive();
            expect(priced()).toBe('3');
            expect(line(modal)).toBe(LOW);
            expect(button(modal)).toBeNull();
        });

        test('with the ranges on, the lowest offer is undercut by one press as ever', () => {
            adoptStoredRangeState(false, Date.now());
            asksBook([3, 990]);
            const { modal, clicks, priced } = openLive();
            expect(clicks).toEqual(['-']);
            expect(priced()).toBe('3');
            expect(modal.querySelector(NOTE)).toBeNull();
        });
    });

    test('follows the level and the book while the form is open, and goes when they agree', () => {
        sendBook([
            [1050, 990],
            [null, null],
            [null, null],
            [3, 2],
        ]);
        const { modal } = openForm();
        expect(modal.querySelector(NOTE)).toBeNull();
        modal.querySelector('input').value = '3';
        vi.advanceTimersByTime(300);
        expect(modal.querySelector(NOTE).textContent).toMatch(/far below/);
        modal.querySelector('input').value = '2';
        vi.advanceTimersByTime(300);
        expect(modal.querySelector(NOTE).textContent).toMatch(/Nothing says what this usually sells for/);
        modal.querySelector('input').value = '0';
        vi.advanceTimersByTime(300);
        expect(modal.querySelector(NOTE)).toBeNull();
    });

    test('says nothing in a buy form, for another item, or with the ranges on', () => {
        sendBook([[3, 2]]);
        expect(openForm('Buy').modal.querySelector(NOTE)).toBeNull();
        sendBook([[3, 2]], '/items/milk');
        expect(openForm().modal.querySelector(NOTE)).toBeNull();
        sendBook([[3, 2]]);
        const { modal } = openForm();
        expect(modal.querySelector(NOTE)).not.toBeNull();
        adoptStoredRangeState(false, Date.now());
        vi.advanceTimersByTime(300);
        expect(modal.querySelector(NOTE)).toBeNull();
    });

    test('turning the feature off takes the note away', () => {
        sendBook([[3, 2]]);
        const { modal } = openForm();
        expect(modal.querySelector(NOTE)).not.toBeNull();
        autoFillPrice.disable();
        vi.advanceTimersByTime(1000);
        expect(modal.querySelector(NOTE)).toBeNull();
    });
});
