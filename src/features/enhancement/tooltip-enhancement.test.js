/**
 * Tests for the enhancement tooltip's path builder.
 *
 * The interesting question is not what the numbers are — the Markov chain has its own tests —
 * but whether the breakdown the tooltip prints actually adds up to the total it prints beside
 * it. A mirror plan that expands into items the DP never bought produces a table that does not
 * reconcile, and only a sum can catch that.
 */

import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as mathjs from 'mathjs';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { calculateSuccessXP } from './enhancement-xp.js';
import { formatKMB, formatLargeNumber } from '../../utils/formatters.js';

const ITEM = '/items/test_sword';
const MASTER_ALCHEMY_CHARM = '/items/master_alchemy_charm';
const MATERIAL = '/items/test_material';
const MIRROR = '/items/philosophers_mirror';
const PROTECTION = '/items/mirror_of_protection';

// Prices the mocked market answers with. Tuned so mirroring is worth it: the base item and the
// mirror are cheap while every enhancement attempt burns an expensive material.
const REFINED = '/items/test_sword_refined';
// An enhancement recipe with one material nobody quotes, and one that is quoted
const PARTLY_PRICED = '/items/test_dagger';
const UNPRICED_MATERIAL = '/items/unpriced_material';
// A wide book (ask more than 1.3x the bid): the realistic +0 price is the bid, the path's rows the ask
const SPREAD = '/items/test_spear';

const prices = {
    [ITEM]: { ask: 100, bid: 90 },
    // The refined piece: the same enhancement bill on a far dearer +0
    [REFINED]: { ask: 400000, bid: 390000 },
    [MATERIAL]: { ask: 5000, bid: 4800 },
    [MIRROR]: { ask: 2000, bid: 1900 },
    [PROTECTION]: { ask: 900000, bid: 850000 },
    [PARTLY_PRICED]: { ask: 100, bid: 90 },
    [SPREAD]: { ask: 200, bid: 100 },
};

/** Settings the mocked config answers with, reset per test */
const settings = vi.hoisted(() => ({ checkboxes: {}, values: {}, custom: {} }));

/** Market prices for enhanced levels, keyed `hrid::level`; empty unless a test sets one */
const enhancedPrices = vi.hoisted(() => ({}));

/** Price-update listeners the module registered with the mocked market API */
const priceListeners = vi.hoisted(() => []);

const gameData = {
    itemDetailMap: {
        [ITEM]: {
            name: 'Test Sword',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
        },
        [MASTER_ALCHEMY_CHARM]: {
            name: 'Master Alchemy Charm',
            itemLevel: 80,
            sellPrice: 6000000,
            enhancementCosts: [
                { itemHrid: '/items/trainee_alchemy_charm', count: 16 },
                { itemHrid: '/items/coin', count: 1345 },
            ],
        },
        [REFINED]: {
            name: 'Test Sword (Refined)',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
        },
        [PARTLY_PRICED]: {
            name: 'Test Dagger',
            itemLevel: 10,
            enhancementCosts: [
                { itemHrid: MATERIAL, count: 1 },
                { itemHrid: UNPRICED_MATERIAL, count: 2 },
            ],
        },
        [SPREAD]: {
            name: 'Test Spear',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
        },
        [MATERIAL]: { name: 'Test Material', sellPrice: 100 },
        // Deliberately no sellPrice and no market quote: nothing can price it
        [UNPRICED_MATERIAL]: { name: 'Unpriced Material' },
        [MIRROR]: { name: "Philosopher's Mirror", sellPrice: 1 },
        [PROTECTION]: { name: 'Mirror of Protection', sellPrice: 1 },
    },
    actionDetailMap: {},
};
// Every material of it is unquoted, so the whole bill is 0 and partial
const ALL_UNPRICED = '/items/test_all_unpriced';
gameData.itemDetailMap[ALL_UNPRICED] = {
    name: 'Test Nothing Priced',
    itemLevel: 10,
    enhancementCosts: [{ itemHrid: UNPRICED_MATERIAL, count: 2 }],
};
gameData.itemDetailMap['/items/crafted_material'] = { name: 'Crafted Material' };
// An untradable cape: back slot, no isTradable, no listing and no recipe. UNPRICED_CAPE needs a
// material nobody can price as well
const CAPE = '/items/test_cape';
const UNPRICED_CAPE = '/items/test_cape_unpriced';
gameData.itemDetailMap[CAPE] = {
    name: 'Test Cape',
    itemLevel: 10,
    equipmentDetail: { type: '/equipment_types/back' },
    enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
};
gameData.itemDetailMap[UNPRICED_CAPE] = {
    name: 'Test Cape Two',
    itemLevel: 10,
    equipmentDetail: { type: '/equipment_types/back' },
    enhancementCosts: [
        { itemHrid: MATERIAL, count: 1 },
        { itemHrid: UNPRICED_MATERIAL, count: 2 },
    ],
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        characterData: null,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        // Feature keys the registry gate answers for; the enhancement tooltip
        // reads `enhanceSim_baseItemCraftingCost` through this one
        isFeatureEnabled: (key) => settings.checkboxes[key] ?? false,
        // getSetting answers checkboxes only; getSettingValue is the accessor for text
        // settings. Keeping them distinct here is what makes a getSetting() read of a text
        // setting visible as a test failure rather than a silent false.
        getSetting: (key) => settings.checkboxes[key] ?? false,
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        COLOR_MIRROR: '#fff',
        COLOR_BORDER: '#fff',
        COLOR_TOOLTIP_INFO: '#fff',
        COLOR_TOOLTIP_PROFIT: '#fff',
        COLOR_TOOLTIP_LOSS: '#fff',
        COLOR_XP_RATE: '#fff',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { on: (cb) => priceListeners.push(cb), getPrice: (hrid) => prices[hrid] || null },
}));

// The profit resolver reads the book through getItemPriceInfo; this answers it the way the real one
// does for a plain book — a one-sided quote fills the other side, the mode picks the side, and a
// settings.values.profitMode of 'optimistic' makes the buy side the bid
const pricingModeOf = (context, side) => {
    if (!context || context === 'networth') return 'ask';
    const mode = settings.values.profitCalc_pricingMode;
    return mode === 'optimistic' && side === 'buy' ? 'bid' : 'ask';
};
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: pricingModeOf,
    getItemPriceInfo: (hrid, { mode, context, side = 'sell', enhancementLevel = 0 } = {}) => {
        const quote = enhancementLevel > 0 ? enhancedPrices[`${hrid}::${enhancementLevel}`] : prices[hrid];
        if (!quote) return { price: null, source: null, estimated: false };
        const ask = quote.ask > 0 ? quote.ask : quote.bid > 0 ? quote.bid : null;
        const bid = quote.bid > 0 ? quote.bid : ask;
        if (ask === null) return { price: null, source: null, estimated: false };
        const price = (mode || pricingModeOf(context, side)) === 'bid' ? bid : ask;
        return { price, source: 'book', estimated: false };
    },
    getItemPrice: (hrid) => prices[hrid]?.ask ?? 0,
    getItemPrices: (hrid, level) =>
        level === 0 ? (prices[hrid] ?? null) : (enhancedPrices[`${hrid}::${level}`] ?? null),
}));

vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: () => 0,
    getDrinkConcentration: () => 0,
}));

vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: (hrid, level = 0, side = 'sell') => settings.custom[`${hrid}:${level}:${side}`] ?? null,
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinCost: () => 0 }));

let compareProtectionCosts;
let calculateEnhancementPath;
let enhancementRouteCandidates;
let buildEnhancementTooltipHTML;
let buildEnhancementMilestonesHTML;
let calculateMinimumSellPrice;
let calculatePerAttemptMaterialCost;
let getCheapestProtectionPrice;
let getRealisticBaseItemPrice;
let buildMaterialBill;

beforeAll(async () => {
    globalThis.math = mathjs;
    ({
        calculateEnhancementPath,
        enhancementRouteCandidates,
        buildEnhancementTooltipHTML,
        buildEnhancementMilestonesHTML,
        calculateMinimumSellPrice,
        calculatePerAttemptMaterialCost,
        getCheapestProtectionPrice,
        getRealisticBaseItemPrice,
        buildMaterialBill,
        compareProtectionCosts,
    } = await import('./tooltip-enhancement.js'));
});

beforeEach(() => {
    settings.checkboxes = {};
    settings.values = {};
    settings.custom = {};
    for (const key of Object.keys(enhancedPrices)) delete enhancedPrices[key];
});

const enhancingConfig = {
    enhancingLevel: 100,
    houseLevel: 0,
    toolBonus: 0,
    speedBonus: 0,
    experienceBonus: 0,
    guzzlingBonus: 1,
    blessedTeaBonus: 0.01,
    teas: { blessed: false },
};

