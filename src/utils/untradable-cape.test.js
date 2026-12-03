import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    items: {},
    settings: {},
    prices: {},
    priceCalls: [],
    estimated: {},
}));

vi.mock('../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback },
}));
vi.mock('../core/data-manager.js', () => ({
    default: { getItemDetails: (hrid) => mocks.items[hrid] ?? null },
}));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options) => {
        mocks.priceCalls.push([hrid, options]);
        return mocks.prices[hrid] ?? null;
    },
    getItemPriceInfo: (hrid, options) => {
        mocks.priceCalls.push([hrid, options]);
        const price = mocks.prices[hrid] ?? null;
        return { price, source: price === null ? null : 'book', estimated: Boolean(mocks.estimated?.[hrid]) };
    },
}));

const {
    isUntradableCape,
    isRefinedCape,
    unrefinedCapeOf,
    getCapeBaseValue,
    getCapeBaseValueMode,
    describeAssumedCape,
} = await import('./untradable-cape.js');

const back = { equipmentDetail: { type: '/equipment_types/back' } };

beforeEach(() => {
    mocks.settings = {};
    mocks.prices = { '/items/mirror_of_protection': 5_000_000 };
    mocks.priceCalls = [];
    mocks.estimated = {};
    mocks.items = {
        '/items/gatherer_cape': { name: 'Gatherer Cape', ...back },
        '/items/gatherer_cape_refined': { name: 'Gatherer Cape (Refined)', ...back },
        '/items/chimerical_quiver': { name: 'Chimerical Quiver', ...back },
        '/items/enchanted_cloak': { name: 'Enchanted Cloak', ...back },
        '/items/sinister_cape_refined': { name: 'Sinister Cape (Refined)', ...back },
        '/items/tradable_cloak': { name: 'Tradable Cloak', isTradable: true, ...back },
        '/items/lucky_charm': { name: 'Charm', equipmentDetail: { type: '/equipment_types/charm' } },
        '/items/cheese': { name: 'Cheese', isTradable: true },
    };
});

describe('isUntradableCape', () => {
    test('skilling capes, the quiver, the cloak and their refined versions are untradable capes', () => {
        for (const hrid of [
            '/items/gatherer_cape',
            '/items/gatherer_cape_refined',
            '/items/chimerical_quiver',
            '/items/enchanted_cloak',
            '/items/sinister_cape_refined',
        ]) {
            expect(isUntradableCape(hrid)).toBe(true);
        }
    });

    test('a tradable back piece, an untradable piece in another slot and an ordinary item are not', () => {
        expect(isUntradableCape('/items/tradable_cloak')).toBe(false);
        expect(isUntradableCape('/items/lucky_charm')).toBe(false);
        expect(isUntradableCape('/items/cheese')).toBe(false);
    });

    test('an item the data does not know, or no item at all, is not a cape', () => {
        expect(isUntradableCape('/items/unknown_cape')).toBe(false);
        expect(isUntradableCape('')).toBe(false);
        expect(isUntradableCape(null)).toBe(false);
        expect(isUntradableCape(undefined)).toBe(false);
    });
});

describe('refined helpers', () => {
    test('a refined hrid is recognized and maps back to its unrefined cape', () => {
        expect(isRefinedCape('/items/gatherer_cape_refined')).toBe(true);
        expect(isRefinedCape('/items/gatherer_cape')).toBe(false);
        expect(unrefinedCapeOf('/items/gatherer_cape_refined')).toBe('/items/gatherer_cape');
        expect(unrefinedCapeOf('/items/gatherer_cape')).toBe('/items/gatherer_cape');
    });
});

describe('getCapeBaseValue', () => {
    test('defaults to nothing', () => {
        expect(getCapeBaseValueMode()).toBe('zero');
        expect(getCapeBaseValue()).toBe(0);
        expect(mocks.priceCalls).toHaveLength(0);
    });

    test('on the mirror setting it is the Mirror of Protection buy price, on the side and context asked', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        expect(getCapeBaseValueMode()).toBe('mirror');
        expect(getCapeBaseValue()).toBe(5_000_000);
        expect(getCapeBaseValue({ context: 'networth', mode: 'bid' })).toBe(5_000_000);
        expect(mocks.priceCalls[1]).toEqual([
            '/items/mirror_of_protection',
            { context: 'networth', side: 'buy', mode: 'bid' },
        ]);
    });

    test('an unpriced mirror is 0, never a guess; an unknown setting value reads as nothing', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        delete mocks.prices['/items/mirror_of_protection'];
        expect(getCapeBaseValue()).toBe(0);
        mocks.settings.untradableCapeBaseValue = 'something-else';
        expect(getCapeBaseValueMode()).toBe('zero');
    });
});

