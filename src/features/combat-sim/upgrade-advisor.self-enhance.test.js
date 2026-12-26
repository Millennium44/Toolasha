/**
 * Self-enhanced gear in the upgrade advisor: a cape or quiver is priced as an
 * enhance from the copy the ladder picks, never at a market ask.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

// The advisor's mirror and base prices go through the shared enhancement input rule; here they read the
// same mocked resolver every other price in this file does, so each test keeps saying what they cost
vi.mock('../../utils/enhancement-input-pricing.js', async () => {
    const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
    const { getItemPrices } = await import('../../utils/market-data.js');
    const via = (hrid) => {
        const price = resolveItemPrice(hrid, { side: 'buy', enhancementLevel: 0 })?.price;
        return price > 0
            ? { price, unpriced: false, estimated: false }
            : { price: null, unpriced: true, estimated: false };
    };
    return {
        priceMirror: () => via('/items/philosophers_mirror'),
        // `assumedBase`: the untradable-cape setting's value, which the shared rule marks `assumed`
        priceBase: (hrid) =>
            state.assumedBase ? { price: 5_000_000, unpriced: false, estimated: true, assumed: true } : via(hrid),
        priceAtLevel: (hrid, level) => {
            if (!(level > 0)) return via(hrid);
            const ask = getItemPrices(hrid, level)?.ask;
            return ask > 0
                ? { price: ask, unpriced: false, estimated: false }
                : { price: null, unpriced: true, estimated: false };
        },
        getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
        perAttemptMaterialCost: () => ({ cost: 0, hasCost: false, hasMissingPrices: true }),
    };
});

const state = vi.hoisted(() => ({
    /** `characterItems`, inventory and equipped together, as init_character_data sends them */
    items: [],
    /** Enhancement sweeps the advisor asked for */
    sweeps: [],
    /** Extra init_client_data maps (shops) */
    shops: {},
    /** Overrides for config.getSettingValue */
    settings: {},
    /** priceBase answers the cape setting's assumed value */
    assumedBase: false,
}));

const CAPE = '/items/sinister_cape';
const SWORD = '/items/cheese_sword';
const CHAR = 161296;

// Capes carry no `isTradable` at all; tradables carry `isTradable: true`
const ITEM_DETAIL_MAP = {
    [CAPE]: {
        hrid: CAPE,
        name: 'Sinister Cape',
        equipmentDetail: { type: '/equipment_types/back' },
        enhancementCosts: [{ itemHrid: '/items/coin', count: 1000 }],
    },
    [SWORD]: {
        hrid: SWORD,
        name: 'Cheese Sword',
        isTradable: true,
        equipmentDetail: { type: '/equipment_types/main_hand' },
        enhancementCosts: [{ itemHrid: '/items/coin', count: 10 }],
    },
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => [...state.items],
        getInitClientData: () => ({ itemDetailMap: ITEM_DETAIL_MAP, ...state.shops }),
        getCurrentCharacterId: () => CHAR,
        getGuildBuildingLevel: () => 0,
        characterData: { characterAbilities: [] },
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: { combatRoomXpMultiplier: () => 1 } }));
vi.mock('./labyrinth-level-finder.js', () => ({ findMaxLabyrinthLevel: vi.fn(), defaultThreshold: () => 0.7 }));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
// The sweep's own arithmetic has its suite; here it is a price per level stepped
vi.mock('./direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: (itemHrid, from, to) => {
        state.sweeps.push({ itemHrid, from, to });
        return (to - from) * 1_000_000;
    },
    enhancementSweepParams: () => ({}),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ describeEnhancementSource: () => null }));