describe('calculateEnhancementPath', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    test('a traditional path prices the base item, the materials and the protections', () => {
        const data = calculateEnhancementPath(ITEM, 1, enhancingConfig);
        const strategy = data.optimalStrategy;

        const lineItems =
            strategy.baseCost + strategy.materialCost + strategy.protectionCost + (strategy.philosopherMirrorCost || 0);

        expect(lineItems).toBeCloseTo(strategy.totalCost, 6);
    });

    test('a mirrored path is used when mirroring is the cheaper way up', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);

        expect(data.optimalStrategy.usedMirror).toBe(true);
        expect(data.optimalStrategy.mirrorCount).toBeGreaterThan(0);
    });

    test('every mirrored line item together adds up to the quoted total', () => {
        for (let level = 2; level <= 12; level++) {
            const data = calculateEnhancementPath(ITEM, level, enhancingConfig);
            const strategy = data.optimalStrategy;
            if (!strategy.usedMirror) continue;

            const consumed = strategy.consumedItems.reduce((sum, item) => sum + item.totalCost, 0);
            const lineItems = consumed + strategy.philosopherMirrorCost;

            expect(lineItems).toBeCloseTo(strategy.totalCost, 6);
        }
    });

    test('Blessed Tea cheapens a mirror plan and the line items still add up to the total', () => {
        const blessedConfig = { ...enhancingConfig, blessedTeaBonus: 0.2, teas: { blessed: true } };
        const plain = calculateEnhancementPath(ITEM, 8, { ...enhancingConfig, blessedTeaBonus: 0.2 });
        const blessed = calculateEnhancementPath(ITEM, 8, blessedConfig);

        expect(blessed.optimalStrategy.usedMirror).toBe(true);
        const strategy = blessed.optimalStrategy;
        const consumed = strategy.consumedItems.reduce((sum, item) => sum + item.totalCost, 0);
        expect(consumed + strategy.philosopherMirrorCost).toBeCloseTo(strategy.totalCost, 6);
        // Fewer mirror steps are run than without the tea, so the plan costs less than an unblessed one
        expect(strategy.mirrorCount).toBeLessThan(plain.optimalStrategy.mirrorCount);
    });

    test('a mirrored line item is priced at what one item at that level costs', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);

        for (const item of data.optimalStrategy.consumedItems) {
            expect(item.quantity).toBeGreaterThan(0);
            expect(item.totalCost).toBeCloseTo(item.quantity * item.costEach, 6);
            // A consumed item is one the plan buys outright, so it is never itself mirrored
            expect(item.level).toBeLessThan(data.targetLevel);
        }
    });

    test('the mirror plan only claims levels the DP actually mirrored', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        const strategy = data.optimalStrategy;

        // Every level named in the breakdown is a real, buildable level
        for (const item of strategy.consumedItems) {
            expect(item.level).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(item.costEach)).toBe(true);
        }
        // The first mirrored level is one the walk back from the target actually reaches
        expect(strategy.mirrorStartLevel).toBeGreaterThanOrEqual(3);
        expect(strategy.mirrorStartLevel).toBeLessThanOrEqual(data.targetLevel);
    });

    test('a +2 is never mirrored, however cheap the mirror — the game will not run one below +2', () => {
        const cheapMirror = { ...prices[MIRROR] };
        prices[MIRROR] = { ask: 1, bid: 1 };
        try {
            const two = calculateEnhancementPath(ITEM, 2, enhancingConfig);
            expect(two.optimalStrategy.usedMirror).toBe(false);

            // +3 is the first level a mirror can make
            const three = calculateEnhancementPath(ITEM, 3, enhancingConfig);
            expect(three.optimalStrategy.usedMirror).toBe(true);
            expect(three.optimalStrategy.mirrorStartLevel).toBe(3);
        } finally {
            prices[MIRROR] = cheapMirror;
        }
    });

    test('protection nobody can price is refused, not costed at zero', () => {
        // The bug the shared sweep engine fixed on the way through. This module
        // used to run every protect-from strategy and leave protectionCost at 0
        // when getCheapestProtectionPrice came back with nothing — which made a
        // protected run free by construction, so it won the minimum at every
        // level and the tooltip quoted a plan whose protections nobody sells.
        const saved = { ...prices };
        // The piece protects itself, so it has to lose its price too before
        // there is genuinely nothing to protect with. The Philosopher's Mirror
        // goes as well, so the answer is a plain enhance path rather than a
        // mirror plan, which is a different shape with no protection line.
        delete prices[PROTECTION];
        delete prices[ITEM];
        delete prices[MIRROR];
        try {
            const data = calculateEnhancementPath(ITEM, 5, enhancingConfig);
            const strategy = data.optimalStrategy;

            expect(strategy.protectFrom).toBe(0);
            expect(strategy.protectionCost).toBe(0);
            expect(strategy.protectionCount).toBe(0);
            expect(strategy.protectionItemHrid).toBeNull();
            // And the quote is the honest, dearer unprotected run
            expect(strategy.materialCost).toBeGreaterThan(0);
            expect(strategy.totalCost).toBeCloseTo(strategy.baseCost + strategy.materialCost, 6);
        } finally {
            Object.assign(prices, saved);
        }
    });

    test('a priced protection still bills protections at what they cost', () => {
        const savedMirror = prices[MIRROR];
        // Priced out of reach, so the quote is a plain enhance path and not a
        // mirror plan — the protection line only exists on the former
        prices[MIRROR] = { ask: 1e12, bid: 1e12 };
        try {
            const strategy = calculateEnhancementPath(ITEM, 5, enhancingConfig).optimalStrategy;

            expect(strategy.protectFrom).toBeGreaterThan(0);
            expect(strategy.protectionItemHrid).toBe(ITEM);
            expect(strategy.protectionCost).toBeCloseTo(strategy.protectionCount * strategy.protectionAskPrice, 6);
        } finally {
            prices[MIRROR] = savedMirror;
        }
    });

    test('time and attempts count the levels built and each mirror action', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        const strategy = data.optimalStrategy;

        expect(strategy.totalTime).toBeGreaterThan(0);
        expect(strategy.expectedAttempts).toBeGreaterThan(0);
        // A mirror adds one guaranteed action, while the mirrored route remains cheaper here.
        expect(strategy.totalCost).toBeLessThanOrEqual(strategy.traditionalCost);
    });

    test('a real +3 mirror route counts its guaranteed enhancement action and time', () => {
        const oldItemPrice = prices[MASTER_ALCHEMY_CHARM];
        const oldMirrorPrice = prices[MIRROR];
        prices[MASTER_ALCHEMY_CHARM] = { ask: 6000000, bid: 6000000 };
        prices[MIRROR] = { ask: 10000000, bid: 10000000 };

        try {
            const config = { ...enhancingConfig, enhancingLevel: 80 };
            const data = calculateEnhancementPath(MASTER_ALCHEMY_CHARM, 3, config);
            const strategy = data.optimalStrategy;

            expect(strategy.usedMirror).toBe(true);
            expect(strategy.mirrorCount).toBe(1);

            const leafStrategies = strategy.consumedItems.map((item) => {
                const leafData = calculateEnhancementPath(item.itemHrid, item.level, config);
                return { ...item, data: leafData, strategy: leafData.optimalStrategy };
            });
            const leafAttempts = leafStrategies.reduce(
                (sum, item) => sum + item.quantity * item.strategy.expectedAttempts,
                0
            );
            const leafTime = leafStrategies.reduce((sum, item) => sum + item.quantity * item.strategy.totalTime, 0);
            const actionTime = leafTime / leafAttempts;
            const leafXP = leafStrategies.reduce((sum, item) => sum + item.quantity * item.data.totalExpectedXP, 0);
            const mirrorXP = calculateSuccessXP(2, MASTER_ALCHEMY_CHARM, config.experienceBonus / 100);

            expect(actionTime).toBeCloseTo(12, 8);
            expect(strategy.expectedAttempts).toBeCloseTo(leafAttempts + strategy.mirrorCount, 8);
            expect(strategy.totalTime).toBeCloseTo(leafTime + strategy.mirrorCount * actionTime, 8);
            expect(data.totalExpectedXP).toBeCloseTo(leafXP + mirrorXP, 0);
            expect(data.xpPerHour).toBeCloseTo(Math.round((data.totalExpectedXP / strategy.totalTime) * 3600), 0);
            expect(strategy.totalCost).toBeCloseTo(strategy.consumedItemsCost + strategy.philosopherMirrorCost, 6);
            expect(
                strategy.materialBill.find((line) => line.itemHrid === '/items/trainee_alchemy_charm').count
            ).toBeCloseTo(16 * leafAttempts, 8);
        } finally {
            if (oldItemPrice) prices[MASTER_ALCHEMY_CHARM] = oldItemPrice;
            else delete prices[MASTER_ALCHEMY_CHARM];
            prices[MIRROR] = oldMirrorPrice;
        }
    });

    test('mirror route time and XP follow the selected speed and wisdom', () => {
        const oldItemPrice = prices[MASTER_ALCHEMY_CHARM];
        const oldMirrorPrice = prices[MIRROR];
        prices[MASTER_ALCHEMY_CHARM] = { ask: 6000000, bid: 6000000 };
        prices[MIRROR] = { ask: 10000000, bid: 10000000 };

        try {
            const config = {
                ...enhancingConfig,
                enhancingLevel: 90,
                speedBonus: 15,
                experienceBonus: 20,
            };
            const data = calculateEnhancementPath(MASTER_ALCHEMY_CHARM, 3, config);
            const strategy = data.optimalStrategy;
            const leafStrategies = strategy.consumedItems.map((item) => {
                const leafData = calculateEnhancementPath(item.itemHrid, item.level, config);
                return { ...item, data: leafData, strategy: leafData.optimalStrategy };
            });
            const leafAttempts = leafStrategies.reduce(
                (sum, item) => sum + item.quantity * item.strategy.expectedAttempts,
                0
            );
            const leafTime = leafStrategies.reduce((sum, item) => sum + item.quantity * item.strategy.totalTime, 0);
            const leafXP = leafStrategies.reduce((sum, item) => sum + item.quantity * item.data.totalExpectedXP, 0);
            const perActionTime = leafTime / leafAttempts;
            const mirrorXP = calculateSuccessXP(2, MASTER_ALCHEMY_CHARM, config.experienceBonus / 100);

            expect(perActionTime).toBeCloseTo(12 / 1.25, 8);
            expect(strategy.totalTime).toBeCloseTo(leafTime + strategy.mirrorCount * perActionTime, 8);
            expect(data.totalExpectedXP).toBeCloseTo(leafXP + mirrorXP, 0);
            expect(
                Math.abs(data.xpPerHour - Math.round((data.totalExpectedXP / strategy.totalTime) * 3600))
            ).toBeLessThan(5);
        } finally {
            if (oldItemPrice) prices[MASTER_ALCHEMY_CHARM] = oldItemPrice;
            else delete prices[MASTER_ALCHEMY_CHARM];
            prices[MIRROR] = oldMirrorPrice;
        }
    });
});

