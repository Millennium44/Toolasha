/** @vitest-environment happy-dom */
/**
 * Tooltip prices — the routing of a popper by the shared tooltip observer's
 * classification (item / collection / ability / other) and the per-item
 * dedupe on top of it. The price, profit and enhancement maths live in their
 * own modules and are mocked away here.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

const observerState = vi.hoisted(() => ({ handler: null }));
const settings = vi.hoisted(() => ({
    hideInEnhanceSelector: false,
    loadoutMarksEnabled: true,
    selfUseAlchemy: false,
    multiAction: true,
    capeMode: undefined,
    keepChip: true,
    markMeaning: 'keep',
    insteadOfBuying: false,
    insteadOfSelling: false,
    insteadHeadline: undefined,
    goldRate: 0,
    patientTickBuy: false,
    patientTickSell: false,
    expectedValueRow: true,
    pricingMode: undefined,
    subMaterials: true,
    flat: false,
}));
/** Crafting planner stand-in and direct-material prices for the Best plan row */
const planState = vi.hoisted(() => ({ planner: null, prices: {} }));
const characterState = vi.hoisted(() => ({ data: null }));
const alchemyState = vi.hoisted(() => ({
    profits: {},
    candidates: {},
    decompose: {},
    /** What calculateAllProfits answers when asked to follow the sell-tax switch (null: same as `profits`) */
    honoredProfits: null,
    /** The options each calculateAllProfits call carried */
    allProfitsCalls: [],
    /** The equipped-setup transmute the calculator answers (null: same as `profits.transmute`) */
    liveTransmute: null,
    transmuteCalls: [],
}));
/** What the alchemy panel's retransmute helper answers, and the plain results it was asked about */
const retState = vi.hoisted(() => ({ result: { status: 'noFigure' }, calls: [] }));
const openableState = vi.hoisted(() => ({ drops: {} }));
const gatheringState = vi.hoisted(() => ({ actionDetailMap: {}, profitData: null, options: [] }));
/** Items the market cannot price, and the shop-conversion value (if any) for each */
const priceState = vi.hoisted(() => ({ unpriced: new Set(), shop: {}, shopSides: [], sided: {}, info: {} }));
/** The sales tax the after-tax figures take (0 keeps the older arithmetic readable) */
const taxState = vi.hoisted(() => ({ rate: 0 }));
/** The character's self-use keep list */
const evState = vi.hoisted(() => ({ estimated: 0, firm: null }));
const keepState = vi.hoisted(() => ({ kept: new Set() }));
/** What the craft-instead-of-selling lookup answers */
const craftState = vi.hoisted(() => ({ pending: false, routes: [], settled: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (id) => {
            if (id === 'skillbook') return settings.skillbook ?? true;
            if (id === 'ironCow_enabled') return false;
            if (id === 'itemTooltip_hideInEnhanceSelector') return settings.hideInEnhanceSelector;
            if (id === 'itemTooltip_loadoutMarks') return settings.loadoutMarksEnabled;
            if (id === 'itemTooltip_selfUseAlchemy') return settings.selfUseAlchemy;
            if (id === 'itemTooltip_multiActionProfit') return settings.multiAction;
            if (id === 'alchemy_retransmute') return settings.retransmute ?? true;
            if (id === 'itemTooltip_selfUseKeepChip') return settings.keepChip;
            if (id === 'itemTooltip_alchemyInsteadOfBuying') return settings.insteadOfBuying;
            if (id === 'itemTooltip_alchemyInsteadOfSelling') return settings.insteadOfSelling;
            if (id === 'itemTooltip_craftInsteadOfSelling') return settings.craftInsteadOfSelling ?? false;
            if (id === 'actionPanel_craftingPlanGoldPerHour') return settings.goldRate;
            if (id === 'itemTooltip_expectedValue') return settings.expectedValueRow;
            if (id === 'itemTooltip_gathering') return settings.gathering ?? true;
            if (id === 'itemTooltip_craftCostSubMaterials') return settings.subMaterials;
            if (id === 'itemTooltip_detailedProfitFlat') return settings.flat;
            if (id === 'actionPanel_craftingPlanBuyIntermediates') return false;
            if (id === 'actionPanel_craftingPlanNoProcessing') return false;
            if (id === 'profitCalc_excludeSellTax') return settings.excludeSellTax ?? true;
            if (id === 'itemTooltip_detailedProfit') return settings.detailedProfit ?? true;
            return true;
        },
        getSettingValue: (id, fallback) => {
            if (id === 'profitCalc_patientTickBuy') return settings.patientTickBuy;
            if (id === 'profitCalc_patientTickSell') return settings.patientTickSell;
            if (id === 'selfUse_markMeaning') return settings.markMeaning;
            if (id === 'itemTooltip_alchemyInsteadHeadline') return settings.insteadHeadline ?? fallback;
            if (id === 'profitCalc_pricingMode') return settings.pricingMode ?? fallback;
            if (id === 'untradableCapeBaseValue') return settings.capeMode ?? fallback;
            return fallback;
        },
        onSettingChange: (id, cb) => {
            (settings.listeners ||= {})[id] = [...(settings.listeners?.[id] || []), cb];
            return () => {
                settings.listeners[id] = settings.listeners[id].filter((c) => c !== cb);
            };
        },
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TEXT_SECONDARY: '#999',
        COLOR_TOOLTIP_PROFIT: '#0f0',
        COLOR_TOOLTIP_LOSS: '#f00',
        COLOR_BORDER: '#444',
    },
}));
vi.mock('./craft-instead-of-selling.js', () => ({
    CRAFT_SELLING_SETTING: 'itemTooltip_craftInsteadOfSelling',
    MIN_BUYER_PERCENT: 70,
    liveCraftRoutes: () => ({ pending: craftState.pending, routes: craftState.routes }),
    settleCraftRoutes: async () => craftState.settled,
    clearCraftSellCache: () => {},
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const itemDetailMap = {
        '/items/apple': { name: 'Apple' },
        '/items/cheese': { name: 'Cheese' },
        '/items/small_treasure_chest': { name: 'Small Treasure Chest', isOpenable: true },
        '/items/labyrinth_token': { name: 'Labyrinth Token' },
        // A scroll decomposes into untradeable Labyrinth Tokens, which only a shop conversion prices
        '/items/seal_of_gathering': {
            name: 'Seal of Gathering',
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 20 }] },
        },
        '/items/griffin_bulwark': { name: 'Griffin Bulwark', equipmentDetail: {} },
        '/items/wisdom_tea': { name: 'Wisdom Tea', consumableDetail: {} },
        '/items/cheese_sword': {
            name: 'Cheese Sword',
            equipmentDetail: {},
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/cheese', count: 18 }] },
        },
        // An ability book transmutes into other books, or comes back as itself
        '/items/vampirism': {
            name: 'Vampirism',
            alchemyDetail: {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/frenzy', dropRate: 0.3, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/puncture', dropRate: 0.3, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/vampirism', dropRate: 0.4, minCount: 1, maxCount: 1 },
                ],
            },
        },
        '/items/frenzy': { name: 'Frenzy', abilityBookDetail: { experienceGain: 10 } },
        // A refined cape as the game sends it: untradable, back slot, itself and a Philosopher's Stone
        '/items/gatherer_cape_refined': {
            name: 'Gatherer Cape (Refined)',
            equipmentDetail: { type: '/equipment_types/back' },
            alchemyDetail: {
                isCoinifiable: true,
                decomposeItems: [
                    { itemHrid: '/items/labyrinth_refinement_shard', count: 100 },
                    { itemHrid: '/items/gatherer_cape', count: 1 },
                ],
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/gatherer_cape_refined', dropRate: 0.9, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/philosophers_stone', dropRate: 0.1, minCount: 1, maxCount: 1 },
                ],
            },
        },
        // An unrefined cape: untradable, back slot, the other three capes at 0.25 each and no stone
        '/items/gatherer_cape': {
            name: 'Gatherer Cape',
            equipmentDetail: { type: '/equipment_types/back' },
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: ['artificer', 'chance', 'culinary'].map((name) => ({
                    itemHrid: `/items/${name}_cape`,
                    dropRate: 0.25,
                    minCount: 1,
                    maxCount: 1,
                })),
            },
        },
        '/items/seal_of_wisdom': {
            name: 'Scroll of Wisdom',
            categoryHrid: '/item_categories/scroll',
            scrollDetail: { personalBuffTypeHrid: '/personal_buff_types/wisdom' },
        },
        '/items/seal_of_mystery': {
            name: 'Scroll of Mystery',
            categoryHrid: '/item_categories/scroll',
            scrollDetail: { personalBuffTypeHrid: '/personal_buff_types/mystery' },
        },
        '/items/puncture': { name: 'Puncture' },
        // Curd has more alchemy sources than one hover works out itself
        '/items/curd': { name: 'Curd' },
        ...Object.fromEntries(
            [1, 2, 3, 4, 5, 6].map((i) => [
                `/items/curd_knife_${i}`,
                {
                    name: `Curd Knife ${i}`,
                    alchemyDetail: { decomposeItems: [{ itemHrid: '/items/curd', count: 10 }] },
                },
            ])
        ),
        // Gear that decomposes into more gear, for the chain
        '/items/twin_sword': {
            name: 'Twin Sword',
            equipmentDetail: {},
            alchemyDetail: {
                decomposeItems: [
                    { itemHrid: '/items/cheese', count: 5 },
                    { itemHrid: '/items/cheese_sword', count: 1 },
                ],
            },
        },
    };
    return {
        default: {
            getInitClientData: () => ({
                itemDetailMap,
                actionDetailMap: gatheringState.actionDetailMap,
                openableLootDropMap: openableState.drops,
                personalBuffTypeDetailMap: {
                    '/personal_buff_types/wisdom': {
                        hrid: '/personal_buff_types/wisdom',
                        buff: { typeHrid: '/buff_types/wisdom', duration: 1800000000000 },
                    },
                },
                abilityDetailMap: { '/abilities/berserk': { name: 'Berserk' } },
            }),
            getItemDetails: (hrid) => itemDetailMap[hrid] || null,
            getCurrentCharacterGameMode: () => settings.gameMode ?? 'standard',
            getActionDrinkSlots: () => [],
            getInventory: () => settings.inventory ?? [],
            getEquipment: () => new Map(),
            get characterData() {
                return characterState.data;
            },
            get characterItems() {
                return characterState.data?.characterItems;
            },
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, fetch: async () => {}, getPrice: () => null },
}));
vi.mock('./profit-calculator.js', () => ({
    default: { calculateProfit: async () => null, findProductionAction: () => null },
}));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        calculateAllProfits: (_hrid, _level, options) => {
            alchemyState.allProfitsCalls.push(options ?? null);
            return options?.honorExcludeSellTax && alchemyState.honoredProfits
                ? alchemyState.honoredProfits
                : alchemyState.profits;
        },
        // The figures at buyers' prices have their own suite, with the real calculator
        resultAtBuyersPrices: () => null,
        calculateDecomposeProfit: (hrid) => alchemyState.decompose[hrid] ?? null,
        calculateTransmuteProfit: (hrid, useLiveSetup) => {
            alchemyState.transmuteCalls.push({ hrid, useLiveSetup });
            return useLiveSetup ? (alchemyState.liveTransmute ?? alchemyState.profits?.transmute ?? null) : null;
        },
        calculateCandidateResults: (type, hrid) => alchemyState.candidates[`${type}|${hrid}`] ?? [],
    },
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteClockPlan: (plain, setup) => {
        retState.calls.push({ plain, setup });
        return retState.result;
    },
    retransmuteValue: (plain, setup) => {
        retState.calls.push({ plain, setup });
        return retState.result;
    },
    describeRetransmutePolicy: () => 'policy hover',
}));
vi.mock('./expected-value-calculator.js', () => ({
    default: {
        calculateExpectedValue: (hrid) =>
            hrid === '/items/small_treasure_chest'
                ? {
                      expectedValue: 1000,
                      isPartial: false,
                      missingCount: 0,
                      estimatedCount: evState.estimated,
                      drops: [{ itemName: 'Coin', dropRate: 1, avgCount: 1, expectedValue: 1000, hasPriceData: true }],
                  }
                : null,
        calculateFirmContainerValue: () => evState.firm,
        resolveBuySideValue: (hrid) =>
            hrid === '/items/small_artisans_crate' || hrid === '/items/missing_material' ? null : { value: 10 },
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () => null,
    buildEnhancementTooltipHTML: () => '',
    buildEnhancementMilestonesHTML: () => '',
    getProductionCost: () => 0,
    installEnhancementSourceToggle: () => {},
    uninstallEnhancementSourceToggle: () => {},
}));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
    getProductionCostDetailed: (hrid, mode) => {
        const cost = planState.craft?.[hrid]?.[mode] ?? 0;
        const partial = Boolean(planState.craft?.[hrid]?.partial);
        return { cost, partial, direct: { cost, partial } };
    },
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ enhancementParamsFor: () => null }));
vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async (_hrid, options) => {
        gatheringState.options.push(options);
        return gatheringState.profitData;
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: (_context, side) =>
        (({ optimistic: ['bid', 'ask'], patientBuy: ['bid', 'bid'], hybrid: ['ask', 'ask'] })[settings.pricingMode] ?? [
            'ask',
            'bid',
        ])[side === 'buy' ? 0 : 1],
    // Book prices by mode, for the instead-of-buying lines: `{hrid: {ask, bid}}`
    getItemPriceInfo: (hrid, options) => {
        // Profit context with no mode: the player's mode picks the book side, a buy-side tick adds 1
        const sides = { optimistic: ['bid', 'ask'], patientBuy: ['bid', 'bid'], hybrid: ['ask', 'ask'] }[
            settings.pricingMode
        ] ?? ['ask', 'bid'];
        const side = options?.mode ?? sides[options?.side === 'buy' ? 0 : 1];
        const custom = priceState.info[hrid]?.custom?.[options?.side];
        if (custom !== undefined) return { price: custom, source: 'custom', estimated: false };
        const base = priceState.info[hrid]?.[side];
        const price =
            base != null && !options?.mode && options?.side === 'buy' && side === 'bid' && settings.patientTickBuy
                ? base + 1
                : base;
        return price == null
            ? { price: null, source: null, estimated: false }
            : priceState.info[hrid]?.estimated
              ? { price, source: 'value', estimated: true }
              : { price, source: 'book', estimated: false };
    },
    withProfitPricingMode: (_mode, fn) => fn(),
    getItemPrices: () => ({ ask: 10, bid: 9 }),
    getItemPrice: (hrid, options) => {
        // Items with a separate ask and bid, keyed by side
        if (priceState.sided[hrid]) return priceState.sided[hrid][options?.side] ?? null;
        return hrid === '/items/small_artisans_crate' ||
            hrid === '/items/missing_material' ||
            priceState.unpriced.has(hrid)
            ? null
            : 10;
    },
}));
vi.mock('../../utils/alchemy-shop-value.js', () => ({
    getAlchemyOutputShopValue: (hrid, options) => {
        priceState.shopSides.push(options?.side ?? 'sell');
        return hrid in priceState.shop
            ? { valuePerUnit: priceState.shop[hrid], sourceItemHrid: '/items/foo', sourceItemName: 'Shop Thing' }
            : null;
    },
}));
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    explainAbilityCost: () => ({ total: 1234, books: 3 }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    craftingPlanCalculator: () => (planState.planner ? { computeBestCraftingPlan: planState.planner } : null),
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    resolveItemPrice: (hrid, opts) =>
        hrid in planState.prices
            ? { price: planState.prices[hrid][opts.mode], estimated: planState.prices[hrid].estimated }
            : 0,
    calculatePriceAfterTax: (price) => price * (1 - taxState.rate),
    calculateValueAfterTax: (price) => price * (1 - taxState.rate),
}));
// The keep list's storage: one character's list, read and written whole
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => ({ v: 2, items: [...keepState.kept] }),
        // Only the marks are kept here: the choices record is absent
        tryGet: async (key) =>
            key.startsWith('selfUseWanted_')
                ? { found: true, value: { v: 2, items: [...keepState.kept] } }
                : { found: false, value: null },
        setJSON: async (_key, value) => {
            keepState.kept = new Set(value.items);
        },
        update: async (_key, mutate) => {
            const next = mutate({ v: 2, items: [...keepState.kept] }, true);
            if (next !== undefined) keepState.kept = new Set(next.items);
            return { written: next !== undefined, value: { v: 2, items: [...keepState.kept] } };
        },
        // The marks and the choices in one transaction: only the marks are kept here
        updateMany: async (_store, keys, mutate) => {
            const values = Object.fromEntries(
                keys.map((key) => [
                    key,
                    key.startsWith('selfUseWanted_') ? { v: 2, items: [...keepState.kept] } : undefined,
                ])
            );
            const entries = mutate({ ...values });
            if (entries === undefined) return { values, written: [] };
            for (const [key, value] of Object.entries(entries)) {
                if (key.startsWith('selfUseWanted_')) keepState.kept = new Set(value.items);
            }
            return { values: { ...values, ...entries }, written: Object.keys(entries) };
        },
    },
}));
vi.mock('../../utils/material-calculator.js', () => ({ calculateArtisanBonus: () => 0 }));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));
vi.mock('../../utils/production-index.js', () => ({ findProducingAction: () => null }));
vi.mock('../../utils/dom.js', () => ({
    default: {
        addStyles: vi.fn(),
        fixTooltipOverflow: vi.fn(),
        createStyledDiv: (_style, text, className) => {
            const div = document.createElement('div');
            div.className = className;
            div.textContent = text;
            return div;
        },
    },
}));

const {
    default: tooltipPrices,
    ownUseCompare,
    craftProfitBound,
    ownUseLine,
    heldCraftCompare,
    heldCraftLine,
    loadoutSlotsItem,
    loadoutsContainingItem,
} = await import('./tooltip-prices.js');
const { formatKMB } = await import('../../utils/formatters.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');
const { default: selfUseWanted } = await import('./self-use-wanted.js');
const { clearInsteadCache } = await import('./alchemy-instead-of-buying.js');

/**
 * @param {string} innerHTML
 * @param {string} [className]
 * @returns {HTMLElement}
 */
function popper(innerHTML, className = 'MuiTooltip-popper') {
    const el = document.createElement('div');
    el.className = className;
    el.innerHTML = `<div class="MuiTooltip-tooltip">${innerHTML}</div>`;
    document.body.appendChild(el);
    return el;
}

const itemTooltip = (name) =>
    popper(`<div class="ItemTooltipText_itemTooltipText__x">
        <div class="ItemTooltipText_name__2JAHA"><span>${name}</span></div></div>`);

const abilityTooltip = () =>
    popper(
        `<div class="Ability_abilityTooltip__1"><div class="Ability_name__2">Berserk</div><div>Level: 42</div></div>`
    );

/** Let the async handler run past its awaits */
const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(async () => {
    document.body.innerHTML = '';
    settings.hideInEnhanceSelector = false;
    settings.loadoutMarksEnabled = true;
    settings.selfUseAlchemy = false;
    settings.multiAction = true;
    settings.capeMode = undefined;
    settings.keepChip = true;
    settings.markMeaning = 'keep';
    settings.insteadOfBuying = false;
    settings.insteadOfSelling = false;
    settings.gameMode = undefined;
    settings.goldRate = 0;
    settings.pricingMode = undefined;
    settings.patientTickBuy = false;
    settings.expectedValueRow = true;
    settings.gathering = undefined;
    settings.detailedProfit = undefined;
    alchemyState.profits = {};
    retState.result = { status: 'noFigure' };
    retState.calls = [];
    delete settings.retransmute;
    alchemyState.candidates = {};
    alchemyState.decompose = {};
    alchemyState.honoredProfits = null;
    alchemyState.allProfitsCalls = [];
    alchemyState.liveTransmute = null;
    alchemyState.transmuteCalls = [];
    openableState.drops = {};
    gatheringState.actionDetailMap = {};
    gatheringState.profitData = null;
    priceState.unpriced = new Set();
    priceState.shop = {};
    priceState.shopSides = [];
    priceState.sided = {};
    priceState.info = {};
    clearInsteadCache();
    taxState.rate = 0;
    keepState.kept = new Set();
    selfUseWanted._reset();
    characterState.data = null;
    await tooltipPrices.initialize();
});

afterEach(() => {
    tooltipPrices.disable();
    tooltipObserver.disable();
});

describe('routing by classification', () => {
    test('subscribes to the shared observer', () => {
        expect(tooltipObserver.subscribers.has('TooltipPrices')).toBe(true);
    });

    test('an item tooltip gets its price section, keyed on the item name', async () => {
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBe('Cheese');
        expect(el.querySelector('.market-price-injected')).not.toBeNull();
    });

    test('the same popper handed over twice is processed once', async () => {
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        observerState.handler(el);
        await settle();
        expect(el.querySelectorAll('.market-price-injected')).toHaveLength(1);
    });

    test('the same popper is processed again after the sell-tax toggle changes', async () => {
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        await settle();
        const before = el.dataset.pricesProcessedScrolls;
        settings.excludeSellTax = false;
        try {
            await tooltipPrices.handleTooltip(el);
            expect(el.dataset.pricesProcessedScrolls).not.toBe(before);
            expect(el.querySelectorAll('.market-price-injected')).toHaveLength(1);
        } finally {
            delete settings.excludeSellTax;
        }
    });

    test('an enhanced item is priced at its enhancement level, not as the base item', async () => {
        const el = itemTooltip('Griffin Bulwark +7');
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBe('Griffin Bulwark +7');
        // Enhanced items skip the craft-profit path; the price section still lands
        expect(el.querySelector('.market-price-injected')).not.toBeNull();
    });

    test('an ability tooltip gets its fresh-cost line and nothing else', async () => {
        const el = abilityTooltip();
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-ability-fresh')?.textContent).toContain('Fresh to Lv 42');
        expect(el.dataset.pricesProcessedItem).toBeUndefined();
    });

    describe('_abilityTooltipLevel — locale-grouped level', () => {
        afterEach(() => {
            localStorage.removeItem('i18nextLng');
            _resetGameNumberSeparators();
        });

        const tooltipWithLevel = (levelText) =>
            popper(
                `<div class="Ability_abilityTooltip__1"><div class="Ability_name__2">Berserk</div>` +
                    `<div>Level: ${levelText}</div></div>`
            );

        test('en-US comma grouping', () => {
            localStorage.setItem('i18nextLng', 'en-US');
            _resetGameNumberSeparators();
            expect(tooltipPrices._abilityTooltipLevel(tooltipWithLevel('1,042'))).toBe(1042);
        });

        test('de-DE period grouping — the bug this replaces', () => {
            // A hardcoded `[\d,]+` reads "Level: 1.042" as "Level: 1": the
            // period isn't in the class, so the match stops at the first group
            // boundary.
            localStorage.setItem('i18nextLng', 'de-DE');
            _resetGameNumberSeparators();
            expect(tooltipPrices._abilityTooltipLevel(tooltipWithLevel('1.042'))).toBe(1042);
        });
    });

    test('a tooltip that is neither is left alone', async () => {
        const el = popper('<div class="QueuedActions_queuedActionsTooltip__1">3 queued</div>');
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBeUndefined();
        expect(el.querySelector('.market-price-injected')).toBeNull();
    });

    test('a popper that is not a tooltip is not touched', async () => {
        const el = popper('<div class="ItemTooltipText_name__2JAHA"><span>Cheese</span></div>', 'MuiPopper-root');
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBeUndefined();
    });

    test('handleTooltip classifies for itself when called without a classification', async () => {
        const el = itemTooltip('Cheese');
        await tooltipPrices.handleTooltip(el);
        expect(el.querySelector('.market-price-injected')).not.toBeNull();
    });

    test('disable unsubscribes', () => {
        tooltipPrices.disable();
        expect(tooltipObserver.subscribers.has('TooltipPrices')).toBe(false);
    });
});