vi.mock('../../utils/profit-helpers.js', () => ({
    // Untaxed, as for an Iron Cow character: this suite is about which route a row is priced by, and its
    // figures are gross. The market sell tax on a resale is tested in upgrade-advisor.test.js
    calculatePriceAfterTax: (price) => price,
    outputTaxRate: () => 0,

    // A cape base with no listing: the craft estimate the ordinary +0 path returns
    resolveItemPrice: vi.fn((hrid) => ({ price: hrid === CAPE ? 5_000_000 : 2_000_000 })),
}));
vi.mock('../../core/config.js', async (importOriginal) => {
    const actual = await importOriginal();
    const original = actual.default.getSettingValue.bind(actual.default);
    return {
        ...actual,
        default: new Proxy(actual.default, {
            get: (target, key) =>
                key === 'getSettingValue'
                    ? (name, fallback) => (name in state.settings ? state.settings[name] : original(name, fallback))
                    : target[key],
        }),
    };
});
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // Every level of everything has an ask; a cape must never use one
    getItemPrices: vi.fn(() => ({ ask: 999_000_000, bid: 1 })),
    // The mode-aware reading: a bid is what Conservative / Patient Buy would sell into
    getItemPrice: vi.fn((hrid, { mode = 'ask' } = {}) =>
        hrid === '/items/cheese' ? (mode === 'bid' ? 400 : 1000) : 0
    ),
    getItemPriceInfo: vi.fn((hrid, { mode = 'ask' } = {}) => ({
        price: hrid === '/items/cheese' ? (mode === 'bid' ? 400 : 1000) : null,
        source: 'custom',
    })),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));

const {
    calculateUpgradeCost,
    explainUpgradeCost,
    runLabyrinthUpgradeAnalysis,
    buildOtherLoadoutClaims,
    withLoadoutClaims,
} = await import('./upgrade-advisor.js');
const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
const { buildGameDataPayload } = await import('./combat-sim-adapter.js');
const { runLabyrinthSimulation } = await import('./combat-sim-runner.js');

/** One stack of `characterItems`, in the game's shape */
function stack(itemHrid, level, location = '/item_locations/inventory', count = 1) {
    return {
        id: Math.floor(Math.random() * 1e9),
        characterID: CHAR,
        itemLocationHrid: location,
        itemHrid,
        enhancementLevel: level,
        count,
        hash: `${CHAR}::${location}::${itemHrid}::${level}`,
    };
}

const gameData = { itemDetailMap: ITEM_DETAIL_MAP };
const tier = (itemHrid, level) => ({
    type: 'equipment',
    upgradeHrid: itemHrid,
    upgradeLevel: level,
    // An empty slot: nothing is sold, so the net is the purchase alone
    removedItems: [],
});

