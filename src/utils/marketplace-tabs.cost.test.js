/** @vitest-environment happy-dom */
/**
 * The Missing line on a material tab carries what buying the missing amount costs.
 * Real market-data runs; only the book, settings and character are controlled.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    gameMode: 'standard',
    mode: 'hybrid',
    books: {},
    estimated: false,
    settingListeners: {},
    feedListeners: [],
}));

vi.mock('../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => world.books[`${hrid}@${level}`] ?? null,
        getDataAge: () => 0,
        on: (fn) => world.feedListeners.push(fn),
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? world.mode : fallback),
        onSettingChange: (key, fn) => {
            world.settingListeners[key] = fn;
            return () => {};
        },
    },
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterGameMode: () => world.gameMode,
        getSkills: () => [],
        getItemDetails: () => ({ name: 'x', isTradable: true }),
        getInventory: () => [],
        on: () => {},
    },
}));
vi.mock('./market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    nextPriceUp: (p) => p + 1,
    nextPriceDown: (p) => p - 1,
    clampToBand: (p) => p,
    reconcileBook: (ask, bid) => ({
        ask,
        bid,
        askSource: typeof ask === 'number' ? (world.estimated ? 'value' : 'book') : null,
        bidSource: typeof bid === 'number' ? 'book' : null,
    }),
}));

import { createMaterialTab, updateTabBadge, missingCostSuffix } from './marketplace-tabs.js';

const SHARD = '/items/pirate_refinement_shard';
const LEGS = '/items/anchorbound_plate_legs';

function reference() {
    const tab = document.createElement('div');
    const badge = document.createElement('span');
    badge.className = 'TabsComponent_badge__x';
    tab.appendChild(badge);
    return tab;
}
const line = (tab) => tab.querySelector('[class*="TabsComponent_badge"]').textContent.replace(/\s+/g, ' ').trim();
const mat = (over = {}) => ({
    itemHrid: SHARD,
    itemName: 'pirate refinement shard',
    missing: 89,
    required: 100,
    isTradeable: true,
    ...over,
});

beforeEach(() => {
    world.gameMode = 'standard';
    world.mode = 'hybrid';
    world.estimated = false;
    world.books = { [`${SHARD}@0`]: { ask: 15000, bid: 12000 } };
});

describe('missing tab cost', () => {
    test('a priced Missing line shows count x buy price', () => {
        const tab = createMaterialTab(mat(), reference(), null);
        expect(line(tab)).toContain('Missing: 89 · 1.3M');
    });

    test('updateTabBadge draws the same cost', () => {
        const tab = createMaterialTab(mat({ missing: 1 }), reference(), null);
        updateTabBadge(tab, mat());
        expect(line(tab)).toContain('Missing: 89 · 1.3M');
    });

    test('an unpriced item shows no cost, never 0', () => {
        world.books = {};
        const tab = createMaterialTab(mat(), reference(), null);
        expect(line(tab)).toContain('Missing: 89');
        expect(line(tab)).not.toContain('·');
    });

    test('a zero price is not shown', () => {
        world.books = { [`${SHARD}@0`]: { ask: 0, bid: 0 } };
        expect(missingCostSuffix(mat())).toBe('');
    });

    test('Sufficient and Not Tradeable lines carry no cost', () => {
        expect(line(createMaterialTab(mat({ missing: 0 }), reference(), null))).not.toContain('·');
        expect(line(createMaterialTab(mat({ isTradeable: false }), reference(), null))).not.toContain('·');
    });

    test('Iron Cow shows no cost', () => {
        world.gameMode = 'ironcow';
        expect(line(createMaterialTab(mat(), reference(), null))).not.toContain('·');
        world.gameMode = 'legacy_ironcow';
        expect(missingCostSuffix(mat())).toBe('');
    });

    test('an enhanced line is priced at its own level', () => {
        world.books[`${LEGS}@0`] = { ask: 1000, bid: 900 };
        world.books[`${LEGS}@10`] = { ask: 5000000, bid: 4000000 };
        const m = mat({ itemHrid: LEGS, itemName: 'anchorbound plate legs', missing: 2, enhancementLevel: 10 });
        expect(missingCostSuffix(m)).toBe(' · 10.0M');
        expect(missingCostSuffix({ ...m, enhancementLevel: 0 })).toBe(' · 2.0K');
    });

    test('the pricing mode changes the figure', () => {
        world.mode = 'hybrid';
        expect(missingCostSuffix(mat({ missing: 100 }))).toBe(' · 1.5M');
        world.mode = 'patientBuy';
        const patient = missingCostSuffix(mat({ missing: 100 }));
        expect(patient).not.toBe(' · 1.5M');
        expect(patient).toMatch(/^ · 1\.2M$/);
    });

    test('a line with only a maximum never costs more than its maximum', () => {
        world.mode = 'hybrid';
        const usual = missingCostSuffix(mat({ missing: 100 }));
        expect(usual).toBe(' · 1.5M');
        expect(missingCostSuffix(mat({ missing: 100, maxUnitPrice: 1000 }))).toBe(' · 100.0K');
        // A maximum over the market changes nothing, and units on order are not costed again
        expect(missingCostSuffix(mat({ missing: 100, maxUnitPrice: 10_000_000 }))).toBe(usual);
        expect(missingCostSuffix(mat({ missing: 100, orderedUnits: 40, maxUnitPrice: 1000 }))).toBe(' · 60.0K');
        // A named price is the cost, whatever the maximum
        expect(missingCostSuffix(mat({ missing: 100, unitPrice: 900, maxUnitPrice: 1000 }))).toBe(' · 90.0K');
    });

    test('a value-map estimate is marked', () => {
        world.estimated = true;
        expect(missingCostSuffix(mat({ missing: 100 }))).toBe(' · ~1.5M');
    });
});

describe('missing tab cost follows prices and the pricing mode', () => {
    const onScreen = (material) => {
        const tab = createMaterialTab(material, reference(), null);
        tab.setAttribute('data-mwi-custom-tab', 'true');
        document.body.appendChild(tab);
        return tab;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
    });

    test('a pricing-mode change re-prices a tab already on screen', () => {
        const tab = onScreen(mat({ missing: 100 }));
        expect(line(tab)).toContain('Missing: 100 · 1.5M');

        world.mode = 'patientBuy';
        world.settingListeners.profitCalc_pricingMode();
        vi.advanceTimersByTime(300);

        expect(line(tab)).toContain('Missing: 100 · 1.2M');
        vi.useRealTimers();
    });

    test('prices arriving later re-price it, from no figure to one', () => {
        world.books = {};
        const tab = onScreen(mat({ missing: 100 }));
        expect(line(tab)).not.toContain('·');

        world.books = { [`${SHARD}@0`]: { ask: 15000, bid: 12000 } };
        for (const fn of world.feedListeners) fn();
        vi.advanceTimersByTime(300);

        expect(line(tab)).toContain('Missing: 100 · 1.5M');
        vi.useRealTimers();
    });

    test('a count-only update (the acquisition watch) keeps the cost and the level', () => {
        world.books[`${LEGS}@10`] = { ask: 5000000, bid: 4000000 };
        const tab = onScreen(
            mat({ itemHrid: LEGS, itemName: 'anchorbound plate legs', missing: 2, enhancementLevel: 10 })
        );
        updateTabBadge(tab, { itemName: 'Anchorbound Plate Legs', missing: 1, required: 2, isTradeable: true });
        expect(line(tab)).toContain('Anchorbound Plate Legs +10');
        expect(line(tab)).toContain('Missing: 1 · 5.0M');
        vi.useRealTimers();
    });

    test('a tab whose owner drew its own badge is left alone (house "Complete", sell-queue count)', () => {
        const house = onScreen(mat({ missing: 100 }));
        house.querySelector('[class*="TabsComponent_badge"]').innerHTML = '<div>Pirate Refinement Shard Complete</div>';
        const queue = onScreen(mat({ missing: 0 }));
        queue.querySelector('[class*="TabsComponent_badge"]').innerHTML = '<div>queued x3</div>';

        world.mode = 'patientBuy';
        world.settingListeners.profitCalc_pricingMode();
        for (const fn of world.feedListeners) fn();
        vi.advanceTimersByTime(300);

        expect(line(house)).toBe('Pirate Refinement Shard Complete');
        expect(line(queue)).toBe('queued x3');
        vi.useRealTimers();
    });

    test('a tab whose count an owner changed without redrawing is left alone', () => {
        const tab = onScreen(mat({ missing: 100 }));
        tab.setAttribute('data-missing-quantity', '0');
        world.mode = 'patientBuy';
        world.settingListeners.profitCalc_pricingMode();
        vi.advanceTimersByTime(300);
        expect(line(tab)).toContain('Missing: 100 · 1.5M');
        vi.useRealTimers();
    });
});