describe('gathering tooltip prices', () => {
    test('marks the solo net rate incomplete when any drop quote is missing', async () => {
        gatheringState.actionDetailMap = {
            '/actions/foraging/apple': {
                hrid: '/actions/foraging/apple',
                name: 'Apple',
                type: '/action_types/foraging',
                category: '/action_categories/foraging/shimmering_lake',
                baseTimeCost: 8_000_000_000,
                experienceGain: { skillHrid: '/skills/foraging', value: 7.5 },
                dropTable: [{ itemHrid: '/items/apple', dropRate: 1, minCount: 1, maxCount: 4 }],
                essenceDropTable: [
                    { itemHrid: '/items/foraging_essence', dropRate: 0.024444444444444446, minCount: 1, maxCount: 1 },
                ],
                rareDropTable: [
                    {
                        itemHrid: '/items/small_meteorite_cache',
                        dropRate: 0.00020370370370370372,
                        minCount: 1,
                        maxCount: 1,
                    },
                ],
                inputItems: null,
                outputItems: null,
            },
        };
        gatheringState.profitData = {
            profitPerHour: 800,
            hasMissingPrices: true,
            baseOutputs: [{ itemHrid: '/items/apple', itemsPerHour: 1125 }],
        };
        const el = itemTooltip('Apple');
        const sources = await tooltipPrices.findGatheringSources('/items/apple');

        tooltipPrices.injectGatheringDisplay(el, sources);

        expect(el.textContent).toContain('-- ⚠/hr');
        expect(el.textContent).toContain('-- ⚠/day');
        expect(el.textContent).not.toContain('800/hr');
    });
});

describe('gathering tooltip for an item in both drop tables', () => {
    test('adds the rare-find roll to the regular one: chance and items per hour', async () => {
        gatheringState.options = [];
        gatheringState.actionDetailMap = {
            '/actions/milking/eternal_holy_cow': {
                hrid: '/actions/milking/eternal_holy_cow',
                name: 'Eternal Holy Cow',
                type: '/action_types/milking',
                category: '/action_categories/milking/cows',
                baseTimeCost: 45_000_000_000,
                experienceGain: { skillHrid: '/skills/milking', value: 108 },
                dropTable: [
                    { itemHrid: '/items/holy_milk', dropRate: 1, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/eternal_milk', dropRate: 0.1, minCount: 1, maxCount: 1 },
                ],
                essenceDropTable: [],
                rareDropTable: [{ itemHrid: '/items/eternal_milk', dropRate: 0.05, minCount: 1, maxCount: 1 }],
                inputItems: null,
                outputItems: null,
            },
        };
        gatheringState.profitData = {
            profitPerHour: 800,
            hasMissingPrices: false,
            efficiencyMultiplier: 2,
            baseOutputs: [{ itemHrid: '/items/eternal_milk', itemsPerHour: 20 }],
            // Per base action, before efficiency
            bonusRevenue: { bonusDrops: [{ type: 'rare_find', itemHrid: '/items/eternal_milk', dropsPerHour: 5 }] },
        };

        const sources = await tooltipPrices.findGatheringSources('/items/eternal_milk');

        expect(sources.zoneActions).toHaveLength(1);
        expect(sources.zoneActions[0].dropRate).toBeCloseTo(0.15, 10);
        // 20 from the regular roll, plus 5 base rare finds repeated twice
        expect(sources.zoneActions[0].itemsPerHour).toBeCloseTo(30, 10);
    });
});

describe('gathering tooltip for a solo item that also has a rare roll', () => {
    test('stays under Solo when the regular rate is 1', async () => {
        gatheringState.options = [];
        gatheringState.actionDetailMap = {
            '/actions/milking/odd_cow': {
                hrid: '/actions/milking/odd_cow',
                name: 'Odd Cow',
                type: '/action_types/milking',
                category: '/action_categories/milking/cows',
                baseTimeCost: 10_000_000_000,
                experienceGain: { skillHrid: '/skills/milking', value: 1 },
                dropTable: [{ itemHrid: '/items/odd_milk', dropRate: 1, minCount: 1, maxCount: 1 }],
                essenceDropTable: [],
                rareDropTable: [{ itemHrid: '/items/odd_milk', dropRate: 0.05, minCount: 1, maxCount: 1 }],
                inputItems: null,
                outputItems: null,
            },
        };
        gatheringState.profitData = {
            profitPerHour: 800,
            hasMissingPrices: false,
            baseOutputs: [{ itemHrid: '/items/odd_milk', itemsPerHour: 100 }],
        };

        const sources = await tooltipPrices.findGatheringSources('/items/odd_milk');

        expect(sources.soloActions).toHaveLength(1);
        expect(sources.zoneActions).toHaveLength(0);
    });
});

describe('gathering tooltip and the sell-tax exclusion', () => {
    const setup = (profit) => {
        gatheringState.options = [];
        gatheringState.actionDetailMap = {
            '/actions/foraging/apple': {
                hrid: '/actions/foraging/apple',
                name: 'Apple',
                type: '/action_types/foraging',
                category: '/action_categories/foraging/shimmering_lake',
                baseTimeCost: 8_000_000_000,
                experienceGain: { skillHrid: '/skills/foraging', value: 7.5 },
                dropTable: [{ itemHrid: '/items/apple', dropRate: 1, minCount: 1, maxCount: 4 }],
                essenceDropTable: [],
                rareDropTable: [],
                inputItems: null,
                outputItems: null,
            },
        };
        gatheringState.profitData = {
            profitPerHour: 800,
            hasMissingPrices: false,
            baseOutputs: [{ itemHrid: '/items/apple', itemsPerHour: 1125 }],
            ...profit,
        };
    };

    test('solo rows leave the sell-tax choice to the personal-use toggle', async () => {
        setup({ excludeSellTax: true });
        await tooltipPrices.findGatheringSources('/items/apple');
        expect(gatheringState.options.length).toBeGreaterThan(0);
        expect(gatheringState.options.some((o) => o?.keepSellTax === true)).toBe(false);
    });

    test('a solo row carries the warning marker when the tax was excluded', async () => {
        setup({ excludeSellTax: true });
        const el = itemTooltip('Apple');
        tooltipPrices.injectGatheringDisplay(el, await tooltipPrices.findGatheringSources('/items/apple'));
        expect(el.textContent).toContain('800/hr');
        expect(el.textContent).toContain('/day) ⚠');
        expect(el.innerHTML).toContain('title=');
    });

    test('a solo row has no marker when the tax was applied', async () => {
        setup({ excludeSellTax: false });
        const el = itemTooltip('Apple');
        tooltipPrices.injectGatheringDisplay(el, await tooltipPrices.findGatheringSources('/items/apple'));
        expect(el.textContent).toContain('800/hr');
        expect(el.textContent).not.toContain('⚠');
    });

    test('an unpriced solo row shows one warning, not two', async () => {
        setup({ excludeSellTax: true, hasMissingPrices: true });
        const el = itemTooltip('Apple');
        tooltipPrices.injectGatheringDisplay(el, await tooltipPrices.findGatheringSources('/items/apple'));
        expect(el.textContent.match(/⚠/g)).toHaveLength(2);
        expect(el.innerHTML).not.toContain('title=');
    });
});

describe('held materials: craft vs sell them', () => {
    // A bracer-shaped recipe: an upgrade item plus two inputs at a fractional Artisan amount,
    // two items a craft (Gourmet off), so per-action figures halve into per-item ones
    const materials = () => [
        { itemHrid: '/items/sighted_bracers', amount: 1, totalCost: 2_000_000, isUpgradeItem: true },
        { itemHrid: '/items/marksman_brooch', amount: 0.9, totalCost: 4_500_000 },
        { itemHrid: '/items/umbral_bracers', amount: 2.7, totalCost: 1_350_000 },
    ];
    const data = (overrides = {}) => ({
        outputAmount: 2,
        gourmetBonus: 0,
        materialCosts: materials(),
        teaCosts: [{ itemHrid: '/items/artisan_tea', missingPrice: false }],
        // Bought materials 7.85M a craft = 3.925M an item
        costPerItem: 3_925_000,
        profitPerItem: 100_000,
        ...overrides,
    });
    const bids = {
        '/items/sighted_bracers': 1_800_000,
        '/items/marksman_brooch': 4_000_000,
        '/items/umbral_bracers': 400_000,
    };
    const sellOf = (hrid) => bids[hrid] ?? null;

    test('swaps the bought material cost for the held materials sale value, after tax', () => {
        taxState.rate = 0.04;
        const compared = heldCraftCompare(data(), null, { sellOf });
        // Held per craft: (1.8M×1 + 4M×0.9 + 400K×2.7) × 0.96 = 6.48M × 0.96 = 6,220,800 → per item 3,110,400
        expect(compared.heldValue).toBeCloseTo(3_110_400, 0);
        // 100K + 3.925M − 3,110,400
        expect(compared.net).toBeCloseTo(914_600, 0);
        expect(compared.partlyUnpriced).toBe(false);
    });

    test('no tax on the materials when the profit figure leaves the sale tax out', () => {
        taxState.rate = 0.04;
        const compared = heldCraftCompare(data({ excludeSellTax: true }), null, { sellOf });
        expect(compared.heldValue).toBeCloseTo(3_240_000, 0);
    });

    test('Gourmet copies share the held materials like the bought ones', () => {
        const compared = heldCraftCompare(data({ gourmetBonus: 0.25 }), null, { sellOf });
        // 6.48M over 2 × 1.25 items
        expect(compared.heldValue).toBeCloseTo(2_592_000, 0);
    });

    describe('with Invigoration worn, each outcome is compared before they are mixed', () => {
        // The shape calculateProfit returns for two outcomes (profit-calculator.invigoration.test.js checks it): the
        // mixed figure with the outcomes behind it. One input a craft at 100, sold for 90 when held, no tax.
        // Normal: no Gourmet, 20 profit and 100 cost an item. Doubled: Gourmet doubles the output, 70 and 50 an item.
        // Even chances and the same crafts an hour, so the doubled outcome makes two items for every one of the
        // other: the outcomes weigh 1/3 and 2/3, an item earns (20 + 2 x 70) / 3 and costs 100 / 1.5.
        const outcome = (gourmetBonus, profitPerItem, costPerItem) => ({
            outputAmount: 1,
            gourmetBonus,
            materialCosts: [{ itemHrid: '/items/milk', amount: 1, totalCost: 100 }],
            teaCosts: [],
            profitPerItem,
            costPerItem,
        });
        const mixed = (runs) => {
            const figure = { ...outcome(0.5, 160 / 3, 200 / 3) };
            Object.defineProperty(figure, 'outcomeRuns', { value: runs, enumerable: false });
            return figure;
        };
        const runs = [
            { weight: 1 / 3, value: outcome(0, 20, 100) },
            { weight: 2 / 3, value: outcome(1, 70, 50) },
        ];
        const priceOf = (hrid) => (hrid === '/items/milk' ? 90 : null);

        test('weighs the per-outcome answers by the items each outcome makes', () => {
            taxState.rate = 0;
            const compared = heldCraftCompare(mixed(runs), null, { sellOf: priceOf });
            // Normal: 90 held, net 20 + 100 - 90 = 30. Doubled: 45 held, net 70 + 50 - 45 = 75.
            expect(compared.heldValue).toBeCloseTo((90 + 2 * 45) / 3, 9);
            expect(compared.net).toBeCloseTo((30 + 2 * 75) / 3, 9);
            // The mixed figure is itself weighted by items, so read alone it gives the same answer: 90 / 1.5 held
            const averaged = heldCraftCompare({ ...mixed(runs) }, null, { sellOf: priceOf });
            expect(averaged.net).toBeCloseTo(60, 9);
        });

        test('an outcome with an unpriced held material hides the line', () => {
            taxState.rate = 0;
            expect(heldCraftCompare(mixed(runs), null, { sellOf: () => null })).toBeNull();
        });

        test('without Invigoration the figure is unchanged', () => {
            taxState.rate = 0;
            const compared = heldCraftCompare(outcome(0.25, 45, 75), null, { sellOf: priceOf });
            expect(compared.heldValue).toBeCloseTo(72, 9);
            expect(compared.net).toBeCloseTo(48, 9);
        });
    });

    test('an unpriced held material hides the line instead of counting as free', () => {
        const compared = heldCraftCompare(data(), null, {
            sellOf: (hrid) => (hrid === '/items/umbral_bracers' ? null : sellOf(hrid)),
        });
        expect(compared).toBeNull();
    });

    test('only the held set is swapped; the rest stays bought', () => {
        const compared = heldCraftCompare(data(), null, { sellOf, held: new Set(['/items/marksman_brooch']) });
        // Held: 4M × 0.9 = 3.6M a craft; bought rest: 2M + 1.35M = 3.35M a craft
        expect(compared.heldValue).toBeCloseTo(1_800_000, 0);
        expect(compared.net).toBeCloseTo(100_000 + 3_925_000 - 1_675_000 - 1_800_000, 0);
    });

    test('coins are worth their face value, untaxed', () => {
        taxState.rate = 0.04;
        const compared = heldCraftCompare(
            data({ materialCosts: [{ itemHrid: '/items/coin', amount: 1000, totalCost: 1000 }], costPerItem: 500 }),
            null,
            { sellOf }
        );
        expect(compared.heldValue).toBe(500);
    });

    test.each([
        ['several outputs', data(), { outputItems: [{}, {}] }],
        ['an enhanced upgrade input', data({ outputVariants: [{ enhancementLevel: 1 }] }), null],
        ['an unpriced output', data({ outputPriceMissing: true }), null],
        ['an unpriced tea', data({ teaCosts: [{ missingPrice: true }] }), null],
        ['no materials', data({ materialCosts: [] }), null],
    ])('says nothing for %s', (_label, profitData, action) => {
        expect(heldCraftCompare(profitData, action, { sellOf })).toBeNull();
    });

    test('an unpriced bonus drop makes the figure a lower bound, drawn neutral', () => {
        const compared = heldCraftCompare(data({ bonusRevenue: { hasMissingPrices: true } }), null, { sellOf });
        expect(compared.partlyUnpriced).toBe(true);
        const line = heldCraftLine(compared);
        expect(line.text).toContain('≥+');
        expect(line.color).toBe('#abc');
    });

    test('the line is green when crafting wins and red when selling them does', () => {
        const win = heldCraftLine({ net: 2_100_000, heldValue: 74_300_000, partlyUnpriced: false });
        expect(win.text).toBe(
            `Held materials: craft +${formatKMB(2_100_000)}/item over selling them (they sell for ${formatKMB(74_300_000)})`
        );
        expect(win.color).toBe('#0f0');
        const loss = heldCraftLine({ net: -500_000, heldValue: 1_000_000, partlyUnpriced: false });
        expect(loss.text).toContain(`craft ${formatKMB(-500_000)}/item`);
        expect(loss.color).toBe('#f00');
    });

    test('the profit section draws it from the held basis, not the chain-timed figure', () => {
        const el = itemTooltip('Marksman Bracers');
        const shown = {
            ...data({ profitPerItem: -9_000_000 }),
            itemPrice: { ask: 80_000_000, bid: 76_000_000 },
            profitPerHour: -1,
            profitPerDay: -24,
        };
        // Every material sells for 10: 1 + 0.9 + 2.7 = 4.6 a craft, 2.3 an item
        for (const hrid of ['/items/sighted_bracers', '/items/marksman_brooch', '/items/umbral_bracers']) {
            priceState.info[hrid] = { bid: 10, ask: 12 };
        }
        tooltipPrices.injectProfitDisplay(el, shown, false, [], data({ profitPerItem: 50_000 }));
        expect(el.textContent).toContain(`Held materials: craft +${formatKMB(50_000 + 3_925_000 - 2.3)}/item`);
        expect(el.textContent).toContain('over selling them');
        expect(el.textContent).not.toContain('estimate');
    });

    test('a held material with no order on its sell side is an estimate, said so and drawn neutral', () => {
        const el = itemTooltip('Marksman Bracers');
        for (const hrid of ['/items/sighted_bracers', '/items/umbral_bracers']) {
            priceState.info[hrid] = { bid: 10, ask: 12 };
        }
        priceState.info['/items/marksman_brooch'] = { bid: 10, ask: 12, estimated: true };
        const shown = {
            ...data(),
            itemPrice: { ask: 80_000_000, bid: 76_000_000 },
            profitPerHour: 1,
            profitPerDay: 24,
        };
        tooltipPrices.injectProfitDisplay(el, shown, false, [], data());
        const line = [...el.querySelectorAll('div')].find((div) => div.textContent.startsWith('Held materials'));
        expect(line.textContent).toContain('an item with no order priced at its estimate');
        expect(line.textContent).toContain('≈');
        expect(line.getAttribute('style')).toContain('#abc');
    });

    test('an estimated sale price is carried through, a book price is not flagged', () => {
        const quotes = {
            '/items/sighted_bracers': { price: 1_800_000, estimated: false },
            '/items/marksman_brooch': { price: 4_000_000, estimated: true },
            '/items/umbral_bracers': { price: 400_000, estimated: false },
        };
        const estimated = heldCraftCompare(data(), null, { sellOf: (hrid) => quotes[hrid] });
        expect(estimated.estimated).toBe(true);
        // The figure is still the same arithmetic; only its standing changes
        expect(estimated.heldValue).toBeCloseTo(3_240_000, 0);
        expect(heldCraftCompare(data(), null, { sellOf }).estimated).toBe(false);
        expect(heldCraftLine(estimated).color).toBe('#abc');
    });

    test('an output sold at its estimate flags the comparison too', () => {
        const quotes = {
            '/items/marksman_bracers': { price: 80_000_000, estimated: true },
            '/items/sighted_bracers': { price: 1_800_000, estimated: false },
            '/items/marksman_brooch': { price: 4_000_000, estimated: false },
            '/items/umbral_bracers': { price: 400_000, estimated: false },
        };
        const compared = heldCraftCompare(data({ itemHrid: '/items/marksman_bracers' }), null, {
            sellOf: (hrid) => quotes[hrid],
        });
        expect(compared.estimated).toBe(true);
        quotes['/items/marksman_bracers'].estimated = false;
        expect(
            heldCraftCompare(data({ itemHrid: '/items/marksman_bracers' }), null, { sellOf: (hrid) => quotes[hrid] })
                .estimated
        ).toBe(false);
    });
});

describe('own-use against a custom buy price', () => {
    const hrid = '/items/marksman_bracers';
    const data = {
        itemHrid: hrid,
        totalItemsPerHour: 100,
        materialCostPerHour: 4_000_000,
        itemPrice: { ask: 50_000, bid: 45_000 },
        pricingMode: 'patientBuy',
    };
    afterEach(() => delete priceState.info[hrid]);

    test('the custom price is the buy figure, with no patient tick', () => {
        priceState.info[hrid] = { custom: { buy: 30_000 } };
        const compared = ownUseCompare(data);
        expect(compared.buy).toBe(30_000);
        expect(compared.cheaper).toBe('buy');
        expect(ownUseLine(compared).text).toContain('(custom)');
    });

    test('a custom 0 is free, not the market price', () => {
        priceState.info[hrid] = { custom: { buy: 0 } };
        const compared = ownUseCompare(data);
        expect(compared.buy).toBe(0);
        expect(compared.cheaper).toBe('buy');
        expect(compared.saves).toBe(40_000);
    });
});

describe('own-use unit cost against a custom buy price of 0', () => {
    const hrid = '/items/marksman_bracers';
    afterEach(() => delete priceState.info[hrid]);

    test('a free item costs nothing to hold, not its make cost', async () => {
        priceState.info[hrid] = { custom: { buy: 0 } };
        const craft = {
            itemHrid: hrid,
            totalItemsPerHour: 100,
            materialCostPerHour: 4_000_000,
            itemPrice: { ask: 50_000, bid: 45_000 },
            pricingMode: 'hybrid',
        };
        expect(await tooltipPrices.selfUseOwnUseCost(hrid, null, craft)).toBe(0);
    });
});

describe('own-use make vs buy', () => {
    /** Per-hour figures for a bench making 100 items from 4M of spend */
    const data = (overrides = {}) => ({
        totalItemsPerHour: 100,
        materialCostPerHour: 3_500_000,
        totalTeaCostPerHour: 500_000,
        itemPrice: { ask: 50_000, bid: 45_000 },
        pricingMode: 'hybrid',
        ...overrides,
    });

    test('the make side is the whole hourly spend over the whole hourly output', () => {
        const compared = ownUseCompare(data());
        // (3.5M + 500K) / 100 — teas amortized over efficiency's extra items
        expect(compared.make).toBe(40_000);
        expect(compared.buy).toBe(50_000);
        expect(compared.cheaper).toBe('make');
        expect(compared.saves).toBe(10_000);
    });

    test('neither side carries a sales tax', () => {
        // Buying costs exactly the ask; making costs exactly the bench spend.
        // A consumed item is never sold, so no side is taxed.
        const compared = ownUseCompare(data({ itemPrice: { ask: 40_000, bid: 1 } }));
        expect(compared.cheaper).toBe('even');
    });

    test('within a percent of the buy price no winner is called', () => {
        const compared = ownUseCompare(data({ itemPrice: { ask: 40_300, bid: 0 } }));
        expect(compared.cheaper).toBe('even');
        // The band is a percent of the buy side whichever book it came from, so
        // on a bid basis it narrows with the number it qualifies: 40.3K is
        // within a percent of itself, 40.5K is not once the reference is 40.0K
        const bidBand = ownUseCompare(data({ pricingMode: 'patientBuy', itemPrice: { ask: 99_999, bid: 40_300 } }));
        expect(bidBand.cheaper).toBe('even');
        const outsideBidBand = ownUseCompare(
            data({ pricingMode: 'patientBuy', itemPrice: { ask: 99_999, bid: 40_500 } })
        );
        expect(outsideBidBand.cheaper).toBe('make');
    });

    test('an item with no asks still prices the making of it', () => {
        const compared = ownUseCompare(data({ itemPrice: { ask: 0, bid: 9_999 } }));
        expect(compared.make).toBe(40_000);
        expect(compared.buy).toBeNull();
        expect(ownUseLine(compared).text).toBe('Own use: make ≈40.0K (no asks)');
    });

    test('each pricing mode buys on the side that mode would actually pay', () => {
        // getPricingMode's buy column: conservative/hybrid insta-buy at ask,
        // optimistic/patientBuy wait at bid
        for (const mode of ['conservative', 'hybrid']) {
            const compared = ownUseCompare(data({ pricingMode: mode }));
            expect(compared.priceBasis).toBe('ask');
            expect(compared.buy).toBe(50_000);
        }
        for (const mode of ['optimistic', 'patientBuy']) {
            const compared = ownUseCompare(data({ pricingMode: mode }));
            expect(compared.priceBasis).toBe('bid');
            expect(compared.buy).toBe(45_000);
        }
    });

    test('a mode nobody recognises, or none at all, lands on ask like the make side did', () => {
        // config's mock answers getSettingValue with the caller's fallback,
        // which for profitCalc_pricingMode is 'hybrid'
        expect(ownUseCompare(data({ pricingMode: undefined })).priceBasis).toBe('ask');
        expect(ownUseCompare(data({ pricingMode: 'sideways' })).priceBasis).toBe('ask');
    });

    test('the sell tick alone leaves a bid buy exact', () => {
        settings.patientTickSell = true;
        try {
            expect(ownUseCompare(data({ pricingMode: 'optimistic' })).buy).toBe(45_000);
        } finally {
            settings.patientTickSell = false;
        }
    });

    test('with the buy tick on, a bid buy is one tick up and an ask buy is unchanged', () => {
        settings.patientTickBuy = true;
        try {
            // 45,000 sits in the 45,000-47,999 bin tier, where one tick is 160
            expect(ownUseCompare(data({ pricingMode: 'optimistic' })).buy).toBe(45_120);
            expect(ownUseCompare(data({ pricingMode: 'hybrid' })).buy).toBe(50_000);
            // An estimated bid has no queue to jump
            const estimated = data({
                pricingMode: 'optimistic',
                itemPrice: { ask: 50_000, bid: 45_000, bidEstimated: true },
            });
            expect(ownUseCompare(estimated).buy).toBe(45_000);
        } finally {
            settings.patientTickBuy = false;
        }
    });

    test('the line names the book the buy figure came from', () => {
        expect(ownUseLine(ownUseCompare(data({ pricingMode: 'hybrid' }))).text).toContain('buy 50.0K (ask)');
        expect(ownUseLine(ownUseCompare(data({ pricingMode: 'optimistic' }))).text).toContain('buy 45.0K (bid)');
        // The even line declares it too — it is still a claim about two prices
        const even = ownUseCompare(data({ pricingMode: 'optimistic', itemPrice: { ask: 50_000, bid: 40_000 } }));
        expect(ownUseLine(even).text).toBe('Own use: make ≈40.0K vs buy 40.0K (bid) — even');
    });

    test('a missing price under a bid mode says the bids are missing, not that buying is free', () => {
        // An ask sitting right there is no substitute: nobody is bidding, and
        // reading the other book would quote a price this mode never pays
        const compared = ownUseCompare(data({ pricingMode: 'optimistic', itemPrice: { ask: 50_000, bid: 0 } }));
        expect(compared.buy).toBeNull();
        expect(compared.saves).toBeNull();
        expect(compared.cheaper).toBeNull();
        expect(ownUseLine(compared).text).toBe('Own use: make ≈40.0K (no bids)');
        // And the mirror: an ask mode ignores a healthy bid
        const askSide = ownUseCompare(data({ pricingMode: 'conservative', itemPrice: { ask: 0, bid: 45_000 } }));
        expect(askSide.buy).toBeNull();
        expect(ownUseLine(askSide).text).toBe('Own use: make ≈40.0K (no asks)');
    });

    test('a bid mode does not tilt the verdict toward making by costing the alternative at ask', () => {
        // Materials came in at bid upstream, so the bench is cheap; quoting the
        // alternative at ask would have called this 'make' on the spread alone
        const compared = ownUseCompare(
            data({ pricingMode: 'patientBuy', materialCostPerHour: 3_800_000, itemPrice: { ask: 50_000, bid: 41_000 } })
        );
        expect(compared.buy).toBe(41_000);
        expect(compared.cheaper).toBe('buy');
        expect(compared.saves).toBe(2_000);
    });

    test('a make side that cannot be priced says nothing at all', () => {
        expect(ownUseCompare(data({ totalItemsPerHour: 0 }))).toBeNull();
        expect(ownUseCompare(null)).toBeNull();
        expect(ownUseLine(null)).toBeNull();
    });

    test('an unpriceable material or tea silences the line rather than riding as free', () => {
        // The calculator costs a missing price at zero, so the per-hour spend
        // still parses — only the missingPrice flags say the figure is fiction
        const missingMaterial = data({ materialCosts: [{ itemHrid: '/items/coal', missingPrice: true }] });
        expect(ownUseCompare(missingMaterial)).toBeNull();
        const missingTea = data({ teaCosts: [{ itemHrid: '/items/artisan_tea', missingPrice: true }] });
        expect(ownUseCompare(missingTea)).toBeNull();
        // Priced entries keep the line
        const priced = data({
            materialCosts: [{ itemHrid: '/items/coal', missingPrice: false }],
            teaCosts: [{ itemHrid: '/items/artisan_tea', missingPrice: false }],
        });
        expect(ownUseCompare(priced)).not.toBeNull();
    });

    test('a recipe with several outputs is not costed as if one output paid for all of them', () => {
        const multiOutput = {
            outputItems: [{ itemHrid: '/items/cheese' }, { itemHrid: '/items/whey' }],
        };
        expect(ownUseCompare(data(), multiOutput)).toBeNull();
        // One output — or no action detail to check — leaves the line alone
        expect(ownUseCompare(data(), { outputItems: [{ itemHrid: '/items/cheese' }] })).not.toBeNull();
        expect(ownUseCompare(data(), null)).not.toBeNull();
    });

    test('the line carries the saving and the percent of the price avoided', () => {
        expect(ownUseLine(ownUseCompare(data())).text).toBe(
            'Own use: make ≈40.0K vs buy 50.0K (ask) — make saves 10.0K (20%), 1.0M/hr'
        );
        // Buying at 50K instead of making at 80K avoids the 80K — the saving
        // is measured against what the cheaper choice spares you
        const buyingWins = ownUseCompare(data({ materialCostPerHour: 7_500_000 }));
        expect(ownUseLine(buyingWins).text).toContain('saves 30.0K (38%)');
    });

    test('the hourly figure is the saving over the whole hourly output, Gourmet and efficiency included', () => {
        // Their charm: 531.8K saved on each of about 723 an hour
        const charm = ownUseCompare(
            data({
                totalItemsPerHour: 723.4,
                materialCostPerHour: 723.4 * 3_600_000,
                totalTeaCostPerHour: 0,
                itemPrice: { ask: 4_131_800, bid: 3_360_000 },
            })
        );
        expect(ownUseLine(charm).text).toMatch(/make saves 531\.8K \(13%\), 384\.7M\/hr$/);
        // Buying takes no time at the bench, so it has no hourly side
        expect(ownUseLine(ownUseCompare(data({ materialCostPerHour: 7_500_000 }))).text).not.toContain('/hr');
    });

    test('a line where the bench wins names making and takes the profit color', () => {
        const line = ownUseLine(ownUseCompare(data()));
        expect(line.text).toContain('— make saves 10.0K (20%)');
        expect(line.color).toBe('#0f0');
    });

    test('a line where buying wins names buying and takes the loss color', () => {
        // The line sits on a crafting tooltip, so an unsubjected "save" in the
        // bench's own color read as an endorsement of crafting even when the
        // figures said buy. The word and the color both have to turn over.
        const line = ownUseLine(ownUseCompare(data({ materialCostPerHour: 7_500_000 })));
        expect(line.text).toBe('Own use: make ≈80.0K vs buy 50.0K (ask) — buy saves 30.0K (38%)');
        expect(line.text).not.toContain('make saves');
        expect(line.color).toBe('#f00');
    });

    test('an even line still names no winner and stays informational', () => {
        const line = ownUseLine(ownUseCompare(data({ itemPrice: { ask: 40_000, bid: 1 } })));
        expect(line.text).toBe('Own use: make ≈40.0K vs buy 40.0K (ask) — even');
        expect(line.color).toBe('#abc');
    });

    test('an unbuyable item is untouched by the direction wording', () => {
        const line = ownUseLine(ownUseCompare(data({ itemPrice: { ask: 0, bid: 9_999 } })));
        expect(line.text).toBe('Own use: make ≈40.0K (no asks)');
        expect(line.color).toBe('#abc');
    });

    test('the bid basis still qualifies the buy figure on a directed line', () => {
        const line = ownUseLine(ownUseCompare(data({ pricingMode: 'optimistic' })));
        expect(line.text).toBe('Own use: make ≈40.0K vs buy 45.0K (bid) — make saves 5.0K (11%), 500.0K/hr');
        expect(line.color).toBe('#0f0');
        const buyWins = ownUseLine(ownUseCompare(data({ pricingMode: 'optimistic', materialCostPerHour: 7_500_000 })));
        expect(buyWins.text).toBe('Own use: make ≈80.0K vs buy 45.0K (bid) — buy saves 35.0K (44%)');
        expect(buyWins.color).toBe('#f00');
    });
});

describe('loadout marks — matching a stack to a loadout', () => {
    test('a loadout pinned to an exact enhancement only matches that level', () => {
        const pinned = {
            name: 'Boss Gear',
            useExactEnhancement: true,
            wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::5' },
        };
        // The +5 stack matches...
        expect(loadoutSlotsItem(pinned, '/items/griffin_bulwark', 5, new Map())).toBe(true);
        // ...but the +0 stack of the same item does not, even with a +12 owned —
        // a pinned loadout is frozen at what it says, not at what is highest.
        const owned = new Map([['/items/griffin_bulwark', 12]]);
        expect(loadoutSlotsItem(pinned, '/items/griffin_bulwark', 0, owned)).toBe(false);
        expect(loadoutSlotsItem(pinned, '/items/griffin_bulwark', 12, owned)).toBe(false);
        // And the mirror image: a loadout pinned to +0 does not match a +5 stack.
        const pinnedToZero = {
            name: 'Fresh Gear',
            useExactEnhancement: true,
            wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::0' },
        };
        expect(loadoutSlotsItem(pinnedToZero, '/items/griffin_bulwark', 5, owned)).toBe(false);
    });

    test('a loadout not pinned wears the HIGHEST level owned, not any level and not the stale stored one', () => {
        // useExactEnhancement:false does NOT mean "any level of this item" —
        // the game equips whichever copy is highest-owned, so only that
        // level's stack is the one genuinely in this loadout.
        const flexible = {
            name: 'Everyday',
            useExactEnhancement: false,
            // wearableMap still says +0, stale from whenever this was last saved
            wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::0' },
        };
        const owned = new Map([['/items/griffin_bulwark', 12]]);
        // The +12 stack — the level actually worn — matches...
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 12, owned)).toBe(true);
        // ...but a lower stack of the very same item does not, stale
        // wearableMap level included
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 0, owned)).toBe(false);
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 5, owned)).toBe(false);
        expect(loadoutSlotsItem(flexible, '/items/some_other_sword', 0, owned)).toBe(false);
    });

    test('with nothing owned yet, a non-pinned loadout falls back to the stored level', () => {
        // An inventory read that has not arrived yet is an empty map, not a
        // signal to drop a known level to 0
        const flexible = {
            name: 'Everyday',
            useExactEnhancement: false,
            wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::7' },
        };
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 7, new Map())).toBe(true);
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 0, new Map())).toBe(false);
    });

    test('the mark follows a loadout when a higher-level copy is acquired', () => {
        const flexible = {
            name: 'Everyday',
            useExactEnhancement: false,
            wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::0' },
        };
        // Before the upgrade, the +0 stack is the one worn...
        const before = new Map([['/items/griffin_bulwark', 0]]);
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 0, before)).toBe(true);
        // ...owning a +8 moves the mark to the +8 stack and off the +0 one —
        // the same thing loadout-snapshot.js's updateEnhancementLevel keeps in
        // sync for its own snapshot store.
        const afterUpgrade = new Map([['/items/griffin_bulwark', 8]]);
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 0, afterUpgrade)).toBe(false);
        expect(loadoutSlotsItem(flexible, '/items/griffin_bulwark', 8, afterUpgrade)).toBe(true);
    });

    test('food and drinks match on hrid alone — consumables carry no enhancement level', () => {
        const loadout = {
            name: 'Milking Loadout',
            foodItemHrids: ['/items/blueberry_cake', '', ''],
            drinkItemHrids: ['', '/items/wisdom_tea', ''],
        };
        expect(loadoutSlotsItem(loadout, '/items/blueberry_cake', 0, new Map())).toBe(true);
        expect(loadoutSlotsItem(loadout, '/items/wisdom_tea', 7, new Map())).toBe(true);
        expect(loadoutSlotsItem(loadout, '/items/coffee', 0, new Map())).toBe(false);
    });

    test('an empty-string slot in food/drink arrays never matches', () => {
        const loadout = { name: 'Sparse', foodItemHrids: ['', ''], drinkItemHrids: ['', ''] };
        expect(loadoutSlotsItem(loadout, '', 0, new Map())).toBe(false);
    });
});