describe('self-enhanced upgrade pricing', () => {
    beforeEach(() => {
        state.items = [];
        state.sweeps = [];
        state.shops = {};
        state.settings = {};
        state.assumedBase = false;
    });

    test('best copy at +6 and second at +3: a +5 row ladders the +3 up, never the ask', () => {
        state.items = [stack(CAPE, 6, '/item_locations/back'), stack(CAPE, 3)];

        const candidate = tier(CAPE, 5);
        expect(calculateUpgradeCost(candidate, gameData)).toBe(2_000_000);
        const detail = explainUpgradeCost(candidate, gameData);
        expect(detail.buys[0]).toMatchObject({ price: 2_000_000, source: 'enhance' });
        expect(detail.ladder).toMatchObject({ fromLevel: 3, toLevel: 5, fresh: false, alreadyHeld: false });
        expect(state.sweeps).toContainEqual({ itemHrid: CAPE, from: 3, to: 5 });
    });

    test('a worn +4 with no count field is one copy, not a fresh +0 base', () => {
        const worn = stack(CAPE, 4, '/item_locations/back');
        delete worn.count;
        state.items = [worn];
        const detail = explainUpgradeCost(tier(CAPE, 7), gameData);
        expect(detail.ladder).toMatchObject({ fromLevel: 4, toLevel: 7, fresh: false, isSelf: true });
        expect(detail.net).toBe(3_000_000);
    });

    test('an explicit zero count is still a consumed stack', () => {
        state.items = [stack(CAPE, 4, '/item_locations/inventory', 0)];
        expect(explainUpgradeCost(tier(CAPE, 7), gameData).ladder).toMatchObject({ fresh: true });
    });

    test('best copy at +4: the ladder runs from the +4 itself', () => {
        state.items = [stack(CAPE, 4), stack(CAPE, 1)];
        const detail = explainUpgradeCost(tier(CAPE, 7), gameData);
        expect(detail.ladder).toMatchObject({ fromLevel: 4, toLevel: 7 });
        expect(detail.net).toBe(3_000_000);
    });

    test('no copy held: a fresh +0 base from the ordinary base path, plus the whole enhance', () => {
        const detail = explainUpgradeCost(tier(CAPE, 5), gameData);
        expect(detail.ladder).toMatchObject({ fromLevel: 0, fresh: true, baseCost: 5_000_000 });
        expect(detail.net).toBe(5_000_000 + 5_000_000);
    });

    test('no copy held: the assumed cape base is not a price anyone can pay, so the row stays unpriced', () => {
        state.assumedBase = true;
        const detail = explainUpgradeCost(tier(CAPE, 5), gameData);
        expect(detail.net).toBeNull();
        expect(detail.unpriced).toEqual(['Sinister Cape']);
        expect(calculateUpgradeCost(tier(CAPE, 5), gameData)).toBeNull();
    });

    test('no copy held: a cape sold only for task tokens is priced from the token shop, not the estimate', () => {
        // 100 tokens at an ask of 999M each would be absurd; the token is valued by its own shop's best line
        state.shops = {
            taskShopItemDetailMap: {
                a: { itemHrid: CAPE, cost: { itemHrid: '/items/task_token', count: 100 } },
                b: { itemHrid: '/items/cheese', cost: { itemHrid: '/items/task_token', count: 10 } },
            },
        };
        const detail = explainUpgradeCost(tier(CAPE, 5), gameData);
        expect(detail.ladder.fresh).toBe(true);
        expect(detail.ladder.baseCost).not.toBe(5_000_000);
        // The token is what its best shop line converts to (cheese 1000 / 10 tokens), not a market ask on the token
        expect(detail.ladder.baseCost).toBe(100 * 100);
    });

    describe('a dungeon-token cape follows the pricing mode', () => {
        const tokenShops = () => ({
            shopItemDetailMap: {
                cape: { itemHrid: CAPE, costs: [{ itemHrid: '/items/sinister_token', count: 100 }] },
                cheese: {
                    itemHrid: '/items/cheese',
                    costs: [{ itemHrid: '/items/sinister_token', count: 10 }],
                },
            },
        });

        test('Hybrid values the token at the ask, Conservative at the bid', () => {
            state.shops = tokenShops();
            state.settings = { profitCalc_pricingMode: 'hybrid', expectedValue_respectPricingMode: true };
            // cheese 1000 / 10 tokens = 100 per token, 100 tokens
            expect(explainUpgradeCost(tier(CAPE, 5), gameData).ladder.baseCost).toBe(10_000);
            state.settings = { profitCalc_pricingMode: 'conservative', expectedValue_respectPricingMode: true };
            expect(explainUpgradeCost(tier(CAPE, 5), gameData).ladder.baseCost).toBe(4_000);
        });

        test('a token no shop line prices stays unpriced rather than free', () => {
            state.shops = {
                shopItemDetailMap: {
                    cape: { itemHrid: CAPE, costs: [{ itemHrid: '/items/sinister_token', count: 100 }] },
                },
            };
            const detail = explainUpgradeCost(tier(CAPE, 5), gameData);
            // Falls through to the craft estimate, never a zero base
            expect(detail.ladder.baseCost).toBe(5_000_000);
        });
    });

    describe('a worn +0 cape the market does not take', () => {
        const REFINED = '/items/sinister_cape_refined';
        const swapFrom = (hrid) => ({
            type: 'tier',
            slot: '/equipment_types/back',
            currentHrid: hrid,
            currentLevel: 0,
            upgradeHrid: CAPE,
            upgradeLevel: 5,
        });
        const usual = resolveItemPrice.getMockImplementation();
        /** The sell side's answer for the worn piece; every buy as usual */
        const worn = (resolved) =>
            resolveItemPrice.mockImplementation((hrid, opts) => (opts?.side === 'sell' ? resolved : usual(hrid)));

        beforeEach(() => {
            ITEM_DETAIL_MAP[REFINED] = {
                hrid: REFINED,
                name: 'Sinister Cape (R)',
                equipmentDetail: { type: '/equipment_types/back' },
            };
        });
        afterEach(() => {
            delete ITEM_DETAIL_MAP[REFINED];
            resolveItemPrice.mockImplementation(usual);
        });

        test('is not credited its craft cost: nobody can pay it', () => {
            worn({ price: 90_000_000, estimated: true, production: true });
            expect(calculateUpgradeCost(swapFrom(REFINED), gameData)).toBe(10_000_000);
            const detail = explainUpgradeCost(swapFrom(REFINED), gameData);
            expect(detail.net).toBe(10_000_000);
            expect(detail.credits[0]).toMatchObject({ hrid: REFINED, price: 0, noSalePrice: true });
        });

        test('keeps a custom sell price, and tradable gear nobody bids on is not credited its craft cost either', () => {
            worn({ price: 4_000_000, custom: true });
            expect(calculateUpgradeCost(swapFrom(REFINED), gameData)).toBe(6_000_000);
            worn({ price: 4_000_000, estimated: true, production: true });
            expect(calculateUpgradeCost(swapFrom(SWORD), gameData)).toBe(10_000_000);
        });
    });

    test('a stack of two +6 copies ladders the second +6, which already meets +5', () => {
        state.items = [stack(CAPE, 6, '/item_locations/inventory', 2)];
        const detail = explainUpgradeCost(tier(CAPE, 5), gameData);
        expect(detail.ladder).toMatchObject({ fromLevel: 6, alreadyHeld: true });
        expect(detail.net).toBe(0);
    });

    test('a swap to a lone unworn +10 cape reuses it: free, no ladder', () => {
        state.items = [stack(CAPE, 10)];
        const candidate = tier(CAPE, 10);
        expect(calculateUpgradeCost(candidate, gameData)).toBe(0);
        const detail = explainUpgradeCost(candidate, gameData);
        expect(detail.net).toBe(0);
        expect(detail.ladder).toMatchObject({ fromLevel: 10, toLevel: 10, fresh: false, alreadyHeld: true });
        expect(state.sweeps).toEqual([]);
    });

    test('a swap does not count the worn copy as a free swap to itself', () => {
        state.items = [stack(CAPE, 10, '/item_locations/back')];
        const detail = explainUpgradeCost(tier(CAPE, 10), gameData);
        expect(detail.ladder).toMatchObject({ fresh: true });
        expect(detail.net).toBeGreaterThan(0);
    });

    test('an enhancement row on a lone unworn +10 cape still ladders (spare rule)', () => {
        state.items = [stack(CAPE, 10)];
        const candidate = {
            type: 'enhancement',
            currentHrid: CAPE,
            currentLevel: 10,
            upgradeHrid: CAPE,
            upgradeLevel: 10,
        };
        expect(explainUpgradeCost(candidate, gameData).ladder).toMatchObject({ fresh: true });
    });

    test('an enhancement row on a worn +6 cape ladders the spare +3, not the worn one', () => {
        state.items = [stack(CAPE, 6, '/item_locations/back'), stack(CAPE, 3)];
        const candidate = {
            type: 'enhancement',
            currentHrid: CAPE,
            currentLevel: 6,
            upgradeHrid: CAPE,
            upgradeLevel: 7,
        };
        expect(calculateUpgradeCost(candidate, gameData)).toBe(4_000_000);
        const detail = explainUpgradeCost(candidate, gameData);
        expect(detail).toMatchObject({ net: 4_000_000, source: 'enhance', targetAsk: null, enhancementPath: true });
        expect(detail.ladder).toMatchObject({ fromLevel: 3, toLevel: 7 });
    });

    test('another player’s row never reads the live inventory', () => {
        state.items = [stack(CAPE, 4)];
        const candidate = {
            type: 'enhancement',
            currentHrid: CAPE,
            currentLevel: 2,
            upgradeHrid: CAPE,
            upgradeLevel: 4,
        };
        expect(calculateUpgradeCost(candidate, gameData, false)).toBe(2_000_000);
        expect(explainUpgradeCost(candidate, gameData, false).ladder).toMatchObject({ fromLevel: 2 });
    });

    test('a tradable item still prices at its target-level ask', () => {
        state.items = [stack(SWORD, 3)];
        const detail = explainUpgradeCost(tier(SWORD, 5), gameData);
        expect(detail.buys[0]).toMatchObject({ price: 999_000_000, source: 'market' });
        expect(detail.ladder).toBeNull();
        expect(state.sweeps).toEqual([]);
    });
});