/**
 * The totals a strategy quotes are enough to compare two strategies and not enough to go and
 * buy anything. The bill is the same arithmetic said as a list, so what it has to be is
 * *consistent with the totals beside it* — a list that does not reconcile is worse than none.
 */
describe('the material bill a path expects to consume', () => {
    test('a protection row priced from a fallback quote says so instead of passing it off as a price', () => {
        const row = (parts) =>
            buildMaterialBill({ protectionItemHrid: PROTECTION, protectionCount: 3, ...parts }).find(
                (line) => line.kind === 'protection'
            );

        expect(row({ protectionUnitPrice: 900, protectionPartial: true })).toMatchObject({
            unitPrice: 900,
            totalCost: 2700,
            partial: true,
        });
        // No price at all: the row is flagged, not left looking like three free protections
        expect(row({ protectionUnitPrice: 0, protectionPartial: true })).toMatchObject({ unitPrice: 0, partial: true });
        expect(row({ protectionUnitPrice: 900 }).partial).toBeUndefined();
    });

    /**
     * @param {Array<Object>} bill - A material bill
     * @param {string} kind - Which line kind to total
     * @returns {number} What those lines cost between them
     */
    const spentOn = (bill, kind) =>
        bill.filter((line) => line.kind === kind).reduce((sum, line) => sum + line.totalCost, 0);

    test('a traditional path bills the materials the total already charged for', () => {
        // Only the un-mirrored levels: a mirror plan reports materialCost 0 because its whole
        // cost is folded into the items it consumes, and its bill is checked separately below
        let checked = 0;
        for (let level = 1; level <= 10; level++) {
            const strategy = calculateEnhancementPath(ITEM, level, enhancingConfig).optimalStrategy;
            if (strategy.usedMirror) continue;
            checked += 1;

            expect(spentOn(strategy.materialBill, 'material')).toBeCloseTo(strategy.materialCost, 6);
            expect(spentOn(strategy.materialBill, 'protection')).toBeCloseTo(strategy.protectionCost, 6);
        }
        expect(checked).toBeGreaterThan(0);
    });

    test('the count is attempts times the per-attempt recipe, as an expectation', () => {
        const strategy = calculateEnhancementPath(ITEM, 2, enhancingConfig).optimalStrategy;
        const material = strategy.materialBill.find((line) => line.itemHrid === MATERIAL);

        // One material per attempt, so the count is the expected attempts themselves —
        // fractional, because an expectation is not a number of trips to the marketplace
        expect(material.count).toBeCloseTo(strategy.expectedAttempts, 6);
        expect(material.name).toBe('Test Material');
    });

    test('a mirrored path bills the mirrors and the base copies it combines', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        const strategy = data.optimalStrategy;
        expect(strategy.usedMirror).toBe(true);

        const mirrors = strategy.materialBill.find((line) => line.kind === 'mirror');
        expect(mirrors.itemHrid).toBe(MIRROR);
        expect(mirrors.count).toBe(strategy.mirrorCount);

        // A mirror plan for +8 is several items combined, and the totals-only answer says
        // nothing about that at all — a plan that buys one base item cannot be run
        const base = strategy.materialBill.find((line) => line.kind === 'base');
        expect(base.itemHrid).toBe(ITEM);
        expect(base.count).toBe(strategy.consumedItems.reduce((sum, item) => sum + item.quantity, 0));
    });

    test("a mirrored path's materials scale with its ordinary leaf attempts", () => {
        const strategy = calculateEnhancementPath(ITEM, 8, enhancingConfig).optimalStrategy;
        const material = strategy.materialBill.find((line) => line.itemHrid === MATERIAL);
        const leafAttempts = strategy.consumedItems.reduce((sum, item) => {
            const leaf = calculateEnhancementPath(item.itemHrid, item.level, enhancingConfig).optimalStrategy;
            return sum + item.quantity * leaf.expectedAttempts;
        }, 0);

        // Mirror actions consume a copy instead of one ordinary enhancement recipe.
        expect(strategy.expectedAttempts).toBeCloseTo(leafAttempts + strategy.mirrorCount, 6);
        expect(material.count).toBeCloseTo(leafAttempts, 6);
    });

    test('each bought copy of a mirror plan says how it is built: its own Protect From, attempts and protections', () => {
        const strategy = calculateEnhancementPath(ITEM, 8, enhancingConfig).optimalStrategy;
        expect(strategy.usedMirror).toBe(true);
        for (const item of strategy.consumedItems) {
            const leaf = calculateEnhancementPath(item.itemHrid, item.level, enhancingConfig).optimalStrategy;
            expect(item.attempts).toBeCloseTo(leaf.expectedAttempts, 6);
            expect(item.protectFrom).toBe(leaf.protectFrom);
            expect(item.protections).toBeGreaterThanOrEqual(0);
        }
        const protectionLine = strategy.materialBill.find((line) => line.kind === 'protection');
        const spent = strategy.consumedItems.reduce((sum, item) => sum + item.quantity * item.protections, 0);
        if (protectionLine) expect(protectionLine.count).toBeCloseTo(spent, 6);
        else expect(spent).toBe(0);
    });

    test('every line names something buyable and costs what it says', () => {
        for (let level = 1; level <= 10; level++) {
            const strategy = calculateEnhancementPath(ITEM, level, enhancingConfig).optimalStrategy;
            for (const line of strategy.materialBill) {
                expect(line.itemHrid).toMatch(/^\/items\//);
                expect(line.count).toBeGreaterThan(0);
                expect(line.totalCost).toBeCloseTo(line.count * line.unitPrice, 6);
                expect(['material', 'protection', 'mirror', 'base']).toContain(line.kind);
            }
        }
    });
});

describe('calculateMinimumSellPrice', () => {
    // Costs this size come from a low Enhancing level on high-level gear: adding or taking one coin no longer
    // changes the number, and the one-coin search ran forever and froze the page
    test.each([8.1e15, 1.234e16, 3.3e17, 7.7e20])('ends for a cost of %d', (cost) => {
        const price = calculateMinimumSellPrice(cost, 0, 0, true);
        expect(price / (cost / (1 - MARKET_TAX))).toBeCloseTo(1, 9);
    });

    test('is the total cost plus the target rate for the time spent', () => {
        // one hour at 10M/hr on top of a 5M cost
        expect(calculateMinimumSellPrice(5_000_000, 3600, 10_000_000, false)).toBe(15_000_000);
    });

    test('charges the rate pro rata for part of an hour', () => {
        expect(calculateMinimumSellPrice(5_000_000, 1800, 10_000_000, false)).toBe(10_000_000);
    });

    test('grosses up by the seller tax so the rate survives the sale', () => {
        expect(calculateMinimumSellPrice(5_000_000, 3600, 10_000_000, true)).toBe(15_625_000);
    });

    test('with tax it is the lowest whole price the game pays the breakeven for, floored per unit', () => {
        // floor(104 * 0.96) = 99 but floor(105 * 0.96) = 100, so 100 coins needs a listing at 105
        expect(calculateMinimumSellPrice(100, 0, 0, true)).toBe(105);
        expect(calculateMinimumSellPrice(6, 0, 0, true)).toBe(7);
    });

    test('with no rate or no time it is just the cost', () => {
        expect(calculateMinimumSellPrice(5_000_000, 3600, 0, false)).toBe(5_000_000);
        expect(calculateMinimumSellPrice(5_000_000, 0, 10_000_000, false)).toBe(5_000_000);
    });
});