describe('loadout marks — the three readings across every loadout', () => {
    test('an item in two loadouts names both', () => {
        const owned = new Map([['/items/sword', 12]]);
        const map = {
            a: { name: 'Alpha', useExactEnhancement: false, wearableMap: { x: 'c::x::/items/sword::0' } },
            b: { name: 'Beta', useExactEnhancement: false, wearableMap: { y: 'c::y::/items/sword::0' } },
            c: { name: 'Gamma', wearableMap: { z: 'c::z::/items/shield::0' } },
        };
        // Queried at the level actually owned/worn — both are non-exact, so
        // resolveEnhancementLevel resolves both to +12 and both match.
        const marks = loadoutsContainingItem(map, '/items/sword', 12, owned);
        expect(marks.hasLoadouts).toBe(true);
        expect([...marks.loadouts].sort()).toEqual(['Alpha', 'Beta']);
    });

    test('an item in no loadout still says the character has saved loadouts', () => {
        const map = { a: { name: 'Alpha', wearableMap: { z: 'c::z::/items/shield::0' } } };
        expect(loadoutsContainingItem(map, '/items/sword', 0, new Map())).toEqual({
            hasLoadouts: true,
            loadouts: [],
        });
    });

    test('no saved loadouts at all reads apart from "in no loadout"', () => {
        expect(loadoutsContainingItem({}, '/items/sword', 0, new Map())).toEqual({ hasLoadouts: false, loadouts: [] });
        expect(loadoutsContainingItem(undefined, '/items/sword', 0, new Map())).toEqual({
            hasLoadouts: false,
            loadouts: [],
        });
        expect(loadoutsContainingItem(null, '/items/sword', 0, new Map())).toEqual({
            hasLoadouts: false,
            loadouts: [],
        });
        // An unnamed entry (a loadout mid-delete, or a malformed map) is not a
        // saved loadout either
        expect(loadoutsContainingItem({ a: {} }, '/items/sword', 0, new Map())).toEqual({
            hasLoadouts: false,
            loadouts: [],
        });
    });
});

describe('loadout marks — on the tooltip itself', () => {
    test('names the loadouts an equipped item is slotted in, at its exact enhancement level', async () => {
        characterState.data = {
            characterLoadoutMap: {
                a: {
                    name: 'Boss Gear',
                    useExactEnhancement: true,
                    wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::5' },
                },
            },
        };
        const el = itemTooltip('Griffin Bulwark +5');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('In loadouts: Boss Gear');
    });

    test('a different enhancement level of the same pinned item is not marked as in that loadout', async () => {
        characterState.data = {
            characterLoadoutMap: {
                a: {
                    name: 'Boss Gear',
                    useExactEnhancement: true,
                    wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::5' },
                },
            },
        };
        const el = itemTooltip('Griffin Bulwark');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('Not in any saved loadout');
    });

    test('a non-pinned loadout marks only the highest-owned stack, not the stale stored level', async () => {
        characterState.data = {
            characterLoadoutMap: {
                a: {
                    name: 'Everyday',
                    useExactEnhancement: false,
                    wearableMap: { '/item_locations/body': 'c::/item_locations/body::/items/griffin_bulwark::0' },
                },
            },
            // The highest owned copy is +8, even though wearableMap still says +0
            characterItems: [{ itemHrid: '/items/griffin_bulwark', enhancementLevel: 8, count: 1 }],
        };
        const zeroStack = itemTooltip('Griffin Bulwark');
        observerState.handler(zeroStack);
        await settle();
        expect(zeroStack.querySelector('.mwi-loadout-marks')?.textContent).toBe('Not in any saved loadout');

        const eightStack = itemTooltip('Griffin Bulwark +8');
        observerState.handler(eightStack);
        await settle();
        expect(eightStack.querySelector('.mwi-loadout-marks')?.textContent).toBe('In loadouts: Everyday');
    });

    test('an item in no saved loadout says so, distinct from having none saved', async () => {
        characterState.data = {
            characterLoadoutMap: { a: { name: 'Boss Gear', wearableMap: {} } },
        };
        const el = itemTooltip('Griffin Bulwark');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('Not in any saved loadout');
    });

    test('no saved loadouts at all reads as unknown, never as "not in any loadout"', async () => {
        characterState.data = { characterLoadoutMap: {} };
        const el = itemTooltip('Griffin Bulwark');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('No loadouts saved');
    });

    test('covers food and drinks as well as equipment', async () => {
        characterState.data = {
            characterLoadoutMap: {
                a: { name: 'Milking', drinkItemHrids: ['/items/wisdom_tea'] },
            },
        };
        const el = itemTooltip('Wisdom Tea');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('In loadouts: Milking');
    });

    test('a plain material is never checked — a loadout has nowhere to put it', async () => {
        // Cheese carries neither equipmentDetail nor consumableDetail in the
        // mocked item map, so even a (contrived) matching loadout is not read.
        characterState.data = {
            characterLoadoutMap: { a: { name: 'Somehow', foodItemHrids: ['/items/cheese'] } },
        };
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')).toBeNull();
    });

    test('the setting off adds nothing at all', async () => {
        settings.loadoutMarksEnabled = false;
        characterState.data = {
            characterLoadoutMap: {
                a: { name: 'Boss Gear', wearableMap: { x: 'c::x::/items/griffin_bulwark::0' } },
            },
        };
        const el = itemTooltip('Griffin Bulwark');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')).toBeNull();
    });

    test('no character data loaded yet leaves the tooltip untouched rather than guessing', async () => {
        characterState.data = null;
        const el = itemTooltip('Griffin Bulwark');
        observerState.handler(el);
        await settle();
        expect(el.querySelector('.mwi-loadout-marks')).toBeNull();
    });
});

describe('a Loadouts-panel slot whose tooltip name carries no +N', () => {
    const SPRITE = '<svg><use href="/static/media/items_sprite.abc.svg#griffin_bulwark"></use></svg>';
    const mountPanel = () => {
        document.body.innerHTML = `<div class="LoadoutsPanel_selectedLoadout__s">
            <div class="LoadoutsPanel_metadata__m">Name<svg></svg>Boss Gear<button>Edit</button></div>
            <div class="LoadoutsPanel_equipment__e"><div class="Item_item__a">${SPRITE}</div></div></div>`;
        return document.querySelector('.Item_item__a svg');
    };
    const slotTooltip = () =>
        popper(`<div class="ItemTooltipText_itemTooltipText__x">
            <div class="ItemTooltipText_name__2JAHA"><span>Griffin Bulwark</span></div>${SPRITE}</div>`);
    const loadoutData = () => ({
        characterItems: [{ itemHrid: '/items/griffin_bulwark', enhancementLevel: 8, count: 1 }],
        characterLoadoutMap: {
            a: {
                name: 'Boss Gear',
                useExactEnhancement: false,
                wearableMap: { '/item_locations/body': 'c::/item_locations/inventory::/items/griffin_bulwark::0' },
            },
        },
    });

    test('is processed at the slot level: keyed on it and marked as in that loadout', async () => {
        characterState.data = loadoutData();
        mountPanel().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const el = slotTooltip();
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBe('Griffin Bulwark +8');
        expect(el.querySelector('.mwi-loadout-marks')?.textContent).toBe('In loadouts: Boss Gear');
    });

    test('the game name is written with the slot level once, even when the popper is delivered twice', async () => {
        characterState.data = loadoutData();
        mountPanel().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const el = slotTooltip();
        observerState.handler(el);
        await settle();
        await tooltipPrices.handleTooltip(el);
        expect(el.querySelector('div[class*="ItemTooltipText_name"]').textContent).toBe('Griffin Bulwark +8');
    });

    test('a popper reused outside the panel gets the game name back', async () => {
        characterState.data = loadoutData();
        mountPanel().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const el = slotTooltip();
        observerState.handler(el);
        await settle();
        document.body.innerHTML = `<div class="Inventory_items__i"><div class="Item_item__a">${SPRITE}</div></div>`;
        document.querySelector('.Item_item__a svg').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await tooltipPrices.handleTooltip(el);
        expect(el.querySelector('div[class*="ItemTooltipText_name"]').textContent).toBe('Griffin Bulwark');
        expect(el.dataset.pricesProcessedItem).toBe('Griffin Bulwark');
    });

    test('the same tooltip outside the panel stays at +0', async () => {
        characterState.data = loadoutData();
        document.body.innerHTML = `<div class="Inventory_items__i"><div class="Item_item__a">${SPRITE}</div></div>`;
        document.querySelector('.Item_item__a svg').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const el = slotTooltip();
        observerState.handler(el);
        await settle();
        expect(el.dataset.pricesProcessedItem).toBe('Griffin Bulwark');
        expect(el.querySelector('.mwi-loadout-marks')?.textContent ?? '').not.toContain('Boss Gear');
    });
});

