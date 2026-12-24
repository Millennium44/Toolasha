// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: { itemTooltip_enhancementPath: true },
    values: {},
    modalItem: '/items/kraken_chaps',
    ironCow: false,
    side: 'ask',
    routes: null,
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
        onSettingChange: () => {},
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
vi.mock('../../utils/market-data.js', () => ({ getItemPrices: () => null, getPricingMode: () => mocks.side }));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({ pricingStamp: () => mocks.side }));
vi.mock('../../utils/enhancement-config.js', () => ({ getProRatesParams: () => ({ paramsSource: 'pro' }) }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    enhancementRouteCandidates: (itemHrid, level) => {
        mocks.pathCalls.push([itemHrid, level]);
        return typeof mocks.routes === 'function' ? mocks.routes() : mocks.routes;
    },
}));

const { default: proBidCheck, formLevel } = await import('./pro-bid-check.js');
const { pickRoute } = await import('./enhance-profit-column.js');
const { formatKMB3Digits } = await import('../../utils/formatters.js');
const { breakEvenBid, proSellFigures, proSellVerdict, proBidLine } = await import('../enhancement/pro-sell-rate.js');

// Kraken Chaps +7 at the Pro path's figures: 86.8M for ~37 minutes (2,220 s)
const route = (totalCost, totalTime) => ({ kind: 'protection', totalCost, totalTime, hours: totalTime / 3600 });
const PATH = { candidates: [route(86_800_000, 2220)], pricesPartial: false };
const UNPRICED = { candidates: [], pricesPartial: true };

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

describe('breakEvenBid on a cost too large to count in single coins', () => {
    test.each([8.1e15, 1.234e16, 3.3e17, 7.7e20])('ends for a cost of %d', (cost) => {
        expect(breakEvenBid(cost, 0.04) / (cost / 0.96)).toBeCloseTo(1, 9);
    });
});

describe('Pro bid check line', () => {
    beforeEach(() => {
        mocks.settings.itemTooltip_enhancementPath = true;
        mocks.values = {};
        mocks.modalItem = '/items/kraken_chaps';
        mocks.ironCow = false;
        mocks.side = 'ask';
        mocks.routes = PATH;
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
        expect(line(modal).title).toBe(
            "A pro enhancer's path: cost 86.8M, ~37 min, sold to you after tax. Materials priced at the ask, from your Buy setting."
        );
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
        mocks.routes = null;
        expect(line(openForm())).toBeNull();
        mocks.routes = PATH;
        const modal = openForm();
        expect(line(modal)).not.toBeNull();
        await setPrice(modal, '');
        expect(line(modal)).toBeNull();
    });

    test('unpriced inputs are named, never a zero cost', () => {
        mocks.routes = UNPRICED;
        const modal = openForm();
        expect(line(modal).textContent).toBe('Pro enhancer check: some inputs have no price, so no cost to compare');
    });

    test('materials follow the Buy setting: the cost, the break-even and the hover all move to the bid', () => {
        // The reported +3 charm: 58.48M of materials at the ask, 53.31M at the bid, 48.7 s each
        mocks.routes = () => ({
            candidates: [route(mocks.side === 'bid' ? 53_311_442 : 58_483_683, 48.747)],
            pricesPartial: false,
        });
        const modal = openForm({ price: '60,000,000', level: 3 });
        expect(line(modal).textContent).toContain('Pros lose 65.');
        expect(line(modal).title).toContain('Materials priced at the ask');
        // Switched while the form is open, with no market update: the held routes must not be reused
        mocks.side = 'bid';
        proBidCheck.refresh(modal);
        expect(line(modal).textContent).toBe('Pros earn 317M/hr at this price. Break-even: 55,532,753');
        expect(line(modal).title).toContain('Materials priced at the bid');
    });

    test('shows the rate the Profit/h column shows at that price, and the cheapest route\u2019s break-even', async () => {
        // A dearer route four times as fast: it wins at a high price, the cheap one at a low price
        const candidates = [route(50_000_000, 3600), route(60_000_000, 900)];
        mocks.routes = { candidates, pricesPartial: false };
        const modal = openForm({ price: '100,000,000' });
        for (const price of [100_000_000, 60_000_000, 50_000_000]) {
            await setPrice(modal, price.toLocaleString('en-US'));
            const perHour = pickRoute(candidates, price).result.profitPerHour;
            const verb = perHour < 0 ? 'lose' : 'earn';
            expect(line(modal).textContent).toBe(
                `Pros ${verb} ${formatKMB3Digits(Math.abs(Math.round(perHour)))}/hr at this price. Break-even: 52,083,334`
            );
        }
        expect(pickRoute(candidates, 100_000_000).route).toBe(candidates[1]);
        expect(pickRoute(candidates, 60_000_000).route).toBe(candidates[0]);
    });

    test('a path whose every route has an unpriced input says so', () => {
        mocks.routes = { candidates: [], pricesPartial: false };
        expect(line(openForm()).textContent).toContain('some inputs have no price');
    });

    const feedUpdate = () => {
        mocks.priceVersion += 1;
        for (const cb of [...mocks.feed]) cb();
    };

    test('a market update while the dialog is open recomputes the path and redraws the line', () => {
        const modal = openForm();
        expect(line(modal).title).toContain('cost 86.8M');
        mocks.routes = { ...PATH, candidates: [route(80_000_000, 2220)] };
        feedUpdate();
        expect(line(modal).title).toContain('cost 80.0M');
        expect(mocks.pathCalls).toHaveLength(2);
    });

    test('a path first unpriced fills in once prices arrive', () => {
        mocks.routes = UNPRICED;
        const modal = openForm();
        expect(line(modal).textContent).toContain('some inputs have no price');
        mocks.routes = PATH;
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