describe('buildEnhancementTooltipHTML — a mirrored copy only somebody bids for', () => {
    /** The Ask and Bid cells of the breakdown's row for the plan's dearest consumed copy */
    const cells = (quote) => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        const item = data.optimalStrategy.consumedItems.filter((i) => i.level > 0 && i.quantity > 0)[0];
        enhancedPrices[`${ITEM}::${item.level}`] = quote;
        const row = buildEnhancementTooltipHTML(data)
            .split('<tr>')
            .find((part) => part.includes(`Test Sword +${item.level}</td>`));
        const [, , ask, bid] = [...row.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((match) => match[1]);
        return { ask, bid, made: formatLargeNumber(item.costEach) };
    };

    test('the Ask column shows what the copy costs to make, and the Bid column the bid', () => {
        const { ask, bid, made } = cells({ ask: -1, bid: 7 });
        expect(ask).toBe(made);
        expect(bid).toBe('7');
    });

    test('a listed copy still shows its ask, and fills an empty Bid column', () => {
        expect(cells({ ask: 55, bid: 7 })).toMatchObject({ ask: '55', bid: '7' });
        expect(cells({ ask: 55, bid: -1 })).toMatchObject({ ask: '55', bid: '55' });
    });
});

describe('buildEnhancementTooltipHTML — minimum sell price', () => {
    const html = (level = 1) => buildEnhancementTooltipHTML(calculateEnhancementPath(ITEM, level, enhancingConfig));

    test('is absent until a rate is configured', () => {
        expect(html()).not.toContain('Minimum sell');
    });

    test('appears once a rate is set, and reads the rate as a text setting', () => {
        // The rate lives under .value — read through getSetting() it would be `false`,
        // parse to 0, and the row would never render however much the user typed.
        settings.values.itemTooltip_enhancingHourlyRate = '50m';

        const out = html();

        expect(out).toContain('Your rate: 50.0M/hr');
        expect(out).toContain('Minimum sell');
    });

    test('a blank or zero rate keeps the row hidden', () => {
        settings.values.itemTooltip_enhancingHourlyRate = '';
        expect(html()).not.toContain('Minimum sell');

        settings.values.itemTooltip_enhancingHourlyRate = '0';
        expect(html()).not.toContain('Minimum sell');
    });

    test('the tax option raises the minimum it asks for', () => {
        settings.values.itemTooltip_enhancingHourlyRate = '50m';
        const withoutTax = html();
        settings.checkboxes.itemTooltip_enhancingHourlyRateTax = true;
        const withTax = html();

        expect(withTax).not.toBe(withoutTax);
        expect(withTax).toContain('Minimum sell');
    });

    test('the row is priced off a mirrored plan too, not left at zero', () => {
        settings.values.itemTooltip_enhancingHourlyRate = '50m';
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        expect(data.optimalStrategy.usedMirror).toBe(true);

        const out = buildEnhancementTooltipHTML(data);
        const minimum = out.match(/Minimum sell: <span[^>]*>([^<]+)<\/span>/)?.[1];

        // A mirrored path leaves totalAsk populated by the consumed-item rows; if the
        // hoisting were wrong this would read 0
        expect(minimum).toBeTruthy();
        expect(minimum).not.toBe('0');
    });

    test('distinguishes nearby billion-scale rates instead of rounding them all to the same label', () => {
        settings.values.itemTooltip_enhancingHourlyRate = '1200000000';
        const html1200m = html();

        settings.values.itemTooltip_enhancingHourlyRate = '1250000000';
        const html1250m = html();

        settings.values.itemTooltip_enhancingHourlyRate = '1290000000';
        const html1290m = html();

        expect(html1200m).toContain('Your rate: 1.20B/hr');
        expect(html1250m).toContain('Your rate: 1.25B/hr');
        expect(html1290m).toContain('Your rate: 1.29B/hr');
    });
});

describe('the base item, when crafting it is cheaper than buying it', () => {
    const CHEAP = '/items/test_cheap_input';

    /**
     * Make the test sword craftable from one cheap input, so its crafting cost
     * undercuts its market ask.
     * @returns {Function} Undo, for the finally
     */
    function makeItemCraftable() {
        prices[CHEAP] = { ask: 10, bid: 9 };
        gameData.itemDetailMap[CHEAP] = { name: 'Cheap Input' };
        gameData.actionDetailMap = {
            '/actions/crafting/test_sword': {
                type: '/action_types/crafting',
                baseTimeCost: 20e9,
                inputItems: [{ itemHrid: CHEAP, count: 1 }],
                outputItems: [{ itemHrid: ITEM, count: 1 }],
            },
        };
        for (const listener of priceListeners) listener();
        return () => {
            delete prices[CHEAP];
            delete gameData.itemDetailMap[CHEAP];
            gameData.actionDetailMap = {};
            for (const listener of priceListeners) listener();
        };
    }

    test('the setting on, the path pays the crafting cost and says so', () => {
        const undo = makeItemCraftable();
        settings.checkboxes.enhanceSim_baseItemCraftingCost = true;
        try {
            const data = calculateEnhancementPath(ITEM, 1, enhancingConfig);

            expect(data.optimalStrategy.baseAskIsCrafted).toBe(true);
            expect(data.optimalStrategy.baseAskPrice).toBe(10);
            expect(buildEnhancementTooltipHTML(data)).toMatch(/Craft Item<div[^>]*>with no teas<\/div>/);
        } finally {
            undo();
        }
    });

    test('the setting off, the path pays the market price', () => {
        const undo = makeItemCraftable();
        settings.checkboxes.enhanceSim_baseItemCraftingCost = false;
        try {
            const data = calculateEnhancementPath(ITEM, 1, enhancingConfig);

            expect(data.optimalStrategy.baseAskIsCrafted).toBe(false);
            expect(data.optimalStrategy.baseAskPrice).toBe(prices[ITEM].ask);
            expect(buildEnhancementTooltipHTML(data)).not.toContain('Craft Item');
        } finally {
            undo();
        }
    });
});

describe('buildEnhancementTooltipHTML — stats source indicator', () => {
    const withSource = (extra) => ({ ...enhancingConfig, ...extra });
    const html = (params, level = 1) => buildEnhancementTooltipHTML(calculateEnhancementPath(ITEM, level, params));

    test('the header says whose stats produced the numbers', () => {
        expect(html(withSource({ paramsSource: 'auto', manualOverrides: [] }))).toContain('Yours');
    });

    test('pro rates are named on the header, not left to look like your own', () => {
        const out = html(withSource({ paramsSource: 'pro' }));

        expect(out).toContain('Pro');
        expect(out).not.toContain('>Yours');
        // The kit is spelled out underneath, so "Pro" is a claim the tooltip can back up
        expect(out).toContain('Celestial enhancer');
    });

    test('hand-entered parameters are named, with the fields that were edited', () => {
        const out = html(withSource({ paramsSource: 'manual', manualOverrides: ['Enhancing level', 'Tea'] }));

        expect(out).toContain('Manual');
        expect(out).toContain('manual params: Enhancing level, Tea');
    });

    test('the section carries the item and level a redraw needs', () => {
        const out = html(enhancingConfig, 5);

        expect(out).toContain('data-toolasha-enh-section="path"');
        expect(out).toContain(`data-toolasha-enh-item="${ITEM}"`);
        expect(out).toContain('data-toolasha-enh-level="5"');
    });
});

describe('buildEnhancementMilestonesHTML — stats source indicator', () => {
    test('the milestone table names its source too, and is redrawable', () => {
        const out = buildEnhancementMilestonesHTML(ITEM, { ...enhancingConfig, paramsSource: 'auto' });

        expect(out).toContain('Enhancement Milestones');
        expect(out).toContain('Yours');
        expect(out).toContain('data-toolasha-enh-section="milestones"');
    });

    test('pro rates are called pro on the milestone table', () => {
        const out = buildEnhancementMilestonesHTML(ITEM, { ...enhancingConfig, paramsSource: 'pro' });

        expect(out).toContain('Pro');
        expect(out).toContain('Celestial enhancer');
    });
});