describe('self-use alchemy lines', () => {
    // The calculator's decompose result for a Cheese Sword, cut to what is read
    const cheeseSwordDecompose = () => ({
        actionType: 'decompose',
        itemHrid: '/items/cheese_sword',
        profitPerHour: -500,
        profitPerAction: -5,
        actionsPerHour: 100,
        successRate: 0.6,
        requirementCosts: [{ itemHrid: '/items/cheese_sword', count: 1, price: 50 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
    });

    const blockFor = async (hrid) => {
        const el = itemTooltip('Cheese Sword');
        await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, 0);
        return el.querySelector('.market-multi-action-injected');
    };

    test('the sell-tax switch on: the profit lines show the untaxed figure, marked, beside the sale-valued source', async () => {
        settings.multiAction = true;
        settings.excludeSellTax = true;
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        alchemyState.honoredProfits = {
            decompose: { ...cheeseSwordDecompose(), profitPerHour: 1200, profitPerAction: 12, excludeSellTax: true },
        };
        try {
            const block = await blockFor('/items/cheese_sword');
            expect(block.textContent).toContain('Decompose: 1.2K/hr ⚠');
            expect(block.innerHTML).toContain('Sell tax excluded');
            // The sale-valued result is still worked (the self-use lines read it), the shown one asked for the switch
            expect(alchemyState.allProfitsCalls).toEqual([null, { honorExcludeSellTax: true }]);
        } finally {
            delete settings.excludeSellTax;
        }
    });

    test('the sell-tax switch off: one sale-valued call, no marker', async () => {
        settings.multiAction = true;
        settings.excludeSellTax = false;
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        try {
            const block = await blockFor('/items/cheese_sword');
            expect(block.textContent).not.toContain('⚠');
            expect(alchemyState.allProfitsCalls).toEqual([null]);
        } finally {
            delete settings.excludeSellTax;
        }
    });

    const cheeseTransmute = () => ({
        actionType: 'transmute',
        itemHrid: '/items/cheese_sword',
        profitPerHour: 4000,
        profitPerAction: 40,
        actionsPerHour: 100,
        enhancementLevel: 0,
        requirementCosts: [{ itemHrid: '/items/cheese_sword', count: 1, price: 50 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
    });
    const okRetransmute = (extra = {}) => ({
        status: 'ok',
        adjustedPerHour: 9000,
        extraHours: 0.5,
        clockPerHour: 6000,
        clockPerAction: 60,
        plainPerHour: 4000,
        differs: true,
        partial: false,
        ...extra,
    });

    test('Retransmute sits right under Transmute with the panel helper figure, per hour and per action', async () => {
        settings.multiAction = true;
        alchemyState.profits = {
            transmute: cheeseTransmute(),
            decompose: { ...cheeseSwordDecompose(), profitPerHour: 9000 },
        };
        retState.result = okRetransmute();
        const block = await blockFor('/items/cheese_sword');
        const rows = [...block.querySelectorAll('div > div > div')].map((d) => d.textContent);
        const at = rows.findIndex((t) => t.startsWith('• Transmute:'));
        expect(rows[at + 1]).toBe('• Retransmute: 6.0K/hr (60/action)');
        // asked of the sale-valued transmute result the Transmute line shows, under its own catalyst and tea
        expect(retState.calls).toHaveLength(1);
        expect(retState.calls[0].plain.actionType).toBe('transmute');
        expect(alchemyState.transmuteCalls).toEqual([]);
        expect(retState.calls[0].setup).toEqual({});
        expect(block.innerHTML).toContain('policy hover');
        expect(block.innerHTML).toContain('Per action: per transmute, the extra ones counted too.');
    });

    test('Retransmute is asked about the best-combo transmute the Transmute line shows, not the equipped one', async () => {
        settings.multiAction = true;
        const best = { ...cheeseTransmute(), marker: 'best-combo' };
        const live = { ...cheeseTransmute(), marker: 'equipped' };
        alchemyState.profits = { transmute: best };
        alchemyState.liveTransmute = live;
        retState.result = okRetransmute();
        await blockFor('/items/cheese_sword');
        expect(retState.calls[0].plain.marker).toBe('best-combo');
    });

    test('no Retransmute line when the helper has no figure, it does not differ, or the setting is off', async () => {
        settings.multiAction = true;
        alchemyState.profits = { transmute: cheeseTransmute() };
        for (const result of [
            { status: 'noGoldRate' },
            { status: 'noFigure', reason: 'enhanced input' },
            okRetransmute({ differs: false }),
        ]) {
            retState.result = result;
            expect((await blockFor('/items/cheese_sword')).textContent).not.toContain('Retransmute');
        }
        retState.result = okRetransmute();
        settings.retransmute = false;
        expect((await blockFor('/items/cheese_sword')).textContent).not.toContain('Retransmute');
    });

    test('a partial retransmute figure carries the floor mark; a partial transmute carries its own mark', async () => {
        settings.multiAction = true;
        alchemyState.profits = { transmute: cheeseTransmute() };
        retState.result = okRetransmute({ partial: true });
        expect((await blockFor('/items/cheese_sword')).textContent).toContain('• Retransmute: ≥ 6.0K/hr (≥ 60/action)');
        alchemyState.profits = { transmute: { ...cheeseTransmute(), unpricedOutputs: ['/items/cheese'] } };
        retState.result = okRetransmute();
        expect((await blockFor('/items/cheese_sword')).textContent).toContain('• Retransmute: ≥ 6.0K/hr (≥ 60/action)');
    });

    test('no Retransmute line where its hourly figure prints the same as Transmute, a floor included', async () => {
        settings.multiAction = true;
        alchemyState.profits = { transmute: cheeseTransmute() };
        for (const partial of [false, true]) {
            // 4,040 prints 4.0K as the plain 4,000 does, though the figure per action prints another
            retState.result = okRetransmute({ clockPerHour: 4040, clockPerAction: 41, partial });
            const block = await blockFor('/items/cheese_sword');
            expect(block.textContent).toContain('• Transmute: 4.0K/hr (40/action)');
            expect(block.textContent).not.toContain('Retransmute');
        }
        retState.result = okRetransmute({ clockPerHour: 4060, clockPerAction: 41 });
        expect((await blockFor('/items/cheese_sword')).textContent).toContain('• Retransmute: 4.1K/hr (41/action)');
    });

    test('the Retransmute line takes its marks from the Transmute row, never from the equipped setup', async () => {
        settings.multiAction = true;
        alchemyState.profits = { transmute: cheeseTransmute() };
        // An unpriced tea slotted in the panel but not in the best combo: neither line is marked
        alchemyState.liveTransmute = { ...cheeseTransmute(), hasMissingPrices: true };
        retState.result = okRetransmute();
        let block = await blockFor('/items/cheese_sword');
        expect(block.textContent).toContain('• Retransmute: 6.0K/hr (60/action)');
        // The best combo's own unpriced tea marks the Retransmute line built on it
        alchemyState.liveTransmute = null;
        alchemyState.profits = { transmute: { ...cheeseTransmute(), hasMissingPrices: true } };
        block = await blockFor('/items/cheese_sword');
        expect(block.textContent).toContain('• Retransmute: ≤ 6.0K/hr (≤ 60/action)');
        expect(block.innerHTML).toContain('A tea has no market price');
    });

    test('the setting off leaves the alternative actions exactly as they were', async () => {
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        const block = await blockFor('/items/cheese_sword');
        expect(block.textContent).toContain('Decompose: ');
        expect(block.textContent).not.toMatch(/self-use/i);
        expect(block.innerHTML).toBe(
            '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">' +
                '<div style="font-weight: bold; margin-bottom: 4px;">Profits:</div>' +
                '<div style="font-size: 0.9em; margin-left: 8px;">' +
                '<div style="color: #f00;">• Decompose: -500/hr ' +
                '<span style="opacity: 0.7; color: #f00;">(-5/action)</span></div></div></div>'
        );
    });

    test('a partial alchemy profit is a floor and sorts after complete rows', async () => {
        alchemyState.profits = {
            decompose: { ...cheeseSwordDecompose(), profitPerHour: 9000, unpricedOutputs: ['/items/cheese'] },
            coinify: { ...cheeseSwordDecompose(), actionType: 'coinify', profitPerHour: 100 },
            transmute: {
                ...cheeseSwordDecompose(),
                actionType: 'transmute',
                profitPerHour: 50,
                hasMissingPrices: true,
            },
        };
        const text = (await blockFor('/items/cheese_sword')).textContent;
        expect(text).toContain('Decompose: ≥ 9.0K/hr (unpriced output)');
        // An unpriced tea is left out as a cost, so its profit is a ceiling, not a floor
        expect(text).toContain('Transmute: ≤ 50/hr (unpriced tea)');
        expect(text).toContain('Coinify: 100/hr');
        expect(text).not.toContain('Coinify: ≥');
        expect(text.indexOf('Coinify')).toBeLessThan(text.indexOf('Decompose'));
        expect(text.indexOf('Decompose')).toBeLessThan(text.indexOf('Transmute'));
    });

    test('an alchemy profit missing both an output and a tea price claims no bound', async () => {
        alchemyState.profits = {
            decompose: {
                ...cheeseSwordDecompose(),
                profitPerHour: 9000,
                unpricedOutputs: ['/items/cheese'],
                hasMissingPrices: true,
            },
        };
        const text = (await blockFor('/items/cheese_sword')).textContent;
        expect(text).toContain('Decompose: ~ 9.0K/hr (unpriced output and tea)');
        // The per-action figure comes from the same incomplete total and is qualified the same way
        expect(text).toContain('(~ -5/action)');
        expect(text).not.toContain('≥');
    });

    test('the setting on adds the labelled self-use line and its footnote', async () => {
        settings.selfUseAlchemy = true;
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        const block = await blockFor('/items/cheese_sword');
        // 18 cheese x 10 x 0.6 x 100/hr = 10,800 kept, against 100 swords x 50 (not craftable
        // here, so the own-use cost is the buy side) = 5,000
        expect(block.textContent).toContain('Decompose (self-use, sell outputs): 5.8K/hr');
        expect(block.textContent).toContain('(58/action)');
        expect(block.textContent).toContain('Self-use: kept outputs at what you would pay');
        // The ordinary taxed line is still there, unchanged
        expect(block.textContent).toContain('Decompose: -500/hr');
        // No gear comes out of a cheese sword, so no chain line repeats the step
        expect(block.textContent).not.toContain('Full decompose chain');
    });

    test('a crate with unresolved contents keeps its lower bound but marks the line partly unpriced', async () => {
        settings.selfUseAlchemy = true;
        openableState.drops = {
            '/items/small_artisans_crate': [
                { itemHrid: '/items/cheese', dropRate: 0.5, minCount: 100, maxCount: 100 },
                { itemHrid: '/items/missing_material', dropRate: 1, minCount: 100, maxCount: 100 },
            ],
        };
        alchemyState.profits = {
            decompose: {
                ...cheeseSwordDecompose(),
                dropRevenues: [{ itemHrid: '/items/small_artisans_crate', dropsPerHour: 1, isRare: true }],
            },
        };
        const block = await blockFor('/items/cheese_sword');
        // 18 cheese x 10 x 0.6 x 100 = 10,800; crate's known cheese subtotal adds 500,
        // less 5,000 of input cost. The unresolved drop must not erase that lower bound.
        expect(block.textContent).toContain('Decompose (self-use, sell outputs): ≥6.3K/hr');
        expect(block.textContent).toContain('partly unpriced');
        expect(block.textContent).toContain('setup not optimized');
        expect(block.textContent).toContain('Self-use: kept outputs at what you would pay');
    });

    // The same decompose on a prime catalyst: the seller passed it over (at a taxed bid
    // it does not pay), but at the buy side its extra 15 points of success do
    const cheeseSwordPrime = () => ({
        ...cheeseSwordDecompose(),
        profitPerHour: -900,
        successRate: 0.75,
        catalystCostPerHour: 2000,
    });

    test('the self-use line takes the catalyst that is best for self-use, not the seller pick', async () => {
        settings.selfUseAlchemy = true;
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        alchemyState.candidates = {
            'decompose|/items/cheese_sword': [cheeseSwordDecompose(), cheeseSwordPrime()],
        };
        const block = await blockFor('/items/cheese_sword');
        // 18 x 10 x 0.75 x 100 = 13,500 kept, less 5,000 of swords and 2,000 of catalyst
        expect(block.textContent).toContain('Decompose (self-use, sell outputs): 6.5K/hr');
        expect(block.textContent).toContain('(65/action)');
        // The seller's line keeps the seller's pick
        expect(block.textContent).toContain('Decompose: -500/hr');
    });

    test('each chain step takes its own best candidate for self-use', async () => {
        settings.selfUseAlchemy = true;
        const twin = {
            ...cheeseSwordDecompose(),
            itemHrid: '/items/twin_sword',
            successRate: 1,
            requirementCosts: [{ itemHrid: '/items/twin_sword', count: 1, price: 100 }],
        };
        alchemyState.profits = { decompose: twin };
        // What the seller's search hands back for the sword step
        alchemyState.decompose = { '/items/cheese_sword': cheeseSwordDecompose() };
        alchemyState.candidates = {
            'decompose|/items/cheese_sword': [cheeseSwordDecompose(), cheeseSwordPrime()],
        };
        const block = await blockFor('/items/twin_sword');
        // Per twin sword: 5 cheese (50) + one sword decomposed on prime: 18 x 0.75 cheese (135)
        // less 2,000/100 = 20 of catalyst; cost 100. The seller's sword setup would give 58.
        expect(block.textContent).toContain('Full decompose chain (self-use, sell outputs): 65/item');
    });

    test('the chain /hr picks every step setup for gold per hour, and the /item figure is that same setup', async () => {
        settings.selfUseAlchemy = true;
        const twin = {
            ...cheeseSwordDecompose(),
            itemHrid: '/items/twin_sword',
            successRate: 1,
            requirementCosts: [{ itemHrid: '/items/twin_sword', count: 1, price: 100 }],
        };
        // Quick: 108 of cheese per sword in 36 s. Slow: 180 per sword (more per item) but 180 s.
        const quick = cheeseSwordDecompose();
        const slow = { ...cheeseSwordDecompose(), successRate: 1, actionsPerHour: 20 };
        alchemyState.profits = { decompose: twin };
        alchemyState.decompose = { '/items/cheese_sword': quick };
        alchemyState.candidates = { 'decompose|/items/cheese_sword': [quick, slow] };
        const text = (await blockFor('/items/twin_sword')).textContent;
        // Per twin: 50 + 108 - 100 = 58 in 72 s = 2.9K/hr. The slow sword step would give 130 per item
        // but 2.2K/hr, which is what a per-item pick would have printed.
        expect(text).toContain('Full decompose chain (self-use, sell outputs): 58/item');
        expect(text).toContain('2.9K/hr');
        const chain = await tooltipPrices.selfUseChainFor('/items/twin_sword');
        expect(chain.net).toBeCloseTo(58, 5);
        expect(chain.netPerHour).toBeCloseTo(2900, 5);
    });

    test('the Best Items own-stock figure is the tooltip chain line, to the digit', async () => {
        settings.selfUseAlchemy = true;
        const twin = {
            ...cheeseSwordDecompose(),
            itemHrid: '/items/twin_sword',
            successRate: 1,
            requirementCosts: [{ itemHrid: '/items/twin_sword', count: 1, price: 100 }],
        };
        alchemyState.profits = { decompose: twin };
        alchemyState.decompose = { '/items/cheese_sword': cheeseSwordDecompose() };
        alchemyState.candidates = {
            'decompose|/items/cheese_sword': [cheeseSwordDecompose(), cheeseSwordPrime()],
        };
        const text = (await blockFor('/items/twin_sword')).textContent;
        const chain = await tooltipPrices.selfUseChainFor('/items/twin_sword');
        expect(chain.net).toBeCloseTo(65, 0);
        // The same walker, the same setup picks: what the tooltip prints is what the panel ranks on
        expect(text).toContain(`Full decompose chain (self-use, sell outputs): ${formatKMB(chain.net)}/item`);
        expect(text).toContain(`${formatKMB(chain.netPerHour)}/hr`);
        expect(chain.topStep).toBeTruthy();
    });

    test('a chain step is scored by what its gear yields further down, not its market price', async () => {
        settings.selfUseAlchemy = true;
        const twin = (successRate, catalystCostPerHour) => ({
            ...cheeseSwordDecompose(),
            itemHrid: '/items/twin_sword',
            successRate,
            catalystCostPerHour,
            requirementCosts: [{ itemHrid: '/items/twin_sword', count: 1, price: 100 }],
        });
        alchemyState.profits = { decompose: twin(0.5, 0) };
        alchemyState.decompose = { '/items/cheese_sword': cheeseSwordDecompose() };
        alchemyState.candidates = { 'decompose|/items/twin_sword': [twin(0.5, 0), twin(1, 5000)] };
        const block = await blockFor('/items/twin_sword');
        // Valued as it comes out (the sword at its price of 10) the plain setup wins, 30 to 10 per
        // twin. But the sword is decomposed again for 18 x 0.6 x 10 = 108, so per twin the
        // catalyst gives 50 + 108 - 50 = 108 against 0.5 x 158 = 79; less the twin's 100
        expect(block.textContent).toContain('Full decompose chain (self-use, sell outputs): 8/item');
    });

    // Decomposing a seal yields Labyrinth Tokens: untradeable, so the market has no price for
    // them, but the ordinary calculator values them through a shop conversion
    const sealDecompose = () => ({
        ...cheeseSwordDecompose(),
        itemHrid: '/items/seal_of_gathering',
        successRate: 1,
        requirementCosts: [{ itemHrid: '/items/seal_of_gathering', count: 1, price: 50 }],
    });

    test('an unwanted shop-only output is priced through its shop conversion, sold after tax', async () => {
        settings.selfUseAlchemy = true;
        taxState.rate = 0.1;
        priceState.unpriced.add('/items/labyrinth_token');
        priceState.shop['/items/labyrinth_token'] = 30;
        alchemyState.profits = { decompose: sealDecompose() };
        const el = itemTooltip('Seal of Gathering');
        await tooltipPrices.injectMultiActionProfitDisplay(el, '/items/seal_of_gathering', 0);
        const text = el.querySelector('.market-multi-action-injected').textContent;
        // 20 tokens x 27 (30 after 10% tax) x 100/hr = 54,000, against 100 seals x 50 = 5,000
        expect(text).toContain('Decompose (self-use, sell outputs): 49.0K/hr');
        expect(priceState.shopSides).toContain('sell');
        expect(priceState.shopSides).not.toContain('buy');
        expect(text).toMatch(/Labyrinth Token valued at its Labyrinth Shop conversion \(.+\), not a market price\./);
    });

    test('a kept shop-only output is priced through its shop conversion, untaxed, not left unpriced', async () => {
        settings.selfUseAlchemy = true;
        taxState.rate = 0.1;
        keepState.kept = new Set(['/items/labyrinth_token']);
        priceState.unpriced.add('/items/labyrinth_token');
        priceState.shop['/items/labyrinth_token'] = 30;
        alchemyState.profits = { decompose: sealDecompose() };
        const el = itemTooltip('Seal of Gathering');
        await tooltipPrices.injectMultiActionProfitDisplay(el, '/items/seal_of_gathering', 0);
        const text = el.querySelector('.market-multi-action-injected').textContent;
        // 20 tokens x 30 x 100/hr = 60,000 kept, against 100 seals x 50 = 5,000
        expect(text).toContain('Decompose (self-use, keep Labyrinth Token): 55.0K/hr');
        // Valued at what keeping them saves: the shop items on the buy side, like every other kept output
        expect(priceState.shopSides).toContain('buy');
        expect(priceState.shopSides).not.toContain('sell');
        // The figure is named as a shop conversion, not passed off as a market price
        expect(text).toMatch(/Labyrinth Token valued at its Labyrinth Shop conversion \(.+\), not a market price\./);
        expect(text).toContain('(550/action)');
        expect(text).not.toContain('partly unpriced');
    });

    test('with no shop conversion either, the output stays unpriced and the line says so', async () => {
        settings.selfUseAlchemy = true;
        priceState.unpriced.add('/items/labyrinth_token');
        alchemyState.profits = { decompose: sealDecompose() };
        const el = itemTooltip('Seal of Gathering');
        await tooltipPrices.injectMultiActionProfitDisplay(el, '/items/seal_of_gathering', 0);
        expect(el.querySelector('.market-multi-action-injected').textContent).toContain('partly unpriced');
    });

    // Transmuting a held Vampirism: 100 actions/hr, always succeeds, one book per action
    const vampirismTransmute = () => ({
        actionType: 'transmute',
        itemHrid: '/items/vampirism',
        profitPerHour: 100,
        profitPerAction: 1,
        actionsPerHour: 100,
        successRate: 1,
        requirementCosts: [{ itemHrid: '/items/vampirism', count: 1, price: 700 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
    });
    const bookPrices = () => {
        taxState.rate = 0.1;
        priceState.sided = {
            '/items/frenzy': { buy: 1000, sell: 900 },
            '/items/puncture': { buy: 500, sell: 400 },
            '/items/vampirism': { buy: 700, sell: 600 },
        };
    };
    const transmuteText = async () => {
        alchemyState.profits = { transmute: vampirismTransmute() };
        const el = itemTooltip('Vampirism');
        await tooltipPrices.injectMultiActionProfitDisplay(el, '/items/vampirism', 0);
        return el.querySelector('.market-multi-action-injected').textContent;
    };

    test('with nothing kept, a transmute sells every output after tax and says so', async () => {
        settings.selfUseAlchemy = true;
        bookPrices();
        // Input: 600 after tax = 540, 100/hr = 54,000. Outputs: 30 Frenzy x 810 + 30 Puncture x 360
        // + 40 Vampirism back at the input's 540 = 56,700. Not 30 x 1,000 + 30 x 500 at the ask.
        expect(await transmuteText()).toContain('Transmute held item (self-use, sell outputs): 2.7K/hr');
    });

    test('a kept book is valued at the ask and named; the rest still sell after tax', async () => {
        settings.selfUseAlchemy = true;
        bookPrices();
        keepState.kept = new Set(['/items/frenzy']);
        // 30 Frenzy x 1,000 + 30 Puncture x 360 + 40 x 540 = 62,400, less 54,000
        expect(await transmuteText()).toContain('Transmute held item (self-use, keep Frenzy): 8.4K/hr');
    });

    test('in sell mode a marked book is sold and every other output is kept', async () => {
        settings.selfUseAlchemy = true;
        settings.markMeaning = 'sell';
        bookPrices();
        keepState.kept = new Set(['/items/frenzy']);
        const text = await transmuteText();
        // Frenzy is the marked one, so it is sold; Puncture is kept (and named), Frenzy is not
        expect(text).toContain('self-use, keep Puncture');
        expect(text).not.toContain('keep Frenzy');
        // 30 Frenzy x 810 (sold) + 30 Puncture x 500 (kept at the ask) + 40 x 540 (self-return) - 54,000
        expect(text).toContain('Transmute held item (self-use, keep Puncture): 6.9K/hr');
    });

    test('in sell mode with nothing marked every output is kept', async () => {
        settings.selfUseAlchemy = true;
        settings.markMeaning = 'sell';
        bookPrices();
        const text = await transmuteText();
        expect(text).not.toContain('sell outputs');
        expect(text).toContain('self-use, keep');
    });

    test('the footnote says which way the mark cuts', async () => {
        settings.selfUseAlchemy = true;
        alchemyState.profits = { decompose: cheeseSwordDecompose() };
        let block = await blockFor('/items/cheese_sword');
        expect(block.textContent).toContain(
            'Self-use: kept outputs at what you would pay, the rest sold after tax. K on a tooltip marks it kept.'
        );
        settings.markMeaning = 'sell';
        block = await blockFor('/items/cheese_sword');
        expect(block.textContent).toContain(
            'Self-use: marked outputs sold after tax, the rest kept at what you would pay. K on a tooltip marks it sold.'
        );
    });

    test('a kept item that is not among the outputs leaves the line selling', async () => {
        settings.selfUseAlchemy = true;
        bookPrices();
        keepState.kept = new Set(['/items/cheese']);
        expect(await transmuteText()).toContain('Transmute held item (self-use, sell outputs): 2.7K/hr');
    });

    test('nothing to say about an item no alchemy applies to', async () => {
        settings.selfUseAlchemy = true;
        expect(await blockFor('/items/cheese_sword')).toBeNull();
    });
});

describe('keep for self-use chip', () => {
    const settleLong = async () => {
        for (let i = 0; i < 40; i++) await Promise.resolve();
    };
    const press = (key, target = document.body) =>
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

    test('a translated client still gets the chip, from the item sprite', async () => {
        settings.selfUseAlchemy = true;
        const el = popper(`<div class="ItemTooltipText_itemTooltipText__x">
            <svg><use xlink:href="/static/media/items_sprite.abc.svg#frenzy"></use></svg>
            <div class="ItemTooltipText_name__2JAHA"><span>狂暴</span></div></div>`);
        observerState.handler(el);
        await settleLong();
        const chip = el.querySelector('.toolasha-selfuse-keep-chip');
        expect(chip?.getAttribute('data-item-hrid')).toBe('/items/frenzy');
    });

    test('turning the setting off removes a chip already drawn', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).not.toBeNull();
        settings.keepChip = false;
        for (const cb of settings.listeners?.itemTooltip_selfUseKeepChip || []) cb(false);
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();
    });

    test('a chip switched off while the keep list is still loading is not drawn', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        // Off before the pending read settles
        settings.keepChip = false;
        await settleLong();
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();
    });

    test('an alchemy output gets the chip, and K flips its mark', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        const chip = el.querySelector('.toolasha-selfuse-keep-chip');
        expect(chip?.textContent).toBe('☐ Keep (K)');
        expect(chip.getAttribute('data-item-hrid')).toBe('/items/frenzy');

        press('k');
        await settleLong();
        expect(keepState.kept.has('/items/frenzy')).toBe(true);
        expect(chip.textContent).toBe('☑ Kept (K)');

        press('K');
        await settleLong();
        expect(keepState.kept.has('/items/frenzy')).toBe(false);
        expect(chip.textContent).toBe('☐ Keep (K)');
    });

    test('the chip reads "Sell" in sell mode and flips with the same K key', async () => {
        settings.selfUseAlchemy = true;
        settings.markMeaning = 'sell';
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        const chip = el.querySelector('.toolasha-selfuse-keep-chip');
        expect(chip?.textContent).toBe('☐ Sell (K)');
        press('k');
        await settleLong();
        expect(keepState.kept.has('/items/frenzy')).toBe(true);
        expect(chip.textContent).toBe('☑ Sell (not kept) (K)');
    });

    test('the selling line alone does not bring the chip: it sells every output, so K changes nothing', async () => {
        settings.insteadOfSelling = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();
    });

    test('no chip with the keep-chip setting off, even with the self-use lines on', async () => {
        settings.selfUseAlchemy = true;
        settings.keepChip = false;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();
    });

    test('K is inert with the keep-chip setting off', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        expect(el.querySelector('.toolasha-selfuse-keep-chip')).not.toBeNull();
        settings.keepChip = false;
        press('k');
        await settleLong();
        expect(keepState.kept.size).toBe(0);
        el.querySelector('.toolasha-selfuse-keep-chip').click();
        await settleLong();
        expect(keepState.kept.size).toBe(0);
    });

    test('the chip is one compact tag with no separate press-K hint', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        const section = el.querySelector('.toolasha-selfuse-keep-chip').parentElement;
        expect(section.textContent).toBe('☐ Keep (K)');
    });

    test('a click on the chip flips the mark too', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        el.querySelector('.toolasha-selfuse-keep-chip').click();
        await settleLong();
        expect(keepState.kept.has('/items/frenzy')).toBe(true);
    });

    test('K typed into a field is left alone', async () => {
        settings.selfUseAlchemy = true;
        const el = itemTooltip('Frenzy');
        observerState.handler(el);
        await settleLong();
        const input = document.createElement('input');
        document.body.appendChild(input);
        press('k', input);
        await settleLong();
        expect(keepState.kept.size).toBe(0);
    });

    test('no chip with the self-use lines off, or on an item alchemy never yields', async () => {
        const off = itemTooltip('Frenzy');
        observerState.handler(off);
        await settleLong();
        expect(off.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();

        settings.selfUseAlchemy = true;
        const apple = itemTooltip('Apple');
        observerState.handler(apple);
        await settleLong();
        expect(apple.querySelector('.toolasha-selfuse-keep-chip')).toBeNull();
    });
});

