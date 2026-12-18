// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: { itemTooltip_enhancementPath: true },
    values: {},
    modalItem: '/items/kraken_chaps',
    ironCow: false,
    path: null,
    pathCalls: [],
    onModal: null,
    priceVersion: 0,
    feed: new Set(),
    unregistered: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_PROFIT: '#0f0',
        COLOR_WARNING: '#fa0',
        COLOR_INFO: '#09f',
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, fallback) => mocks.values[key] ?? fallback,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        get priceVersion() {
            return mocks.priceVersion;
        },
        on: (cb) => mocks.feed.add(cb),
        off: (cb) => mocks.feed.delete(cb),
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((id, cls, cb) => {
            mocks.onModal = cb;
            return () => {
                mocks.unregistered += 1;
            };
        }),
    },
}));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    findQuantityInput: (modal) => modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input'),
    modalItemHrid: () => mocks.modalItem,
    commitPriceInput: () => {},
    withPriceInput: () => {},
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => mocks.ironCow }));
vi.mock('../../utils/market-data.js', () => ({ getItemPrices: () => null, getPricingMode: () => 'ask' }));
vi.mock('../../utils/enhancement-config.js', () => ({ getProRatesParams: () => ({ paramsSource: 'pro' }) }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: (itemHrid, level) => {
        mocks.pathCalls.push([itemHrid, level]);
        return mocks.path;
    },
}));

const { default: proBidCheck, formLevel } = await import('./pro-bid-check.js');
const { breakEvenBid, proSellFigures, proSellVerdict, proBidLine } = await import('../enhancement/pro-sell-rate.js');

// Kraken Chaps +7 at the Pro path's figures: 86.8M for ~37 minutes (2,220 s)
const PATH = {
    optimalStrategy: { totalCost: 86_800_000, totalTime: 2220 },
    pricesPartial: false,
    inputsPartial: false,
};

