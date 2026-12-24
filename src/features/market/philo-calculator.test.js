import { describe, test, expect, vi, beforeEach } from 'vitest';
import { MARKET_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';

const PHILO_HRID = '/items/philosophers_stone';
const WIDGET_HRID = '/items/test_widget';
const OTHER_HRID = '/items/test_shard';
const REFINED_HRID = '/items/test_cape_refined';
const TEA_HRID = '/items/catalytic_tea';
const ARTISAN_TEA_HRID = '/items/artisan_tea';

// The market, as a table. Every price the calculator can reach comes from here.
const mocks = vi.hoisted(() => ({
    prices: {},
    skills: [{ skillHrid: '/skills/alchemy', level: 100 }],
    actionStats: { actionTime: 8, totalEfficiency: 50 },
    bonusDrops: [],
    globalPricingMode: 'hybrid',
    patientTickBuy: false,
    patientTickSell: false,
    characterId: 'char1',
    // The worn gear (null: none); talisman lines ride on it
    equipment: null,
    // Refine actions, keyed by HRID, merged into actionDetailMap so a test
    // can give getRefinementCraftCost something to find.
    refineActions: {},
    // Iron Cow valuation: only read while characterGameMode includes 'ironcow'
    // (see utils/ironcow-valuation.js).
    characterGameMode: 'standard',
    ironCowValuation: 'market',
    // Vendor (sellPrice) for every item the Iron Cow tests price — kept apart
    // from `widget()`'s own sellPrice, which is what calculateRow is handed
    // directly rather than what dataManager.getItemDetails would answer.
    vendorPrices: {},
    // Inventory rows, read by `resolveActionContext` (via `calculateArtisanBonus`)
    // to decide whether a slotted drink is actually in stock.
    inventory: [],
    // Raw drink slots for the refine action type, read the same way.
    drinkSlots: [],
    // Untradable capes setting ('zero' | 'mirror') and extra item data for getItemDetails
    capeMode: 'zero',
    itemDetails: {},
    // The shop conversion per hrid ({ valuePerUnit }); absent = the shop prices nothing
    shopValues: {},
    // Custom price overrides, keyed `hrid:level:side`
    custom: {},
}));

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        unavailable: false,
        /** key -> gate: the next read of that key answers when released, with what it saw when it started */
        holds: new Map(),
        hold(key, readable = true) {
            let release;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            storageMock.holds.set(key, { gate, readable });
            return release;
        },
        reset() {
            stores.clear();
            storageMock.holds.clear();
            storageMock.unavailable = false;
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        tryGet: vi.fn(async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            const answer =
                map.has(key) && map.get(key) != null
                    ? { found: true, value: structuredClone(map.get(key)) }
                    : { found: false, value: null };
            const held = storageMock.holds.get(key);
            if (held) {
                storageMock.holds.delete(key);
                await held.gate;
                return held.readable ? answer : null;
            }
            return answer;
        }),
        // A write's fold runs against what is stored, as IndexedDB does inside the write's own transaction
        set: vi.fn(async (key, value, store = 'settings', _immediate = false, options = {}) => {
            if (storageMock.unavailable) return false;
            const stored = storeFor(store).has(key) ? structuredClone(storeFor(store).get(key)) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            storeFor(store).set(key, structuredClone(next ?? value));
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
    };
});

vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (itemHrid, level = 0) => mocks.prices[`${itemHrid}+${level}`] || null,
        fetch: vi.fn(),
        on: () => () => {},
        off: () => {},
        getDataAge: () => 0,
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => mocks.characterId,
        getCurrentCharacterGameMode: () => mocks.characterGameMode,
        getInitClientData: () => ({
            itemDetailMap: {
                ...mocks.itemDetails,
                [TEA_HRID]: { name: 'Catalytic Tea', consumableDetail: { buffs: [] } },
                [WIDGET_HRID]: { name: 'Test Widget' },
                [ARTISAN_TEA_HRID]: {
                    name: 'Artisan Tea',
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
                },
            },
            actionDetailMap: {
                '/actions/alchemy/transmute': { baseTimeCost: 20e9, type: '/action_types/alchemy' },
                ...mocks.refineActions,
            },
        }),
        // ironcow-valuation.js's own item read — separate from getInitClientData
        // above, which the calculator reads itself. Only sellPrice matters here.
        getItemDetails: (itemHrid) =>
            mocks.itemDetails[itemHrid] ??
            (itemHrid in mocks.vendorPrices ? { sellPrice: mocks.vendorPrices[itemHrid] } : null),
        getSkills: () => mocks.skills,
        getEquipment: () => mocks.equipment ?? new Map(),
        getActionDrinkSlots: () => mocks.drinkSlots,
        getInventory: () => mocks.inventory,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        isFeatureEnabled: () => false,
        getSettingValue: (key, fallback) => {
            if (key === 'profitCalc_pricingMode') return mocks.globalPricingMode;
            if (key === 'profitCalc_patientTickBuy') return mocks.patientTickBuy;
            if (key === 'profitCalc_patientTickSell') return mocks.patientTickSell;
            if (key === 'profitCalc_ironCowValuation') return mocks.ironCowValuation;
            if (key === 'untradableCapeBaseValue') return mocks.capeMode;
            return fallback;
        },
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_WARNING: '#fa0',
    },
}));

vi.mock('../settings/custom-price-overrides.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCustomPrice: (hrid, level = 0, side = 'sell') => mocks.custom[`${hrid}:${level}:${side}`] ?? null,
}));
vi.mock('../../utils/alchemy-shop-value.js', () => ({
    getAlchemyOutputShopValue: (hrid) => mocks.shopValues[hrid] ?? null,
}));
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        calculateTransmuteProfit: () => ({ dropRevenues: mocks.bonusDrops }),
        // The real method's values: the type-specific catalyst is +0.15, the Prime Catalyst +0.25 (fractions)
        catalystSuccessBonus: (hrid) =>
            hrid === '/items/prime_catalyst' ? 0.25 : hrid === '/items/catalyst_of_transmutation' ? 0.15 : 0,
        // Mirrors the real getUnderLevelPenalty's formula against mocks.skills, so this
        // suite still drives the under-level scenarios without pulling in the full calculator.
        getUnderLevelPenalty: (itemLevel) => {
            const level = itemLevel || 1;
            const alchemyLevel = mocks.skills?.find((s) => s.skillHrid === '/skills/alchemy')?.level || 1;
            return alchemyLevel < level ? (0.9 / level) * (alchemyLevel - level) : 0;
        },
    },
}));

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (...args) => {
        mocks.actionStatsCalls.push(args);
        return mocks.actionStats;
    },
}));

const { PhiloCalculator, formatRowValue, rowsToTsv } = await import('./philo-calculator.js');
const { nextPriceUp, nextPriceDown } = await import('../../utils/market-values.js');

/**
 * A transmutable item: half its attempts succeed, 1% of those pay a stone,
 * half return the input, a quarter pay two shards.
 */
function widget(overrides = {}) {
    return {
        name: 'Test Widget',
        isTradable: true,
        itemLevel: 50,
        sellPrice: 100,
        alchemyDetail: {
            transmuteSuccessRate: 0.5,
            bulkMultiplier: 1,
            transmuteDropTable: [
                { itemHrid: PHILO_HRID, dropRate: 0.01, minCount: 1, maxCount: 1 },
                { itemHrid: WIDGET_HRID, dropRate: 0.5, minCount: 1, maxCount: 1 },
                { itemHrid: OTHER_HRID, dropRate: 0.25, minCount: 2, maxCount: 2 },
            ],
            ...overrides,
        },
    };
}

let calc;

beforeEach(() => {
    mocks.prices = {
        [`${PHILO_HRID}+0`]: { ask: 5_000_000, bid: 4_000_000 },
        [`${WIDGET_HRID}+0`]: { ask: 1000, bid: 800 },
        [`${OTHER_HRID}+0`]: { ask: 200, bid: 100 },
        [`${TEA_HRID}+0`]: { ask: 500, bid: 400 },
    };
    mocks.skills = [{ skillHrid: '/skills/alchemy', level: 100 }];
    mocks.equipment = null;
    mocks.actionStats = { actionTime: 8, totalEfficiency: 50 };
    mocks.actionStatsCalls = [];
    mocks.bonusDrops = [];
    mocks.globalPricingMode = 'hybrid';
    mocks.patientTickBuy = false;
    mocks.patientTickSell = false;
    mocks.refineActions = {};
    mocks.characterGameMode = 'standard';
    mocks.ironCowValuation = 'market';
    mocks.vendorPrices = {};
    mocks.inventory = [];
    mocks.drinkSlots = [];
    mocks.capeMode = 'zero';
    mocks.itemDetails = {};
    mocks.shopValues = {};
    mocks.custom = {};

    calc = new PhiloCalculator();
    calc.useCatalyst = false;
    calc.useCatalyticTea = false;
    calc.drinkConcentrationLevel = 0;
    calc.loadDefaultPrices();
});

describe('input cost per philo', () => {
    test('is the items used up per stone times the item cost, net of the copies that come back', () => {
        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.itemsPerPhilo).toBeGreaterThan(0);
        expect(row.inputCostPerPhilo).toBeCloseTo(row.itemsPerPhilo * row.cost, 6);
        // Cheaper than every transmute's full charge, since returned copies go back in
        expect(row.inputCostPerPhilo).toBeLessThan(row.transmuteCost * row.actionsPerPhilo);
    });
});

describe('revenue', () => {
    test('every sold drop pays market tax; the self-return does not', () => {
        const row = calc.calculateRow(WIDGET_HRID, widget());

        // Stones and shards are sold (market tax); the returned widget goes straight
        // back into the transmuter, so it is credited at its full cost basis.
        const stones = 0.5 * 0.01 * 1 * (4_000_000 * (1 - MARKET_TAX));
        const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
        const selfReturn = 0.5 * 0.5 * 1 * 1000;

        expect(row.ev).toBeCloseTo(stones + shards + selfReturn, 6);
    });

    test('essence and rare bonus drops land in revenue', () => {
        const without = calc.calculateRow(WIDGET_HRID, widget()).ev;

        mocks.bonusDrops = [
            { itemHrid: '/items/alchemy_essence', isEssence: true, revenuePerAttempt: 100 },
            { itemHrid: '/items/large_artisans_crate', isRare: true, revenuePerAttempt: 50 },
            { itemHrid: PHILO_HRID, isEssence: false, isRare: false, revenuePerAttempt: 999_999 },
        ];
        calc._bonusRevenueCache.clear();

        // With no book to re-quote from, the calculator's figure stands: it is already after tax, so taxing
        // it here again would take the tax twice. The ordinary drop rows the alchemy calculator also reports
        // are already counted here and must not be added twice.
        expect(calc.calculateRow(WIDGET_HRID, widget()).ev).toBeCloseTo(without + 150, 6);
    });
});

describe('success rate', () => {
    test('transmuting above your level carries no penalty', () => {
        expect(calc.calculateRow(WIDGET_HRID, widget()).effectiveTransmuteChance).toBeCloseTo(0.5, 10);
    });

    test('being under-levelled cuts the success rate by 0.9/itemLevel per level short', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 25 }];
        const row = calc.calculateRow(WIDGET_HRID, widget());

        expect(row.levelPenalty).toBeCloseTo((0.9 / 50) * (25 - 50), 10);
        expect(row.effectiveTransmuteChance).toBeCloseTo(0.5 * (1 - 0.45), 10);
    });

    test('the catalyst bonus and the level penalty share one additive sum', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 25 }];
        calc.useCatalyst = true;
        calc.catalystPrice = 0;
        // Typed in: "I own them" is a price; an unpriced catalyst would blank the cost figures
        calc._manualCatalystPrice = true;

        expect(calc.calculateRow(WIDGET_HRID, widget()).effectiveTransmuteChance).toBeCloseTo(
            0.5 * (1 + 0.25 - 0.45),
            10
        );
    });
});