describe('getCapeBaseValue on the decompose setting', () => {
    const ESSENCE = '/items/test_essence';
    const COIN_LIKE = '/items/test_shard';
    // After the 4% market tax
    const taxed = (price) => price * 0.96;

    beforeEach(() => {
        mocks.settings.untradableCapeBaseValue = 'decompose';
        mocks.prices[ESSENCE] = 500;
        mocks.prices[COIN_LIKE] = 100;
        for (const hrid of ['/items/gatherer_cape', '/items/chimerical_quiver', '/items/enchanted_cloak']) {
            mocks.items[hrid].alchemyDetail = {
                decomposeItems: [
                    { itemHrid: ESSENCE, count: 2000 },
                    { itemHrid: COIN_LIKE, count: 3 },
                ],
            };
        }
    });

    test('is on its own mode; the default is still zero and never reads a price', () => {
        expect(getCapeBaseValueMode()).toBe('decompose');
        delete mocks.settings.untradableCapeBaseValue;
        expect(getCapeBaseValueMode()).toBe('zero');
        mocks.priceCalls = [];
        expect(getCapeBaseValue({ itemHrid: '/items/gatherer_cape' })).toBe(0);
        expect(mocks.priceCalls).toHaveLength(0);
    });

    for (const hrid of ['/items/gatherer_cape', '/items/chimerical_quiver', '/items/enchanted_cloak']) {
        test(`${hrid}: every output at its sell price after tax, on the side and context asked`, () => {
            expect(getCapeBaseValue({ itemHrid: hrid })).toBeCloseTo(taxed(500) * 2000 + taxed(100) * 3, 6);
            mocks.priceCalls = [];
            getCapeBaseValue({ itemHrid: hrid, context: 'networth', mode: 'bid' });
            // A caller's mode is for the Mirror: outputs are sold, so they are asked on the Sell side only
            expect(mocks.priceCalls[0]).toEqual([ESSENCE, { context: 'networth', side: 'sell' }]);
        });
    }

    test('a refined cape takes the decompose value of the cape behind it', () => {
        expect(getCapeBaseValue({ itemHrid: '/items/gatherer_cape_refined' })).toBeCloseTo(
            taxed(500) * 2000 + taxed(100) * 3,
            6
        );
    });

    test('any unpriced output makes it 0 (a floor the readers flag), never a partial sum', () => {
        delete mocks.prices[COIN_LIKE];
        expect(getCapeBaseValue({ itemHrid: '/items/gatherer_cape' })).toBe(0);
    });

    test('an output priced only from the value map (an empty book) is not firm: 0, a floor', () => {
        mocks.estimated[ESSENCE] = true;
        expect(getCapeBaseValue({ itemHrid: '/items/gatherer_cape' })).toBe(0);
    });

    test('no cape given, no decompose recipe, or an output that is itself a cape: 0, never a guess', () => {
        expect(getCapeBaseValue()).toBe(0);
        expect(getCapeBaseValue({ itemHrid: '/items/sinister_cape_refined' })).toBe(0);
        mocks.items['/items/gatherer_cape'].alchemyDetail.decomposeItems = [
            { itemHrid: '/items/chimerical_quiver', count: 1 },
        ];
        mocks.prices['/items/chimerical_quiver'] = 1e9;
        expect(getCapeBaseValue({ itemHrid: '/items/gatherer_cape' })).toBe(0);
    });

    test('describeAssumedCape words the decompose source and its floor', () => {
        const entry = { itemHrid: '/items/gatherer_cape', enhancementLevel: 0, value: 10, partial: true };
        const text = describeAssumedCape(entry, 'Cape', String);
        expect(text).toContain('decomposing');
        expect(text).toContain('decompose');
        expect(text).toContain('floor');
        const refined = describeAssumedCape(
            { ...entry, itemHrid: '/items/gatherer_cape_refined', partial: false },
            'Cape',
            String
        );
        expect(refined).toContain('decompose value of the base cape');
    });
});

describe('describeAssumedCape', () => {
    const format = (n) => String(n);

    test('names the cape, its level and the value, and says it is untaxed', () => {
        const text = describeAssumedCape({ enhancementLevel: 7, value: 123, partial: false }, 'Gatherer Cape', format);
        expect(text).toContain('Gatherer Cape +7');
        expect(text).toContain('123');
        expect(text).toContain('never taxed');
        expect(text).not.toContain('floor');
    });

    test('a refined cape is worded by the setting: stones alone on nothing, stones plus a mirror on mirror', () => {
        const entry = { itemHrid: '/items/gatherer_cape_refined', enhancementLevel: 0, value: 10000, partial: false };
        const zero = describeAssumedCape(entry, 'Gatherer Cape (Refined)', format);
        expect(zero).toContain('refinement stones alone');
        expect(zero).toContain('never taxed');
        mocks.settings.untradableCapeBaseValue = 'mirror';
        const mirror = describeAssumedCape(entry, 'Gatherer Cape (Refined)', format);
        expect(mirror).toContain('refinement stones plus a Mirror of Protection');
        expect(mirror).not.toContain('alone');
    });

    test('a refined cape names an enhancing cost only at a real level, with its number, never a literal +N', () => {
        const base = { itemHrid: '/items/gatherer_cape_refined', value: 10000, partial: false };
        for (const mode of ['zero', 'mirror']) {
            mocks.settings.untradableCapeBaseValue = mode;
            const plain = describeAssumedCape({ ...base, enhancementLevel: 0 }, 'Cape', format);
            expect(plain).not.toContain('+N');
            expect(plain).not.toContain('enhancing');
            const enhanced = describeAssumedCape({ ...base, enhancementLevel: 7 }, 'Cape', format);
            expect(enhanced).not.toContain('+N');
            expect(enhanced).toContain('your own enhancing cost at +7');
        }
    });

    test('the floor sentence is worded by the setting: mirror with no mirror price is not "counts as nothing"', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        const mirror = describeAssumedCape({ enhancementLevel: 0, value: 5, partial: true }, 'Cape', format);
        expect(mirror).toContain('floor');
        expect(mirror).toContain('Mirror of Protection');
        expect(mirror).not.toContain('counts as nothing');
        mocks.settings.untradableCapeBaseValue = 'zero';
        const refined = describeAssumedCape(
            { itemHrid: '/items/gatherer_cape_refined', enhancementLevel: 0, value: 5, partial: true },
            'Cape',
            format
        );
        expect(refined).toContain('An input has no price');
        expect(refined).not.toContain('counts as nothing, so');
    });

    test('a figure built on a base of nothing says it is a floor', () => {
        expect(describeAssumedCape({ enhancementLevel: 0, value: 5, partial: true }, 'Cape', format)).toContain(
            'floor'
        );
    });
});