describe('self-enhanced copies another saved loadout wears', () => {
    beforeEach(() => {
        state.items = [];
        state.sweeps = [];
        state.shops = {};
    });

    /** The Lab's claims for a saved loadout that wears `level` of the cape, keyed by full equipment-type hrid */
    const wornBy = (level, loadoutId = 2) =>
        buildOtherLoadoutClaims([
            {
                loadoutId,
                loadoutName: `Loadout ${loadoutId}`,
                dto: { equipment: { '/equipment_types/back': { hrid: CAPE, enhancementLevel: level } } },
            },
        ]);
    const claimedRow = (row, level, id) => withLoadoutClaims(row, wornBy(level, id));

    test('a swap to a bag +10 that another loadout wears costs its resale, not nothing', () => {
        state.items = [stack(CAPE, 10)];
        const row = claimedRow(tier(CAPE, 10), 10);
        expect(calculateUpgradeCost(row, gameData)).toBe(5_000_000);
        const detail = explainUpgradeCost(row, gameData);
        expect(detail.net).toBe(5_000_000);
        expect(detail.ladder).toMatchObject({ alreadyHeld: true, claimed: true, claimedForfeit: 5_000_000 });
    });

    test('a bag +10 nobody wears is still a free spare', () => {
        state.items = [stack(CAPE, 10)];
        expect(calculateUpgradeCost(claimedRow(tier(CAPE, 10), 7), gameData)).toBe(0);
        expect(calculateUpgradeCost(tier(CAPE, 10), gameData)).toBe(0);
    });

    test('a stack of two +10 with one claimed leaves the other free', () => {
        state.items = [stack(CAPE, 10, '/item_locations/inventory', 2)];
        expect(calculateUpgradeCost(claimedRow(tier(CAPE, 10), 10), gameData)).toBe(0);
    });

    test('a free spare at a higher level beats a claimed one at the target level', () => {
        state.items = [stack(CAPE, 10), stack(CAPE, 12)];
        const detail = explainUpgradeCost(claimedRow(tier(CAPE, 10), 10), gameData);
        expect(detail.net).toBe(0);
        expect(detail.ladder).toMatchObject({ fromLevel: 12, alreadyHeld: true });
    });

    test('a +0 target: the claimed bag +0 is charged too', () => {
        state.items = [stack(CAPE, 0)];
        expect(calculateUpgradeCost(claimedRow(tier(CAPE, 0), 0), gameData)).toBe(5_000_000);
    });

    test('an enhance that ladders a claimed spare adds the spare resale', () => {
        state.items = [stack(CAPE, 6, '/item_locations/back'), stack(CAPE, 3)];
        const candidate = {
            type: 'enhancement',
            currentHrid: CAPE,
            currentLevel: 6,
            upgradeHrid: CAPE,
            upgradeLevel: 7,
        };
        expect(calculateUpgradeCost(candidate, gameData)).toBe(4_000_000);
        const row = claimedRow(candidate, 3);
        expect(calculateUpgradeCost(row, gameData)).toBe(4_000_000 + 5_000_000);
        expect(explainUpgradeCost(row, gameData).ladder).toMatchObject({ fromLevel: 3, claimedForfeit: 5_000_000 });
    });
});