describe('action time', () => {
    test('comes from the action, not a hardcoded 20 seconds', () => {
        const row = calc.calculateRow(WIDGET_HRID, widget());

        // 8s actions at +50% efficiency = 675 attempts an hour
        expect(row.actionTime).toBe(8);
        expect(row.actionsPerHour).toBeCloseTo(675, 6);
        expect(row.timePerPhiloSeconds).toBeCloseTo((row.actionsPerPhilo / 675) * 3600, 6);
        expect(row.profitPerHour).toBeCloseTo((row.ev - row.transmuteCost) * 675, 6);
    });

    test('equipment and drinks come from one resolved context, not raw equipment beside resolved drinks', () => {
        calc._actionStatsCache.clear();
        calc.getActionStats(50);

        const [, options] = mocks.actionStatsCalls[0];
        expect(options.actionContext).toBeDefined();
        expect(options.equipment).toBe(options.actionContext.equipment);
    });

    test('falls back to an estimate when the game data is not loaded', () => {
        mocks.actionStats = null;
        calc._actionStatsCache.clear();

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.actionTimeEstimated).toBe(true);
        expect(row.actionTime).toBe(20);
    });

    test('an estimated row still charges the catalyst, so it keeps the Conservation chance too', async () => {
        const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
        mocks.equipment = attachTalismanBonuses(new Map(), {
            noncombat: { conservation: 0.08 },
            buffs: {},
            combat: {},
        });
        mocks.actionStats = null;
        calc._actionStatsCache.clear();
        calc.useCatalyst = true;
        calc.catalystPrice = 400;

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.actionTimeEstimated).toBe(true);
        expect(row.transmuteCost).toBeCloseTo(1000 + 50 + 0.625 * 400 * 0.92, 6);
    });
});

describe('costs', () => {
    test('catalytic tea is charged per action only when it is switched on', () => {
        expect(calc.calculateRow(WIDGET_HRID, widget()).teaCostPerAction).toBe(0);

        calc.useCatalyticTea = true;
        const row = calc.calculateRow(WIDGET_HRID, widget());

        // 12 drinks an hour at the 500 ask, spread over 675 actions
        expect(row.teaCostPerAction).toBeCloseTo((500 * 12) / 675, 6);
        expect(row.transmuteCost).toBeCloseTo(1000 + 50 + row.teaCostPerAction, 6);
    });

    test('the catalyst is only paid for on success', () => {
        calc.useCatalyst = true;
        calc.catalystPrice = 400;

        // A catalyst also lifts the success rate to 0.625, and it is that
        // raised rate that decides how often one is burnt
        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.effectiveTransmuteChance).toBeCloseTo(0.625, 10);
        expect(row.transmuteCost).toBeCloseTo(1000 + 50 + 0.625 * 400, 6);
    });

    describe('Conservation (talisman Special line) keeps part of the catalyst a success would use up', () => {
        const worn = async (conservation) => {
            const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
            mocks.equipment = attachTalismanBonuses(new Map(), { noncombat: { conservation }, buffs: {}, combat: {} });
            calc._actionStatsCache.clear();
        };

        test('absent line: the catalyst bill is unchanged', async () => {
            calc.useCatalyst = true;
            calc.catalystPrice = 400;
            await worn(0);
            const row = calc.calculateRow(WIDGET_HRID, widget());
            expect(row.transmuteCost).toBeCloseTo(1000 + 50 + 0.625 * 400, 6);
        });

        test('the catalyst is charged at (1 - chance) of rate x price; item, coin fee and success rate are not', async () => {
            calc.useCatalyst = true;
            calc.catalystPrice = 400;
            await worn(0.08);
            const row = calc.calculateRow(WIDGET_HRID, widget());
            expect(row.effectiveTransmuteChance).toBeCloseTo(0.625, 10);
            expect(row.transmuteCost).toBeCloseTo(1000 + 50 + 0.625 * 400 * 0.92, 6);
        });

        test('a catalyst the table is not using costs nothing either way', async () => {
            calc.useCatalyst = false;
            await worn(0.08);
            const row = calc.calculateRow(WIDGET_HRID, widget());
            expect(row.transmuteCost).toBeCloseTo(1000 + 50, 6);
        });

        test('a typed catalyst price of 0 ("I own them") stays free', async () => {
            calc.useCatalyst = true;
            calc.catalystPrice = 0;
            calc._manualCatalystPrice = true;
            await worn(0.08);
            expect(calc.calculateRow(WIDGET_HRID, widget()).transmuteCost).toBeCloseTo(1000 + 50, 6);
        });
    });
});

describe('bulk transmutes', () => {
    test('scale cost, revenue and item consumption by the same multiplier', () => {
        const single = calc.calculateRow(WIDGET_HRID, widget());
        const bulk = calc.calculateRow(WIDGET_HRID, widget({ bulkMultiplier: 10 }));

        // Cost: 10 inputs plus 10× the coin fee. Revenue and net consumption
        // must move with it or a bulk row reads as free money.
        expect(bulk.transmuteCost).toBeCloseTo(10 * 1000 + 10 * 50, 6);
        expect(bulk.ev).toBeCloseTo(single.ev * 10, 6);
        expect(bulk.itemsPerAction).toBeCloseTo(single.itemsPerAction * 10, 6);
        expect(bulk.actionsPerPhilo).toBeCloseTo(single.actionsPerPhilo / 10, 6);
        expect(bulk.profitPerPhilo).toBeCloseTo(single.profitPerPhilo, 6);
    });
});

describe('cost basis', () => {
    test('an ordinary row is priced off its own listing', () => {
        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.costSource).toBe('market');
        expect(row.cost).toBe(1000);
    });

    test('a row that had to borrow an enhanced listing is flagged', () => {
        mocks.prices[`${REFINED_HRID}+0`] = { ask: 0, bid: 900 };
        mocks.prices[`${REFINED_HRID}+2`] = { ask: 5000, bid: 4500 };

        const details = widget();
        details.alchemyDetail.transmuteDropTable[1] = {
            itemHrid: REFINED_HRID,
            dropRate: 0.5,
            minCount: 1,
            maxCount: 1,
        };
        const row = calc.calculateRow(REFINED_HRID, details);

        expect(row.costSource).toBe('enhanced');
        expect(row.costFallbackLevel).toBe(2);
        expect(row.cost).toBe(5000);

        // A +2 listing is not what the transmuter hands back — the return is
        // credited at the base item's own price, not the enhanced ask
        const stones = 0.5 * 0.01 * 1 * (4_000_000 * (1 - MARKET_TAX));
        const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
        expect(row.ev).toBeCloseTo(stones + shards + 0.5 * 0.5 * 900, 6);
    });

    test('a manual override replaces the resolved cost on both sides', () => {
        calc.itemCostOverrides[WIDGET_HRID] = 200;
        const row = calc.calculateRow(WIDGET_HRID, widget());

        expect(row.costSource).toBe('override');
        expect(row.cost).toBe(200);
        expect(row.transmuteCost).toBeCloseTo(200 + 50, 6);
    });

    test('an item with no reachable price is dropped rather than guessed at', () => {
        delete mocks.prices[`${WIDGET_HRID}+0`];
        expect(calc.calculateRow(WIDGET_HRID, widget())).toBeNull();
    });

    describe('refinement craft cost follows the table own buy side', () => {
        beforeEach(() => {
            // 10 test_shard per craft; the shard's ask/bid come from the
            // default price table (200/100). No drink is slotted (mocks.drinkSlots
            // defaults to []), so the artisan bonus is genuinely 0 here and these
            // tests price the raw recipe — see the dedicated test below for the
            // reduced-count path.
            mocks.refineActions['/actions/refine_test'] = {
                outputItems: [{ itemHrid: REFINED_HRID }],
                inputItems: [{ itemHrid: OTHER_HRID, count: 10 }],
            };
        });

        test('conservative buys the materials at ask', () => {
            calc.pricingMode = 'conservative';
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 200, 6);
        });

        test('optimistic buys the materials at bid, not ask', () => {
            calc.pricingMode = 'optimistic';
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 100, 6);
        });

        test('falls back to the other side when the mode own side is unlisted', () => {
            mocks.prices[`${OTHER_HRID}+0`] = { ask: 200, bid: 0 };
            calc.pricingMode = 'optimistic'; // buy: bid, but bid is unlisted
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 200, 6);
        });

        test('a lone buy offer is not what buying a material costs: the craft is unpriced at ask', () => {
            mocks.prices[`${OTHER_HRID}+0`] = { ask: null, bid: 20 };
            for (const mode of ['conservative', 'hybrid']) {
                calc.pricingMode = mode;
                expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeNull();
            }
            calc.pricingMode = 'optimistic'; // placing that offer is what this mode does
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 20, 6);
        });

        test('a row is costed at its own market price, not a craft from a lone buy offer', () => {
            mocks.prices[`${OTHER_HRID}+0`] = { ask: null, bid: 20 };
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 5000, bid: 4500 };
            calc.pricingMode = 'conservative';
            const row = calc.calculateRow(REFINED_HRID, widget());
            expect(row.costSource).toBe('market');
            expect(row.cost).toBe(5000);

            // Nothing sells the item either: a tradable row is dropped, as any unpriced one is
            mocks.prices[`${REFINED_HRID}+0`] = { ask: null, bid: 4500 };
            expect(calc.calculateRow(REFINED_HRID, widget())).toBeNull();
        });

        test('an active artisan tea reduces the priced material count, not just the raw recipe', () => {
            // Without the tea slotted, the craft prices the full 10-shard recipe.
            calc.pricingMode = 'conservative';
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 200, 6);

            // Slot a 10% artisan tea and hold it in stock — resolveActionContext
            // only counts a drink as active when it is actually held.
            mocks.drinkSlots = [{ itemHrid: ARTISAN_TEA_HRID }];
            mocks.inventory = [{ itemHrid: ARTISAN_TEA_HRID, count: 5 }];

            // 10 shards at a 10% reduction is 9, not 10 — this is the arithmetic
            // that turns a 100-shard recipe into the 88.9 shards the game charges.
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(9 * 200, 6);
        });

        test('global mode ticks the materials patiently, like every other buy read', () => {
            // Optimistic buys at the bid — the patient side a buy tick moves.
            mocks.globalPricingMode = 'optimistic';
            mocks.patientTickBuy = true;
            calc.pricingMode = 'global';
            expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * nextPriceUp(100), 6);
        });

        describe('the base item being refined', () => {
            const BASE_HRID = '/items/test_base';

            beforeEach(() => {
                mocks.itemDetails[BASE_HRID] = { name: 'Test Base', isTradable: true };
                mocks.refineActions['/actions/refine_test'] = {
                    outputItems: [{ itemHrid: REFINED_HRID }],
                    inputItems: [{ itemHrid: OTHER_HRID, count: 10 }],
                    upgradeItemHrid: BASE_HRID,
                };
                mocks.prices[`${BASE_HRID}+0`] = { ask: 1000, bid: 800 };
            });

            test('is bought on the same side as the materials: ask when conservative, bid when optimistic', () => {
                calc.pricingMode = 'conservative';
                expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 200 + 1000, 6);
                calc.pricingMode = 'optimistic';
                expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 100 + 800, 6);
            });

            test('global mode ticks the base like every other buy read', () => {
                mocks.globalPricingMode = 'optimistic';
                mocks.patientTickBuy = true;
                calc.pricingMode = 'global';
                expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(
                    10 * nextPriceUp(100) + nextPriceUp(800),
                    6
                );
            });

            test('an explicit mode is not ticked', () => {
                mocks.patientTickBuy = true;
                calc.pricingMode = 'optimistic';
                expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 100 + 800, 6);
            });
        });

        test('with no price for the base, an enhanced listing is the cost, not the materials alone', () => {
            const BASE_HRID = '/items/test_base';
            mocks.itemDetails[BASE_HRID] = { name: 'Test Base', isTradable: true };
            mocks.refineActions['/actions/refine_test'].upgradeItemHrid = BASE_HRID;
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 0, bid: 900 };
            mocks.prices[`${REFINED_HRID}+1`] = { ask: 50_000, bid: 40_000 };
            calc.pricingMode = 'conservative';
            expect(calc.resolveItemCost(REFINED_HRID)).toEqual({
                itemCost: 50_000,
                selfReturnUnitValue: 900,
                source: 'enhanced',
                fallbackLevel: 1,
            });

            // Nothing listed at all: the materials, with the note that the base is missing
            delete mocks.prices[`${REFINED_HRID}+1`];
            expect(calc.resolveItemCost(REFINED_HRID)).toMatchObject({ itemCost: 2000, source: 'craft' });
            expect(calc._craftBaseNotes[REFINED_HRID]).toBe('unpriced');
        });

        // The craft arithmetic lives in utils/refined-item-cost.js now, shared
        // with the alchemy history viewers. These pin what this table shows.
        test('the cheaper of the +0 listing and the craft is the cost basis', () => {
            calc.pricingMode = 'conservative'; // craft = 10 × 200 = 2000
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 5000, bid: 4500 };
            expect(calc.resolveItemCost(REFINED_HRID)).toMatchObject({ itemCost: 2000, source: 'craft' });

            mocks.prices[`${REFINED_HRID}+0`] = { ask: 1500, bid: 1400 };
            expect(calc.resolveItemCost(REFINED_HRID)).toMatchObject({ itemCost: 1500, source: 'market' });
        });

        test('the tooltip breakdown and base note are recorded even when the market wins', () => {
            calc.pricingMode = 'conservative';
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 1500, bid: 1400 };
            mocks.refineActions['/actions/refine_test'].upgradeItemHrid = WIDGET_HRID;

            calc.resolveItemCost(REFINED_HRID);

            expect(calc._craftBreakdowns[REFINED_HRID]).toHaveLength(1);
            expect(calc._craftBreakdowns[REFINED_HRID][0]).toContain('10 × test shard @ 200');
            // The widget is not marked tradable in the item map
            expect(calc._craftBaseNotes[REFINED_HRID]).toBe('untradable');
        });
    });

    describe('the enhanced self-return follows the table own sell side', () => {
        test('an explicit mode reads the +0 quote straight, no tick', () => {
            // No +0 ask (nobody selling), so the +0 quote fails and the level
            // loop borrows the +2 listing as the cost basis.
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 0, bid: 900 };
            mocks.prices[`${REFINED_HRID}+2`] = { ask: 5000, bid: 4500 };
            calc.pricingMode = 'conservative'; // sell: bid
            expect(calc.resolveItemCost(REFINED_HRID).selfReturnUnitValue).toBe(900);
        });

        test('global mode ticks the self-return patiently, like every other sell read', () => {
            // Optimistic sells at the ask — the patient side a sell tick moves.
            // No +0 bid (nobody bidding), so the buy-side +0 quote fails too
            // and the level loop borrows the +2 listing (bid-priced under optimistic).
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 900, bid: 0 };
            mocks.prices[`${REFINED_HRID}+2`] = { ask: 5000, bid: 4500 };
            mocks.globalPricingMode = 'optimistic';
            mocks.patientTickSell = true;
            calc.pricingMode = 'global';
            expect(calc.resolveItemCost(REFINED_HRID).selfReturnUnitValue).toBe(nextPriceDown(900));
        });
    });

    describe('Iron Cow valuation', () => {
        test('an Iron Cow character under vendor prices an item off the vendor value, no tick', () => {
            mocks.characterGameMode = 'ironcow';
            mocks.ironCowValuation = 'vendor';
            mocks.vendorPrices[WIDGET_HRID] = 300;
            // Optimistic + a buy tick would move a real market quote; the
            // vendor value has no book to tick.
            mocks.globalPricingMode = 'optimistic';
            mocks.patientTickBuy = true;
            calc.pricingMode = 'global';

            const cost = calc.resolveItemCost(WIDGET_HRID);
            expect(cost.itemCost).toBe(300);
            expect(cost.selfReturnUnitValue).toBe(300);
        });

        test('a standard character ignores the option and prices off the market as before', () => {
            mocks.ironCowValuation = 'vendor';
            mocks.vendorPrices[WIDGET_HRID] = 300;

            expect(calc.resolveItemCost(WIDGET_HRID).itemCost).toBe(1000);
        });

        test('loadDefaultPrices takes Philo and Prime Catalyst from the vendor value', () => {
            mocks.characterGameMode = 'ironcow';
            mocks.ironCowValuation = 'vendor';
            mocks.vendorPrices[PHILO_HRID] = 3_000_000;
            mocks.vendorPrices['/items/prime_catalyst'] = 900;

            calc.loadDefaultPrices();

            expect(calc.philoBid).toBe(3_000_000);
            expect(calc.philoAsk).toBe(3_000_000);
            expect(calc.catalystPrice).toBe(900);
        });

        test('a manually typed price still overrides the Iron Cow vendor value', () => {
            mocks.characterGameMode = 'ironcow';
            mocks.ironCowValuation = 'vendor';
            mocks.vendorPrices[PHILO_HRID] = 3_000_000;
            calc._manualPhiloPrice = true;
            calc.philoPrice = 9_999_999;

            calc.loadDefaultPrices();

            expect(calc.philoPrice).toBe(9_999_999);
        });
    });
});