describe('milestone costs with an input nobody can price', () => {
    test('a partial bill reads as a floor, a complete one is plain', () => {
        const full = buildEnhancementMilestonesHTML(ITEM, enhancingConfig);
        expect(full).not.toContain('≥');
        expect(full).not.toContain('costs are understated');

        const partial = buildEnhancementMilestonesHTML(PARTLY_PRICED, enhancingConfig);
        expect(partial).toMatch(/≥[\d.,]+[KMB]?<\/td>/);
        expect(partial).toContain('the cost is understated');
    });

    test('a partial bill with nothing priced at all shows a dash, never a bare floor of nothing', () => {
        const out = buildEnhancementMilestonesHTML(ALL_UNPRICED, enhancingConfig);

        expect(out).toContain('Enhancement Milestones');
        expect(out).not.toContain('≥—');
        expect(out).not.toContain('≥');
    });
});

describe('an input nobody can price', () => {
    // A material with no quote contributes 0 to the bill, so the quoted total is an
    // under-quote — and the tooltip colors that total green against the enhanced item's ask,
    // which reads as "enhancing this is profitable". The XP/hr table and the enhancing panel
    // both say when a bill is partial; the tooltip's own tally did not.
    test('the analysis flags the quote as partial', () => {
        expect(calculateEnhancementPath(ITEM, 3, enhancingConfig).pricesPartial).toBe(false);
        expect(calculateEnhancementPath(PARTLY_PRICED, 3, enhancingConfig).pricesPartial).toBe(true);
    });

    test('the tooltip says the costs are understated, and says nothing when they are not', () => {
        const partial = buildEnhancementTooltipHTML(calculateEnhancementPath(PARTLY_PRICED, 3, enhancingConfig));
        expect(partial).toContain('costs are understated');

        const full = buildEnhancementTooltipHTML(calculateEnhancementPath(ITEM, 3, enhancingConfig));
        expect(full).not.toContain('costs are understated');
    });

    test('a chosen input that is itself a partial crafting bill gets the same warning', () => {
        const data = calculateEnhancementPath(ITEM, 3, enhancingConfig);
        expect(buildEnhancementTooltipHTML({ ...data, inputsPartial: false })).not.toContain('costs are understated');
        expect(buildEnhancementTooltipHTML({ ...data, inputsPartial: true })).toContain('costs are understated');
    });
});

describe('calculatePerAttemptMaterialCost', () => {
    test('sums coin line items 1:1 and priced materials at ask, marking hasCost true', () => {
        const result = calculatePerAttemptMaterialCost({
            enhancementCosts: [
                { itemHrid: '/items/coin', count: 5000 },
                { itemHrid: MATERIAL, count: 3 },
            ],
        });

        expect(result.cost).toBe(5000 + 3 * 5000);
        expect(result.hasCost).toBe(true);
        expect(result.costPartial).toBe(false);
    });

    test('flags costPartial when a material has no price, without discarding priced materials', () => {
        const result = calculatePerAttemptMaterialCost({
            enhancementCosts: [
                { itemHrid: MATERIAL, count: 2 },
                { itemHrid: '/items/unpriced_material', count: 1 },
            ],
        });

        expect(result.cost).toBe(10000);
        expect(result.hasCost).toBe(true);
        expect(result.costPartial).toBe(true);
    });

    test('flags costPartial for a craft-priced material whose recipe has an unpriced input', () => {
        gameData.actionDetailMap = {
            '/actions/make_crafted': {
                type: '/action_types/crafting',
                inputItems: [
                    { itemHrid: MATERIAL, count: 1 },
                    { itemHrid: UNPRICED_MATERIAL, count: 1 },
                ],
                outputItems: [{ itemHrid: '/items/crafted_material', count: 1 }],
            },
        };
        try {
            const result = calculatePerAttemptMaterialCost({
                enhancementCosts: [{ itemHrid: '/items/crafted_material', count: 1 }],
            });

            expect(result.hasCost).toBe(true);
            expect(result.costPartial).toBe(true);
        } finally {
            gameData.actionDetailMap = {};
        }
    });

    test('returns a zero-cost, non-partial result when there are no enhancement costs', () => {
        expect(calculatePerAttemptMaterialCost({ enhancementCosts: [] })).toEqual({
            cost: 0,
            hasCost: false,
            costPartial: false,
        });
    });
});

describe('mirroring a refined piece', () => {
    test('the primary lineage is the refined item; every consumed copy is the plain base', () => {
        const data = calculateEnhancementPath(REFINED, 8, enhancingConfig);
        const strategy = data.optimalStrategy;
        expect(strategy.usedMirror).toBe(true);

        const primary = strategy.consumedItems.filter((item) => item.primary);
        const copies = strategy.consumedItems.filter((item) => !item.primary);
        // One refined base is built up the spine; everything combined into it is a copy
        expect(primary.reduce((sum, item) => sum + item.quantity, 0)).toBe(1);
        expect(primary.every((item) => item.itemHrid === REFINED)).toBe(true);
        expect(copies.length).toBeGreaterThan(0);
        expect(copies.every((item) => item.itemHrid === ITEM)).toBe(true);

        // A copy at a level costs the plain item's +0 plus the same climb, not the refined +0
        for (const copy of copies) {
            const refinedAtLevel = strategy.consumedItems.find((i) => i.primary && i.level === copy.level);
            if (refinedAtLevel) expect(copy.costEach).toBeLessThan(refinedAtLevel.costEach);
        }

        // And the bill reconciles: consumed copies + mirrors is the quoted total
        const consumed = strategy.consumedItems.reduce((sum, item) => sum + item.totalCost, 0);
        expect(consumed + strategy.philosopherMirrorCost).toBeCloseTo(strategy.totalCost, 6);

        // The shopping list names both: the one refined base and the plain copies
        const bases = strategy.materialBill.filter((line) => line.kind === 'base');
        expect(bases.find((line) => line.itemHrid === REFINED)?.count).toBe(1);
        expect(bases.find((line) => line.itemHrid === ITEM)?.count).toBe(
            copies.reduce((sum, item) => sum + item.quantity, 0)
        );
    });

    test('a route only feasible with the cheap plain copy is compared at the copy price', () => {
        // Refined +2 plus a plain +1 and a mirror is the cheapest +3. Pricing the +1 as refined
        // (400,000 + 10,000) rejected that route and quoted the dearer traditional one.
        const data = calculateEnhancementPath(REFINED, 3, enhancingConfig);
        const strategy = data.optimalStrategy;
        expect(strategy.usedMirror).toBe(true);
        expect(strategy.totalCost).toBeCloseTo(442651.5747, 3);
        expect(strategy.totalCost).toBeLessThan(strategy.traditionalCost);
        const copies = strategy.consumedItems.filter((item) => !item.primary);
        expect(copies.map((item) => [item.itemHrid, item.level, item.quantity])).toEqual([[ITEM, 1, 1]]);
    });

    test('a refined cape on the "nothing" setting eats plain capes worth 0, and its parts add up', () => {
        // The plain cape has no price but the setting's 0. Its copies were charged at the refined cape's own
        // +0, so the total held several refinement bills nothing on the shopping list accounted for
        const REFINED_CAPE = `${CAPE}_refined`;
        gameData.itemDetailMap[REFINED_CAPE] = { ...gameData.itemDetailMap[CAPE], name: 'Test Cape (Refined)' };
        prices[REFINED_CAPE] = { ask: 400000, bid: 390000 };
        try {
            const strategy = calculateEnhancementPath(REFINED_CAPE, 8, enhancingConfig).optimalStrategy;
            expect(strategy.usedMirror).toBe(true);
            const copies = strategy.consumedItems.filter((item) => !item.primary);
            expect(copies.length).toBeGreaterThan(0);
            const billed = strategy.materialBill.reduce((sum, line) => sum + line.totalCost, 0);
            expect(billed).toBeCloseTo(strategy.totalCost, 4);
            // Only the refined +0 separates it from the plain cape's own route
            const plain = calculateEnhancementPath(CAPE, 8, enhancingConfig).optimalStrategy;
            expect(strategy.totalCost - plain.totalCost).toBeCloseTo(400000, 4);
        } finally {
            delete gameData.itemDetailMap[REFINED_CAPE];
            delete prices[REFINED_CAPE];
        }
    });

    test('says what the primary copy costs inside the total, even when the +0 quote differs', () => {
        // Setting off: level 0 and the base row both read the one guarded price (the bid, 100: the
        // ask is over 1.3x it) while every enhanced row carries the ask (200). Whatever the total
        // holds for the primary copy is what anything taking it back out has to take
        const strategy = calculateEnhancementPath(SPREAD, 8, enhancingConfig).optimalStrategy;
        expect(strategy.usedMirror).toBe(true);

        const traditionalBase = calculateEnhancementPath(SPREAD, 1, enhancingConfig).optimalStrategy.baseCost;
        expect(traditionalBase).toBe(100);
        expect(strategy.materialBill.find((line) => line.kind === 'base').unitPrice).toBe(100);
        expect(strategy.primaryBaseCost).toBe(traditionalBase);
    });

    test('a plain item is unchanged: one item, every leaf the same hrid', () => {
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        expect(data.optimalStrategy.consumedItems.every((item) => item.itemHrid === ITEM)).toBe(true);
        expect(data.optimalStrategy.materialBill.filter((line) => line.kind === 'base')).toHaveLength(1);
    });
});