describe('instead of selling', () => {
    // A Cheese Sword decomposes into 18 Cheese at 60% success: 10.8 cheese an action
    const swordDecompose = (overrides = {}) => ({
        actionType: 'decompose',
        itemHrid: '/items/cheese_sword',
        actionsPerHour: 100,
        successRate: 0.6,
        requirementCosts: [{ itemHrid: '/items/cheese_sword', count: 1, price: 45 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
        ...overrides,
    });
    const hover = async (name = 'Cheese Sword') => {
        const el = itemTooltip(name);
        observerState.handler(el);
        for (let i = 0; i < 40; i++) await Promise.resolve();
        return el;
    };
    const section = (el) => el.querySelector('.mwi-alchemy-instead-selling');

    beforeEach(() => {
        settings.insteadOfSelling = true;
        priceState.info = { '/items/cheese': { ask: 10, bid: 9 }, '/items/cheese_sword': { ask: 50, bid: 45 } };
        alchemyState.candidates = { 'decompose|/items/cheese_sword': [swordDecompose()] };
        // A day's stock of the swords, so no hour has to buy any (market-cap.test covers the copies that are bought)
        settings.inventory = ['/items/cheese_sword', '/items/twin_sword'].map((itemHrid) => ({
            itemHrid,
            count: 1_000_000,
            enhancementLevel: 0,
            itemLocationHrid: '/item_locations/inventory',
        }));
    });

    afterEach(() => {
        settings.inventory = undefined;
    });

    test('a character the game says cannot trade sees no line', async () => {
        settings.gameMode = 'ironcow';
        expect(section(await hover())).toBeNull();
    });

    test('a winning action is one headline against the bid after tax, the working in its hover text', async () => {
        const line = section(await hover());
        expect(line).not.toBeNull();
        // 10.8 cheese at a bid of 9 = 97.2 an action against a sword bid of 45
        // 52 more than selling every 36 s = 5,200 an hour
        expect(line.textContent).toBe('Instead of selling:• Decompose: +5.2K/hr (97/unit vs 45 after tax)');
        expect(line.querySelectorAll('[title]')).toHaveLength(1);
        const title = line.querySelector('[title^="Instead of selling"]').title;
        expect(title).toContain('52/unit more than selling');
        expect(title).toContain('36s/unit');
        expect(title).toContain('5.2K/hr of alchemy more than selling');
        // The headline figure takes the profit color, and so does the whole line
        expect(line.innerHTML).toContain('color: #0f0; font-weight: bold;">+5.2K/hr');
        expect(line.querySelector('[title^="Instead of selling"]').getAttribute('style')).toContain('color: #0f0');
    });

    test('with a gold rate the hourly figure is what is left over it', async () => {
        // 36 s at 1,000 an hour costs 10 a unit: 42 more than selling, 4,200 an hour
        settings.goldRate = 1000;
        const line = section(await hover());
        // The total comes first: 5,200 an hour before the 1,000 is taken off
        expect(line.textContent).toBe(
            'Instead of selling:• Decompose: 5.2K/hr, +4.2K/hr over your gold rate (87/unit vs 45 after tax)'
        );
        expect(line.querySelector('[title^="Instead of selling"]').title).toContain(
            '5.2K/hr more than selling before time value'
        );
    });

    test('the setting off draws nothing, even with a winning action', async () => {
        settings.insteadOfSelling = false;
        const el = await hover();
        expect(el.dataset.pricesProcessedItem).toBe('Cheese Sword');
        expect(section(el)).toBeNull();
    });

    test('the sales tax comes off both the bid and the outputs', async () => {
        taxState.rate = 0.5;
        // Cheese at 9 after tax 4.5 × 10.8 = 48.6 against a bid of 45 after tax 22.5
        expect((await hover()).querySelector('.mwi-alchemy-instead-selling').textContent).toBe(
            'Instead of selling:• Decompose: +2.6K/hr (49/unit vs 23 after tax)'
        );
    });

    test('an enhanced item draws nothing: its sale price is not the base bid', async () => {
        expect(section(await hover('Cheese Sword +3'))).toBeNull();
    });

    describe('with the craft routes', () => {
        const craft = () => ({
            kind: 'craft',
            productHrid: '/items/cheese',
            level: 0,
            sellValue: 45,
            valuePerUnit: 90,
            margin: 45,
            productSale: 500,
            otherInputsPerProduct: 10,
            heldUnitsPerProduct: 1,
            boughtHeldPerProduct: 0,
            enhanceCostPerProduct: 0,
            secondsPerProduct: 5,
            timeCostPerProduct: 0,
        });
        beforeEach(() => {
            settings.craftInsteadOfSelling = true;
            craftState.pending = false;
            craftState.routes = [craft()];
            craftState.settled = [craft()];
        });
        afterEach(() => {
            settings.craftInsteadOfSelling = false;
            craftState.routes = [];
            craftState.settled = [];
        });

        test('the real tooltip pass draws them into the selling section, after the winning action', async () => {
            const el = await hover();
            const lines = [...section(el).querySelectorAll('[title]')].map((l) => l.textContent);
            expect(lines[0]).toMatch(/^• Decompose/);
            expect(lines[1]).toBe('• Craft Cheese: +45/unit (90/unit vs 45 after tax)');
        });

        test('they go before a red "Selling wins" line, which stays about alchemy', async () => {
            alchemyState.candidates['decompose|/items/cheese_sword'] = [swordDecompose({ catalystCostPerHour: 6000 })];
            const lines = [...section(await hover()).querySelectorAll('[title]')].map((l) => l.textContent);
            expect(lines[0]).toMatch(/^• Craft Cheese/);
            expect(lines[1]).toMatch(/^• Selling wins: 45 after tax vs best alchemy/);
        });

        test('parent off, own setting off, and an enhanced item each draw nothing', async () => {
            settings.insteadOfSelling = false;
            expect((await hover()).querySelector('.mwi-craft-instead-lines')).toBeNull();
            settings.insteadOfSelling = true;
            settings.craftInsteadOfSelling = false;
            expect((await hover()).querySelector('.mwi-craft-instead-lines')).toBeNull();
            settings.craftInsteadOfSelling = true;
            expect((await hover('Cheese Sword +3')).querySelector('.mwi-craft-instead-lines')).toBeNull();
        });

        test('a setting turned off while the recipes were costed draws nothing', async () => {
            craftState.pending = true;
            const el = itemTooltip('Cheese Sword');
            observerState.handler(el);
            settings.craftInsteadOfSelling = false;
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(el.querySelector('.mwi-craft-instead-lines')).toBeNull();
        });
    });

    test('a loss to selling draws one red line with both figures', async () => {
        // 10.8 cheese at a bid of 9 = 97.2 less a 60 catalyst spend: worth 37 an action against a bid of 45
        alchemyState.candidates['decompose|/items/cheese_sword'] = [swordDecompose({ catalystCostPerHour: 6000 })];
        const line = section(await hover());
        expect(line.textContent).toMatch(
            /^Instead of selling:• Selling wins: 45 after tax vs best alchemy \d+\/unit \(decompose\)$/
        );
        // The whole line is the loss color, so it reads without reading it
        expect(line.querySelector('[title^="Instead of selling"]').getAttribute('style')).toContain('color: #f00');
        expect(line.innerHTML).not.toContain('opacity: 0.7;');
        expect(line.innerHTML).not.toContain('#0f0');
        // No gold rate: time is free, so the hover names no time charge
        expect(line.querySelector('[title^="Instead of selling"]').title).not.toContain('time at your gold rate');
        expect(line.querySelector('[title^="Instead of selling"]').title).toContain('36s/unit');
    });

    test('a loss to selling shows the time charged at the gold rate in its hover', async () => {
        // 36 s at 1,000 an hour is 10 a unit: the alchemy figure before it is 10 more than the line's
        settings.goldRate = 1000;
        alchemyState.candidates['decompose|/items/cheese_sword'] = [swordDecompose({ catalystCostPerHour: 6000 })];
        const line = section(await hover());
        const shown = Number(line.textContent.match(/best alchemy (\d+)\/unit/)[1]);
        const title = line.querySelector('[title^="Instead of selling"]').title;
        const before = Number(title.match(/(\d+)\/unit before 10 time at your gold rate/)[1]);
        expect(before - shown).toBeGreaterThanOrEqual(9);
        expect(before - shown).toBeLessThanOrEqual(11);
    });

    test('a losing route with an unpriced output keeps the lower-bound form', async () => {
        priceState.info['/items/twin_sword'] = { ask: 80, bid: 400 };
        priceState.info['/items/cheese_sword'] = {};
        alchemyState.candidates['decompose|/items/twin_sword'] = [
            swordDecompose({ itemHrid: '/items/twin_sword', successRate: 1, requirementCosts: [{ count: 1 }] }),
        ];
        const line = section(await hover('Twin Sword'));
        expect(line.textContent).toContain(
            'Selling wins: 400 after tax vs best alchemy ≥45/unit (decompose) (an output unpriced)'
        );
    });

    test('no bid draws nothing', async () => {
        priceState.info['/items/cheese_sword'] = { ask: 50 };
        expect(section(await hover())).toBeNull();
    });

    test('a zero bid draws nothing', async () => {
        priceState.info['/items/cheese_sword'] = { ask: 50, bid: 0 };
        expect(section(await hover())).toBeNull();
    });

    test('an item with no alchemy action draws nothing', async () => {
        priceState.info['/items/apple'] = { ask: 5, bid: 4 };
        expect(section(await hover('Apple'))).toBeNull();
    });

    test('a winning route draws no "selling wins" line', async () => {
        expect(section(await hover()).textContent).not.toContain('Selling wins');
    });

    test('every output unpriced draws nothing', async () => {
        priceState.info['/items/cheese'] = {};
        expect(section(await hover())).toBeNull();
    });

    test('an unpriced output that still wins is a lower bound with a short visible caveat', async () => {
        // The twin sword also yields a cheese sword, which has no bid
        priceState.info['/items/twin_sword'] = { ask: 80, bid: 40 };
        priceState.info['/items/cheese_sword'] = {};
        alchemyState.candidates['decompose|/items/twin_sword'] = [
            swordDecompose({ itemHrid: '/items/twin_sword', successRate: 1, requirementCosts: [{ count: 1 }] }),
        ];
        const line = section(await hover('Twin Sword'));
        // 5 cheese × 9 = 45 against a bid of 40; the cheese sword has no bid, so it adds nothing
        expect(line.textContent).toBe(
            'Instead of selling:• Decompose: ≥+500/hr (≥45/unit vs 40 after tax) (an output unpriced)'
        );
    });

    test('the hover text says every output is sold, whatever the K meaning, with no kept list', async () => {
        for (const meaning of ['sell', 'keep']) {
            settings.markMeaning = meaning;
            const title = section(await hover()).querySelector('[title^="Instead of selling"]').title;
            expect(title).toContain('every output is sold at your sell price after tax (K marks do not apply)');
            expect(title).not.toContain('K to');
            expect(title).not.toContain('counts');
        }
    });
});

describe('instead of buying', () => {
    // A Cheese Sword decomposes into 18 Cheese at 60% success, 100 actions an hour
    const swordDecompose = () => ({
        actionType: 'decompose',
        itemHrid: '/items/cheese_sword',
        actionsPerHour: 100,
        successRate: 0.6,
        requirementCosts: [{ itemHrid: '/items/cheese_sword', count: 1, price: 50 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
    });
    const hoverCheese = async () => {
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        for (let i = 0; i < 40; i++) await Promise.resolve();
        return el;
    };

    beforeEach(() => {
        priceState.info = { '/items/cheese': { ask: 10, bid: 9 }, '/items/cheese_sword': { ask: 50, bid: 45 } };
        alchemyState.candidates = { 'decompose|/items/cheese_sword': [swordDecompose()] };
    });

    test('the setting off draws nothing, even with a cheaper route', async () => {
        const el = await hoverCheese();
        expect(el.dataset.pricesProcessedItem).toBe('Cheese');
        expect(el.querySelector('.mwi-alchemy-instead')).toBeNull();
    });

    test('the setting on, a character the game says cannot trade sees no line', async () => {
        settings.insteadOfBuying = true;
        settings.gameMode = 'ironcow';
        const el = await hoverCheese();
        expect(el.dataset.pricesProcessedItem).toBe('Cheese');
        expect(el.querySelector('.mwi-alchemy-instead')).toBeNull();
    });

    test('the setting on names the cheaper source and what it saves', async () => {
        settings.insteadOfBuying = true;
        const el = await hoverCheese();
        const section = el.querySelector('.mwi-alchemy-instead');
        expect(section).not.toBeNull();
        // 50 / (18 × 0.6) = 4.63 a cheese against an ask of 10: 5.37 saved, 1,080 cheese an hour
        // Hourly first, the per-unit saving and the units an hour in brackets
        // 100 actions an hour at 60% × 18 cheese: 1,080 cheese an hour
        expect(section.textContent).toContain(
            'Instead of buying:• Decompose Cheese Sword: 5.8K/hr (saves 5/unit, ~1.1K units/hr)'
        );
        expect(section.textContent).not.toContain('gold rate');
        // A route that saves colors its whole line, not only the figure
        expect(section.querySelector('[title]').getAttribute('style')).toContain('color: #0f0');
    });

    test('a gold rate says the hourly figure is over it, with the units an hour', async () => {
        settings.insteadOfBuying = true;
        settings.goldRate = 100;
        const el = await hoverCheese();
        const text = el.querySelector('.mwi-alchemy-instead').textContent;
        expect(text).toMatch(/: \+[\d.]+K?\/hr over your gold rate \(saves [\d.]+\/unit, ~1\.1K units\/hr/);
    });

    test('the working is hover text, not a second line, and shows what making it to sell nets', async () => {
        settings.insteadOfBuying = true;
        // 50 / (18 × 0.6) = 4.63 a cheese; a bid of 2 pays less than that after tax
        priceState.info['/items/cheese'] = { ask: 10, bid: 2 };
        const section = (await hoverCheese()).querySelector('.mwi-alchemy-instead');
        // One line per route: no muted detail line under the headline
        expect(section.querySelectorAll('[title]')).toHaveLength(1);
        expect(section.textContent).not.toContain('selling instead');
        expect(section.textContent).not.toContain('vs 10 ask');
        const hover = section.querySelector('[title^="Instead of buying"]').title;
        expect(hover).toMatch(/selling instead: -[\d.]+\/unit/);
        expect(hover).toContain('vs 10 ask');
        clearInsteadCache();
        priceState.info['/items/cheese'] = { ask: 10 };
        const none = (await hoverCheese()).querySelector('.mwi-alchemy-instead [title^="Instead of buying"]').title;
        expect(none).not.toContain('selling instead');
    });

    describe('the pointer to the dictionary calculator', () => {
        const HINT = 'Amounts: item dictionary \u2192 Get it by transmuting';
        const hover = async (name) => {
            const el = itemTooltip(name);
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            return el;
        };
        const vampirismToFrenzy = () => ({
            actionType: 'transmute',
            itemHrid: '/items/vampirism',
            actionsPerHour: 100,
            successRate: 0.5,
            requirementCosts: [{ itemHrid: '/items/vampirism', count: 1, price: 100 }],
            catalystCostPerHour: 0,
            totalTeaCostPerHour: 0,
            dropRevenues: [],
        });

        beforeEach(() => {
            settings.insteadOfBuying = true;
            alchemyState.candidates = { 'transmute|/items/vampirism': [vampirismToFrenzy()] };
        });

        test('a book the calculator covers gets it as the last muted line of the group, when a route beats the ask', async () => {
            priceState.info = { '/items/frenzy': { ask: 1000, bid: 900 }, '/items/vampirism': { ask: 100, bid: 90 } };
            const section = (await hover('Frenzy')).querySelector('.mwi-alchemy-instead');
            expect(section.textContent).toContain('Transmute Vampirism');
            expect(section.textContent.endsWith(HINT)).toBe(true);
            expect(section.textContent.match(/Amounts:/g)).toHaveLength(1);
        });

        test('it shows under the no-cheaper-route line too, since that group renders', async () => {
            priceState.info = { '/items/frenzy': { ask: 100, bid: 90 }, '/items/vampirism': { ask: 700, bid: 600 } };
            const section = (await hover('Frenzy')).querySelector('.mwi-alchemy-instead');
            expect(section.textContent).toContain('No alchemy route beats');
            expect(section.textContent.endsWith(HINT)).toBe(true);
        });

        test('no group, no hint; and an item the calculator does not cover gets none', async () => {
            // Frenzy with no real ask: the group draws nothing
            priceState.info = { '/items/vampirism': { ask: 100, bid: 90 } };
            expect((await hover('Frenzy')).textContent).not.toContain(HINT);
            // Cheese has its group (the sword route) but is not a transmutable book
            priceState.info = { '/items/cheese': { ask: 10, bid: 9 }, '/items/cheese_sword': { ask: 50, bid: 45 } };
            alchemyState.candidates = { 'decompose|/items/cheese_sword': [swordDecompose()] };
            const cheese = await hover('Cheese');
            expect(cheese.querySelector('.mwi-alchemy-instead')).not.toBeNull();
            expect(cheese.textContent).not.toContain(HINT);
        });

        test('the book calculator setting off draws no hint, as the dictionary shows no section', async () => {
            settings.skillbook = false;
            priceState.info = { '/items/frenzy': { ask: 1000, bid: 900 }, '/items/vampirism': { ask: 100, bid: 90 } };
            const section = (await hover('Frenzy')).querySelector('.mwi-alchemy-instead');
            expect(section.textContent).toContain('Transmute Vampirism');
            expect(section.textContent).not.toContain(HINT);
            delete settings.skillbook;
        });

        test('any item some other item transmutes into gets it, not only a book', async () => {
            const { default: dataManager } = await import('../../core/data-manager.js');
            const table =
                dataManager.getInitClientData().itemDetailMap['/items/vampirism'].alchemyDetail.transmuteDropTable;
            // The book's table now also drops Cheese, a plain item: the calculator covers it
            table.push({ itemHrid: '/items/cheese', dropRate: 0.1, minCount: 1, maxCount: 1 });
            const swapped = { ...dataManager.getInitClientData().itemDetailMap };
            const real = dataManager.getInitClientData;
            dataManager.getInitClientData = () => ({ ...real(), itemDetailMap: swapped });
            try {
                priceState.info = { '/items/cheese': { ask: 10, bid: 9 }, '/items/cheese_sword': { ask: 50, bid: 45 } };
                alchemyState.candidates = { 'decompose|/items/cheese_sword': [swordDecompose()] };
                const cheese = (await hover('Cheese')).querySelector('.mwi-alchemy-instead');
                expect(cheese.textContent.endsWith(HINT)).toBe(true);
            } finally {
                table.pop();
                dataManager.getInitClientData = real;
            }
        });
    });

    test('an unpriced output stays visible as a short suffix on the headline', () => {
        const alt = {
            sourceHrid: '/items/cheese_sword',
            actionType: 'decompose',
            costPerUnit: 4,
            timeCostPerUnit: 0,
            saving: 6,
            savingPerHour: null,
            sellingPerUnit: null,
            secondsPerUnit: 10,
            kept: [],
        };
        const el = document.createElement('div');
        el.innerHTML = tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...alt, partlyUnpriced: true }]);
        expect(el.textContent).toContain('(an output unpriced)');
        expect(el.querySelector('[title]').title).not.toContain('an output unpriced');
        el.innerHTML = tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...alt, partlyUnpriced: false }]);
        expect(el.textContent).not.toContain('unpriced');
    });

    test('selling instead is a lower bound when an output is unpriced, exact when everything is priced', () => {
        const alt = {
            sourceHrid: '/items/cheese_sword',
            actionType: 'decompose',
            costPerUnit: 4,
            timeCostPerUnit: 0,
            saving: 6,
            savingPerHour: null,
            sellingPerUnit: 3,
            secondsPerUnit: 10,
            kept: [],
        };
        const partly = tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...alt, partlyUnpriced: true }]);
        expect(partly).toContain('selling instead: ≥3/unit');
        const priced = tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...alt, partlyUnpriced: false }]);
        expect(priced).toContain('selling instead: 3/unit');
        expect(priced).not.toContain('≥');
    });

    describe('a source the market cannot supply', () => {
        const alt = {
            sourceHrid: '/items/cheese_sword',
            actionType: 'decompose',
            costPerUnit: 4,
            timeCostPerUnit: 0,
            saving: 280_600,
            savingPerHour: 2_100_000_000,
            sellingPerUnit: null,
            secondsPerUnit: 0.5,
            partlyUnpriced: false,
            kept: [],
        };
        const draw = (supply) => {
            const el = document.createElement('div');
            el.innerHTML = tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...alt, supply }]);
            return el;
        };

        test('a rarely sold one keeps the saving per unit and drops every hourly figure', () => {
            const el = draw({ pace: 0.0001, rare: true, label: 'rarely sold', detail: 'limited by buying: x' });
            expect(el.textContent).toContain('saves 280.6K/unit (rarely sold)');
            expect(el.textContent).not.toContain('/hr');
            expect(el.querySelector('[title]').title).toContain('limited by buying: x');
        });

        test('a capped one has the hourly saving and units cut to the supply', () => {
            const el = draw({ pace: 0.5, rare: false, label: 'buy-capped', detail: 'limited by buying: x' });
            expect(el.textContent).toContain('1.1B/hr');
            expect(el.textContent).toContain('~3.6K units/hr');
            expect(el.textContent).toContain('(buy-capped)');
        });

        test('a supplied one reads as before', () => {
            const text = draw(undefined).textContent;
            expect(text).toContain('2.1B/hr');
            expect(text).toContain('~7.2K units/hr');
            expect(text).not.toContain('sold');
        });
    });

    describe('the detail line', () => {
        const base = {
            sourceHrid: '/items/cheese_sword',
            actionType: 'decompose',
            costPerUnit: 4,
            timeCostPerUnit: 0,
            saving: 6,
            savingPerHour: null,
            sellingPerUnit: null,
            secondsPerUnit: 10,
            partlyUnpriced: false,
            kept: [],
        };
        const detail = (alt) => tooltipPrices.buildInsteadOfBuyingHTML(10, [{ ...base, ...alt }]);

        test('seconds per unit keep a decimal under 10 s and the usual format from there', () => {
            expect(detail({ secondsPerUnit: 0.3 })).toContain('0.3s/unit');
            expect(detail({ secondsPerUnit: 9.97 })).not.toContain('10.0s');
            expect(detail({ secondsPerUnit: 26 })).toContain('26s/unit');
            expect(detail({ secondsPerUnit: 71 })).toContain('1m 11s/unit');
        });

        test('an hourly rate is a lower bound when an output is unpriced', () => {
            const withGold = { savingPerHour: 5000, timeCostPerUnit: 2 };
            const noGold = { savingPerHour: 5000, timeCostPerUnit: 0 };
            expect(detail({ ...withGold, partlyUnpriced: true })).toContain(': <span');
            expect(detail({ ...withGold, partlyUnpriced: true })).toContain('">≥5.0K/hr over your gold rate</span>');
            expect(detail({ ...noGold, partlyUnpriced: true })).toContain('">≥5.0K/hr</span>');
            expect(detail(withGold)).toContain('">+5.0K/hr over your gold rate</span>');
            expect(detail(noGold)).toContain('">5.0K/hr</span>');
        });

        describe('the highlighted figure', () => {
            // saving 6/unit at 10 s a unit with 2/unit of time value: 2160/hr over the rate, 2880/hr before it
            const timed = { savingPerHour: 2160, timeCostPerUnit: 2 };
            const green = (html, text) => expect(html).toContain(`color: #0f0; font-weight: bold;">${text}</span>`);

            afterEach(() => {
                settings.insteadHeadline = undefined;
            });

            test('the hourly saving is green and first by default, the per-unit saving in brackets', () => {
                const html = detail(timed);
                green(html, '+2.2K/hr over your gold rate');
                expect(html).toContain('(saves 6/unit, ~360 units/hr)');
                expect(html).not.toContain('font-weight: bold;">6/unit');
                expect(html.indexOf('/hr over your gold rate')).toBeLessThan(html.indexOf('saves 6/unit'));
            });

            test('saving per unit leads when picked, the hourly figures in brackets', () => {
                settings.insteadHeadline = 'perUnit';
                const html = detail(timed);
                green(html, 'saves 6/unit');
                expect(html).toContain('(+2.2K/hr over your gold rate, ~360 units/hr)');
                expect(html).not.toContain('font-weight: bold;">+2.2K');
                expect(html).toContain('2.9K/hr before time value');
                settings.insteadHeadline = 'perUnit';
                green(detail({ ...timed, partlyUnpriced: true }), 'saves ≥6/unit');
            });

            test('saving per hour over the time value leads and is green; the per-unit saving stays', () => {
                settings.insteadHeadline = 'perHour';
                const html = detail(timed);
                green(html, '+2.2K/hr over your gold rate');
                expect(html).toContain('(saves 6/unit, ~360 units/hr)');
                expect(html).not.toContain('font-weight: bold;">6/unit');
            });

            test('alchemy gold/hr adds the time value back', () => {
                settings.insteadHeadline = 'grossPerHour';
                const html = detail(timed);
                green(html, '2.9K/hr');
                expect(html).toContain('+2.2K/hr over your gold rate)');
                expect(html).toContain('saves 6/unit');
            });

            test('without a time value the gross figure equals the saving rate', () => {
                settings.insteadHeadline = 'grossPerHour';
                green(detail({ savingPerHour: 2160, timeCostPerUnit: 0 }), '2.2K/hr');
            });

            test('lower-bound markers stay on the highlighted figure in every mode', () => {
                const partly = { ...timed, partlyUnpriced: true };
                green(detail(partly), '≥2.2K/hr over your gold rate');
                settings.insteadHeadline = 'perHour';
                green(detail(partly), '≥2.2K/hr over your gold rate');
                settings.insteadHeadline = 'grossPerHour';
                green(detail(partly), '≥2.9K/hr');
            });

            test('an hourly mode falls back to the per-unit saving when there is no rate', () => {
                settings.insteadHeadline = 'perHour';
                green(detail({ savingPerHour: null }), 'saves 6/unit');
            });

            test('a negative figure takes the loss color', () => {
                expect(detail({ saving: -3 })).toContain('color: #f00; font-weight: bold;">saves -3/unit');
            });
        });

        test('a negative cost reads as a gain, a lower bound when an output is unpriced', () => {
            expect(detail({ costPerUnit: -44200 })).toContain('gains 44.2K/unit vs 10 ask');
            expect(detail({ costPerUnit: -44200 })).not.toContain('-44.2K');
            expect(detail({ costPerUnit: -44200, partlyUnpriced: true })).toContain('gains ≥44.2K/unit');
            expect(detail({ costPerUnit: 4 })).toContain('4/unit vs 10 ask');
            // A positive cost missing an unpriced credit is an upper bound
            expect(detail({ costPerUnit: 4, partlyUnpriced: true })).toContain('≤4/unit vs 10 ask');
        });

        test('the buy side is named by the pricing settings, not always ask', () => {
            expect(detail({})).toContain('vs 10 ask');
            settings.pricingMode = 'optimistic';
            expect(detail({})).toContain('vs 10 bid');
            settings.patientTickBuy = true;
            expect(detail({})).toContain('vs 10 bid +1');
        });
        test('kept outputs say they are counted at the buy side, with the K hint for the mode', () => {
            const kept = ['/items/cheese', '/items/cheese_sword'];
            settings.markMeaning = 'sell';
            expect(detail({ kept })).toContain('at ask (K to sell)');
            expect(detail({ kept })).not.toContain('keeps');
            settings.markMeaning = 'keep';
            expect(detail({ kept })).toContain('at ask (K to unmark)');
        });
    });

    test('the hover text describes outputs the way the K marks mean them', async () => {
        settings.insteadOfBuying = true;
        settings.markMeaning = 'sell';
        const sellTitle = (await hoverCheese()).querySelector(
            '.mwi-alchemy-instead [title^="Instead of buying"]'
        ).title;
        expect(sellTitle).toContain('every other output kept and valued at your buy price');
        settings.markMeaning = 'keep';
        const keepTitle = (await hoverCheese()).querySelector(
            '.mwi-alchemy-instead [title^="Instead of buying"]'
        ).title;
        expect(keepTitle).toContain('every other output sold at your sell price after tax');
    });

    describe('an item with many sources', () => {
        const knife = (i) => `/items/curd_knife_${i}`;
        const knifeDecompose = (i) => ({ ...swordDecompose(), itemHrid: knife(i), successRate: 1 });
        /** Let the background job's slices run */
        const settleJob = async () => {
            for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
        };

        beforeEach(() => {
            settings.insteadOfBuying = true;
            priceState.info['/items/curd'] = { ask: 100, bid: 90 };
            for (const i of [1, 2, 3, 4, 5, 6]) {
                // Knife 3 is the cheapest: 10 curd for 30 + 10 × i
                priceState.info[knife(i)] = { ask: i === 3 ? 30 : 300 + 10 * i, bid: 1 };
                alchemyState.candidates[`decompose|${knife(i)}`] = [knifeDecompose(i)];
            }
        });

        test('the hover places a hidden section and fills it once the routes are known', async () => {
            const el = itemTooltip('Curd');
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            const placed = el.querySelector('.mwi-alchemy-instead');
            expect(placed).not.toBeNull();
            expect(placed.style.display).toBe('none');
            expect(placed.textContent).toBe('');

            await settleJob();
            const section = el.querySelector('.mwi-alchemy-instead');
            expect(section).toBe(placed);
            expect(section.style.display).toBe('');
            // 30 / 10 = 3 a curd against an ask of 100
            expect(section.textContent).toContain('• Decompose Curd Knife 3:');
            expect(section.textContent).toContain('(saves 97/unit');
        });

        test('a tooltip that moved on is not filled', async () => {
            const el = itemTooltip('Curd');
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            const placed = el.querySelector('.mwi-alchemy-instead');
            // The tooltip is processing another item by the time the routes are known
            el.dataset.pricesProcessedItem = 'Apple';
            await settleJob();
            expect(placed.textContent).toBe('');
            expect(placed.style.display).toBe('none');
        });

        test('disabling the feature mid-job leaves the placed section unfilled', async () => {
            const el = itemTooltip('Curd');
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            const placed = el.querySelector('.mwi-alchemy-instead');
            expect(placed).not.toBeNull();
            tooltipPrices.disable();
            await settleJob();
            expect(placed.textContent).toBe('');
            expect(placed.isConnected && placed.style.display === '').toBe(false);
        });

        test('a placed section with only dearer routes becomes the dim no-route line', async () => {
            for (const i of [1, 2, 3, 4, 5, 6]) priceState.info[knife(i)] = { ask: 5000, bid: 1 };
            const el = itemTooltip('Curd');
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            const placed = el.querySelector('.mwi-alchemy-instead');
            expect(placed).not.toBeNull();
            await settleJob();
            const section = el.querySelector('.mwi-alchemy-instead');
            expect(section).toBe(placed);
            expect(section.style.display).toBe('');
            expect(section.textContent).toBe('Instead of buying:• No alchemy route beats the ask');
        });

        test('the no-route line says so when a losing route had an unpriced output', () => {
            const div = document.createElement('div');
            div.innerHTML = tooltipPrices.buildNoCheaperRouteHTML(true);
            expect(div.textContent).toBe('Instead of buying:• No alchemy route beats the ask (some outputs unpriced)');
            // Buying wins: the whole line is the loss color, not dimmed
            const line = div.querySelector('[title]');
            expect(line.getAttribute('style')).toContain('color: #f00');
            expect(line.getAttribute('style')).not.toContain('opacity');
        });

        test('the no-route line names the buy side the routes were compared against', () => {
            settings.pricingMode = 'optimistic';
            settings.patientTickBuy = true;
            try {
                const div = document.createElement('div');
                div.innerHTML = tooltipPrices.buildNoCheaperRouteHTML();
                expect(div.textContent).toBe('Instead of buying:• No alchemy route beats the bid +1');
            } finally {
                settings.pricingMode = undefined;
                settings.patientTickBuy = false;
            }
        });

        test('sources that cannot be priced draw nothing', async () => {
            for (const i of [1, 2, 3, 4, 5, 6]) delete priceState.info[knife(i)];
            const el = itemTooltip('Curd');
            observerState.handler(el);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            await settleJob();
            expect(el.querySelector('.mwi-alchemy-instead')).toBeNull();
        });
    });

    test('the setting on says no route beats the ask when buying is cheaper', async () => {
        settings.insteadOfBuying = true;
        priceState.info['/items/cheese_sword'] = { ask: 500, bid: 450 };
        const el = await hoverCheese();
        expect(el.dataset.pricesProcessedItem).toBe('Cheese');
        expect(el.querySelector('.mwi-alchemy-instead').textContent).toBe(
            'Instead of buying:• No alchemy route beats the ask'
        );
    });

    test('no line at all for an item with no real ask, or no alchemy source', async () => {
        settings.insteadOfBuying = true;
        priceState.info['/items/cheese'] = { bid: 9 };
        priceState.info['/items/cheese_sword'] = { ask: 500, bid: 450 };
        expect((await hoverCheese()).querySelector('.mwi-alchemy-instead')).toBeNull();
        const apple = itemTooltip('Apple');
        observerState.handler(apple);
        for (let i = 0; i < 40; i++) await Promise.resolve();
        expect(apple.dataset.pricesProcessedItem).toBe('Apple');
        expect(apple.querySelector('.mwi-alchemy-instead')).toBeNull();
    });
});