describe('lab upgrade analysis prices the selected player, not the logged-in character', () => {
    const CAPE_SLOT = '/equipment_types/back';

    /** A lab run whose one candidate is "+0 -> +5 on the worn cape" for the player at `selfHrid`'s side of the selector */
    async function labCapeRow(selfHrid) {
        buildGameDataPayload.mockReturnValue({ actionDetailMap: {}, itemDetailMap: ITEM_DETAIL_MAP });
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const candidate = {
            type: 'enhancement',
            slot: CAPE_SLOT,
            currentHrid: CAPE,
            currentLevel: 0,
            upgradeHrid: CAPE,
            upgradeLevel: 5,
            removedItems: [{ hrid: CAPE, enhancementLevel: 0 }],
            description: 'Sinister Cape +5',
        };
        const params = {
            playerDTOs: [
                {
                    hrid: 'party-member',
                    equipment: { [CAPE_SLOT]: { hrid: CAPE, enhancementLevel: 0 } },
                    abilities: [],
                    staminaLevel: 50,
                },
            ],
            playerIndex: 0,
            monsterHrid: '/monsters/goblin',
            roomLevel: 100,
            crates: [],
            hours: 1,
            communityBuffs: {},
            labyrinthCombatBuffs: [],
            upgradeMode: 'ability_swap',
            extraCandidates: [candidate],
        };
        if (selfHrid !== undefined) params.selfHrid = selfHrid;
        const { results } = await runLabyrinthUpgradeAnalysis(params, null, {});
        return results.find((r) => r.candidate.type === 'enhancement');
    }

    beforeEach(() => {
        state.items = [stack(CAPE, 4)];
        state.sweeps = [];
    });

    test('a party member is laddered from their worn cape, not the logged-in character’s +4 copy', async () => {
        const row = await labCapeRow('my-character');
        expect(state.sweeps).toContainEqual({ itemHrid: CAPE, from: 0, to: 5 });
        expect(state.sweeps).not.toContainEqual({ itemHrid: CAPE, from: 4, to: 5 });
        expect(row.candidate.cost).toBe(5_000_000);
        expect(row.costDetail.ladder).toMatchObject({ fromLevel: 0, toLevel: 5 });
    });

    test('the logged-in character still ladders from the copy they hold', async () => {
        const row = await labCapeRow('party-member');
        expect(row.candidate.cost).toBe(1_000_000);
        expect(row.costDetail.ladder).toMatchObject({ fromLevel: 4, toLevel: 5 });
    });

    test('a row that only moves an owned copy has no purchase breakdown', async () => {
        buildGameDataPayload.mockReturnValue({ actionDetailMap: {}, itemDetailMap: ITEM_DETAIL_MAP });
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const owned = {
            type: 'tier',
            slot: CAPE_SLOT,
            currentHrid: '',
            currentLevel: 0,
            upgradeHrid: SWORD,
            upgradeLevel: 3,
            removedItems: [],
            description: 'Cheese Sword +3',
            checkedSwap: true,
            cost: 0,
            noPurchase: true,
        };
        const { results } = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ hrid: 'me', equipment: {}, abilities: [], staminaLevel: 50 }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                extraCandidates: [owned],
            },
            null,
            {}
        );
        const row = results.find((r) => r.candidate.noPurchase);
        expect(row).toBeTruthy();
        expect(row.costDetail).toBeNull();
    });
});