describe('own-use toggles', () => {
    test('both off: the table is exactly what it was before the toggles existed', () => {
        expect(calc.ownInputs).toBe(false);
        expect(calc.keepPhilo).toBe(false);

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.costSource).toBe('market');
        expect(row.cost).toBe(1000);

        const stones = 0.5 * 0.01 * 1 * (4_000_000 * (1 - MARKET_TAX));
        const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
        const selfReturn = 0.5 * 0.5 * 1 * 1000;
        expect(row.ev).toBeCloseTo(stones + shards + selfReturn, 6);
    });

    describe('I own the inputs', () => {
        test('costs the item at the sell-after-tax price instead of the buy price', () => {
            calc.ownInputs = true;
            const row = calc.calculateRow(WIDGET_HRID, widget());

            // Conservative mode sells at bid (800); owning it means giving up
            // that sale, taxed the same as any other sale, not the 1000 ask.
            const ownedCost = 800 * (1 - MARKET_TAX);
            expect(row.costSource).toBe('owned');
            expect(row.cost).toBeCloseTo(ownedCost, 6);
            expect(row.transmuteCost).toBeCloseTo(ownedCost + 50, 6);

            // A self-return is exactly as sellable as the input itself, so it
            // is credited at the same owned basis rather than the old 1000.
            const stones = 0.5 * 0.01 * 1 * (4_000_000 * (1 - MARKET_TAX));
            const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
            const selfReturn = 0.5 * 0.5 * 1 * ownedCost;
            expect(row.ev).toBeCloseTo(stones + shards + selfReturn, 6);
        });

        test('a manual cost override still wins over the owned valuation', () => {
            calc.ownInputs = true;
            calc.itemCostOverrides[WIDGET_HRID] = 200;

            const row = calc.calculateRow(WIDGET_HRID, widget());
            expect(row.costSource).toBe('override');
            expect(row.cost).toBe(200);
        });

        test('a refined item is costed from its parts as owned', () => {
            calc.ownInputs = true;
            mocks.refineActions['/actions/refine_test'] = {
                outputItems: [{ itemHrid: REFINED_HRID }],
                inputItems: [{ itemHrid: OTHER_HRID, count: 10 }],
            };
            // No listing at any level for the refined item — the owned lookup
            // has nothing to value it at, so the usual craft-cost comparison runs.
            delete mocks.prices[`${REFINED_HRID}+0`];

            const cost = calc.resolveItemCost(REFINED_HRID);
            expect(cost.source).toBe('owned');
            // 10 shards, each at the bid (100) after tax: the sale given up, not the 200 ask
            expect(cost.itemCost).toBeCloseTo(10 * 100 * (1 - MARKET_TAX), 6);
        });
    });

    describe('Keep the Philo', () => {
        test('the stone enters EV at full price, with no market tax deducted', () => {
            calc.keepPhilo = true;
            const row = calc.calculateRow(WIDGET_HRID, widget());

            // Conservative mode's sell side is bid (4,000,000); kept, not sold,
            // so the tax that would otherwise apply is skipped.
            const stones = 0.5 * 0.01 * 1 * 4_000_000;
            const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
            const selfReturn = 0.5 * 0.5 * 1 * 1000;
            expect(row.ev).toBeCloseTo(stones + shards + selfReturn, 6);
        });

        test('does not change the input cost basis', () => {
            calc.keepPhilo = true;
            const row = calc.calculateRow(WIDGET_HRID, widget());
            expect(row.costSource).toBe('market');
            expect(row.cost).toBe(1000);
        });
    });

    test('both on: owned inputs and a kept philo combine', () => {
        calc.ownInputs = true;
        calc.keepPhilo = true;
        const row = calc.calculateRow(WIDGET_HRID, widget());

        const ownedCost = 800 * (1 - MARKET_TAX);
        const stones = 0.5 * 0.01 * 1 * 4_000_000;
        const shards = 0.5 * 0.25 * 2 * (100 * (1 - MARKET_TAX));
        const selfReturn = 0.5 * 0.5 * 1 * ownedCost;

        expect(row.costSource).toBe('owned');
        expect(row.cost).toBeCloseTo(ownedCost, 6);
        expect(row.ev).toBeCloseTo(stones + shards + selfReturn, 6);
    });
});

describe('pricing mode', () => {
    test('defaults to conservative even when the global setting is not', () => {
        mocks.globalPricingMode = 'optimistic';

        expect(calc.resolvePricingMode()).toBe('conservative');
        expect(calc.getPriceType('buy')).toBe('ask');
        expect(calc.getPriceType('sell')).toBe('bid');
    });

    test('following the global setting is opt-in', () => {
        mocks.globalPricingMode = 'optimistic';
        calc.pricingMode = 'global';
        calc.loadDefaultPrices();

        expect(calc.resolvePricingMode()).toBe('optimistic');
        // Patient buy, patient sell: buys at the bid, sells at the ask
        expect(calc.calculateRow(WIDGET_HRID, widget()).cost).toBe(800);
        expect(calc.philoPrice).toBe(5_000_000);
    });

    test('an unrecognised stored mode falls back to conservative', () => {
        calc.pricingMode = 'nonsense';
        expect(calc.resolvePricingMode()).toBe('conservative');
    });

    test('the paired column prices the same row at both liquidation speeds', () => {
        const row = calc.calculateRow(WIDGET_HRID, widget());

        expect(row.profitPerPhiloInstant).toBeLessThan(row.profitPerPhiloPatient);
        // Conservative mode sells into bids, so the headline figure is instant
        expect(row.profitPerPhilo).toBeCloseTo(row.profitPerPhiloInstant, 6);
        expect(row.evPatient - row.evInstant).toBeCloseTo(
            0.5 * 0.01 * (5_000_000 - 4_000_000) * (1 - MARKET_TAX) + 0.5 * 0.25 * 2 * (200 - 100) * (1 - MARKET_TAX),
            6
        );
    });

    test('a stone with no quote on a side is named there, not counted as worth nothing', () => {
        mocks.prices[`${PHILO_HRID}+0`] = { ask: 5_000_000, bid: null };
        calc.loadDefaultPrices();

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.unpricedOutputsInstant).toContain(PHILO_HRID);
        expect(row.unpricedOutputsPatient).not.toContain(PHILO_HRID);

        // A typed price stands on both sides, so nothing is missing
        calc.philoPrice = 1_000_000;
        calc._manualPhiloPrice = true;
        expect(calc.calculateRow(WIDGET_HRID, widget()).unpricedOutputsInstant).not.toContain(PHILO_HRID);
    });

    test.each(['conservative', 'optimistic'])('essences sell on each column own side of the book (%s)', (mode) => {
        const ESSENCE = '/items/alchemy_essence';
        calc.pricingMode = mode;
        calc.loadDefaultPrices();
        const without = calc.calculateRow(WIDGET_HRID, widget());

        mocks.prices[`${ESSENCE}+0`] = { ask: 300, bid: 200 };
        mocks.bonusDrops = [{ itemHrid: ESSENCE, isEssence: true, dropRate: 0.1, revenuePerAttempt: 30 }];
        calc._bonusRevenueCache.clear();
        const row = calc.calculateRow(WIDGET_HRID, widget());

        expect(row.evInstant - without.evInstant).toBeCloseTo(0.1 * 200 * (1 - MARKET_TAX), 6);
        expect(row.evPatient - without.evPatient).toBeCloseTo(0.1 * 300 * (1 - MARKET_TAX), 6);
        expect(row.bonusRevenuePerAction).toBeCloseTo(
            0.1 * (mode === 'conservative' ? 200 : 300) * (1 - MARKET_TAX),
            6
        );
    });

    test('a pinned philo price wins over both sides of the book', () => {
        calc.philoPrice = 1_000_000;
        calc._manualPhiloPrice = true;

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.evInstant).toBeCloseTo(row.evPatient - 0.5 * 0.25 * 2 * (200 - 100) * (1 - MARKET_TAX), 6);
        expect(row.pricingMode).toBe('conservative');
    });
});

