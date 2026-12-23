/**
 * The pricing stamp against the real Iron Cow valuation: coinifying under the item's level pays a penalty that
 * shrinks as alchemy levels, so a cache of Best-of figures has to notice a level-up.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const game = vi.hoisted(() => ({ gameMode: 'ironcow', valuation: 'best', alchemy: 40 }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterGameMode: () => game.gameMode,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: game.alchemy }],
        getItemDetails: () => ({ sellPrice: 100, itemLevel: 90, alchemyDetail: { isCoinifiable: true } }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        on: () => {},
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => false,
        getSettingValue: (key, fallback) => (key === 'profitCalc_ironCowValuation' ? game.valuation : fallback),
        getSetting: () => false,
    },
}));
vi.mock('../api/marketplace.js', () => ({ default: { on: () => {} } }));
vi.mock('./action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));
vi.mock('./tester-shop.js', () => ({ testerShopEnabled: () => false }));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));

import { pricingStamp } from './enhancement-input-pricing.js';
import { getIronCowValue } from './ironcow-valuation.js';

describe('pricingStamp on an Iron Cow character', () => {
    beforeEach(() => {
        game.gameMode = 'ironcow';
        game.valuation = 'best';
        game.alchemy = 40;
    });

    test('moves when an alchemy level changes what coinifying pays', () => {
        const value = getIronCowValue('/items/x').price;
        const stamp = pricingStamp();
        game.alchemy = 41;
        expect(getIronCowValue('/items/x').price).toBeGreaterThan(value);
        expect(pricingStamp()).not.toBe(stamp);
    });

    test('holds across a level-up where alchemy cannot matter', () => {
        for (const [gameMode, valuation] of [
            ['ironcow', 'vendor'],
            ['standard', 'best'],
        ]) {
            Object.assign(game, { gameMode, valuation, alchemy: 40 });
            const stamp = pricingStamp();
            game.alchemy = 41;
            expect(pricingStamp()).toBe(stamp);
        }
    });
});