describe('scroll stack duration', () => {
    const settleLong = async () => {
        for (let i = 0; i < 40; i++) await Promise.resolve();
    };
    const scrollTooltip = (name, count) =>
        popper(`<div class="ItemTooltipText_itemTooltipText__x">
            <div class="ItemTooltipText_name__2JAHA"><span>${name}</span></div>
            <div>Amount: ${count}</div></div>`);
    const lineFor = async (name, count) => {
        const el = scrollTooltip(name, count);
        observerState.handler(el);
        await settleLong();
        return el.querySelector('.market-scroll-duration-injected');
    };

    test('492 held shows how long all of them last', async () => {
        expect((await lineFor('Scroll of Wisdom', 492))?.textContent).toBe('All 492: 10d 6h');
    });

    test('5 held shows 2h 30m', async () => {
        expect((await lineFor('Scroll of Wisdom', 5))?.textContent).toBe('All 5: 2h 30m');
    });

    test('one held shows nothing', async () => {
        expect(await lineFor('Scroll of Wisdom', 1)).toBeNull();
    });

    test('a scroll with no duration in the buff table shows nothing', async () => {
        expect(await lineFor('Scroll of Mystery', 20)).toBeNull();
    });

    test('a non-scroll shows nothing', async () => {
        expect(await lineFor('Frenzy', 20)).toBeNull();
    });
});

describe('buildDetailedProfitDisplay Best plan row', () => {
    // Two direct materials at 100 ask / 90 bid each: Total 200 / 180 per action
    const profitData = {
        itemHrid: '/items/gadget',
        outputAmount: 1,
        materialCosts: [
            { itemHrid: '/items/alloy', itemName: 'Alloy', amount: 1 },
            { itemHrid: '/items/ore', itemName: 'Ore', amount: 1 },
        ],
    };
    const leaf = (totalCost) => ({ strategy: 'buy', unitCost: totalCost, totalCost, children: [] });
    const rootOf = (unitCost, children) => ({ strategy: 'craft', unitCost, totalCost: unitCost, children });
    const render = () => tooltipPrices.buildDetailedProfitDisplay(profitData, false);

    beforeEach(() => {
        settings.subMaterials = true;
        settings.flat = false;
        planState.prices = {
            '/items/alloy': { ask: 100, bid: 90 },
            '/items/ore': { ask: 100, bid: 90 },
        };
        planState.planner = vi.fn((_hrid, _qty, mode) =>
            rootOf(mode === 'ask' ? 120 : 110, [leaf(mode === 'ask' ? 120 : 110)])
        );
    });

    afterEach(() => {
        planState.planner = null;
        planState.prices = {};
    });

    test('appears, with its note, when sub-crafting is cheaper than the Total row', () => {
        const html = render();

        expect(html).toContain('Best plan');
        expect(html).toContain(formatKMB(120));
        expect(html).toContain(formatKMB(110));
        expect(html).toContain('Profit above uses the Total row');
        expect(html).not.toContain('≥');
    });

    test('is hidden when the plan costs the same as the Total row', () => {
        planState.planner = vi.fn((_hrid, _qty, mode) => rootOf(mode === 'ask' ? 200 : 180, []));

        expect(render()).not.toContain('Best plan');
    });

    test('Gourmet on the item itself does not make one action look cheaper than the Total row', () => {
        planState.planner = vi.fn((_hrid, _qty, mode) => ({
            ...rootOf((mode === 'ask' ? 200 : 180) / 1.12, []),
            gourmetBonus: 0.12,
            gourmetCounted: true,
        }));

        expect(render()).not.toContain('Best plan');
    });

    test('a crafted sub-material keeps its Gourmet share, says so, and a partial bill reads it the same way', () => {
        const unpriced = { strategy: 'buy', unitCost: Infinity, totalCost: Infinity, children: [] };
        const brewed = (extra) => ({
            strategy: 'craft',
            quantity: 1,
            outputCount: 1,
            actionsNeeded: 1,
            gourmetBonus: 0.25,
            gourmetCounted: true,
            ...extra,
        });
        planState.planner = vi.fn(() => rootOf(80, [brewed({ unitCost: 80, totalCost: 80, children: [leaf(100)] })]));
        expect(render()).toContain('counts Gourmet');

        planState.planner = vi.fn(() =>
            rootOf(Infinity, [brewed({ unitCost: Infinity, totalCost: Infinity, children: [leaf(100), unpriced] })])
        );
        expect(render()).toContain(`≥ ${formatKMB(80)}`);
    });

    test('is hidden with the setting off, without asking the planner', () => {
        settings.subMaterials = false;

        expect(render()).not.toContain('Best plan');
        expect(planState.planner).not.toHaveBeenCalled();
    });

    test('is hidden while the direct-recipe-only setting is on', () => {
        settings.flat = true;

        expect(render()).not.toContain('Best plan');
    });

    test('is hidden when the planner is not loaded', () => {
        planState.planner = null;

        expect(render()).not.toContain('Best plan');
    });

    test('an unpriced sub-material is a floor marked with a ≥, never a free leg', () => {
        const unpriced = { strategy: 'buy', unitCost: Infinity, totalCost: Infinity, children: [] };
        planState.planner = vi.fn((_hrid, _qty, mode) => rootOf(Infinity, [leaf(mode === 'ask' ? 70 : 60), unpriced]));

        const html = render();

        expect(html).toContain(`≥ ${formatKMB(70)}`);
        expect(html).toContain(`≥ ${formatKMB(60)}`);
        expect(html).toContain('has no market price');
    });

    test('a 2-yield intermediate with one unpriced input gives a per-unit floor of 50, not 100', () => {
        const unpriced = { strategy: 'buy', unitCost: Infinity, totalCost: Infinity, children: [] };
        const intermediate = {
            strategy: 'craft',
            quantity: 1,
            outputCount: 2,
            actionsNeeded: 1,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [leaf(100), unpriced],
        };
        planState.planner = vi.fn(() => rootOf(Infinity, [intermediate]));

        const html = render();

        expect(html).toContain(`≥ ${formatKMB(50)}`);
        expect(html).not.toContain(`≥ ${formatKMB(100)}`);
    });

    test('the same floor holds for an intermediate nested under another', () => {
        const unpriced = { strategy: 'buy', unitCost: Infinity, totalCost: Infinity, children: [] };
        const inner = {
            strategy: 'craft',
            quantity: 1,
            outputCount: 2,
            actionsNeeded: 1,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [leaf(100), unpriced],
        };
        const outer = {
            strategy: 'craft',
            quantity: 1,
            outputCount: 1,
            actionsNeeded: 1,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [inner, leaf(10)],
        };
        planState.planner = vi.fn(() => rootOf(Infinity, [outer]));

        expect(render()).toContain(`≥ ${formatKMB(60)}`);
    });

    test('a priced leg is billed at the average Artisan count, so the floor never exceeds the complete cost', () => {
        // 4 per craft at 10% Artisan: the plan buys 4 whole units (400) but the complete bill uses 3.6 (360)
        const artisanLeaf = {
            strategy: 'buy',
            quantity: 4,
            unitCost: 100,
            totalCost: 400,
            children: [],
            craftInputMeta: { countPerAction: 4, artisanBonus: 0.1 },
        };
        const unpriced = {
            strategy: 'buy',
            quantity: 1,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [],
            craftInputMeta: { countPerAction: 1, artisanBonus: 0.1 },
        };
        const root = {
            strategy: 'craft',
            quantity: 1,
            outputCount: 1,
            actionsNeeded: 1,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [artisanLeaf, unpriced],
        };
        planState.planner = vi.fn(() => root);

        const html = render();

        expect(html).toContain(`≥ ${formatKMB(360)}`);
        expect(html).not.toContain(`≥ ${formatKMB(400)}`);
    });

    test('a plan with nothing priced at all shows no row rather than a zero', () => {
        const unpriced = { strategy: 'buy', unitCost: Infinity, totalCost: Infinity, children: [] };
        planState.planner = vi.fn(() => rootOf(Infinity, [unpriced]));

        expect(render()).not.toContain('Best plan');
    });

    test('a buy root (no-processing on a processing output) shows no row rather than its market price', () => {
        planState.planner = vi.fn((_hrid, _qty, mode) => ({
            strategy: 'buy',
            unitCost: mode === 'ask' ? 120 : 110,
            totalCost: mode === 'ask' ? 120 : 110,
            children: [],
        }));

        expect(render()).not.toContain('Best plan');
    });

    test('a finite plan is scaled to one action when the recipe yields several', () => {
        profitData.outputAmount = 2;
        planState.planner = vi.fn((_hrid, _qty, mode) => rootOf(mode === 'ask' ? 60 : 55, []));
        try {
            const html = render();
            expect(html).toContain(formatKMB(120));
            expect(html).toContain(formatKMB(110));
        } finally {
            profitData.outputAmount = 1;
        }
    });
});