describe('patient +1 tick', () => {
    const TAX = 1 - MARKET_TAX;

    test('following the global mode, patient buys step up and patient sells step down', () => {
        mocks.globalPricingMode = 'optimistic';
        mocks.patientTickBuy = true;
        mocks.patientTickSell = true;
        calc.pricingMode = 'global';
        calc.loadDefaultPrices();

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.cost).toBe(nextPriceUp(800));
        expect(calc.philoPrice).toBe(nextPriceDown(5_000_000));
        // The instant column sells at the bid and is not moved; only the patient one is
        expect(row.evPatient - row.evInstant).toBeCloseTo(
            0.5 * 0.01 * (floorPriceAfterTax(nextPriceDown(5_000_000)) - floorPriceAfterTax(4_000_000)) +
                0.5 * 0.25 * 2 * (floorPriceAfterTax(nextPriceDown(200)) - floorPriceAfterTax(100)),
            6
        );
    });

    test('each side ticks under its own setting', () => {
        mocks.globalPricingMode = 'optimistic';
        calc.pricingMode = 'global';

        mocks.patientTickBuy = true;
        calc.loadDefaultPrices();
        expect(calc.calculateRow(WIDGET_HRID, widget()).cost).toBe(nextPriceUp(800));
        expect(calc.philoPrice).toBe(5_000_000);

        mocks.patientTickBuy = false;
        mocks.patientTickSell = true;
        calc.loadDefaultPrices();
        expect(calc.calculateRow(WIDGET_HRID, widget()).cost).toBe(800);
        expect(calc.philoPrice).toBe(nextPriceDown(5_000_000));
    });

    test('the catalyst bought patiently in global mode steps up too', () => {
        mocks.globalPricingMode = 'optimistic';
        mocks.patientTickBuy = true;
        mocks.prices['/items/prime_catalyst+0'] = { ask: 3000, bid: 2000 };
        calc.pricingMode = 'global';
        calc.loadDefaultPrices();
        expect(calc.catalystPrice).toBe(nextPriceUp(2000));
    });

    test('catalytic tea bought patiently in global mode steps up too, and not in an explicit mode', () => {
        mocks.globalPricingMode = 'optimistic';
        mocks.patientTickBuy = true;
        calc.useCatalyticTea = true;

        calc.pricingMode = 'global';
        calc.loadDefaultPrices();
        // 12 drinks an hour at the ticked 400 bid, spread over 675 actions
        expect(calc.calculateRow(WIDGET_HRID, widget()).teaCostPerAction).toBeCloseTo((nextPriceUp(400) * 12) / 675, 6);

        calc.pricingMode = 'optimistic';
        calc.loadDefaultPrices();
        expect(calc.calculateRow(WIDGET_HRID, widget()).teaCostPerAction).toBeCloseTo((400 * 12) / 675, 6);
    });

    test('a listed essence is quoted on the table own sell side, not the global mode', () => {
        const ESSENCE = '/items/alchemy_essence';
        mocks.prices[`${ESSENCE}+0`] = { ask: 300, bid: 200 };
        // What the canonical calculator hands back under global hybrid with the sell tick
        mocks.bonusDrops = [
            { itemHrid: ESSENCE, isEssence: true, dropRate: 0.1, revenuePerAttempt: 0.1 * nextPriceDown(300) },
        ];
        mocks.globalPricingMode = 'hybrid';
        mocks.patientTickSell = true;

        calc.pricingMode = 'conservative';
        calc._bonusRevenueCache.clear();
        expect(calc.getBonusRevenuePerAction(WIDGET_HRID)).toBeCloseTo(0.1 * 200 * TAX, 6);

        calc.pricingMode = 'global';
        calc._bonusRevenueCache.clear();
        expect(calc.getBonusRevenuePerAction(WIDGET_HRID)).toBeCloseTo(0.1 * floorPriceAfterTax(nextPriceDown(300)), 6);
    });

    test('an explicitly chosen mode prices at its exact sides', () => {
        mocks.patientTickBuy = true;
        mocks.patientTickSell = true;
        calc.pricingMode = 'optimistic';
        calc.loadDefaultPrices();

        const row = calc.calculateRow(WIDGET_HRID, widget());
        expect(row.cost).toBe(800);
        expect(calc.philoPrice).toBe(5_000_000);
        expect(row.evPatient - row.evInstant).toBeCloseTo(
            0.5 * 0.01 * (5_000_000 - 4_000_000) * TAX + 0.5 * 0.25 * 2 * (200 - 100) * TAX,
            6
        );
    });

    test('with the tick off global mode is exact', () => {
        mocks.globalPricingMode = 'optimistic';
        calc.pricingMode = 'global';
        calc.loadDefaultPrices();

        expect(calc.calculateRow(WIDGET_HRID, widget()).cost).toBe(800);
        expect(calc.philoPrice).toBe(5_000_000);
    });
});

describe('the stored settings', () => {
    const KEY = 'philoCalculatorSettings_char1';
    const stored = () => storageMock.storeFor('settings').get(KEY);
    const seed = (value) => storageMock.storeFor('settings').set(KEY, value);

    beforeEach(() => {
        storageMock.reset();
        mocks.characterId = 'char1';
    });

    test('reads back what was written, cost overrides included', async () => {
        calc.itemCostOverrides = { [WIDGET_HRID]: 900 };
        calc.filterText = 'widget';
        await calc.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [WIDGET_HRID]: 900 });

        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        expect(fresh.itemCostOverrides).toEqual({ [WIDGET_HRID]: 900 });
        expect(fresh.filterText).toBe('widget');
    });

    test('switching to a character whose settings cannot be read starts from defaults, not the last one', async () => {
        // An unreadable load assigns nothing, so without a reset the previous
        // character's toggles and cost overrides priced the new one's rows
        await calc.loadSettings();
        calc.ownInputs = true;
        calc.keepPhilo = true;
        calc.itemCostOverrides = { [WIDGET_HRID]: 900 };

        mocks.characterId = 'char2';
        storageMock.unavailable = true;
        await calc.loadSettings();
        storageMock.unavailable = false;

        expect(calc.ownInputs).toBe(false);
        expect(calc.keepPhilo).toBe(false);
        expect(calc.itemCostOverrides).toEqual({});
    });

    test('the own-use toggles persist', async () => {
        calc.ownInputs = true;
        calc.capesFromOwnedStones = true;
        calc.keepPhilo = true;
        await calc.saveSettings();
        expect(stored().ownInputs).toBe(true);
        expect(stored().capesFromOwnedStones).toBe(true);
        expect(stored().keepPhilo).toBe(true);

        const fresh = new PhiloCalculator();
        expect(fresh.capesFromOwnedStones).toBe(false);
        await fresh.loadSettings();
        expect(fresh.ownInputs).toBe(true);
        expect(fresh.capesFromOwnedStones).toBe(true);
        expect(fresh.keepPhilo).toBe(true);
    });

    test('a load that cannot be made keeps the values in hand rather than blanking them', async () => {
        seed({ itemCostOverrides: { [WIDGET_HRID]: 900 }, filterText: 'widget' });
        await calc.loadSettings();
        storageMock.unavailable = true;
        await calc.loadSettings();
        expect(calc.itemCostOverrides).toEqual({ [WIDGET_HRID]: 900 });
        expect(calc.filterText).toBe('widget');
    });

    test('a save over a store that cannot be read is skipped, and what is stored stays', async () => {
        seed({ itemCostOverrides: { [WIDGET_HRID]: 900 } });
        storageMock.unavailable = true;
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        fresh.itemCostOverrides = { [OTHER_HRID]: 50 };
        await fresh.saveSettings();
        storageMock.unavailable = false;
        expect(stored()).toEqual({ itemCostOverrides: { [WIDGET_HRID]: 900 } });
    });

    test('a save before the settings were read back loses no stored override', async () => {
        seed({ itemCostOverrides: { [WIDGET_HRID]: 900 } });
        storageMock.unavailable = true;
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        storageMock.unavailable = false;

        fresh.itemCostOverrides = { [OTHER_HRID]: 50 };
        await fresh.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [WIDGET_HRID]: 900, [OTHER_HRID]: 50 });
    });

    test('after a readable load a cleared override stays cleared', async () => {
        seed({ itemCostOverrides: { [WIDGET_HRID]: 900, [OTHER_HRID]: 50 } });
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        delete fresh.itemCostOverrides[WIDGET_HRID];
        await fresh.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [OTHER_HRID]: 50 });
    });

    test('once storage is back, the next save lands', async () => {
        storageMock.unavailable = true;
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        fresh.itemCostOverrides = { [OTHER_HRID]: 50 };
        await fresh.saveSettings();
        expect(stored()).toBeUndefined();

        storageMock.unavailable = false;
        await fresh.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [OTHER_HRID]: 50 });
    });

    test("another character's settings are not shown to, or folded into, this one", async () => {
        seed({ itemCostOverrides: { [WIDGET_HRID]: 900 } });
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();
        mocks.characterId = 'char2';
        await fresh.loadSettings();
        fresh.itemCostOverrides = { [OTHER_HRID]: 50 };
        await fresh.saveSettings();
        expect(storageMock.storeFor('settings').get('philoCalculatorSettings_char2').itemCostOverrides).toEqual({
            [OTHER_HRID]: 50,
        });
        expect(stored().itemCostOverrides).toEqual({ [WIDGET_HRID]: 900 });
    });
});

describe('a character switch or a newer load inside a settings read', () => {
    const KEY = (id) => `philoCalculatorSettings_${id}`;
    const settings = (name) => ({ filterText: name, itemCostOverrides: { [WIDGET_HRID]: name === 'A' ? 1 : 2 } });

    beforeEach(() => {
        storageMock.reset();
        mocks.characterId = 'char1';
    });

    test("the departed character's settings are not put back for the arriving one", async () => {
        storageMock.storeFor('settings').set(KEY('char1'), settings('A'));
        storageMock.storeFor('settings').set(KEY('char2'), { filterText: 'B' });
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();

        const releaseA = storageMock.hold(KEY('char1'), false);
        const loadingA = fresh.loadSettings();
        await Promise.resolve();
        mocks.characterId = 'char2';
        const releaseB = storageMock.hold(KEY('char2'));
        const loadingB = fresh.loadSettings();
        await Promise.resolve();
        releaseA();
        await loadingA;
        releaseB();
        await loadingB;

        expect(fresh.filterText).toBe('B');
        expect(fresh.itemCostOverrides).toEqual({});
    });

    test('an older read answering after a newer one finished does not put its values back', async () => {
        storageMock.storeFor('settings').set(KEY('char1'), settings('A'));
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();

        const releaseOld = storageMock.hold(KEY('char1'));
        const loadingOld = fresh.loadSettings();
        await Promise.resolve();
        storageMock.storeFor('settings').set(KEY('char1'), { filterText: 'newer' });
        await fresh.loadSettings();
        expect(fresh.filterText).toBe('newer');
        releaseOld();
        await loadingOld;

        expect(fresh.filterText).toBe('newer');
    });

    test('a read that cannot be made for the same character keeps what was held', async () => {
        storageMock.storeFor('settings').set(KEY('char1'), settings('A'));
        const fresh = new PhiloCalculator();
        await fresh.loadSettings();

        const release = storageMock.hold(KEY('char1'), false);
        const loading = fresh.loadSettings();
        await Promise.resolve();
        release();
        await loading;

        expect(fresh.filterText).toBe('A');
    });
});

// Issue #789: openModal() awaits the settings read, and used to draw the modal
// whatever happened inside it — after a teardown, or for the character who had
// just left, whose values the first edit then saved under the arriving one's key.
describe('opening the modal across its settings read', () => {
    const KEY = (id) => `philoCalculatorSettings_${id}`;
    const DRAWN = new Error('drew the modal');

    /** A calculator whose drawing is replaced by a marker, so a test sees whether it got that far */
    function opener() {
        const fresh = new PhiloCalculator();
        vi.spyOn(fresh, 'loadDefaultPrices').mockImplementation(() => {});
        vi.spyOn(fresh, 'calculateAllRows').mockImplementation(() => {
            throw DRAWN;
        });
        vi.spyOn(fresh, 'saveSettings');
        return fresh;
    }

    beforeEach(() => {
        storageMock.reset();
        mocks.characterId = 'char1';
    });

    test('a character switch during the read opens nothing and saves nothing', async () => {
        storageMock.storeFor('settings').set(KEY('char1'), { filterText: 'A' });
        storageMock.storeFor('settings').set(KEY('char2'), { filterText: 'B' });
        const fresh = opener();

        const release = storageMock.hold(KEY('char1'));
        const opening = fresh.openModal();
        await Promise.resolve();
        mocks.characterId = 'char2';
        release();
        await opening;

        expect(fresh.loadDefaultPrices).not.toHaveBeenCalled();
        expect(fresh.modal).toBeNull();
        expect(fresh.saveSettings).not.toHaveBeenCalled();
        expect(storageMock.storeFor('settings').get(KEY('char2'))).toEqual({ filterText: 'B' });
    });

    test('a disable() during the read opens nothing', async () => {
        const fresh = opener();

        const release = storageMock.hold(KEY('char1'));
        const opening = fresh.openModal();
        await Promise.resolve();
        fresh.disable();
        release();
        await opening;

        expect(fresh.loadDefaultPrices).not.toHaveBeenCalled();
        expect(fresh.modal).toBeNull();
    });

    test('a disable() and re-initialize for the same character during the read still opens nothing', async () => {
        const fresh = opener();

        const release = storageMock.hold(KEY('char1'));
        const opening = fresh.openModal();
        await Promise.resolve();
        fresh.disable();
        fresh.isInitialized = true;
        release();
        await opening;

        expect(fresh.loadDefaultPrices).not.toHaveBeenCalled();
    });

    test('a second opening during the read leaves only the second to draw', async () => {
        const fresh = opener();

        const release = storageMock.hold(KEY('char1'));
        const first = fresh.openModal();
        await Promise.resolve();
        const second = fresh.openModal();
        release();
        await first;
        await expect(second).rejects.toBe(DRAWN);

        expect(fresh.loadDefaultPrices).toHaveBeenCalledTimes(1);
    });

    test('an undisturbed read goes on to draw', async () => {
        storageMock.storeFor('settings').set(KEY('char1'), { filterText: 'A' });
        const fresh = opener();

        await expect(fresh.openModal()).rejects.toBe(DRAWN);
        expect(fresh.filterText).toBe('A');
        expect(fresh.loadDefaultPrices).toHaveBeenCalledTimes(1);
    });

    test('a read that cannot be made for the same character still draws with the values in hand', async () => {
        const fresh = opener();
        fresh.filterText = 'held';
        await fresh.loadSettings();
        fresh.filterText = 'held';

        const release = storageMock.hold(KEY('char1'), false);
        const opening = fresh.openModal();
        await Promise.resolve();
        release();

        await expect(opening).rejects.toBe(DRAWN);
        expect(fresh.filterText).toBe('held');
    });
});