const openForm = ({ price = '88,500,000', level = 7 } = {}) => {
    document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">New Buy Listing</div>
        ${level === null ? '' : `<div><span>Enhancement Level</span><input value="${level}" /></div>`}
        <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_input__x"><div class="MarketplacePanel_priceDisplay__x">${price}</div></div></div>
        <div class="MarketplacePanel_quantityInputs__x"><input value="1" /></div></div>`;
    const modal = document.querySelector('.modal');
    proBidCheck.handleModal(modal);
    proBidCheck.refresh(modal);
    return modal;
};
const line = (modal) => modal.querySelector('.mwi-pro-bid-check');
const setPrice = async (modal, text) => {
    modal.querySelector('[class*="priceDisplay"]').textContent = text;
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('Pro bid check line', () => {
    beforeEach(() => {
        mocks.settings.itemTooltip_enhancementPath = true;
        mocks.values = {};
        mocks.modalItem = '/items/kraken_chaps';
        mocks.ironCow = false;
        mocks.path = PATH;
        mocks.pathCalls = [];
        mocks.priceVersion = 0;
        mocks.feed = new Set();
        mocks.unregistered = 0;
        proBidCheck.initialize();
    });
    afterEach(() => {
        proBidCheck.cleanup();
        document.body.innerHTML = '';
    });

    test('names the rate, cost, time, verdict and break-even for a bid above cost after tax', () => {
        const modal = openForm();
        // 88.5M nets floor(88.5M * 0.96) = 84.96M, 1.84M under the 86.8M cost: negative at 2,220 s
        expect(line(modal).textContent).toBe('Pros lose 2.98M/hr at this price. Break-even: 90,416,667');
        expect(line(modal).title).toBe("A pro enhancer's path: cost 86.8M, ~37 min, sold to you after tax.");
        expect(line(modal).previousElementSibling.className).toContain('priceInputs');
        expect(mocks.pathCalls).toEqual([['/items/kraken_chaps', 7]]);
    });

    test('updates when the price changes and reuses the path instead of recomputing it', async () => {
        const modal = openForm();
        await setPrice(modal, '95,000,000');
        expect(line(modal).textContent).toContain('Pros earn 7.14M/hr at this price');
        expect(line(modal).textContent).toContain('Break-even: 90,416,667');
        expect(mocks.pathCalls).toHaveLength(1);
    });

    test('a positive figure under the player\u2019s own rate is called low', async () => {
        mocks.values.itemTooltip_enhancingHourlyRate = '10m';
        const modal = openForm({ price: '95,000,000' });
        expect(line(modal).textContent).toContain('Pros earn 7.14M/hr, under your 10.0M/hr');
        await setPrice(modal, '100,000,000');
        expect(line(modal).textContent).toContain('Pros earn 14.9M/hr at this price');
    });

    test('a new level recomputes the path, level 0 and a form without a level input show nothing', () => {
        let modal = openForm({ level: 0 });
        expect(line(modal)).toBeNull();
        modal = openForm({ level: null });
        expect(line(modal)).toBeNull();
        expect(mocks.pathCalls).toHaveLength(0);

        modal = openForm({ level: 7 });
        modal.querySelector('input').value = '8';
        modal.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
        expect(mocks.pathCalls).toEqual([
            ['/items/kraken_chaps', 7],
            ['/items/kraken_chaps', 8],
        ]);
    });

    test('no path (not enhanceable) or no price shows nothing', async () => {
        mocks.path = null;
        expect(line(openForm())).toBeNull();
        mocks.path = PATH;
        const modal = openForm();
        expect(line(modal)).not.toBeNull();
        await setPrice(modal, '');
        expect(line(modal)).toBeNull();
    });

    test('unpriced inputs are named, never a zero cost', () => {
        mocks.path = { ...PATH, pricesPartial: true };
        const modal = openForm();
        expect(line(modal).textContent).toBe('Pro enhancer check: some inputs have no price, so no cost to compare');
    });

    const feedUpdate = () => {
        mocks.priceVersion += 1;
        for (const cb of [...mocks.feed]) cb();
    };

    test('a market update while the dialog is open recomputes the path and redraws the line', () => {
        const modal = openForm();
        expect(line(modal).title).toContain('cost 86.8M');
        mocks.path = { ...PATH, optimalStrategy: { totalCost: 80_000_000, totalTime: 2220 } };
        feedUpdate();
        expect(line(modal).title).toContain('cost 80.0M');
        expect(mocks.pathCalls).toHaveLength(2);
    });

    test('a path first unpriced fills in once prices arrive', () => {
        mocks.path = { ...PATH, pricesPartial: true };
        const modal = openForm();
        expect(line(modal).textContent).toContain('some inputs have no price');
        mocks.path = PATH;
        feedUpdate();
        expect(line(modal).title).toContain('cost 86.8M');
    });

    test('the feed listener is removed on cleanup and a closed dialog is released by the next update', () => {
        const modal = openForm();
        expect(mocks.feed.size).toBe(1);
        document.body.innerHTML = '';
        feedUpdate();
        expect(proBidCheck.openModals.has(modal)).toBe(false);
        proBidCheck.cleanup();
        expect(mocks.feed.size).toBe(0);
    });

    test('cleanup removes the line, drops the observer registration and releases a closed dialog', () => {
        const modal = openForm();
        proBidCheck.cleanup();
        expect(line(modal)).toBeNull();
        expect(mocks.unregistered).toBe(1);

        proBidCheck.initialize();
        const second = openForm();
        document.body.innerHTML = '';
        proBidCheck.refresh(second);
        expect(proBidCheck.openModals.size).toBe(0);
    });

    test('ignores other dialogs and stays off when the setting is off', () => {
        proBidCheck.cleanup();
        mocks.settings.itemTooltip_enhancementPath = false;
        proBidCheck.initialize();
        expect(proBidCheck.isInitialized).toBe(false);
    });
});

describe('formLevel', () => {
    test('is the one input that is neither the price nor the quantity', () => {
        document.body.innerHTML = `<div class="m"><span>Niveau</span><input value="12" />
            <div class="MarketplacePanel_priceInputs__x"><input value="5" /></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="3" /></div></div>`;
        expect(formLevel(document.querySelector('.m'))).toBe(12);
    });
});

describe('pro sell figures', () => {
    test('break-even is cost over (1 - tax), floored per unit', () => {
        expect(breakEvenBid(86_800_000, 0.04)).toBe(90_416_667);
        expect(
            proSellFigures({ cost: 86_800_000, seconds: 2220, price: 90_416_667, taxRate: 0.04 }).profit
        ).toBeGreaterThanOrEqual(0);
        expect(
            proSellFigures({ cost: 86_800_000, seconds: 2220, price: 90_416_666, taxRate: 0.04 }).profit
        ).toBeLessThan(0);
        expect(breakEvenBid(100, 0)).toBe(100);
        expect(breakEvenBid(0)).toBeNull();
    });

    test('tax floors per unit on a cheap item', () => {
        expect(proSellFigures({ cost: 1, seconds: 3600, price: 6, taxRate: 0.04 }).net).toBe(5);
    });

    test('verdict both ways, with and without a target rate', () => {
        expect(proSellVerdict(-5, 0).kind).toBe('unlikely');
        expect(proSellVerdict(0, 0).kind).toBe('unlikely');
        expect(proSellVerdict(5_000_000, 0).kind).toBe('good');
        expect(proSellVerdict(5_000_000, 10_000_000).kind).toBe('low');
        expect(proSellVerdict(15_000_000, 10_000_000).kind).toBe('good');
    });

    test('a rate that rounds to zero never reads as earning 0 an hour', () => {
        // Net 96 against a cost of 96.3 over an hour: -0.3 coins an hour, which Math.round turns into -0
        const line = proBidLine({ bid: 100, cost: 96.3, seconds: 3600, partial: false });
        expect(line.kind).toBe('unlikely');
        expect(line.text).not.toMatch(/0\/hr/);
        expect(line.text).toContain('Pros make nothing at this price');
    });

    test('an unusable cost or time says so instead of a rate', () => {
        expect(proBidLine({ bid: 100, cost: 0, seconds: 10, partial: false }).kind).toBe('unknown');
        expect(proBidLine({ bid: 100, cost: null, seconds: null, partial: false }).kind).toBe('unknown');
    });
});