describe('injectPriceDisplay estimated sides', () => {
    const priceLine = (price, amount = 1) => {
        const el = itemTooltip('Cheese');
        tooltipPrices.injectPriceDisplay(el, price, amount);
        return el.querySelector('.market-price-injected');
    };

    test('a value-map bid is marked ~ and explained, the live ask is not', () => {
        const line = priceLine({ ask: 100, bid: 90, askEstimated: false, bidEstimated: true });

        expect(line.textContent).toContain('Price: 100 / ~90');
        expect(line.title).toContain('estimated');
    });

    test('the marked side carries into the stack total', () => {
        const line = priceLine({ ask: 100, bid: 90, askEstimated: false, bidEstimated: true }, 3);

        expect(line.textContent).toContain('Price: 100 / ~90 (300 / ~270 ×3)');
    });

    test('live quotes on both sides carry no mark and no title', () => {
        const line = priceLine({ ask: 100, bid: 90 });

        expect(line.textContent).toContain('Price: 100 / 90');
        expect(line.textContent).not.toContain('~');
        expect(line.title).toBe('');
    });
});

// The setting is the tooltip row alone: the calculator behind it runs regardless (see the registry entry), so
// the row is the one place this setting is read. A guard — the row was already gated here before the
// calculator's own start stopped depending on the setting.
describe('the expected value tooltip row follows its setting', () => {
    test('an openable container shows the row with the setting on', async () => {
        const el = itemTooltip('Small Treasure Chest');
        await tooltipPrices.handleTooltip(el);

        expect(el.querySelector('.market-ev-injected')).not.toBeNull();
    });

    test('and no row with it off, though the calculator would answer', async () => {
        settings.expectedValueRow = false;
        const el = itemTooltip('Small Treasure Chest');
        await tooltipPrices.handleTooltip(el);

        expect(el.querySelector('.market-ev-injected')).toBeNull();
    });
});

describe('a held chest with estimated contents shows the real-priced floor', () => {
    const tooltipOf = async () => {
        const el = itemTooltip('Small Treasure Chest');
        await tooltipPrices.handleTooltip(el);
        return el.querySelector('.market-ev-injected').textContent;
    };
    afterEach(() => {
        evState.estimated = 0;
        evState.firm = null;
    });

    test('the expected return is the real-priced contents, marked at least, with the estimated note kept', async () => {
        evState.estimated = 2;
        evState.firm = 400;
        const out = await tooltipOf();

        expect(out).toContain('Expected Return: \u2265 400');
        expect(out).toContain('(2 drops marked ~ not counted)');
        expect(out).toContain('Total from 1 drops: \u2265 400');
        expect(out).not.toContain('~1.00K');
    });

    test('an estimated drop row is marked as left out of the floor total', () => {
        const el = itemTooltip('Small Treasure Chest');
        const row = (extra) => ({
            itemName: 'Gem',
            dropRate: 0.5,
            avgCount: 1,
            expectedValue: 600,
            hasPriceData: true,
            ...extra,
        });
        tooltipPrices.injectExpectedValueDisplay(
            el,
            {
                expectedValue: 400,
                isPartial: false,
                missingCount: 0,
                estimatedCount: 2,
                floor: true,
                drops: [
                    row({ itemName: 'Real', expectedValue: 400 }),
                    row({ estimated: true }),
                    row({ itemName: 'Box', estimatedCount: 1 }),
                ],
            },
            false,
            0
        );
        const out = el.querySelector('.market-ev-injected').textContent;

        expect(out).toContain('Real (50.00%): 1.00 avg → 400');
        expect(out).toContain('Gem (50.00%): 1.00 avg → ~600');
        expect(out).toContain('Box (50.00%): 1.00 avg → ~600');
        expect(out.match(/not counted/g)).toHaveLength(1);
        expect(out).toContain('(2 drops marked ~ not counted)');
    });

    test('a key costed from estimated materials is marked, and so is the net it feeds', () => {
        const textOf = (keyEstimated) => {
            const el = itemTooltip('Chimerical Chest');
            tooltipPrices.injectExpectedValueDisplay(
                el,
                { expectedValue: 1000, isPartial: false, missingCount: 0, estimatedCount: 0, drops: [] },
                false,
                300,
                'Chimerical Chest Key',
                keyEstimated
            );
            return el.querySelector('.market-ev-injected');
        };
        const guessed = textOf(true).textContent;
        expect(guessed).toContain('Key Cost (Chimerical Chest Key): ~300');
        expect(guessed).toContain('Net Value: ~700');
        expect(textOf(true).innerHTML).toContain('value map');

        const firm = textOf(false).textContent;
        expect(firm).toContain('Key Cost (Chimerical Chest Key): 300');
        expect(firm).toContain('Net Value: 700');
        expect(firm).not.toContain('~');
    });

    test('a chest whose every content is estimated reads at least 0', async () => {
        evState.estimated = 1;
        evState.firm = null;
        const out = await tooltipOf();

        expect(out).toContain('Expected Return: \u2265 0');
        expect(out).toContain('(1 drop marked ~ not counted)');
    });

    test('a chest whose contents are all really priced is unchanged', async () => {
        const out = await tooltipOf();

        expect(out).toContain('Expected Return: 1.00K');
        expect(out).not.toContain('\u2265');
        expect(out).not.toContain('estimated');
    });

    test('a floor of nothing shows the key cost but no net below zero', () => {
        const el = itemTooltip('Chimerical Chest');
        tooltipPrices.injectExpectedValueDisplay(
            el,
            { expectedValue: 0, isPartial: false, missingCount: 0, estimatedCount: 2, floor: true, drops: [] },
            false,
            300,
            'Chimerical Chest Key'
        );
        const out = el.querySelector('.market-ev-injected').textContent;

        expect(out).toContain('Key Cost (Chimerical Chest Key): 300');
        expect(out).not.toContain('Net Value');
    });
});

describe('injectExpectedValueDisplay key deduction', () => {
    const drop = { itemName: 'Coin', dropRate: 1, avgCount: 1, expectedValue: 1000, hasPriceData: true };
    const evOf = (extra = {}) => ({ expectedValue: 1000, isPartial: false, missingCount: 0, drops: [drop], ...extra });
    const text = (ev, keyPrice) => {
        const el = itemTooltip('Chimerical Chest');
        tooltipPrices.injectExpectedValueDisplay(el, ev, false, keyPrice, 'Chimerical Chest Key');
        return el.querySelector('.market-ev-injected').textContent;
    };

    test('a priced key is taken off and a complete figure carries no bound mark', () => {
        const out = text(evOf(), 300);

        expect(out).toContain('Net Value: 700');
        expect(out).toContain('Net after key: 700');
        expect(out).not.toContain('≥');
    });

    test('a partial EV makes every net figure a floor too', () => {
        const out = text(evOf({ isPartial: true, missingCount: 1 }), 300);

        expect(out).toContain('Net Value: ≥ 700');
        expect(out).toContain('Total from 1 drops: ≥ 1');
        expect(out).toContain('Net after key: ≥ 700');
    });

    test('a floor the key takes below zero shows no negative net, and says why', () => {
        const out = text(evOf({ estimatedCount: 2, floor: true }), 1500);

        expect(out).toContain('Expected Return: ≥ 1.00K');
        expect(out).toContain('Net Value: not shown, the key costs more than the really priced drops');
        expect(out).not.toContain('Net after key');
    });

    test('a figure resting on value-map prices is marked ~ with its estimated-drop count', () => {
        const out = text(evOf({ estimatedCount: 2 }), 300);

        expect(out).toContain('Expected Return: ~1.00K');
        expect(out).toContain('(2 drops estimated)');
        expect(out).not.toContain('\u2265');
    });

    test('one estimated drop reads singular', () => {
        expect(text(evOf({ estimatedCount: 1 }), 0)).toContain('(1 drop estimated)');
    });

    test('a figure both partial and estimated carries both marks, like formatExpectedValue', () => {
        const out = text(evOf({ isPartial: true, missingCount: 1, estimatedCount: 1 }), 300);

        expect(out).toContain('Expected Return: ≥ ~1.00K');
        expect(out).toContain('(1 drop unpriced)');
        expect(out).toContain('Net Value: ≥ ~700');
    });

    test('a key nobody can price says so instead of silently dropping the deduction', () => {
        const out = text(evOf(), null);

        expect(out).toContain('Key Cost (Chimerical Chest Key): no price, net value not shown');
        expect(out).not.toContain('Net Value');
    });

    test('a chest with no key (0) shows no key line', () => {
        const out = text(evOf(), 0);

        expect(out).not.toContain('Key Cost');
    });
});

const { default: profitCalculator } = await import('./profit-calculator.js');