describe('labeled sides stay true', () => {
    afterEach(() => {
        delete settings.values.profitCalc_pricingMode;
    });

    test('the Ask and Bid columns are the rule forced to each side, whatever the profit mode says', () => {
        settings.values.profitCalc_pricingMode = 'optimistic';
        const row = calculateEnhancementPath(ITEM, 1, enhancingConfig, { priceContext: 'ask' }).optimalStrategy
            .materialBreakdown[0];
        expect(row.unitPrice).toBe(5000);
        expect(row.bidPrice).toBe(4800);
    });

    test('a custom buy price shows in the Ask column and the bid column alike', () => {
        settings.custom[`${MATERIAL}:0:buy`] = 4321;
        const row = calculateEnhancementPath(ITEM, 1, enhancingConfig, { priceContext: 'ask' }).optimalStrategy
            .materialBreakdown[0];
        expect(row.unitPrice).toBe(4321);
    });
});

describe('consumed copies in a mirror plan', () => {
    test('are priced by the shared rule, so a custom price for that level shows in the table', () => {
        settings.values.formatting_precision = '3';
        for (let level = 1; level <= 8; level++) {
            enhancedPrices[`${ITEM}::${level}`] = { ask: 77777, bid: 66666 };
            settings.custom[`${ITEM}:${level}:buy`] = 55555;
        }
        const data = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        expect(data.optimalStrategy.usedMirror).toBe(true);
        const out = buildEnhancementTooltipHTML(data);
        expect(out).toContain('55.555K');
        expect(out).not.toContain('77.777K');
    });
});

describe('which pricing mode the inputs are priced in', () => {
    afterEach(() => {
        delete settings.values.profitCalc_pricingMode;
    });

    test('the profit mode moves the tooltip path; the net-worth context does not', () => {
        const ask = calculateEnhancementPath(ITEM, 1, enhancingConfig).optimalStrategy.materialBreakdown[0].unitPrice;
        expect(ask).toBe(5000);

        settings.values.profitCalc_pricingMode = 'optimistic';
        expect(calculateEnhancementPath(ITEM, 1, enhancingConfig).optimalStrategy.materialBreakdown[0].unitPrice).toBe(
            4800
        );
        // Net worth keeps its own mode: the structure is shared, the profit setting is not
        expect(
            calculateEnhancementPath(ITEM, 1, enhancingConfig, { priceContext: 'networth' }).optimalStrategy
                .materialBreakdown[0].unitPrice
        ).toBe(5000);
    });
});

describe('production cost memo', () => {
    const CRAFTED = '/items/test_crafted';

    test('is served from cache until a price update, then recomputed against the new prices', async () => {
        const { getProductionCost } = await import('./tooltip-enhancement.js');
        gameData.itemDetailMap[CRAFTED] = { name: 'Test Crafted' };
        gameData.actionDetailMap = {
            '/actions/crafting/test_crafted': {
                type: '/action_types/crafting',
                baseTimeCost: 20e9,
                inputItems: [{ itemHrid: MATERIAL, count: 2 }],
                outputItems: [{ itemHrid: CRAFTED, count: 1 }],
            },
        };
        const originalAsk = prices[MATERIAL].ask;
        try {
            expect(getProductionCost(CRAFTED, 'ask')).toBe(2 * originalAsk);

            // The market moves but nobody has said so: the memo still answers
            prices[MATERIAL].ask = originalAsk + 1000;
            expect(getProductionCost(CRAFTED, 'ask')).toBe(2 * originalAsk);

            // A price update invalidates every memo at once, without a sweep
            expect(priceListeners.length).toBeGreaterThan(0);
            for (const listener of priceListeners) listener();
            expect(getProductionCost(CRAFTED, 'ask')).toBe(2 * (originalAsk + 1000));
        } finally {
            prices[MATERIAL].ask = originalAsk;
            for (const listener of priceListeners) listener();
            delete gameData.itemDetailMap[CRAFTED];
            gameData.actionDetailMap = {};
        }
    });
});

/**
 * What a price is when there is not one.
 *
 * Both of these read a missing figure as a number: the cheapest protection came
 * back as 0 when nothing could be priced, which makes protection free to
 * anything that multiplies by it; and a one-sided market book was tested with
 * `bid < 0`, which is never true of a null, so the quote that did exist was
 * thrown away in favour of the vendor price.
 */
describe('a price that is not there', () => {
    test('protection nobody can price comes back as null, not as free', () => {
        const original = { ...prices[PROTECTION] };
        const originalItem = { ...prices[ITEM] };
        delete prices[PROTECTION];
        delete prices[ITEM];

        try {
            const result = getCheapestProtectionPrice(ITEM);
            expect(result.price).toBe(null);
            expect(result.itemHrid).toBe(null);
        } finally {
            prices[PROTECTION] = original;
            prices[ITEM] = originalItem;
        }
    });

    test('a priced option still comes back as a number', () => {
        expect(getCheapestProtectionPrice(ITEM).price).toBeGreaterThan(0);
    });

    test('a bid-only book is read at the bid rather than the vendor price', () => {
        const original = { ...prices[MATERIAL] };
        prices[MATERIAL] = { ask: null, bid: 4800 };

        try {
            // The vendor sell price is 100; the fallback would have picked it
            expect(getRealisticBaseItemPrice(MATERIAL, 'ask')).toBe(4800);
        } finally {
            prices[MATERIAL] = original;
        }
    });

    test('an ask-only book is read at the ask on the bid side too', () => {
        const original = { ...prices[MATERIAL] };
        prices[MATERIAL] = { ask: 5000, bid: null };

        try {
            expect(getRealisticBaseItemPrice(MATERIAL, 'bid')).toBe(5000);
        } finally {
            prices[MATERIAL] = original;
        }
    });
});

describe('enhancement tooltip prices follow the number-format precision setting', () => {
    test('breakdown ask/bid cells use the configured precision, not a fixed one', () => {
        settings.values.formatting_precision = '3';
        const out = buildEnhancementTooltipHTML(calculateEnhancementPath(ITEM, 1, enhancingConfig));

        // The material row's ask (5,000) and bid (4,800) at three decimals
        expect(out).toContain('5.000K');
        expect(out).toContain('4.800K');
    });

    test('milestone ask/bid cells use the configured precision', () => {
        settings.values.formatting_precision = '3';
        settings.checkboxes.itemTooltip_prices = true;
        enhancedPrices[`${ITEM}::5`] = { ask: 123456, bid: 120000 };
        try {
            const out = buildEnhancementMilestonesHTML(ITEM, enhancingConfig);
            expect(out).toContain('123.456K');
        } finally {
            delete enhancedPrices[`${ITEM}::5`];
        }
    });
});

describe('an untradable cape whose base nothing prices', () => {
    test('on "nothing" the base is an assumed zero: the run is its materials, still flagged as a floor', () => {
        const path = calculateEnhancementPath(CAPE, 3, enhancingConfig);

        expect(path.optimalStrategy.baseCost).toBe(0);
        expect(path.optimalStrategy.totalCost).toBeGreaterThan(0);
        // Unchanged for the tooltip: it still warns that a cost is understated
        expect(path.pricesPartial).toBe(true);
        expect(path.pricesPartialOnlyByAssumedBase).toBe(true);
        expect(path.inputsPartial).toBe(true);
    });

    test('on the mirror setting the base is the Mirror of Protection price and nothing is partial', () => {
        settings.values.untradableCapeBaseValue = 'mirror';
        const zero = calculateEnhancementPath(CAPE, 3, enhancingConfig);
        settings.values.untradableCapeBaseValue = 'zero';
        const withZero = calculateEnhancementPath(CAPE, 3, enhancingConfig);

        expect(zero.optimalStrategy.baseCost).toBe(prices[PROTECTION].ask);
        expect(zero.pricesPartial).toBe(false);
        expect(zero.pricesPartialOnlyByAssumedBase).toBe(false);
        expect(zero.inputsPartial).toBe(false);
        // At least the base cape itself is paid for; a plan that mirrors buys further copies of it
        expect(zero.optimalStrategy.totalCost - withZero.optimalStrategy.totalCost).toBeGreaterThanOrEqual(
            prices[PROTECTION].ask - 1e-6
        );
    });

    test('an unpriced material is not excused by the assumed base', () => {
        const path = calculateEnhancementPath(UNPRICED_CAPE, 3, enhancingConfig);

        expect(path.pricesPartial).toBe(true);
        expect(path.pricesPartialOnlyByAssumedBase).toBe(false);
    });

    test('an ordinary unpriced base is not an assumption', () => {
        gameData.itemDetailMap['/items/test_unlisted_sword'] = {
            name: 'Unlisted Sword',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
        };

        const path = calculateEnhancementPath('/items/test_unlisted_sword', 3, enhancingConfig);

        expect(path.pricesPartial).toBe(true);
        expect(path.pricesPartialOnlyByAssumedBase).toBe(false);
    });
});

