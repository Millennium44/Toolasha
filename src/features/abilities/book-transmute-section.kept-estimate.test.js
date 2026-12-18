/**
 * @vitest-environment happy-dom
 *
 * A drop kept at its buy price is worth that buy price, so whether the figure rests on an estimate is the buy
 * side's flag, never the sell side's. Abyssal Essence is the source; Twilight Essence is the drop kept.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: {}, buy: {}, sell: {}, estimatedBuy: new Set(), estimatedSell: new Set() }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
        on: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => {} },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => ({
        calculateTransmuteAttemptTerms: () => ({
            successRate: 0.7,
            actionsPerHour: 360,
            coinCost: 100,
            catalystCostPerAttempt: 0,
            teaCostPerAttempt: 0,
            bulkMultiplier: 10,
            catalystHrid: null,
        }),
        calculateTransmuteMetrics: () => null,
    }),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid) => ({
        price: game.sell[hrid] ?? null,
        source: 'book',
        estimated: game.estimatedSell.has(hrid),
    }),
    onProfitPriceInputsChange: () => {},
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteGoldRate: () => 0,
}));
vi.mock('../../utils/profit-helpers.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveItemPrice: (hrid) => ({
        price: game.buy[hrid] ?? null,
        custom: false,
        missing: !(hrid in game.buy),
        estimated: game.estimatedBuy.has(hrid),
    }),
    calculatePriceAfterTax: (price) => price * 0.98,
}));

const { createTransmuteSection, disposeTransmuteSections, loadOpenPref } = await import('./book-transmute-section.js');

const ABYSSAL = '/items/abyssal_essence';
const GOLEM = '/items/golem_essence';
const TWILIGHT = '/items/twilight_essence';
const ESSENCES = ['abyssal_essence', 'golem_essence', 'twilight_essence'];
const essence = (name) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: ESSENCES.map((n) => ({
            itemHrid: `/items/${n}`,
            dropRate: 0.333333,
            minCount: 1,
            maxCount: 1,
        })),
    },
});

beforeEach(async () => {
    disposeTransmuteSections();
    await loadOpenPref();
    game.data = {
        itemDetailMap: {
            [ABYSSAL]: essence('Abyssal Essence'),
            [GOLEM]: essence('Golem Essence'),
            [TWILIGHT]: essence('Twilight Essence'),
        },
    };
    game.buy = { [ABYSSAL]: 100, [TWILIGHT]: 120, [GOLEM]: 400 };
    game.sell = { [ABYSSAL]: 90, [TWILIGHT]: 110, [GOLEM]: 380 };
    game.estimatedBuy = new Set();
    game.estimatedSell = new Set();
    document.body.innerHTML = '';
});

/** The note under the table for Abyssal Essence with Twilight Essence kept, 25 wanted */
const estimatedNote = async () => {
    const section = createTransmuteSection({
        targetHrid: GOLEM,
        startMode: (hrid) => (hrid === TWILIGHT ? 'keep' : 'sell'),
        keptAtBuyPrice: true,
    });
    document.body.appendChild(section.element);
    await vi.waitFor(() => expect(section.figures()).not.toBeNull());
    section.choose(ABYSSAL);
    section.update(25);
    const text = section.element.querySelector('.bt-verdict')?.textContent ?? '';
    section.dispose();
    return text;
};

describe('a drop kept at its buy price is estimated by its buy price', () => {
    test('an estimated buy price marks the figure estimated even when the sell price is a real quote', async () => {
        game.estimatedBuy = new Set([TWILIGHT]);
        expect(await estimatedNote()).toContain('Estimated: Twilight Essence price');
    });

    test('an estimated sell price does not mark a kept drop whose buy price is a real quote', async () => {
        game.estimatedSell = new Set([TWILIGHT]);
        const note = await estimatedNote();
        expect(note).toContain('Need about');
        expect(note).not.toContain('Estimated:');
    });
});

describe('a typed price is read like the other amount boxes', () => {
    const typeInto = (section, text) => {
        const input = section.element.querySelector(`.bt-price[data-role="buy"][data-hrid="${ABYSSAL}"]`);
        input.value = text;
        input.dispatchEvent(new Event('input'));
        return input;
    };

    test('"1k" is 1000, and text that is no amount keeps the last good price instead of storing NaN', async () => {
        const section = createTransmuteSection({ targetHrid: GOLEM });
        document.body.appendChild(section.element);
        await vi.waitFor(() => expect(section.figures()).not.toBeNull());
        const input = typeInto(section, '1k');
        section.refreshDefaults();
        expect(input.value).toBe('1000');
        typeInto(section, 'abc');
        section.refreshDefaults();
        expect(input.value).toBe('1000');
        typeInto(section, '1x').dispatchEvent(new Event('change'));
        expect(input.value).toBe('1000');
        section.dispose();
    });
});