describe('copy table as text', () => {
    const columns = [
        { key: 'name', label: 'Item' },
        { key: 'philoChance', label: 'Philo %' },
        { key: 'profitPerPhiloInstant', label: 'Profit/Philo (instant | patient)' },
        { key: 'itemsPerAction', label: 'Items/Act' },
    ];
    const row = {
        name: 'Test Widget',
        philoChance: 0.012345,
        profitPerPhiloInstant: 1234.6,
        profitPerPhiloPatient: 2345.4,
        itemsPerAction: 1.5,
    };

    test('name passes through untouched', () => {
        expect(formatRowValue('name', row)).toBe('Test Widget');
    });

    test('a percentage column reads as a percentage', () => {
        expect(formatRowValue('philoChance', row)).toBe('1.23%');
    });

    test('the paired instant/patient profit column keeps both halves', () => {
        expect(formatRowValue('profitPerPhiloInstant', row)).toBe('1.24K | 2.35K');
    });

    test('a plain numeric column falls back to the shared large-number format', () => {
        expect(formatRowValue('itemsPerAction', row)).toBe('1.50');
    });

    test('rowsToTsv builds one header line and one line per row, tab-separated', () => {
        const text = rowsToTsv(columns, [row]);
        const lines = text.split('\n');
        expect(lines[0]).toBe('Item\tPhilo %\tProfit/Philo (instant | patient)\tItems/Act');
        expect(lines[1]).toBe('Test Widget\t1.23%\t1.24K | 2.35K\t1.50');
    });

    test('an empty row set is just the header', () => {
        expect(rowsToTsv(columns, [])).toBe('Item\tPhilo %\tProfit/Philo (instant | patient)\tItems/Act');
    });
});

describe('the table opens on the column it is read for', () => {
    test('the default sort is profit per hour, descending', async () => {
        const { PhiloCalculator } = await import('./philo-calculator.js');
        const calc = new PhiloCalculator();

        // Cost was a stable default, not a useful one: the table exists to rank
        // what earns most per hour, and the Profit/Hr column is the last one.
        expect(calc.sortColumn).toBe('profitPerHour');
        expect(calc.sortDirection).toBe('desc');
    });
});

describe('untradable items with no price', () => {
    const CAPE_HRID = '/items/test_cape';
    const MIRROR_HRID = '/items/mirror_of_protection';

    /** An untradable back piece that transmutes like the widget but returns itself */
    function cape(hrid = CAPE_HRID, tradable = false) {
        const details = widget();
        details.alchemyDetail.transmuteDropTable[1] = { itemHrid: hrid, dropRate: 0.5, minCount: 1, maxCount: 1 };
        if (tradable) details.isTradable = true;
        else delete details.isTradable;
        return details;
    }

    beforeEach(() => {
        mocks.itemDetails[CAPE_HRID] = { equipmentDetail: { type: '/equipment_types/back' } };
        // The mirror setting with no mirror price: a missing term, so the row still asks for a price
        mocks.capeMode = 'mirror';
    });

    test('needs a price: cost-derived figures are unknown, not computed from 0', () => {
        const row = calc.calculateRow(CAPE_HRID, cape());
        expect(row.needsPrice).toBe(true);
        expect(row.costSource).toBe('needsPrice');
        for (const key of [
            'cost',
            'transmuteCost',
            'profitPerPhilo',
            'profitPerPhiloInstant',
            'profitPerPhiloPatient',
            'profitMargin',
            'profitPerHour',
            'costPerHour',
            'ev',
            'revenuePerHour',
            'inputCostPerPhilo',
        ]) {
            expect(row[key]).toBeNull();
        }
        // What does not depend on the cost is still there
        expect(row.actionsPerPhilo).toBeGreaterThan(0);
        expect(formatRowValue('cost', row)).toBe('—');
        expect(formatRowValue('profitPerPhiloInstant', row)).toBe('—');
    });

    test('sorts after priced rows in either direction and survives hide-negative', () => {
        const priced = calc.calculateRow(WIDGET_HRID, widget());
        const unpriced = calc.calculateRow(CAPE_HRID, cape());
        for (const dir of ['asc', 'desc']) {
            calc.sortColumn = 'profitPerHour';
            calc.sortDirection = dir;
            calc.rows = [unpriced, priced];
            calc.sortRows();
            expect(calc.rows.map((r) => r.itemHrid)).toEqual([WIDGET_HRID, CAPE_HRID]);
        }
        calc.hideNegativeProfitItems = true;
        calc.rows = [unpriced];
        expect(calc.getVisibleRows()).toHaveLength(1);
    });

    test('the cape setting values an unrefined cape; nothing means needs a price', () => {
        mocks.capeMode = 'mirror';
        mocks.prices[`${MIRROR_HRID}+0`] = { ask: 7000, bid: 6000 };
        const row = calc.calculateRow(CAPE_HRID, cape());
        expect(row.needsPrice).toBe(false);
        expect(row.costSource).toBe('capeSetting');
        expect(row.cost).toBeGreaterThan(0);

        mocks.capeMode = 'zero';
        expect(calc.calculateRow(CAPE_HRID, cape()).needsPrice).toBe(true);
        // A mirror setting whose mirror has no price is a missing term too
        mocks.capeMode = 'mirror';
        delete mocks.prices[`${MIRROR_HRID}+0`];
        expect(calc.calculateRow(CAPE_HRID, cape()).needsPrice).toBe(true);
    });

    function refinedCape(extraPrices = {}) {
        const REFINED = '/items/test_cape_refined';
        mocks.refineActions['/actions/refine_cape'] = {
            outputItems: [{ itemHrid: REFINED }],
            inputItems: [{ itemHrid: OTHER_HRID, count: 10 }],
            upgradeItemHrid: CAPE_HRID,
        };
        mocks.itemDetails[REFINED] = { equipmentDetail: { type: '/equipment_types/back' } };
        Object.assign(mocks.prices, extraPrices);
        return { REFINED, details: cape(REFINED) };
    }

    test('a refined cape costs its stones plus the base by the setting: zero is complete, mirror adds a mirror', () => {
        const { REFINED, details } = refinedCape({ [`${MIRROR_HRID}+0`]: { ask: 7000, bid: 6000 } });
        calc.pricingMode = 'conservative';
        // 10 shards at the ask (200)
        mocks.capeMode = 'zero';
        const zero = calc.calculateRow(REFINED, details);
        expect(zero.needsPrice).toBe(false);
        expect(zero.costSource).toBe('craft');
        expect(zero.cost).toBe(2000);
        expect(zero.profitPerHour).not.toBeNull();
        expect(calc._craftBaseNotes[REFINED]).toBe('capeZero');

        mocks.capeMode = 'mirror';
        const mirror = calc.calculateRow(REFINED, details);
        expect(mirror.needsPrice).toBe(false);
        expect(mirror.cost).toBe(2000 + 7000);
        expect(calc._craftBaseNotes[REFINED]).toBe('capeSetting');

        // No mirror price: a missing term, not stones alone
        delete mocks.prices[`${MIRROR_HRID}+0`];
        const unpriced = calc.calculateRow(REFINED, details);
        expect(unpriced.needsPrice).toBe(true);
        expect(unpriced.cost).toBeNull();
        expect(unpriced.profitPerHour).toBeNull();
    });

    test('the cost follows the table pricing mode on both settings', () => {
        const { REFINED, details } = refinedCape({ [`${MIRROR_HRID}+0`]: { ask: 7000, bid: 6000 } });
        for (const [mode, ask, bid] of [
            ['zero', 2000, 1000],
            ['mirror', 9000, 7000],
        ]) {
            mocks.capeMode = mode;
            calc.pricingMode = 'conservative';
            expect(calc.calculateRow(REFINED, details).cost).toBe(ask);
            calc.pricingMode = 'optimistic';
            expect(calc.calculateRow(REFINED, details).cost).toBe(bid);
        }
    });

    test('an unpriced stone leaves a refined cape unpriced under either setting, never 0', () => {
        const { REFINED, details } = refinedCape();
        delete mocks.prices[`${OTHER_HRID}+0`]; // a refinement stone nobody lists
        for (const mode of ['zero', 'mirror']) {
            mocks.capeMode = mode;
            mocks.prices[`${MIRROR_HRID}+0`] = { ask: 7000, bid: 6000 };
            const row = calc.calculateRow(REFINED, details);
            expect(row.needsPrice).toBe(true);
            expect(row.cost).toBeNull();
            expect(row.profitPerHour).toBeNull();
        }
    });

    test('a market listing below the stone bill still wins, and a manual override beats both', () => {
        const { REFINED, details } = refinedCape({ [`${REFINED_HRID}+0`]: { ask: 500, bid: 400 } });
        calc.pricingMode = 'conservative';
        mocks.capeMode = 'zero';
        const listed = calc.calculateRow(REFINED, details);
        expect(listed.costSource).toBe('market');
        expect(listed.cost).toBe(500);

        mocks.prices[`${REFINED_HRID}+0`] = { ask: 9000, bid: 8000 };
        expect(calc.calculateRow(REFINED, details).cost).toBe(2000);

        calc.itemCostOverrides[REFINED] = 1234;
        const pinned = calc.calculateRow(REFINED, details);
        expect(pinned.costSource).toBe('override');
        expect(pinned.cost).toBe(1234);
    });

    test('the cape stand-in is priced on the table own buy side, not the global one', () => {
        mocks.capeMode = 'mirror';
        mocks.globalPricingMode = 'optimistic'; // global buys at bid
        mocks.prices[`${MIRROR_HRID}+0`] = { ask: 9000, bid: 6000 };
        calc.pricingMode = 'conservative'; // this table buys at ask
        const ask = calc.calculateRow(CAPE_HRID, cape()).cost;
        calc.pricingMode = 'optimistic';
        const bid = calc.calculateRow(CAPE_HRID, cape()).cost;
        expect(ask).toBeGreaterThan(bid);
        calc.pricingMode = 'global';
        expect(calc.calculateRow(CAPE_HRID, cape()).cost).toBe(bid);
    });

    test('a typed cost prices it, and clearing it brings the blank back', () => {
        calc.itemCostOverrides[CAPE_HRID] = 5000;
        const row = calc.calculateRow(CAPE_HRID, cape());
        expect(row.needsPrice).toBe(false);
        expect(row.costSource).toBe('override');
        expect(row.cost).toBe(5000);
        expect(row.profitPerHour).not.toBeNull();

        delete calc.itemCostOverrides[CAPE_HRID];
        expect(calc.calculateRow(CAPE_HRID, cape()).needsPrice).toBe(true);
    });

    describe('I own the inputs, refined cape', () => {
        const SHARD_TAXED = (price) => price * (1 - MARKET_TAX);

        function ownedCape(count = 3) {
            const { REFINED, details } = refinedCape();
            mocks.refineActions['/actions/refine_cape'].inputItems = [
                { itemHrid: OTHER_HRID, count },
                { itemHrid: '/items/coin', count: 1000 },
            ];
            calc.ownInputs = true;
            mocks.capeMode = 'zero';
            return { REFINED, details };
        }

        test('base cape plus every stone (a stack of three) at sell-after-tax, coins at face, tax once', () => {
            const { REFINED, details } = ownedCape(3);
            mocks.capeMode = 'mirror';
            mocks.prices[`${MIRROR_HRID}+0`] = { ask: 7000, bid: 6000 };
            calc.pricingMode = 'conservative'; // sells at bid
            const row = calc.calculateRow(REFINED, details);
            expect(row.costSource).toBe('owned');
            expect(row.needsPrice).toBe(false);
            expect(row.cost).toBeCloseTo(3 * SHARD_TAXED(100) + 1000 + 7000, 6);
            calc.pricingMode = 'optimistic'; // sells at ask
            expect(calc.calculateRow(REFINED, details).cost).toBeCloseTo(3 * SHARD_TAXED(200) + 1000 + 6000, 6);
        });

        test('a tradable base cape is its own sell-after-tax value', () => {
            const { REFINED, details } = ownedCape(3);
            mocks.itemDetails[CAPE_HRID] = { equipmentDetail: { type: '/equipment_types/back' }, isTradable: true };
            mocks.prices[`${CAPE_HRID}+0`] = { ask: 90_000, bid: 80_000 };
            calc.pricingMode = 'conservative';
            const row = calc.calculateRow(REFINED, details);
            expect(row.cost).toBeCloseTo(3 * SHARD_TAXED(100) + 1000 + SHARD_TAXED(80_000), 6);
            delete mocks.prices[`${CAPE_HRID}+0`];
            const unpricedBase = calc.calculateRow(REFINED, details);
            expect(unpricedBase.needsPrice).toBe(true);
            expect(unpricedBase.cost).toBeNull();
        });

        test('an unpriced stone leaves it unpriced, never 0 or a buy-price craft', () => {
            const { REFINED, details } = ownedCape(3);
            delete mocks.prices[`${OTHER_HRID}+0`];
            const row = calc.calculateRow(REFINED, details);
            expect(row.needsPrice).toBe(true);
            expect(row.cost).toBeNull();
            expect(row.profitPerHour).toBeNull();
        });

        test('a listed refined cape is still base plus stones; a manual override wins; off is unchanged', () => {
            const { REFINED, details } = ownedCape(3);
            mocks.prices[`${REFINED_HRID}+0`] = { ask: 500, bid: 400 };
            expect(calc.calculateRow(REFINED, details).cost).toBeCloseTo(3 * SHARD_TAXED(100) + 1000, 6);
            calc.itemCostOverrides[REFINED] = 77;
            expect(calc.calculateRow(REFINED, details).cost).toBe(77);
            delete calc.itemCostOverrides[REFINED];
            calc.ownInputs = false;
            delete mocks.prices[`${REFINED_HRID}+0`];
            const off = calc.calculateRow(REFINED, details);
            expect(off.costSource).toBe('craft');
            expect(off.cost).toBe(3 * 200 + 1000);
        });

        test('the cost tooltip lists the parts and a switch off clears them', () => {
            const { REFINED, details } = ownedCape(3);
            calc.calculateRow(REFINED, details);
            expect(calc._ownedRefinedBreakdowns[REFINED].length).toBeGreaterThan(0);
            calc.ownInputs = false;
            calc.calculateRow(REFINED, details);
            calc.ownInputs = true;
            calc.itemCostOverrides[REFINED] = 77;
            calc.calculateRow(REFINED, details);
            expect(calc._ownedRefinedBreakdowns[REFINED]).toBeUndefined();
        });
    });

    describe('capes from owned stones, and the decompose base value', () => {
        const ESSENCE = '/items/test_essence';
        const SHARD_TAXED = (price) => price * (1 - MARKET_TAX);

        function ownedStonesCape(count = 3) {
            const { REFINED, details } = refinedCape();
            mocks.refineActions['/actions/refine_cape'].inputItems = [
                { itemHrid: OTHER_HRID, count },
                { itemHrid: '/items/coin', count: 1000 },
            ];
            return { REFINED, details };
        }

        test('the box alone values a refined cape as base cape plus owned stones, other inputs untouched', () => {
            const { REFINED, details } = ownedStonesCape(3);
            mocks.capeMode = 'mirror';
            mocks.prices[`${MIRROR_HRID}+0`] = { ask: 7000, bid: 6000 };
            calc.pricingMode = 'conservative';
            const off = calc.calculateRow(REFINED, details);
            expect(off.costSource).toBe('craft');
            calc.capesFromOwnedStones = true;
            const on = calc.calculateRow(REFINED, details);
            expect(on.costSource).toBe('owned');
            expect(on.cost).toBeCloseTo(3 * SHARD_TAXED(100) + 1000 + 7000, 6);
            // not "I own the inputs": a plain input (the widget's own shard cost) is still bought at the ask
            expect(calc.ownInputs).toBe(false);
            expect(calc.resolveItemCost(OTHER_HRID, mocks.itemDetails[OTHER_HRID]).source).not.toBe('owned');
        });

        test('owned-inputs on wins and gives the same cape figure with the box on or off', () => {
            const { REFINED, details } = ownedStonesCape(3);
            calc.ownInputs = true;
            calc.capesFromOwnedStones = false;
            const a = calc.calculateRow(REFINED, details).cost;
            calc.capesFromOwnedStones = true;
            expect(calc.calculateRow(REFINED, details).cost).toBe(a);
        });

        test('the box leaves a tradable refined item alone and an unpriced stone unpriced, never 0', () => {
            const { REFINED, details } = ownedStonesCape(3);
            calc.capesFromOwnedStones = true;
            delete mocks.prices[`${OTHER_HRID}+0`];
            const row = calc.calculateRow(REFINED, details);
            expect(row.needsPrice).toBe(true);
            expect(row.cost).toBeNull();
        });

        test('decompose outputs follow the Sell setting, not the buy side the table passes (buy ask, sell bid)', () => {
            const hrid = CAPE_HRID;
            const REFINED = `${hrid}_refined`;
            mocks.itemDetails[hrid] = {
                equipmentDetail: { type: '/equipment_types/back' },
                alchemyDetail: { decomposeItems: [{ itemHrid: ESSENCE, count: 2000 }] },
            };
            mocks.itemDetails[REFINED] = { equipmentDetail: { type: '/equipment_types/back' } };
            mocks.refineActions['/actions/refine_cape'] = {
                outputItems: [{ itemHrid: REFINED }],
                inputItems: [{ itemHrid: OTHER_HRID, count: 3 }],
                upgradeItemHrid: hrid,
            };
            mocks.prices[`${ESSENCE}+0`] = { ask: 500, bid: 400 };
            mocks.globalPricingMode = 'conservative'; // buy at the ask, sell at the bid
            calc.pricingMode = 'conservative';
            calc.capesFromOwnedStones = true;
            const details = cape(REFINED);
            mocks.capeMode = 'zero';
            const zero = calc.calculateRow(REFINED, details).cost;
            mocks.capeMode = 'decompose';
            const base = calc.calculateRow(REFINED, details).cost - zero;
            expect(base).toBeCloseTo(2000 * SHARD_TAXED(400), 6);
        });

        for (const [label, hrid] of [
            ['a skilling cape', CAPE_HRID],
            ['a Chimerical Quiver', '/items/chimerical_quiver'],
            ['an Enchanted Cloak', '/items/enchanted_cloak'],
        ]) {
            test(`decompose base: ${label} refined = decompose value + stones (owned stones box on)`, () => {
                const REFINED = `${hrid}_refined`;
                mocks.itemDetails[hrid] = {
                    equipmentDetail: { type: '/equipment_types/back' },
                    alchemyDetail: { decomposeItems: [{ itemHrid: ESSENCE, count: 2000 }] },
                };
                mocks.itemDetails[REFINED] = { equipmentDetail: { type: '/equipment_types/back' } };
                mocks.refineActions[`/actions/refine_${hrid}`] = {
                    outputItems: [{ itemHrid: REFINED }],
                    inputItems: [
                        { itemHrid: OTHER_HRID, count: 3 },
                        { itemHrid: '/items/coin', count: 1000 },
                    ],
                    upgradeItemHrid: hrid,
                };
                mocks.prices[`${ESSENCE}+0`] = { ask: 500, bid: 400 };
                calc.pricingMode = 'conservative';
                calc.capesFromOwnedStones = true;
                const details = cape(REFINED);
                mocks.capeMode = 'zero';
                const zero = calc.calculateRow(REFINED, details).cost;
                expect(zero).toBeCloseTo(3 * SHARD_TAXED(100) + 1000, 6);
                mocks.capeMode = 'decompose';
                const dec = calc.calculateRow(REFINED, details);
                expect(dec.needsPrice).toBe(false);
                // the decompose base reads the global Sell side (hybrid sells at the ask)
                const base = dec.cost - zero;
                expect(base).toBeCloseTo(2000 * SHARD_TAXED(mocks.globalPricingMode === 'hybrid' ? 500 : 400), 6);
                // an unpriced output: a missing term, never stones alone
                delete mocks.prices[`${ESSENCE}+0`];
                const unpriced = calc.calculateRow(REFINED, details);
                expect(unpriced.needsPrice).toBe(true);
                expect(unpriced.cost).toBeNull();
            });
        }
    });

    test('a tradable item with no price is still dropped', () => {
        expect(calc.calculateRow(CAPE_HRID, cape(CAPE_HRID, true))).toBeNull();
    });
});