describe('calculateEnhancementPath with the Conservation and Epiphany talisman Specials', () => {
    const route = (config, level) => calculateEnhancementPath(ITEM, level, config);
    const saved = { ...prices };
    afterEach(() => Object.assign(prices, saved));
    // A level whose cheapest plan is traditional and spends protections, so there is something to keep: protection
    // cheap and the mirror dear, so a traditional route that protects is the cheapest
    const protectedLevel = () => {
        prices[PROTECTION] = { ask: 3000, bid: 2800 };
        prices[MIRROR] = { ask: 900000000, bid: 800000000 };
        for (let level = 2; level <= 14; level++) {
            const strategy = route(enhancingConfig, level)?.optimalStrategy;
            if (strategy && !strategy.usedMirror && strategy.protectionCount > 0) return level;
        }
        return null;
    };

    test('Conservation thins the protection bill; the attempts, materials and base are unchanged', () => {
        const level = protectedLevel();
        expect(level).not.toBeNull();
        const plain = route(enhancingConfig, level).optimalStrategy;
        const kept = route({ ...enhancingConfig, conservation: 0.1 }, level).optimalStrategy;
        expect(kept.protectFrom).toBe(plain.protectFrom);
        expect(kept.protectionCount).toBeCloseTo(plain.protectionCount * 0.9, 9);
        expect(kept.protectionCost).toBeCloseTo(plain.protectionCost * 0.9, 4);
        expect(kept.expectedAttempts).toBe(plain.expectedAttempts);
        expect(kept.materialCost).toBe(plain.materialCost);
        expect(kept.baseCost).toBe(plain.baseCost);
        expect(kept.totalCost).toBeLessThan(plain.totalCost);
    });

    test('no talisman (0 or absent) quotes exactly what it quoted before', () => {
        const level = protectedLevel();
        const plain = route(enhancingConfig, level).optimalStrategy;
        expect(route({ ...enhancingConfig, conservation: 0, epiphany: 0 }, level).optimalStrategy).toEqual(plain);
    });

    test('Epiphany scales the route XP, and not the cost', () => {
        const level = protectedLevel();
        const plain = route(enhancingConfig, level);
        const lucky = route({ ...enhancingConfig, epiphany: 0.04 }, level);
        expect(lucky.totalExpectedXP).toBeCloseTo(plain.totalExpectedXP * 1.04, -1);
        expect(lucky.xpPerHour / plain.xpPerHour).toBeCloseTo(1.04, 3);
        expect(lucky.optimalStrategy.totalCost).toBe(plain.optimalStrategy.totalCost);
    });

    test('a mirror plan spends no protections for Conservation to keep and still gets the Epiphany XP', () => {
        Object.assign(prices, saved);
        const plain = route(enhancingConfig, 8);
        const lucky = route({ ...enhancingConfig, conservation: 0.08, epiphany: 0.02 }, 8);
        expect(plain.optimalStrategy.usedMirror).toBe(true);
        expect(lucky.xpPerHour / plain.xpPerHour).toBeCloseTo(1.02, 3);
        expect(lucky.optimalStrategy.mirrorCount).toBe(plain.optimalStrategy.mirrorCount);
    });
});

describe('enhancementRouteCandidates', () => {
    test('a protection-only level lists every strategy, and the cheapest is the path the tooltip shows', () => {
        const level = 2;
        const path = calculateEnhancementPath(ITEM, level, enhancingConfig);
        expect(path.optimalStrategy.usedMirror).toBe(false);
        const { candidates, pricesPartial } = enhancementRouteCandidates(ITEM, level, enhancingConfig);
        expect(pricesPartial).toBe(false);
        expect(candidates.length).toBeGreaterThan(1);
        expect(candidates.every((c) => c.kind === 'protection' && c.hours > 0 && c.totalCost > 0)).toBe(true);
        expect(candidates.some((c) => c.protectFrom === 0)).toBe(true);
        const cheapest = candidates.reduce((best, c) => (c.totalCost < best.totalCost ? c : best));
        expect(cheapest.totalCost).toBe(path.optimalStrategy.totalCost);
        expect(cheapest.totalTime).toBe(path.optimalStrategy.totalTime);
        expect(cheapest.protectFrom).toBe(path.optimalStrategy.protectFrom);
        // Exp comes from the tooltip's own tables: the cheapest route's rate is the path's rate
        expect(cheapest.expectedXp / cheapest.hours).toBeCloseTo(path.xpPerHour, -1);
    });

    test('a mirror level adds the mirror plan, carrying its mirrors and where it starts', () => {
        const level = 8;
        const path = calculateEnhancementPath(ITEM, level, enhancingConfig);
        expect(path.optimalStrategy.usedMirror).toBe(true);
        const { candidates } = enhancementRouteCandidates(ITEM, level, enhancingConfig);
        // The chosen plan comes first, ahead of the other switch levels
        const mirror = candidates.filter((c) => c.kind === 'mirror');
        expect(mirror[0].totalCost).toBe(path.optimalStrategy.totalCost);
        expect(mirror[0].mirrors).toBe(path.optimalStrategy.mirrorCount);
        expect(mirror[0].mirrorFromLevel).toBe(path.optimalStrategy.mirrorStartLevel);
        expect(mirror[0].expectedXp).toBe(path.totalExpectedXP);
        // The mirror plan is the cheapest route here, and the protection routes are still listed
        expect(Math.min(...candidates.map((c) => c.totalCost))).toBe(mirror[0].totalCost);
        expect(candidates.some((c) => c.kind === 'protection')).toBe(true);
    });

    test('an unpriced material leaves no candidate rather than a free one', () => {
        const result = enhancementRouteCandidates(PARTLY_PRICED, 3, enhancingConfig);
        expect(result).toEqual({ candidates: [], pricesPartial: true });
    });

    test('no route for an item that cannot be enhanced or a level out of range', () => {
        expect(enhancementRouteCandidates(MATERIAL, 3, enhancingConfig)).toBeNull();
        expect(enhancementRouteCandidates(ITEM, 21, enhancingConfig)).toBeNull();
    });

    test('asking for the candidates does not change what the path returns', () => {
        const before = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        enhancementRouteCandidates(ITEM, 8, enhancingConfig);
        const after = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        expect(after.optimalStrategy.totalCost).toBe(before.optimalStrategy.totalCost);
        expect(after.optimalStrategy.totalTime).toBe(before.optimalStrategy.totalTime);
        expect(after.xpPerHour).toBe(before.xpPerHour);
    });
});