describe('a reused popper that moved to another item during an await', () => {
    const profitFor = () => ({
        itemPrice: { ask: 0, bid: 0 },
        totalMaterialCost: 5,
        materialCosts: [],
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('the finished craft profit is drawn when the tooltip is still on its item', async () => {
        vi.spyOn(profitCalculator, 'calculateProfit').mockResolvedValue(profitFor());
        const el = itemTooltip('Cheese');
        await tooltipPrices.handleTooltip(el);

        expect(el.querySelector('.market-profit-injected')).not.toBeNull();
    });

    test('a profit that resolves after the tooltip moved on is dropped, not drawn under the new item', async () => {
        let resolveProfit;
        vi.spyOn(profitCalculator, 'calculateProfit').mockImplementation(
            () => new Promise((resolve) => (resolveProfit = resolve))
        );
        const el = itemTooltip('Cheese');
        const pending = tooltipPrices.handleTooltip(el);
        // The popper is reused for Apple: the next pass marks it and clears what the old one drew
        el.dataset.pricesProcessedItem = 'Apple';
        resolveProfit(profitFor());
        await pending;

        expect(el.querySelector('.market-profit-injected')).toBeNull();
    });

    test('sections after a keep-list read that resolves once the tooltip moved on are not drawn', async () => {
        settings.insteadOfBuying = true;
        // Off, so no later await re-checks the item before the sections below it draw
        settings.gathering = false;
        characterState.data = { characterLoadoutMap: {} };
        let resolveSet;
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(() => new Promise((resolve) => (resolveSet = resolve)));
        const el = itemTooltip('Griffin Bulwark');
        const pending = tooltipPrices.handleTooltip(el);
        await settle();
        // The popper is reused for Apple while the keep list loads
        el.dataset.pricesProcessedItem = 'Apple';
        resolveSet(new Set());
        await pending;

        expect(el.querySelector('.mwi-loadout-marks')).toBeNull();
    });
});

describe('the craft profit follows the personal-use sell-tax toggle, like the tile', () => {
    const profitFor = (excludeSellTax) => ({
        itemPrice: { ask: 10, bid: 9 },
        totalMaterialCost: 5,
        materialCosts: [],
        profitPerHour: 1000,
        profitPerDay: 24000,
        excludeSellTax,
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('asks the calculator with no keepSellTax, as the tile does', async () => {
        const spy = vi.spyOn(profitCalculator, 'calculateProfit').mockResolvedValue(profitFor(false));
        await tooltipPrices.handleTooltip(itemTooltip('Cheese'));

        expect(spy).toHaveBeenCalled();
        expect(spy.mock.calls.every(([, options]) => options?.keepSellTax !== true)).toBe(true);
    });

    test('marks the Net line with the tile warning marker while the exclusion is on, and only then', async () => {
        const spy = vi.spyOn(profitCalculator, 'calculateProfit');
        spy.mockResolvedValue(profitFor(true));
        const marked = itemTooltip('Cheese');
        await tooltipPrices.handleTooltip(marked);
        expect(marked.querySelector('.market-profit-injected').textContent).toContain('/day) ⚠');

        spy.mockResolvedValue(profitFor(false));
        const plain = itemTooltip('Cheese');
        await tooltipPrices.handleTooltip(plain);
        expect(plain.querySelector('.market-profit-injected').textContent).toContain('Net: ');
        expect(plain.querySelector('.market-profit-injected').textContent).not.toContain('⚠');
    });
});

describe('buildDetailedProfitDisplay materials table quotes', () => {
    const profitData = {
        itemHrid: '/items/gadget',
        outputAmount: 1,
        materialCosts: [
            { itemHrid: '/items/alloy', itemName: 'Alloy', amount: 1 },
            { itemHrid: '/items/ore', itemName: 'Ore', amount: 1 },
        ],
    };
    const render = () => tooltipPrices.buildDetailedProfitDisplay(profitData, false);
    const totalRow = (html) => html.match(/Total<\/td>.*?<\/tr>/s)[0];

    beforeEach(() => {
        settings.subMaterials = false;
    });
    afterEach(() => {
        planState.prices = {};
    });

    test('a material nobody prices reads "-" and makes the Total a floor, not a free input', () => {
        planState.prices = { '/items/alloy': { ask: 100, bid: 90 } };

        const html = render();

        expect(totalRow(html)).toContain('≥ 100');
        expect(totalRow(html)).toContain('≥ 90');
        expect(html).toMatch(/Ore<\/td>.*?>-<\/td>.*?>-<\/td>/s);
    });

    test('fully quoted materials carry no mark', () => {
        planState.prices = { '/items/alloy': { ask: 100, bid: 90 }, '/items/ore': { ask: 100, bid: 90 } };

        const html = render();

        expect(totalRow(html)).not.toContain('≥');
        expect(totalRow(html)).toContain('200');
    });
});

describe('buildDetailedProfitDisplay upgrade item with no quote', () => {
    const profitData = {
        itemHrid: '/items/gadget',
        outputAmount: 1,
        materialCosts: [
            { itemHrid: '/items/old_gadget', itemName: 'Old Gadget', amount: 1, isUpgradeItem: true },
            { itemHrid: '/items/alloy', itemName: 'Alloy', amount: 3 },
        ],
    };
    const render = () => tooltipPrices.buildDetailedProfitDisplay(profitData, false);
    const totalRow = (html) => html.match(/Total<\/td>.*?<\/tr>/s)[0];

    beforeEach(() => {
        settings.subMaterials = false;
    });
    afterEach(() => {
        planState.prices = {};
        planState.craft = null;
    });

    test('a craft cost with an unpriced input is a floor on the row and the Total', () => {
        planState.prices = { '/items/alloy': { ask: 100, bid: 90 } };
        planState.craft = { '/items/old_gadget': { ask: 500, bid: 400, partial: true } };
        // As the calculator returns a crafted upgrade item
        const [upgrade, alloy] = profitData.materialCosts;
        const html = tooltipPrices.buildDetailedProfitDisplay(
            {
                ...profitData,
                pricingMode: 'hybrid',
                materialCosts: [{ ...upgrade, isCrafted: true, askPrice: 500, missingPrice: true }, alloy],
                upgradeChainActions: [{ actionHrid: '/actions/crafting/old_gadget', crafts: 1 }],
            },
            false
        );

        expect(html).toMatch(/Craft Old Gadget<\/td>.*?>≥ 500<\/td>.*?>≥ 400<\/td>/s);
        expect(totalRow(html)).toContain('≥ 800');
        expect(totalRow(html)).toContain('≥ 670');
    });

    test('reads "-" and makes the Total a floor, not a free upgrade item', () => {
        planState.prices = { '/items/alloy': { ask: 100, bid: 90 } };

        const html = render();

        expect(html).toMatch(/Buy Old Gadget<\/td>.*?>-<\/td>.*?>-<\/td>/s);
        expect(totalRow(html)).toContain('≥ 300');
        expect(totalRow(html)).toContain('≥ 270');
    });

    test('an upgrade item priced from the value map carries "~" like any other material', () => {
        planState.prices = {
            '/items/alloy': { ask: 100, bid: 90 },
            '/items/old_gadget': { ask: 500, bid: 400, estimated: true },
        };

        const html = render();

        expect(html).toMatch(/Buy Old Gadget<\/td>.*?>~500<\/td>.*?>~400<\/td>/s);
        expect(totalRow(html)).toContain('~800');
        expect(totalRow(html)).toContain('~670');
    });

    test('a quoted upgrade item carries no mark', () => {
        planState.prices = { '/items/alloy': { ask: 100, bid: 90 }, '/items/old_gadget': { ask: 500, bid: 400 } };

        const html = render();

        expect(totalRow(html)).not.toContain('≥');
        expect(totalRow(html)).toContain('800');
    });
});

describe('estimated output prices on an alchemy row', () => {
    const drop = (itemHrid, price, revenuePerHour) => ({ itemHrid, price, revenuePerHour });
    const transmute = (overrides = {}) => ({
        actionType: 'transmute',
        itemHrid: '/items/cheese_sword',
        enhancementLevel: 0,
        actionsPerHour: 100,
        requirementCosts: [{ itemHrid: '/items/cheese_sword', count: 1, price: 50 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        profitPerAction: 1_700,
        profitPerHour: 41_600_000,
        dropRevenues: [drop('/items/vampirism', 430_000, 1000), drop('/items/frenzy', 1_500, 500)],
        estimatedOutputs: ['/items/vampirism'],
        ...overrides,
    });
    const blockFor = async () => {
        const el = itemTooltip('Cheese Sword');
        await tooltipPrices.injectMultiActionProfitDisplay(el, '/items/cheese_sword', 0);
        return el.querySelector('.market-multi-action-injected');
    };
    const noteOf = (block) => [...block.querySelectorAll('div[title]')].find((d) => /^Estimated/.test(d.textContent));

    test('names the estimated output with the price counted, under its row', async () => {
        alchemyState.profits = { transmute: transmute() };
        const note = noteOf(await blockFor());
        expect(note.textContent).toBe('Estimated price: Vampirism ~430.0K');
        expect(note.title).toContain('Vampirism');
        expect(note.title).toContain('may not be reached');
        expect(note.previousElementSibling.textContent).toContain('Transmute: 41.6M/hr');
    });

    test('no note without estimated outputs, or without the field', async () => {
        for (const estimatedOutputs of [[], undefined]) {
            alchemyState.profits = { transmute: transmute({ estimatedOutputs }) };
            expect((await blockFor()).textContent).not.toContain('Estimated');
        }
    });

    test('an assumed cape is left to its own note, and an output with no price is named alone', async () => {
        const cape = '/items/gatherer_cape';
        const assumedCapes = [{ itemHrid: cape, enhancementLevel: 0, value: 500_000, partial: false }];
        alchemyState.profits = { transmute: transmute({ estimatedOutputs: [cape], assumedCapes }) };
        expect((await blockFor()).textContent).not.toContain('Estimated price');
        alchemyState.profits = {
            transmute: transmute({ estimatedOutputs: [cape, '/items/puncture'], assumedCapes }),
        };
        expect(noteOf(await blockFor()).textContent).toBe('Estimated price: Puncture');
    });

    test('names each output once, the three adding most revenue first, and all of them in the hover', async () => {
        const hrids = ['/items/apple', '/items/cheese', '/items/frenzy', '/items/puncture', '/items/vampirism'];
        alchemyState.profits = {
            transmute: transmute({
                dropRevenues: hrids.map((hrid, i) => drop(hrid, 100 + i, i * 10)),
                estimatedOutputs: [...hrids, ...hrids],
            }),
        };
        const note = noteOf(await blockFor());
        expect(note.textContent).toBe('Estimated price: Vampirism ~104, Puncture ~103, Frenzy ~102, +2 more');
        expect(note.title).toContain(': Vampirism, Puncture, Frenzy, Cheese, Apple');
    });

    test('shows on a losing row and beside the unpriced mark', async () => {
        alchemyState.profits = { transmute: transmute({ profitPerHour: -500 }) };
        expect(noteOf(await blockFor())).toBeDefined();
        alchemyState.profits = { transmute: transmute({ unpricedOutputs: ['/items/cheese'] }) };
        const block = await blockFor();
        expect(block.textContent).toContain('(unpriced output)');
        expect(noteOf(block)).toBeDefined();
    });

    test('the Retransmute row gets no note of its own and stays as it was', async () => {
        settings.retransmute = true;
        retState.result = {
            status: 'ok',
            adjustedPerHour: 9000,
            clockPerHour: 6000,
            clockPerAction: 60,
            plainPerHour: 4000,
            differs: true,
            partial: false,
        };
        const retransmuteRow = (block) =>
            [...block.querySelectorAll('div[title]')].find((d) => d.textContent.startsWith('• Retransmute'));
        alchemyState.profits = { transmute: transmute({ estimatedOutputs: [] }) };
        const before = retransmuteRow(await blockFor()).outerHTML;
        alchemyState.profits = { transmute: transmute() };
        const block = await blockFor();
        expect(retransmuteRow(block).outerHTML).toBe(before);
        expect(block.textContent.match(/Estimated price:/g)).toHaveLength(1);
        expect(noteOf(block).nextElementSibling).toBe(retransmuteRow(block));
    });
});

describe('refined cape transmute line', () => {
    const CAPE = '/items/gatherer_cape_refined';
    // The calculator's transmute result for a refined cape valued by its stones: 100 shards at 1,000
    const capeTransmute = (overrides = {}) => ({
        actionType: 'transmute',
        itemHrid: CAPE,
        enhancementLevel: 0,
        profitPerHour: 1_500_000,
        profitPerAction: 1_700,
        actionsPerHour: 900,
        successRate: 0.5,
        requirementCosts: [{ itemHrid: CAPE, count: 1, price: 100_000 }],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
        unpricedOutputs: [],
        assumedCapes: [{ itemHrid: CAPE, enhancementLevel: 0, value: 100_000, partial: false }],
        ...overrides,
    });
    const blockFor = async (hrid = CAPE, level = 0) => {
        const el = itemTooltip('Gatherer Cape (Refined)');
        await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, level);
        return el.querySelector('.market-multi-action-injected');
    };

    test('shows the Transmute line, and says the cape is valued by its stones and untaxed', async () => {
        alchemyState.profits = { transmute: capeTransmute() };
        const text = (await blockFor()).textContent;
        expect(text).toContain('Transmute: 1.5M/hr');
        expect(text).toContain('(1.7K/action)');
        expect(text).toContain('refinement stones alone');
        expect(text).toContain('never taxed');
        expect(text).not.toContain('other untradable');
        // Only the actions the (mocked) calculator found
        expect(text).not.toContain('Coinify');
        expect(text).not.toContain('Decompose');
    });

    test('on the mirror setting the note says the base cape is a mirror, not stones alone', async () => {
        settings.capeMode = 'mirror';
        alchemyState.profits = { transmute: capeTransmute() };
        const text = (await blockFor()).textContent;
        expect(text).toContain('refinement stones plus a Mirror of Protection');
        expect(text).not.toContain('stones alone');
    });

    test('an unrefined cape counts the three it can return as assumed too, untaxed', async () => {
        settings.capeMode = 'mirror';
        const BASE = '/items/gatherer_cape';
        alchemyState.profits = {
            transmute: capeTransmute({
                itemHrid: BASE,
                assumedCapes: [BASE, '/items/artificer_cape', '/items/chance_cape', '/items/culinary_cape'].map(
                    (itemHrid) => ({ itemHrid, enhancementLevel: 0, value: 500_000, partial: false })
                ),
            }),
        };
        const text = (await blockFor(BASE)).textContent;
        expect(text).toContain('3 other untradable capes this can return are valued the same way, never taxed.');
    });

    test('a row with an unpriced output is a floor and says so, never a plain figure', async () => {
        alchemyState.profits = { transmute: capeTransmute({ unpricedOutputs: ['/items/philosophers_stone'] }) };
        const text = (await blockFor()).textContent;
        expect(text).toContain('≥ 1.5M/hr (unpriced output)');
    });

    test('no transmute result (a stone nothing prices, or the market not loaded) draws nothing', async () => {
        alchemyState.profits = {};
        expect(await blockFor()).toBeNull();
    });

    test('with the profit lines off and self-use off, nothing is drawn for the cape', async () => {
        settings.multiAction = false;
        alchemyState.profits = { transmute: capeTransmute() };
        expect(await blockFor()).toBeNull();
    });

    test('the self-use transmute line follows its own rule: a cape nobody can sell has no held-item line', async () => {
        settings.selfUseAlchemy = true;
        priceState.unpriced.add(CAPE);
        alchemyState.profits = { transmute: capeTransmute() };
        const text = (await blockFor()).textContent;
        expect(text).toContain('Transmute: 1.5M/hr');
        expect(text).not.toContain('Transmute held item');
    });

    test('a cape without assumed values (an Iron Cow quote, a listing) carries no assumption note', async () => {
        alchemyState.profits = { transmute: capeTransmute({ assumedCapes: [] }) };
        const text = (await blockFor()).textContent;
        expect(text).toContain('Transmute: 1.5M/hr');
        expect(text).not.toContain('refinement stones');
    });

    test('an enhanced +N cape is given no transmute row (the calculator returns none)', async () => {
        alchemyState.profits = {};
        expect(await blockFor(CAPE, 5)).toBeNull();
    });
});

describe('the craft PROFIT block with simulated tile scrolls', () => {
    const profit = {
        itemPrice: { ask: 5000, bid: 4900 },
        profitPerHour: 3_300_000,
        profitPerDay: 79_200_000,
        profitPerAction: 2100,
        totalMaterialCost: 1,
    };
    const draw = (simulated) => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
        tooltipPrices.injectProfitDisplay(el, profit, false, simulated);
        return el.querySelector('.market-profit-injected');
    };

    test('marks the Net line and names the scrolls on hover', () => {
        const block = draw(['Gourmet']);
        const net = [...block.querySelectorAll('div')].find(
            (d) => d.children.length === 0 && d.textContent.startsWith('Net:')
        );
        expect(net.textContent).toContain('📜');
        expect(net.getAttribute('title')).toContain('Gourmet');
    });

    test('with nothing simulated the block is as before', () => {
        const block = draw([]);
        expect(block.textContent).toContain('Net:');
        expect(block.textContent).not.toContain('📜');
        expect(block.innerHTML).not.toContain('title=');
    });
});

describe('the "Instead of" sections follow the Profits layout', () => {
    const alt = (sourceHrid, overrides = {}) => ({
        sourceHrid,
        actionType: 'transmute',
        costPerUnit: 4,
        timeCostPerUnit: 0,
        saving: 6,
        savingPerHour: 2160,
        sellingPerUnit: null,
        secondsPerUnit: 10,
        partlyUnpriced: false,
        kept: [],
        ...overrides,
    });
    const route = (overrides = {}) => ({
        actionType: 'transmute',
        valuePerUnit: 150,
        margin: 8,
        secondsPerUnit: 10,
        timeCostPerUnit: 0,
        partlyUnpriced: false,
        unpriced: [],
        kept: [],
        ...overrides,
    });
    const dom = (html) => {
        const el = document.createElement('div');
        el.innerHTML = html;
        return el;
    };
    const headings = (el) => [...el.querySelectorAll('div[style*="font-weight: bold"]')].map((d) => d.textContent);

    test('several buying options sit under one heading, hourly figure first', () => {
        const el = dom(
            tooltipPrices.buildInsteadOfBuyingHTML(10, [alt('/items/cheese_sword'), alt('/items/cheese_sword')])
        );
        expect(headings(el)).toEqual(['Instead of buying:']);
        const lines = [...el.querySelectorAll('[title]')];
        expect(lines).toHaveLength(2);
        for (const line of lines) {
            expect(line.textContent).toMatch(/^• Transmute .+: 2\.2K\/hr \(saves 6\/unit, ~360 units\/hr\)$/);
        }
        // The heading and list use the Profits section's styles
        expect(el.innerHTML).toContain('<div style="font-weight: bold; margin-bottom: 4px;">Instead of buying:</div>');
        expect(el.innerHTML).toContain('<div style="font-size: 0.9em; margin-left: 8px;">');
    });

    test('a buying line keeps its good and bad colors', () => {
        const good = dom(tooltipPrices.buildInsteadOfBuyingHTML(10, [alt('/items/cheese_sword')]));
        expect(good.querySelector('[title]').getAttribute('style')).toContain('color: #0f0');
        const bad = dom(
            tooltipPrices.buildInsteadOfBuyingHTML(10, [
                alt('/items/cheese_sword', { saving: -3, savingPerHour: -1080 }),
            ])
        );
        expect(bad.querySelector('[title]').getAttribute('style')).toContain('color: #f00');
        expect(bad.innerHTML).toContain('color: #f00; font-weight: bold;">-1.1K/hr');
    });

    test('the selling group has one heading, the hourly gain first, details in brackets', () => {
        const el = dom(tooltipPrices.buildInsteadOfSellingHTML(142600, [route(), route({ actionType: 'decompose' })]));
        expect(headings(el)).toEqual(['Instead of selling:']);
        const lines = [...el.querySelectorAll('[title]')];
        expect(lines.map((l) => l.textContent)).toEqual([
            '• Transmute: +2.9K/hr (150/unit vs 142.6K after tax)',
            '• Decompose: +2.9K/hr (150/unit vs 142.6K after tax)',
        ]);
        expect(lines[0].getAttribute('style')).toContain('color: #0f0');
    });

    test('a losing selling line stays red under the same heading', () => {
        const el = dom(tooltipPrices.buildInsteadOfSellingHTML(500, [], true, route({ margin: -5 })));
        expect(headings(el)).toEqual(['Instead of selling:']);
        expect(el.querySelector('[title]').textContent).toMatch(/^• Selling wins: 500 after tax vs best alchemy/);
        expect(el.querySelector('[title]').getAttribute('style')).toContain('color: #f00');
    });

    test('a group with no lines has no heading', () => {
        expect(tooltipPrices.buildInsteadOfBuyingHTML(10, [])).toBe('');
        expect(tooltipPrices.buildInsteadOfSellingHTML(10, [], true, null)).toBe('');
    });

    test('the no-route buying line sits under its heading, in red', () => {
        const el = dom(tooltipPrices.buildNoCheaperRouteHTML());
        expect(headings(el)).toEqual(['Instead of buying:']);
        expect(el.querySelector('[title]').getAttribute('style')).toContain('color: #f00');
    });
});

describe('the gold rate named in the "Instead of" hovers', () => {
    test('the hover names the setting by the section and label the settings panel shows', async () => {
        const { settingsGroups } = await vi.importActual('../../core/settings-schema.js');
        const { GOLD_RATE_WHERE } = await import('./tooltip-prices.js');
        const { GOLD_RATE_SETTING } = await import('./alchemy-instead-of-buying.js');
        const group = Object.values(settingsGroups).find((g) => g.settings?.[GOLD_RATE_SETTING]);
        expect(group).toBeTruthy();
        expect(GOLD_RATE_WHERE).toBe(`Settings → ${group.title} → "${group.settings[GOLD_RATE_SETTING].label}"`);
    });

    test('settings search for "gold rate" finds the setting by its label', async () => {
        const { settingsGroups } = await vi.importActual('../../core/settings-schema.js');
        const { GOLD_RATE_SETTING } = await import('./alchemy-instead-of-buying.js');
        const def = Object.values(settingsGroups).find((g) => g.settings?.[GOLD_RATE_SETTING]).settings[
            GOLD_RATE_SETTING
        ];
        expect(def.label.toLowerCase()).toContain('gold rate');
        expect(def.help.toLowerCase()).toContain('time value');
    });

    test.each([
        [
            'insteadTitle',
            0,
            /is left free; set a gold rate to charge it \(Settings → .*"Your gold rate \(gold\/hr\)"\)/,
        ],
        ['sellingTitle', 0, /is left free; set a gold rate/],
        ['insteadTitle', 3_000_000, /charged at your gold rate, 3\.0?0?M\/hr \(Settings → /],
        ['sellingTitle', 3_000_000, /charged at your gold rate, 3\.0?0?M\/hr \(Settings → /],
    ])('%s with a rate of %d says where the rate is set', async (fn, rate, pattern) => {
        settings.goldRate = rate;
        try {
            const mod = await import('./tooltip-prices.js');
            expect(mod[fn]()).toMatch(pattern);
        } finally {
            settings.goldRate = 0;
        }
    });
});

describe('the unpriced outputs named in the "Instead of" hovers', () => {
    test('names each unpriced output once, a crate marked as some contents', async () => {
        const { unpricedNote } = await import('./tooltip-prices.js');
        const names = { '/items/medium_artisans_crate': "Medium Artisan's Crate", '/items/x': 'X' };
        const note = unpricedNote(
            ['/items/medium_artisans_crate', '/items/x', '/items/x'],
            (h) => names[h],
            (h) => h.includes('crate')
        );
        expect(note).toBe("no price for: Medium Artisan's Crate (some contents), X");
    });

    test('says nothing when every output is priced', async () => {
        const { unpricedNote } = await import('./tooltip-prices.js');
        expect(unpricedNote([], (h) => h)).toBe('');
        expect(unpricedNote(undefined, (h) => h)).toBe('');
    });
});

describe('ability book status at the maximum level', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('a maxed ability still names the saved loadouts that slot it', async () => {
        const { default: dataManager } = await import('../../core/data-manager.js');
        // Index 0 is the unused slot: level 2 is the last level the table holds, so it is the maximum here
        vi.spyOn(dataManager, 'getInitClientData').mockReturnValue({
            abilityDetailMap: { '/abilities/berserk': { name: 'Berserk' } },
            itemDetailMap: { '/items/berserk': { name: 'Berserk', abilityBookDetail: { experienceGain: 10 } } },
            levelExperienceTable: [0, 10, 30],
        });
        characterState.data = {
            characterAbilities: [{ abilityHrid: '/abilities/berserk', level: 2, experience: 30 }],
            characterLoadoutMap: {
                1: { name: 'Boss', abilityMap: { 1: '/abilities/berserk' } },
                2: { name: 'Farm', abilityMap: { 1: '/abilities/precision' } },
            },
        };

        const status = tooltipPrices.getAbilityStatus('/items/berserk');

        expect(status.maxLevel).toBe(true);
        expect(status.loadouts).toEqual(['Boss']);
        const el = itemTooltip('Berserk');
        tooltipPrices.injectAbilityStatusDisplay(el, status, false);
        expect(el.querySelector('.mwi-ability-status')?.textContent).toContain('In loadouts: Boss');
        // What the level already reached would cost from nothing, as on a book not yet maxed
        expect(el.querySelector('.mwi-ability-status')?.textContent).toContain('Fresh to Lv 2');
    });
});

describe('the books to the next ability level', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test.each([
        ['rounds up to whole books', 1000, 500, 'XP to Next: 12,487 (25 books)'],
        ['one book', 13100, 500, 'XP to Next: 387 (1 book)'],
        ['a book whose XP is not known', 1000, undefined, 'XP to Next: 12,487'],
    ])('%s', async (_name, experience, experienceGain, line) => {
        const { default: dataManager } = await import('../../core/data-manager.js');
        vi.spyOn(dataManager, 'getInitClientData').mockReturnValue({
            abilityDetailMap: { '/abilities/berserk': { name: 'Berserk' } },
            itemDetailMap: { '/items/berserk': { name: 'Berserk', abilityBookDetail: { experienceGain } } },
            levelExperienceTable: [0, 0, 13487],
        });
        characterState.data = { characterAbilities: [{ abilityHrid: '/abilities/berserk', level: 1, experience }] };
        const el = itemTooltip('Berserk');
        tooltipPrices.injectAbilityStatusDisplay(el, tooltipPrices.getAbilityStatus('/items/berserk'), false);
        const lines = [...el.querySelectorAll('.mwi-ability-status div')].map((div) => div.textContent);
        expect(lines).toContain(line);
    });
});

describe('a reused collection popper clears the previous item', () => {
    // A collection popper may carry an item text block too: the enhancement sections always draw there
    const collectionTooltip = (name) =>
        popper(`<div class="Collection_tooltipContent__1"><div class="Collection_name__2">${name}</div></div>
            <div class="ItemTooltipText_itemTooltipText__x"></div>`);

    test('sections drawn for the first item do not stay under the second', async () => {
        characterState.data = { characterLoadoutMap: { a: { name: 'Boss Gear', wearableMap: {} } } };
        const el = collectionTooltip('Griffin Bulwark');
        await tooltipPrices.handleTooltip(el);
        const content = el.querySelector('[class*="Collection_tooltipContent"]');
        const firstPrice = content.querySelector('.market-price-injected');
        expect(firstPrice).not.toBeNull();
        expect(content.querySelector('.mwi-loadout-marks')).not.toBeNull();
        // What the first pass would have drawn into the item text block for an enhanceable item
        const itemBlock = el.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
        itemBlock.innerHTML = '<div class="mwi-enhancement-milestones">Griffin Bulwark milestones</div>';

        // The popper comes back showing Apple, which no loadout can hold
        el.querySelector('[class*="Collection_name"]').textContent = 'Apple';
        await tooltipPrices.handleTooltip(el);

        expect(el.dataset.pricesProcessedItem).toBe('Apple');
        expect(content.querySelector('.mwi-loadout-marks')).toBeNull();
        expect(itemBlock.querySelector('.mwi-enhancement-milestones')).toBeNull();
        expect(content.querySelectorAll('.market-price-injected')).toHaveLength(1);
        expect(content.querySelector('.market-price-injected')).not.toBe(firstPrice);
    });
});

describe('the craft PROFIT block with an unpriced part', () => {
    const base = {
        itemPrice: { ask: 5000, bid: 4900 },
        profitPerHour: 3_300_000,
        profitPerDay: 79_200_000,
        profitPerAction: 2100,
        totalMaterialCost: 1,
        hasMissingPrices: true,
    };
    // As the calculator sends them: a duplicate-free list with a priced and an unpriced input
    const material = (itemHrid, missingPrice) => ({ itemHrid, itemName: itemHrid, amount: 2, missingPrice });
    const unpricedMaterial = { materialCosts: [material('/items/cheese', false), material('/items/apple', true)] };
    const pricedMaterials = { materialCosts: [material('/items/cheese', false), material('/items/apple', false)] };
    const partlyUnpricedCrate = { bonusRevenue: { hasMissingPrices: true } };
    const lineOf = (profit, start) => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
        tooltipPrices.injectProfitDisplay(el, profit, false, []);
        return [...el.querySelectorAll('.market-profit-injected div')].find(
            (d) => d.children.length === 0 && d.textContent.startsWith(start)
        );
    };

    test.each([
        ['an unpriced material', { ...base, ...unpricedMaterial }, '≤ '],
        ['an unpriced tea', { ...base, teaCosts: [{ missingPrice: true }, { missingPrice: false }] }, '≤ '],
        ['a partly unpriced bonus crate', { ...base, ...partlyUnpricedCrate }, '≥ '],
        ['an output with no price and no craft-cost stand-in', { ...base, outputPriceMissing: true }, '≥ '],
        [
            'an unpriced material and a partly unpriced crate',
            { ...base, ...unpricedMaterial, ...partlyUnpricedCrate },
            '~ ',
        ],
        ['a flag with no part named', base, '~ '],
    ])('%s marks every figure and drops the profit color', (_name, profit, mark) => {
        const net = lineOf(profit, 'Net:');
        expect(net.textContent).toBe(`Net: ${mark}3.3M/hr (${mark}79.2M/day)`);
        expect(net.getAttribute('style')).toContain('#abc');
        expect(net.getAttribute('title')).toMatch(/ceiling|floor|rough/);
        const detailed = lineOf(profit, 'Profit:');
        expect(detailed.textContent).toBe(`Profit: ${mark}2.1K/action, ${mark}3.3M/hour, ${mark}79.2M/day`);
        expect(detailed.getAttribute('style')).toContain('#abc');
    });

    test('a fully priced craft, or one whose output is priced at its craft cost, is unmarked', () => {
        for (const profit of [
            { ...base, hasMissingPrices: false, ...pricedMaterials },
            { ...base, hasMissingPrices: false, outputPriceMissing: true, outputPriceEstimated: true },
        ]) {
            const net = lineOf(profit, 'Net:');
            expect(net.textContent).toBe('Net: 3.3M/hr (79.2M/day)');
            expect(net.getAttribute('style')).toContain('#0f0');
            expect(craftProfitBound(profit)).toBeNull();
        }
    });

    test('with no market price for the output, the compact cost is a floor when a material is unpriced', () => {
        settings.detailedProfit = false;
        const unlisted = { ...base, itemPrice: { ask: 0, bid: 0 }, totalMaterialCost: 1200, costPerItem: 1200 };
        expect(lineOf({ ...unlisted, ...unpricedMaterial }, 'Cost:').textContent).toBe('Cost: ≥ 1.2K/item');
        expect(lineOf({ ...unlisted, ...pricedMaterials }, 'Cost:').textContent).toBe('Cost: 1.2K/item');
    });

    test('the compact cost per item divides a craft that yields a stack (15 crushed gems)', () => {
        settings.detailedProfit = false;
        const stack = { ...base, itemPrice: { ask: 0, bid: 120 }, totalMaterialCost: 3000, costPerItem: 200 };
        expect(lineOf({ ...stack, ...pricedMaterials }, 'Cost:').textContent).toBe('Cost: 200/item');
    });
});

describe('the craft routes under "Instead of selling"', () => {
    const craftRoute = (overrides = {}) => ({
        kind: 'craft',
        productHrid: '/items/cheese_sword',
        level: 5,
        sellValue: 99,
        valuePerUnit: 475,
        margin: 376,
        productSale: 2000,
        otherInputsPerProduct: 50,
        heldUnitsPerProduct: 2,
        boughtHeldPerProduct: 0,
        enhanceCostPerProduct: 200,
        bonusNetPerProduct: 0,
        secondsPerProduct: 61,
        timeCostPerProduct: 0,
        ...overrides,
    });
    const tooltip = (withSelling) => {
        const root = document.createElement('div');
        root.dataset.pricesProcessedItem = 'Cheese';
        const text = document.createElement('div');
        text.className = 'ItemTooltipText_itemTooltipText__x';
        if (withSelling) {
            const selling = document.createElement('div');
            selling.className = 'mwi-alchemy-instead-selling';
            selling.innerHTML = '<div><div>Instead of selling:</div><div>• Transmute</div></div>';
            text.appendChild(selling);
        }
        root.appendChild(text);
        document.body.appendChild(root);
        return root;
    };
    beforeEach(() => {
        settings.insteadOfSelling = true;
        settings.craftInsteadOfSelling = true;
        craftState.pending = false;
        craftState.routes = [];
        craftState.settled = [];
    });
    afterEach(() => {
        settings.insteadOfSelling = false;
        settings.craftInsteadOfSelling = false;
    });

    test('each route names what to craft, the level and the gain per unit over the sale', () => {
        const el = document.createElement('div');
        el.innerHTML = tooltipPrices.buildCraftInsteadOfSellingHTML('/items/cheese', [
            craftRoute(),
            craftRoute({ level: 0, margin: 20, valuePerUnit: 119 }),
        ]);
        expect([...el.querySelectorAll('[title]')].map((l) => l.textContent)).toEqual([
            '• Craft Cheese Sword +5: +376/unit (475/unit vs 99 after tax)',
            '• Craft Cheese Sword: +20/unit (119/unit vs 99 after tax)',
        ]);
        expect(el.querySelector('[title]').getAttribute('title')).toContain('other inputs 50');
    });

    test.each([
        ['one unit crushed into 15', 1 / 15, 'uses 0.0667 Cheese per item'],
        ['Artisan off an input of 8', 7.2, 'uses 7.2 Cheese per item'],
        ['a whole count', 2, 'uses 2 Cheese per item'],
        ['a large count', 1234, 'uses 1.2K Cheese per item'],
    ])('the hover says how many held units an item uses: %s', (_name, heldUnitsPerProduct, text) => {
        const html = tooltipPrices.buildCraftInsteadOfSellingHTML('/items/cheese', [
            craftRoute({ heldUnitsPerProduct }),
        ]);
        expect(html).toContain(text);
    });

    test('lines go inside an existing selling section, under its heading', async () => {
        craftState.routes = [craftRoute()];
        const root = tooltip(true);
        await tooltipPrices.injectCraftInsteadOfSellingDisplay(root, '/items/cheese', 'Cheese');
        expect(root.querySelectorAll('.mwi-alchemy-instead-selling .mwi-craft-instead-lines')).toHaveLength(1);
        expect(root.textContent.match(/Instead of selling:/g)).toHaveLength(1);
        root.remove();
    });

    test('beside a winning alchemy line, craft lines get the same smaller, indented text', async () => {
        craftState.routes = [craftRoute()];
        const root = tooltip(true);
        const selling = root.querySelector('.mwi-alchemy-instead-selling');
        selling.innerHTML = tooltipPrices.buildInsteadOfSellingHTML(99, [
            { actionType: 'transmute', valuePerUnit: 200, margin: 101, secondsPerUnit: 10, timeCostPerUnit: 0 },
        ]);
        await tooltipPrices.injectCraftInsteadOfSellingDisplay(root, '/items/cheese', 'Cheese');
        const alchemyLine = [...selling.querySelectorAll('[title]')].find((el) => el.textContent.includes('Transmute'));
        expect(selling.querySelector('.mwi-craft-instead-lines').parentElement).toBe(alchemyLine.parentElement);
        expect(alchemyLine.parentElement.style.fontSize).toBe('0.9em');
        root.remove();
    });

    test('with no selling section it draws its own, once, when the routes are worked out', async () => {
        craftState.pending = true;
        craftState.settled = [craftRoute()];
        const root = tooltip(false);
        await tooltipPrices.injectCraftInsteadOfSellingDisplay(root, '/items/cheese', 'Cheese');
        await tooltipPrices.injectCraftInsteadOfSellingDisplay(root, '/items/cheese', 'Cheese');
        expect(root.querySelectorAll('.mwi-craft-instead-selling')).toHaveLength(1);
        expect(root.textContent).toContain('Instead of selling:');
        expect(root.textContent).toContain('• Craft Cheese Sword +5');
        root.remove();
    });

    test('draws nothing for no routes, and nothing into a tooltip that moved on to another item', async () => {
        const empty = tooltip(false);
        await tooltipPrices.injectCraftInsteadOfSellingDisplay(empty, '/items/cheese', 'Cheese');
        expect(empty.querySelector('.mwi-craft-instead-selling')).toBeNull();
        empty.remove();

        craftState.pending = true;
        craftState.settled = [craftRoute()];
        const moved = tooltip(false);
        const drawing = tooltipPrices.injectCraftInsteadOfSellingDisplay(moved, '/items/cheese', 'Cheese');
        moved.dataset.pricesProcessedItem = 'Other item';
        await drawing;
        expect(moved.querySelector('.mwi-craft-instead-selling')).toBeNull();
        moved.remove();
    });
});