describe('drops nothing quotes', () => {
    const GHOST = '/items/unlisted_drop';

    function withDrop(hrid) {
        const details = widget();
        details.alchemyDetail.transmuteDropTable.push({ itemHrid: hrid, dropRate: 0.2, minCount: 1, maxCount: 1 });
        return details;
    }

    test('the real refined cape row: itself at 0.9 and the stone at 0.1, 100 shards, nothing unpriced', () => {
        const CAPE_STAR = '/items/artificer_cape_refined';
        const BASE_CAPE = '/items/artificer_cape';
        const SHARD = '/items/labyrinth_refinement_shard';
        mocks.itemDetails[CAPE_STAR] = { equipmentDetail: { type: '/equipment_types/back' } };
        mocks.itemDetails[BASE_CAPE] = { equipmentDetail: { type: '/equipment_types/back' } };
        mocks.refineActions['/actions/tailoring/artificer_cape_refined'] = {
            type: '/action_types/tailoring',
            retainAllEnhancement: true,
            inputItems: [{ itemHrid: SHARD, count: 100 }],
            outputItems: [{ itemHrid: CAPE_STAR, count: 1 }],
            upgradeItemHrid: BASE_CAPE,
        };
        mocks.prices[`${SHARD}+0`] = { ask: 200, bid: 100 };
        const details = {
            name: 'Artificer Cape (Refined)',
            itemLevel: 50,
            alchemyDetail: {
                isCoinifiable: true,
                decomposeItems: [
                    { itemHrid: SHARD, count: 100 },
                    { itemHrid: BASE_CAPE, count: 1 },
                ],
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: CAPE_STAR, dropRate: 0.9, minCount: 1, maxCount: 1 },
                    { itemHrid: PHILO_HRID, dropRate: 0.1, minCount: 1, maxCount: 1 },
                ],
            },
        };
        calc.pricingMode = 'conservative';
        const row = calc.calculateRow(CAPE_STAR, details);

        expect(row.needsPrice).toBe(false);
        expect(row.cost).toBe(20_000);
        expect(row.unpricedOutputs).toEqual([]);
        expect(row.unpricedOutputsInstant).toEqual([]);
        expect(row.unpricedOutputsPatient).toEqual([]);
        const chance = row.effectiveTransmuteChance;
        expect(row.evInstant).toBeCloseTo(chance * (0.9 * 20_000 + 0.1 * 4_000_000 * (1 - MARKET_TAX)), 6);
        expect(row.evPatient).toBeCloseTo(chance * (0.9 * 20_000 + 0.1 * 5_000_000 * (1 - MARKET_TAX)), 6);
    });

    test('defensive, not seen in the game data: an output nothing can price flags the row as a floor instead of an unflagged 0', () => {
        const plain = calc.calculateRow(WIDGET_HRID, widget());
        const row = calc.calculateRow(WIDGET_HRID, withDrop(GHOST));
        expect(row.unpricedOutputs).toEqual([GHOST]);
        expect(row.evInstant).toBeCloseTo(plain.evInstant, 6);
        expect(plain.unpricedOutputs).toEqual([]);
    });

    test('the flag follows the side the shown figure uses: an ask with no bid marks only the instant side', () => {
        mocks.prices[`${GHOST}+0`] = { ask: 600, bid: -1 };
        const details = withDrop(GHOST);

        calc.pricingMode = 'conservative'; // sells into the bid
        const instant = calc.calculateRow(WIDGET_HRID, details);
        expect(instant.unpricedOutputs).toEqual([GHOST]);
        expect(instant.unpricedOutputsInstant).toEqual([GHOST]);
        expect(instant.unpricedOutputsPatient).toEqual([]);

        calc.pricingMode = 'optimistic'; // lists at the ask
        const patient = calc.calculateRow(WIDGET_HRID, details);
        expect(patient.unpricedOutputs).toEqual([]);
        expect(patient.unpricedOutputsInstant).toEqual([GHOST]);
        expect(patient.unpricedOutputsPatient).toEqual([]);
    });

    test('a drop with a shop value and no quote is valued by the shop, taxed, and not flagged', () => {
        mocks.shopValues[GHOST] = { valuePerUnit: 3000 };
        const plain = calc.calculateRow(WIDGET_HRID, widget());
        const row = calc.calculateRow(WIDGET_HRID, withDrop(GHOST));
        const rate = row.effectiveTransmuteChance * 0.2;
        expect(row.unpricedOutputs).toEqual([]);
        expect(row.evInstant - plain.evInstant).toBeCloseTo(rate * 3000 * (1 - MARKET_TAX), 6);
    });

    test('the paired Instant | Patient cell marks only the half that is a floor, and its title says why', () => {
        const spans = [];
        const original = globalThis.document;
        globalThis.document = {
            createElement: () => {
                const span = { style: {}, textContent: '' };
                spans.push(span);
                return span;
            },
        };
        try {
            const td = { children: [], appendChild: (child) => td.children.push(child), title: '' };
            calc.renderPairedProfitCell(td, {
                profitPerPhiloInstant: 1000,
                profitPerPhiloPatient: 2000,
                unpricedOutputsInstant: [GHOST],
                unpricedOutputsPatient: [],
            });
            const [instant, , patient] = td.children;
            expect(instant.textContent).toMatch(/†$/);
            expect(patient.textContent).not.toContain('†');
            expect(td.title).toContain('A floor on that side');
        } finally {
            globalThis.document = original;
        }
    });

    test('the stone is taxed when sold and untaxed only under Keep the Philo', () => {
        const sold = calc.calculateRow(WIDGET_HRID, widget());
        calc.keepPhilo = true;
        const kept = calc.calculateRow(WIDGET_HRID, widget());
        const stones = sold.effectiveTransmuteChance * 0.01 * 1;
        expect(kept.evInstant - sold.evInstant).toBeCloseTo(stones * 4_000_000 * MARKET_TAX, 6);
        expect(kept.evInstant).toBeGreaterThan(sold.evInstant);
    });
});