describe('enhancementRouteCandidates: a mirror plan for every switch level', () => {
    const LEVEL = 10;
    const setMirror = (ask) => {
        prices[MIRROR] = ask === null ? undefined : { ask, bid: ask };
    };
    let releaseItem = null;
    afterEach(() => {
        prices[MIRROR] = { ask: 2000, bid: 1900 };
        releaseItem?.();
        releaseItem = null;
    });
    // What the order-book column weighs: profit per hour at a sale price, after tax
    const perHour = (c, price) => (price * (1 - MARKET_TAX) - c.totalCost) / c.hours;
    const bestAt = (candidates, price) =>
        candidates
            .filter((c) => price * (1 - MARKET_TAX) > c.totalCost)
            .reduce((best, c) => (!best || perHour(c, price) > perHour(best, price) ? c : best), null);

    test('a dearer, faster mirror plan is a candidate and wins at a high price, while the cheapest keeps a low one', () => {
        // A dear mirror: the path finds a protection route cheapest, and every mirror plan costs more
        setMirror(400_000);
        const path = calculateEnhancementPath(ITEM, LEVEL, enhancingConfig);
        expect(path.optimalStrategy.usedMirror).toBe(false);
        const { candidates } = enhancementRouteCandidates(ITEM, LEVEL, enhancingConfig);
        const mirrors = candidates.filter((c) => c.kind === 'mirror' && !c.copyProtectFroms);
        // One plan per switch level from +3 to the target, none repeated
        expect(mirrors.map((c) => c.mirrorFromLevel).sort((x, y) => x - y)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
        const cheapest = candidates.reduce((best, c) => (c.totalCost < best.totalCost ? c : best));
        expect(cheapest.totalCost).toBe(path.optimalStrategy.totalCost);

        const rich = bestAt(candidates, 50_000_000);
        expect(rich.kind).toBe('mirror');
        expect(rich.totalCost).toBeGreaterThan(cheapest.totalCost);
        expect(rich.hours).toBeLessThan(cheapest.hours);
        // Barely above the cheapest plan's cost, no faster plan makes a profit and the cheapest stays
        const thin = bestAt(candidates, cheapest.totalCost / (1 - MARKET_TAX) + 1);
        expect(thin.totalCost).toBe(cheapest.totalCost);
    });

    test('the chosen mirror plan is not listed twice, and the path itself does not change', () => {
        setMirror(100_000);
        const before = calculateEnhancementPath(ITEM, LEVEL, enhancingConfig);
        expect(before.optimalStrategy.usedMirror).toBe(true);
        const { candidates } = enhancementRouteCandidates(ITEM, LEVEL, enhancingConfig);
        const mirrors = candidates.filter((c) => c.kind === 'mirror' && !c.copyProtectFroms);
        const from = mirrors.map((c) => c.mirrorFromLevel);
        expect(new Set(from).size).toBe(from.length);
        expect(mirrors[0].totalCost).toBe(before.optimalStrategy.totalCost);
        expect(mirrors[0].mirrorFromLevel).toBe(before.optimalStrategy.mirrorStartLevel);
        const after = calculateEnhancementPath(ITEM, LEVEL, enhancingConfig);
        expect(after).toEqual(before);
        // The alternatives are asked for, never part of an ordinary path
        expect(after.mirrorAlternatives).toBeUndefined();
        const cheapest = candidates.reduce((best, c) => (c.totalCost < best.totalCost ? c : best));
        expect(cheapest.totalCost).toBe(before.optimalStrategy.totalCost);
        // A low price keeps the cheapest, the chosen plan
        expect(bestAt(candidates, 3_500_000).totalCost).toBe(cheapest.totalCost);
        // A forced plan prices the same recursion: its bill adds up to its total
        const forced = calculateEnhancementPath(ITEM, LEVEL, enhancingConfig, { mirrorAlternatives: true });
        for (const alternative of forced.mirrorAlternatives) {
            const strategy = alternative.strategy;
            const consumed = strategy.consumedItems.reduce((sum, item) => sum + item.totalCost, 0);
            expect(consumed + strategy.philosopherMirrorCost).toBeCloseTo(strategy.totalCost, 6);
        }
    });

    test('a mirror plan also comes with its copies built quicker for more gold, never slower and never cheaper', () => {
        setMirror(400_000);
        // A dear copy of the item to protect with: the cheapest copies protect late or never, the quick ones early
        const savedItem = prices[ITEM];
        releaseItem = () => (prices[ITEM] = savedItem);
        prices[ITEM] = { ask: 60_000, bid: 59_000 };
        const { candidates } = enhancementRouteCandidates(ITEM, LEVEL, enhancingConfig);
        const mirrors = candidates.filter((c) => c.kind === 'mirror' && c.mirrorSwitchLevel === 8);
        const [plain, ...quicker] = mirrors;
        expect(plain.copyProtectFroms).toBeUndefined();
        expect(quicker.length).toBeGreaterThan(0);
        // Switching at +8 combines +6 and +7 copies: +10 is 3 of the +7 and 2 of the +6, and 4 mirrors
        const built = (level, protectFrom) =>
            enhancementRouteCandidates(ITEM, level, enhancingConfig).candidates.find(
                (c) => c.kind === 'protection' && c.protectFrom === protectFrom
            );
        let last = plain;
        for (const plan of quicker) {
            expect(Object.keys(plan.copyProtectFroms)).toEqual(['6', '7']);
            const six = built(6, plan.copyProtectFroms[6]);
            const seven = built(7, plan.copyProtectFroms[7]);
            expect(plan.totalCost).toBeCloseTo(2 * six.totalCost + 3 * seven.totalCost + 4 * 400_000, 2);
            const attempts = 2 * six.attempts + 3 * seven.attempts + 4;
            expect(plan.attempts).toBeCloseTo(attempts, 6);
            expect(plan.totalTime).toBeCloseTo((attempts * six.totalTime) / six.attempts, 4);
            expect(plan.protections).toBeCloseTo(2 * six.protections + 3 * seven.protections, 6);
            expect(plan.totalCost).toBeGreaterThanOrEqual(last.totalCost);
            expect(plan.totalTime).toBeLessThan(last.totalTime);
            last = plan;
        }
        // At a price high enough, building the copies quicker is the better hour
        const rich = perHour(last, 500_000_000);
        expect(rich).toBeGreaterThan(perHour(plain, 500_000_000));
    });

    test('a mirror nobody prices makes no mirror plan, never a free one', () => {
        setMirror(null);
        const { candidates } = enhancementRouteCandidates(ITEM, LEVEL, enhancingConfig);
        expect(candidates.length).toBeGreaterThan(0);
        expect(candidates.some((c) => c.kind === 'mirror')).toBe(false);
    });

    test('an unpriced material leaves no mirror plan either', () => {
        expect(enhancementRouteCandidates(PARTLY_PRICED, LEVEL, enhancingConfig)).toEqual({
            candidates: [],
            pricesPartial: true,
        });
    });

    test('the pro bench gets its own mirror plans', () => {
        setMirror(400_000);
        const mine = enhancementRouteCandidates(ITEM, LEVEL, enhancingConfig).candidates;
        const pro = enhancementRouteCandidates(ITEM, LEVEL, {
            ...enhancingConfig,
            enhancingLevel: 130,
            speedBonus: 0.5,
            paramsSource: 'pro',
        }).candidates;
        const pick = (list) => list.find((c) => c.kind === 'mirror' && c.mirrorFromLevel === 5);
        expect(pick(pro).hours).toBeLessThan(pick(mine).hours);
        expect(pick(pro).totalCost).not.toBe(pick(mine).totalCost);
    });

    test('a refined piece is mirrored with plain copies in every plan', () => {
        setMirror(400_000);
        const { candidates } = enhancementRouteCandidates(REFINED, LEVEL, enhancingConfig);
        const mirrors = candidates.filter((c) => c.kind === 'mirror');
        expect(mirrors.length).toBeGreaterThan(1);
        expect(mirrors.every((c) => c.totalCost > 0 && c.hours > 0)).toBe(true);
    });
});

describe('compareProtectionCosts: a chosen protection against the best plan, on one cost model', () => {
    test("the player's own pick at the plan's own level costs what the path quotes for it", () => {
        const strategy = calculateEnhancementPath(ITEM, 2, enhancingConfig).optimalStrategy;
        expect(strategy.usedMirror).toBe(false);
        const compared = compareProtectionCosts(ITEM, 2, enhancingConfig, {
            protectFrom: strategy.protectFrom,
            protectionItemHrid: strategy.protectionItemHrid || PROTECTION,
        });
        expect(compared.best.kind).toBe('single');
        expect(compared.best.cost).toBeCloseTo(strategy.totalCost, 4);
        if (strategy.protectFrom >= 2) expect(compared.own.cost).toBeCloseTo(strategy.totalCost, 4);
        expect(compared.own.unpriced).toBe(false);
    });

    test('a worse pick costs more than the best, and a mirror route is the best when the path chose one', () => {
        const path = calculateEnhancementPath(ITEM, 8, enhancingConfig);
        expect(path.optimalStrategy.usedMirror).toBe(true);
        const compared = compareProtectionCosts(ITEM, 8, enhancingConfig, {
            protectFrom: 8,
            protectionItemHrid: PROTECTION,
        });
        expect(compared.best.kind).toBe('mirror');
        expect(compared.best.cost).toBeCloseTo(path.optimalStrategy.totalCost, 4);
        expect(compared.own.cost).toBeGreaterThan(compared.best.cost);
    });

    test('from a higher level there is no mirror route and no base item to buy', () => {
        const fresh = compareProtectionCosts(ITEM, 8, enhancingConfig, {
            protectFrom: 2,
            protectionItemHrid: PROTECTION,
        });
        const held = compareProtectionCosts(ITEM, 8, enhancingConfig, {
            startLevel: 3,
            protectFrom: 2,
            protectionItemHrid: PROTECTION,
        });
        expect(held.best.kind).toBe('single');
        expect(held.own.cost).toBeLessThan(fresh.own.cost);
    });

    test('a protection item nobody prices is unpriced, never free', () => {
        const compared = compareProtectionCosts(ITEM, 8, enhancingConfig, {
            protectFrom: 3,
            protectionItemHrid: '/items/unpriced_guard',
        });
        expect(compared.own.unpriced).toBe(true);
    });
});

describe('buildEnhancementTooltipHTML: the Count total of a recipe that costs coins', () => {
    test('counts items only, not the coin amount', () => {
        const data = calculateEnhancementPath(MASTER_ALCHEMY_CHARM, 1, enhancingConfig);
        const materials = data.optimalStrategy.materialBreakdown;
        const coins = materials.find((row) => row.itemHrid === '/items/coin');
        expect(coins.totalQuantity).toBeGreaterThan(1000);
        const items = materials
            .filter((row) => row !== coins)
            .reduce((sum, row) => sum + row.totalQuantity, 1 + (data.optimalStrategy.protectionCount || 0));

        const out = buildEnhancementTooltipHTML(data);
        const total = out.match(/>Total<\/td><td[^>]*>([^<]*)<\/td>/)?.[1];

        expect(total).toBe(formatKMB(items));
    });
});