describe('automatic catalyst and tea setup per row', () => {
    const PRIME = '/items/prime_catalyst';
    const TRANSMUTE = '/items/catalyst_of_transmutation';
    const CAPE_HRID = '/items/test_cape';

    /** The widget with its stone chance swapped: a rich item pays well per success, a poor one barely */
    const withStone = (dropRate, extra = {}) =>
        widget({
            transmuteDropTable: [
                { itemHrid: PHILO_HRID, dropRate, minCount: 1, maxCount: 1 },
                { itemHrid: WIDGET_HRID, dropRate: 0.5, minCount: 1, maxCount: 1 },
                { itemHrid: OTHER_HRID, dropRate: 0.25, minCount: 2, maxCount: 2 },
            ],
            ...extra,
        });
    const RICH = () => withStone(0.01);
    const POOR = () => withStone(0.000001);

    /** A calculator on the default Auto modes with the catalytic tea worth +10 points (a fraction: 0.1) */
    function fresh(modes = {}) {
        const c = new PhiloCalculator();
        c.drinkConcentrationLevel = 0;
        c.catalyticTeaRatioBoost = 0.1;
        Object.assign(c, modes);
        c.loadDefaultPrices();
        return c;
    }
    const profit = (c, details) => c.calculateRow(WIDGET_HRID, details).profitPerHour;
    /** Profit/hr of a row forced to one setup */
    const forcedProfit = (catalyst, tea, details) => profit(fresh({ catalystMode: catalyst, teaMode: tea }), details);
    const ALL = [
        ['none', 'off'],
        ['transmute', 'off'],
        ['prime', 'off'],
        ['none', 'on'],
        ['transmute', 'on'],
        ['prime', 'on'],
    ];

    beforeEach(() => {
        mocks.prices[`${PRIME}+0`] = { ask: 3000, bid: 2500 };
        mocks.prices[`${TRANSMUTE}+0`] = { ask: 2000, bid: 1800 };
    });

    test('a new calculator starts on Auto, and reads the Transmutation catalyst from the market', () => {
        const c = fresh();
        expect(c.catalystMode).toBe('auto');
        expect(c.teaMode).toBe('auto');
        expect(c.catalystPrice).toBe(3000);
        expect(c.transmuteCatalystPrice).toBe(2000);
    });

    test('the Catalyst of Transmutation is +15 points, the Prime +25, in the same additive sum', () => {
        const rate = (catalyst) =>
            fresh({ catalystMode: catalyst, teaMode: 'off' }).calculateRow(WIDGET_HRID, widget())
                .effectiveTransmuteChance;
        expect(rate('none')).toBeCloseTo(0.5, 10);
        expect(rate('transmute')).toBeCloseTo(0.5 * 1.15, 10);
        expect(rate('prime')).toBeCloseTo(0.5 * 1.25, 10);
    });

    test('Auto picks Prime on a rich item and no catalyst on a poor one', () => {
        const c = fresh({ teaMode: 'off' });
        expect(c.calculateRow(WIDGET_HRID, RICH()).setup).toBe('Prime');
        expect(c.calculateRow(WIDGET_HRID, POOR()).setup).toBe('None');
    });

    test('Auto takes the cheaper Transmutation catalyst where Prime costs more than it adds', () => {
        mocks.prices[`${PRIME}+0`] = { ask: 20_000, bid: 19_000 };
        const row = fresh({ teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).toBe('Transmute');
    });

    test('the tea helps one item and not another', () => {
        // Tea at 50,000: 12 drinks an hour over 675 actions is ~889 coins an action
        mocks.prices[`${TEA_HRID}+0`] = { ask: 50_000, bid: 40_000 };
        const c = fresh({ catalystMode: 'none' });
        const rich = c.calculateRow(WIDGET_HRID, RICH());
        const poor = c.calculateRow(WIDGET_HRID, POOR());
        expect(rich.setup).toBe('Tea');
        expect(rich.teaCostPerAction).toBeGreaterThan(800);
        expect(poor.setup).toBe('None');
        expect(poor.teaCostPerAction).toBe(0);
    });

    test('tea cost is per action at the row actions per hour, and the success sum carries the tea', () => {
        mocks.prices[`${TEA_HRID}+0`] = { ask: 500, bid: 400 };
        const row = fresh({ catalystMode: 'none', teaMode: 'on' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.teaCostPerAction).toBeCloseTo((500 * 12) / row.actionsPerHour, 6);
        expect(row.effectiveTransmuteChance).toBeCloseTo(0.5 * 1.1, 10);
    });

    test('every row reads as the best of the six setups it could have been', () => {
        const bulk = widget({ bulkMultiplier: 10 });
        const selfHeavy = withStone(0.01);
        selfHeavy.alchemyDetail.transmuteDropTable[1] = {
            itemHrid: WIDGET_HRID,
            dropRate: 0.9,
            minCount: 1,
            maxCount: 1,
        };
        const sure = widget({ transmuteSuccessRate: 1 });
        mocks.prices[`${TEA_HRID}+0`] = { ask: 5000, bid: 4000 };
        for (const details of [RICH(), POOR(), bulk, selfHeavy, sure]) {
            const auto = profit(fresh(), details);
            const best = Math.max(...ALL.map(([catalyst, tea]) => forcedProfit(catalyst, tea, details)));
            expect(auto).toBeCloseTo(best, 6);
        }
    });

    test('a tie goes to the setup with fewer consumables', () => {
        // A 100% item cannot be lifted; catalysts and tea you already own (typed 0) change nothing, so only the
        // count of consumables is left to decide
        const c = fresh();
        c.catalystPrice = 0;
        c.transmuteCatalystPrice = 0;
        c._manualCatalystPrice = true;
        c._manualTransmuteCatalystPrice = true;
        const row = c.calculateRow(WIDGET_HRID, widget({ transmuteSuccessRate: 1 }));
        expect(row.setup).toBe('None');
    });

    test('a success rate already at 100% never takes a catalyst that only costs', () => {
        const row = fresh().calculateRow(WIDGET_HRID, widget({ transmuteSuccessRate: 1 }));
        expect(row.setup).toBe('None');
        expect(row.effectiveTransmuteChance).toBe(1);
        expect(row.transmuteCost).toBeCloseTo(1000 + 50, 6);
    });

    test('a bonus that overshoots the cap is wasted: the cheaper catalyst that reaches 100% wins', () => {
        // 0.87 x 1.15 and 0.87 x 1.25 both clear 1
        const row = fresh({ teaMode: 'off' }).calculateRow(
            WIDGET_HRID,
            withStone(0.01, { transmuteSuccessRate: 0.87 })
        );
        expect(row.effectiveTransmuteChance).toBe(1);
        expect(row.setup).toBe('Transmute');
    });

    test('the level penalty stays in the sum: a low level makes a catalyst worth more, not free', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 25 }];
        const row = fresh({ teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).not.toBe('None');
        const bonus = row.setup === 'Prime' ? 0.25 : 0.15;
        expect(row.effectiveTransmuteChance).toBeCloseTo(0.5 * (1 + bonus - 0.45), 10);
    });

    test('the catalyst is charged on success only, at the chosen setup success rate', () => {
        const row = fresh({ catalystMode: 'prime', teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.transmuteCost).toBeCloseTo(1000 + 50 + 0.625 * 3000, 6);
    });

    test('catalyst buy side follows the pricing mode', () => {
        const instant = fresh({ catalystMode: 'transmute', teaMode: 'off' });
        expect(instant.transmuteCatalystPrice).toBe(2000);
        const patient = fresh({ catalystMode: 'transmute', teaMode: 'off', pricingMode: 'optimistic' });
        expect(patient.transmuteCatalystPrice).toBe(1800);
        // Patient buy: the widget itself is bought at its 800 bid too
        expect(patient.calculateRow(WIDGET_HRID, widget()).transmuteCost).toBeCloseTo(800 + 50 + 0.575 * 1800, 6);
    });

    test('a Prime Catalyst nothing prices is never chosen', () => {
        delete mocks.prices[`${PRIME}+0`];
        const c = fresh({ teaMode: 'off' });
        expect(c.catalystPriceFor('prime')).toBeNull();
        const row = c.calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).toBe('Transmute');
        expect(row.setupCandidates.find((s) => s.label === 'Prime').profitPerHour).toBeNull();
    });

    test('a catalyst with a bid and no ask is unpriced when buying at the ask, not priced at the bid', () => {
        mocks.prices[`${PRIME}+0`] = { ask: 0, bid: 2500 };
        const c = fresh({ catalystMode: 'prime', teaMode: 'off' });
        expect(c.catalystPrice).toBe(0);
        expect(c.catalystPriceFor('prime')).toBeNull();
        const row = c.calculateRow(WIDGET_HRID, RICH());
        expect(row.setupUnpriced).toEqual(['Prime']);
        expect(row.profitPerHour).toBeNull();
    });

    test('no catalyst priced at all: the row uses none, with figures', () => {
        delete mocks.prices[`${PRIME}+0`];
        delete mocks.prices[`${TRANSMUTE}+0`];
        const row = fresh({ teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).toBe('None');
        expect(row.profitPerHour).not.toBeNull();
        expect(row.transmuteCost).toBeCloseTo(1000 + 50, 6);
    });

    test('a tea nothing prices is not a candidate', () => {
        delete mocks.prices[`${TEA_HRID}+0`];
        const row = fresh({ catalystMode: 'none' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).toBe('None');
        expect(row.profitPerHour).not.toBeNull();
    });

    test('forced to a catalyst nothing prices: cost figures are blank, never computed from 0', () => {
        delete mocks.prices[`${PRIME}+0`];
        const row = fresh({ catalystMode: 'prime', teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setup).toBe('Prime');
        expect(row.setupUnpriced).toEqual(['Prime']);
        for (const key of ['transmuteCost', 'profitPerHour', 'profitPerPhiloInstant', 'costPerHour', 'profitMargin']) {
            expect(row[key]).toBeNull();
        }
        expect(row.effectiveTransmuteChance).toBeCloseTo(0.625, 10);
    });

    test('every other alchemy drink whose bonus the row takes is charged in every setup', () => {
        // The slotted drink lifts efficiency/level through the action context, so its upkeep is paid with or
        // without Catalytic Tea; the Catalytic Tea cost still comes on top only where that setup drinks it
        mocks.drinkSlots = [{ itemHrid: ARTISAN_TEA_HRID }];
        mocks.inventory = [{ itemHrid: ARTISAN_TEA_HRID, count: 5 }];
        mocks.prices[`${ARTISAN_TEA_HRID}+0`] = { ask: 300, bid: 250 };
        mocks.prices[`${TEA_HRID}+0`] = { ask: 500, bid: 400 };
        const off = fresh({ catalystMode: 'none', teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(off.teaCostPerAction).toBeCloseTo((300 * 12) / off.actionsPerHour, 6);
        const on = fresh({ catalystMode: 'none', teaMode: 'on' }).calculateRow(WIDGET_HRID, RICH());
        expect(on.teaCostPerAction).toBeCloseTo((800 * 12) / on.actionsPerHour, 6);
    });

    test('a slotted drink nothing prices leaves the row unpriced, never free', () => {
        mocks.drinkSlots = [{ itemHrid: ARTISAN_TEA_HRID }];
        mocks.inventory = [{ itemHrid: ARTISAN_TEA_HRID, count: 5 }];
        delete mocks.prices[`${ARTISAN_TEA_HRID}+0`];
        const row = fresh({ catalystMode: 'none', teaMode: 'off' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setupUnpriced).toEqual(['Drinks']);
        expect(row.profitPerHour).toBeNull();
    });

    test('forced to a tea nothing prices: cost figures are blank', () => {
        delete mocks.prices[`${TEA_HRID}+0`];
        const row = fresh({ catalystMode: 'none', teaMode: 'on' }).calculateRow(WIDGET_HRID, RICH());
        expect(row.setupUnpriced).toEqual(['Tea']);
        expect(row.profitPerHour).toBeNull();
    });

    test('an unpriced item: cost-derived figures are null and Setup is a dash', () => {
        mocks.itemDetails[CAPE_HRID] = { equipmentDetail: { type: '/equipment_types/back' } };
        mocks.capeMode = 'mirror';
        const details = RICH();
        details.alchemyDetail.transmuteDropTable[1] = { itemHrid: CAPE_HRID, dropRate: 0.5, minCount: 1, maxCount: 1 };
        delete details.isTradable;
        const row = fresh().calculateRow(CAPE_HRID, details);
        expect(row.needsPrice).toBe(true);
        expect(row.setup).toBeNull();
        expect(row.profitPerHour).toBeNull();
        expect(row.transmuteCost).toBeNull();
        expect(formatRowValue('setup', row)).toBe('—');
    });

    test('a fixed mode forces that setup on every row', () => {
        const c = fresh({ catalystMode: 'prime', teaMode: 'on' });
        for (const details of [RICH(), POOR()]) {
            const row = c.calculateRow(WIDGET_HRID, details);
            expect(row.setup).toBe('Prime + Tea');
            expect(row.setupForced).toBe(true);
        }
        expect(fresh().calculateRow(WIDGET_HRID, RICH()).setupForced).toBe(false);
    });

    test('fixing only the catalyst leaves the tea on Auto, and the other way round', () => {
        mocks.prices[`${TEA_HRID}+0`] = { ask: 50_000, bid: 40_000 };
        expect(fresh({ catalystMode: 'prime' }).calculateRow(WIDGET_HRID, RICH()).setup).toMatch(/^Prime/);
        expect(fresh({ catalystMode: 'none', teaMode: 'on' }).calculateRow(WIDGET_HRID, POOR()).setup).toBe('Tea');
    });

    test('the other columns are the chosen setup, and the tooltip shows every candidate', () => {
        const c = fresh({ teaMode: 'off' });
        const row = c.calculateRow(WIDGET_HRID, RICH());
        const same = fresh({ catalystMode: row.setupChoice.catalyst, teaMode: 'off' }).calculateRow(
            WIDGET_HRID,
            RICH()
        );
        expect(row.transmuteCost).toBeCloseTo(same.transmuteCost, 9);
        expect(row.effectiveTransmuteChance).toBeCloseTo(same.effectiveTransmuteChance, 12);
        expect(row.profitPerPhiloInstant).toBeCloseTo(same.profitPerPhiloInstant, 6);
        expect(row.setupCandidates).toHaveLength(3);
        const title = c.setupTitle(row);
        expect(title).toContain('None');
        expect(title).toContain('Transmute');
        expect(title).toContain('▶ Prime');
    });

    test('Auto lists six candidates', () => {
        mocks.prices[`${TEA_HRID}+0`] = { ask: 500, bid: 400 };
        expect(fresh().calculateRow(WIDGET_HRID, RICH()).setupCandidates).toHaveLength(6);
    });

    test('six setups per item over 125 items stay cheap', () => {
        const c = fresh();
        const details = RICH();
        const start = performance.now();
        for (let pass = 0; pass < 10; pass++) {
            c._actionStatsCache.clear();
            for (let i = 0; i < 125; i++) c.calculateRow(WIDGET_HRID, details);
        }
        const perRefresh = (performance.now() - start) / 10;
        console.log(`[philo timing] 125 rows x 6 setups: ${perRefresh.toFixed(2)} ms per refresh`);
        expect(perRefresh).toBeLessThan(500);
    });

    test('the Setup column is in the copied table', async () => {
        const writeText = vi.fn(async () => {});
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const c = fresh({ teaMode: 'off' });
        c.rows = [c.calculateRow(WIDGET_HRID, RICH())];
        c.hideNegativeProfitItems = false;
        await c.copyTableAsText();
        vi.unstubAllGlobals();
        const lines = writeText.mock.calls[0][0].split('\n');
        const header = lines[0].split('\t');
        expect(header).toContain('Setup');
        expect(lines[1].split('\t')[header.indexOf('Setup')]).toBe('Prime');
    });

    describe('saved settings', () => {
        const KEY = 'philoCalculatorSettings_char1';
        const stored = () => storageMock.storeFor('settings').get(KEY);
        const seed = (value) => storageMock.storeFor('settings').set(KEY, value);

        beforeEach(() => {
            storageMock.reset();
            mocks.characterId = 'char1';
        });

        test('no saved settings: Auto', async () => {
            // A character with nothing stored (the record keeps the previous character's values in memory otherwise)
            mocks.characterId = 'charNeverSaved';
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['auto', 'auto']);
        });

        test('an old save still on the old default (Prime on, tea off) starts on Auto', async () => {
            seed({ useCatalyst: true, useCatalyticTea: false });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['auto', 'auto']);
        });

        test('an old save that changed a switch keeps the matching fixed setup', async () => {
            seed({ useCatalyst: true, useCatalyticTea: true });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['prime', 'on']);

            seed({ useCatalyst: false, useCatalyticTea: false });
            const e = new PhiloCalculator();
            await e.loadSettings();
            expect([e.catalystMode, e.teaMode]).toEqual(['none', 'off']);

            seed({ useCatalyst: false, useCatalyticTea: true });
            const d = new PhiloCalculator();
            await d.loadSettings();
            expect([d.catalystMode, d.teaMode]).toEqual(['none', 'on']);
        });

        test('a save that never recorded a catalyst choice starts on Auto', async () => {
            mocks.characterId = 'charOtherFilter';
            seed({ filterText: 'x' });
            storageMock.storeFor('settings').set('philoCalculatorSettings_charOtherFilter', { filterText: 'x' });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect(c.filterText).toBe('x');
            expect([c.catalystMode, c.teaMode]).toEqual(['auto', 'auto']);
        });

        test('an old save with only the catalyst switch keeps it, and the tea stays off as it was', async () => {
            seed({ useCatalyst: false });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['none', 'off']);
        });

        test('the new modes round-trip, and the old switches are written alongside', async () => {
            const c = new PhiloCalculator();
            c.catalystMode = 'transmute';
            c.teaMode = 'on';
            await c.saveSettings();
            expect(stored()).toMatchObject({
                catalystMode: 'transmute',
                teaMode: 'on',
                useCatalyst: false,
                useCatalyticTea: true,
            });
            const d = new PhiloCalculator();
            await d.loadSettings();
            expect([d.catalystMode, d.teaMode]).toEqual(['transmute', 'on']);

            c.catalystMode = 'auto';
            c.teaMode = 'auto';
            await c.saveSettings();
            expect(stored()).toMatchObject({ catalystMode: 'auto', teaMode: 'auto', useCatalyst: true });
            const e = new PhiloCalculator();
            await e.loadSettings();
            expect([e.catalystMode, e.teaMode]).toEqual(['auto', 'auto']);
        });

        test('an unrecognized stored mode falls back to the old switches', async () => {
            seed({ catalystMode: 'bogus', teaMode: 7, useCatalyst: false, useCatalyticTea: false });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['none', 'off']);
        });

        test('a change an older build saved later wins over the mode it left behind', async () => {
            // The older build keeps keys it does not know (the record merges) and rewrites only the switches
            seed({ catalystMode: 'auto', teaMode: 'auto', useCatalyst: false, useCatalyticTea: true });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['none', 'on']);
        });

        test('a mode whose switches still agree with it is kept', async () => {
            seed({ catalystMode: 'transmute', teaMode: 'off', useCatalyst: false, useCatalyticTea: false });
            const c = new PhiloCalculator();
            await c.loadSettings();
            expect([c.catalystMode, c.teaMode]).toEqual(['transmute', 'off']);
        });
    });
});

describe('custom prices are honored, as on the other profit surfaces', () => {
    const taxed = (price) => price * (1 - MARKET_TAX);

    test('input, drop and stone take the custom price on both liquidation columns', () => {
        mocks.custom[`${WIDGET_HRID}:0:buy`] = 3000;
        mocks.custom[`${OTHER_HRID}:0:sell`] = 700;
        mocks.custom[`${PHILO_HRID}:0:sell`] = 9_000_000;
        calc.loadDefaultPrices();

        const row = calc.calculateRow(WIDGET_HRID, widget());

        expect(row.cost).toBe(3000);
        expect(calc.philoPrice).toBe(9_000_000);
        const value = 0.5 * 0.01 * taxed(9_000_000) + 0.5 * 0.25 * 2 * taxed(700) + 0.5 * 0.5 * 3000;
        expect(row.ev).toBeCloseTo(value, 6);
        expect(row.evPatient).toBeCloseTo(value, 6);
    });

    test('a price typed in the table box still outranks the custom stone price', () => {
        mocks.custom[`${PHILO_HRID}:0:sell`] = 9_000_000;
        calc.philoPrice = 1_000_000;
        calc._manualPhiloPrice = true;

        expect(calc.getPhiloPrice('ask')).toBe(1_000_000);
    });

    test('a catalyst takes the custom buy price, and a custom 0 is a price, not a missing one', () => {
        mocks.custom['/items/prime_catalyst:0:buy'] = 12_345;
        mocks.custom['/items/catalyst_of_transmutation:0:buy'] = 0;
        calc.loadDefaultPrices();

        expect(calc.catalystPriceFor('prime')).toBe(12_345);
        expect(calc.catalystPriceFor('transmute')).toBe(0);
    });

    test('a listed bonus drop with a custom price keeps the figure that already counts it', () => {
        const without = calc.calculateRow(WIDGET_HRID, widget()).ev;
        mocks.bonusDrops = [{ itemHrid: OTHER_HRID, isEssence: true, dropRate: 0.5, revenuePerAttempt: 4321 }];
        mocks.custom[`${OTHER_HRID}:0:sell`] = 100;
        calc._bonusRevenueCache.clear();

        const row = calc.calculateRow(WIDGET_HRID, widget());

        const dropChange = 0.5 * 0.25 * 2 * (taxed(100) - floorPriceAfterTax(100, MARKET_TAX));
        expect(row.ev).toBeCloseTo(without + 4321 + dropChange, 0);
    });

    test('an owned input is given up at the custom sell price, after tax', () => {
        mocks.custom[`${WIDGET_HRID}:0:sell`] = 5000;

        expect(calc.resolveOwnedInputValue(WIDGET_HRID)).toBeCloseTo(taxed(5000), 0);
    });

    test('refine materials and the enhanced-listing self-return take custom prices', () => {
        mocks.refineActions = {
            '/actions/cheesesmithing/refine_test_cape': {
                type: '/action_types/cheesesmithing',
                inputItems: [{ itemHrid: OTHER_HRID, count: 10 }],
                outputItems: [{ itemHrid: REFINED_HRID }],
            },
        };
        mocks.custom[`${OTHER_HRID}:0:buy`] = 50;
        expect(calc.getRefinementCraftCost(REFINED_HRID)).toBeCloseTo(10 * 50, 6);

        mocks.refineActions = {};
        mocks.prices[`${REFINED_HRID}+0`] = { ask: 0, bid: 900 };
        mocks.prices[`${REFINED_HRID}+2`] = { ask: 5000, bid: 4500 };
        mocks.custom[`${REFINED_HRID}:0:sell`] = 1234;

        expect(calc.resolveItemCost(REFINED_HRID, widget()).selfReturnUnitValue).toBe(1234);
    });
});
