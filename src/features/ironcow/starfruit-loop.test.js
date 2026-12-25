/**
 * The Star Fruit loop, costed through the real calculators.
 *
 * Nothing in this file re-implements the arithmetic it is checking. The
 * gathering calculator and the alchemy calculator are the real ones; what is
 * mocked is the game underneath them — the drop table, the action times, the
 * skill levels, the prices. So a change that breaks the composition breaks this
 * file, which is the point: the loop is only ever as right as the calculators it
 * borrows, and a fork of their maths would pass these tests while shipping a
 * second opinion.
 *
 * The load-bearing assertion is the one about market prices. An iron cow cannot
 * sell, so every market sell value in the repository is the wrong number for
 * this loop. The way to prove none of them leaked in is to move all of them by a
 * factor of a billion and watch the gold per hour not move at all.
 *
 * ## The fixture, hand-computed
 *
 * Foraging: 10s per action, no efficiency, one fruit a drop → **360 fruit/hr**,
 * so **10s of foraging** per fruit.
 * Decompose: 20s per action → 180 actions/hr; base 60%, alchemy at the fruit's
 * own level so no penalty, and no catalyst an iron cow could buy → **0.6**.
 * Five essence a success → **3 essence per fruit**, for **20s of decomposing**.
 * Fee: `(10 + 65) × 5 × 1` = **375 coins**.
 * Coinify: 20s → 180 actions/hr; base 70%, no penalty, no catalyst → **0.7**.
 * Bulk 10, so 3 essence is **0.3 actions** = **6s**; each pays `300 × 10 × 5` =
 * 15,000 on a success → `0.3 × 15000 × 0.7` = **3,150 coins in**.
 * Net per fruit: `3150 − 375` = **2,775**.
 * Time per fruit: `10 + 20 + 6` = 36s = **0.01 h**.
 * Gold per hour: `2775 / 0.01` = **277,500**.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const STARFRUIT = '/items/star_fruit';
const ESSENCE = '/items/foraging_essence';
const FORAGE_ACTION = '/actions/foraging/star_fruit';
const COWBELL = '/items/cowbell';
const COWBELL_BAG = '/items/bag_of_10_cowbells';

const game = vi.hoisted(() => ({
    initClientData: null,
    skills: [],
    inventory: [],
    actions: [],
    gameMode: 'ironcow',
    characterData: {},
    drinkSlots: [],
}));

const market = vi.hoisted(() => ({
    /** itemHrid → price. Anything unlisted is 0, never null, so nothing declines */
    prices: {},
    pricingMode: 'hybrid',
}));

const buffs = vi.hoisted(() => ({
    alchemyTeaBonus: 0,
    gatheringContext: null,
    bonusRevenue: null,
    actionStats: {},
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (key, fallback) => fallback ?? 'hybrid' },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => game.skills,
        getEquipment: () => new Map(),
        getInventory: () => game.inventory,
        getCurrentActions: () => game.actions,
        getCurrentCharacterGameMode: () => game.gameMode,
        getHouseRoomLevel: () => 0,
        getActionDrinkSlots: () => game.drinkSlots,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getOfflineHourCap: () => game.characterData?.characterInfo?.offlineHourCap ?? null,
        get characterData() {
            return game.characterData;
        },
    },
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in market.prices ? market.prices[hrid] : 0),
    getItemPriceInfo: (hrid, options = {}) => ({
        price: (options.mode === 'ask' ? market.asks?.[hrid] : undefined) ?? market.prices[hrid] ?? null,
        source: market.sources?.[hrid] ?? (market.prices[hrid] ? 'book' : null),
        estimated: market.sources?.[hrid] === 'value',
    }),
    getPricingMode: () => market.pricingMode,
    isPriceEstimated: () => false,
}));

// --- what the alchemy calculator stands on -------------------------------
vi.mock('../../utils/tea-parser.js', () => ({ getDrinkConcentration: () => 0, parseTeaSkillLevelBonus: () => 0 }));
vi.mock('../../utils/buff-parser.js', () => ({ getAlchemySuccessBonus: () => buffs.alchemyTeaBonus }));
vi.mock('../../utils/equipment-parser.js', () => ({
    parseEquipmentTalismanBuff: () => 0,
    parseEquipmentSpeedBonuses: () => 0,
    debugEquipmentSpeedBonuses: () => [],
    parseEssenceFindBonus: () => 0,
    parseRareFindBonus: () => 0,
}));
vi.mock('../../utils/action-calculator.js', () => ({ calculateActionStats: () => buffs.actionStats }));
vi.mock('../../utils/house-efficiency.js', () => ({ gourmetBonusFor: () => 0, calculateHouseRareFind: () => 0 }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => () => {} } }));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { getCachedValue: () => null, calculateSingleContainer: () => null, isInitialized: false },
}));

// --- what the gathering calculator stands on -----------------------------
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    getActionEfficiencyContext: () => buffs.gatheringContext,
}));
vi.mock('../../utils/bonus-revenue-calculator.js', () => ({ calculateBonusRevenue: () => buffs.bonusRevenue }));

const {
    calculateStarfruitLoop,
    bellsFrom,
    cowbellPricing,
    loopBasis,
    loopWarnings,
    offlineWindow,
    balanceBatch,
    applyHoldings,
    maxBatch,
    fillBatch,
    batchForSpec,
    affordableBatch,
    bellsForHours,
    hoursForBells,
    LOW_GOLD_BUFFER,
    LOOP_QUEUE_SLOTS,
    ASSUMED_OFFLINE_HOURS,
} = await import('./starfruit-loop.js');

/**
 * The game data every test shares.
 * @param {Object} [overrides] - Merged into the item detail map
 * @returns {Object} An `initClientData`
 */
function gameData(overrides = {}) {
    return {
        itemDetailMap: {
            [STARFRUIT]: {
                name: 'Star Fruit',
                itemLevel: 65,
                sellPrice: 40,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: false,
                    decomposeItems: [{ itemHrid: ESSENCE, count: 5 }],
                },
            },
            [ESSENCE]: {
                name: 'Foraging Essence',
                itemLevel: 40,
                sellPrice: 300,
                alchemyDetail: { bulkMultiplier: 10, isCoinifiable: true },
            },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            '/items/medium_artisans_crate': { name: "Medium Artisan's Crate" },
            '/items/coin': { name: 'Coin' },
            ...overrides,
        },
        actionDetailMap: {
            [FORAGE_ACTION]: {
                type: '/action_types/foraging',
                baseTimeCost: 10e9,
                dropTable: [{ itemHrid: STARFRUIT, dropRate: 1, minCount: 1, maxCount: 1 }],
            },
            // The asteroid belt also drops the fruit, but far less often — the
            // resolver must pick the dedicated action, as the plan insists.
            '/actions/foraging/asteroid_belt': {
                type: '/action_types/foraging',
                baseTimeCost: 10e9,
                dropTable: [{ itemHrid: STARFRUIT, dropRate: 0.05, minCount: 1, maxCount: 1 }],
            },
            '/actions/alchemy/decompose': { type: '/action_types/alchemy', baseTimeCost: 20e9 },
            '/actions/alchemy/coinify': { type: '/action_types/alchemy', baseTimeCost: 20e9 },
        },
    };
}

/** An efficiency context with everything off: 10s actions, no bonuses */
function foragingContext() {
    return {
        equipment: new Map(),
        drinkSlots: [],
        drinkConcentration: 0,
        actionTime: 10,
        speedBonus: 0,
        gourmetBonus: 0,
        processingBonus: 0,
        equipmentEfficiency: 0,
        equipmentEfficiencyItems: [],
        houseEfficiency: 0,
        teaEfficiency: 0,
        achievementEfficiency: 0,
        personalEfficiency: 0,
        totalGathering: 0,
        gatheringDetails: { gatheringTea: 0, communityGathering: 0, achievementGathering: 0, personalGathering: 0 },
        efficiencyBreakdown: { totalEfficiency: 0, levelEfficiency: 0 },
        efficiencyMultiplier: 1,
    };
}

beforeEach(() => {
    game.initClientData = gameData();
    // At the fruit's own level, so alchemy takes no under-level penalty
    game.skills = [{ skillHrid: '/skills/alchemy', level: 65 }];
    game.inventory = [{ itemHrid: '/items/coin', count: 10_000_000 }];
    game.actions = [{}, {}, {}];
    game.gameMode = 'ironcow';
    game.characterData = {};
    game.drinkSlots = [];

    market.prices = { [COWBELL]: 1_000_000, [COWBELL_BAG]: 9_500_000 };
    market.pricingMode = 'ask';

    buffs.alchemyTeaBonus = 0;
    buffs.gatheringContext = foragingContext();
    buffs.bonusRevenue = { totalBonusRevenue: 0, hasMissingPrices: false };
    buffs.actionStats = {
        actionTime: 20,
        totalEfficiency: 0,
        efficiencyBreakdown: { totalEfficiency: 0 },
    };
});

describe('the loop, costed', () => {
    test('gets its rates and its gold from the real calculators', async () => {
        const loop = await calculateStarfruitLoop();

        expect(loop.missing).toEqual([]);
        expect(loop.fruitPerHour).toBeCloseTo(360, 6);
        expect(loop.decomposeActionsPerHour).toBeCloseTo(180, 6);
        expect(loop.coinifyActionsPerHour).toBeCloseTo(180, 6);
        expect(loop.decomposeRate).toBeCloseTo(0.6, 10);
        expect(loop.coinifyRate).toBeCloseTo(0.7, 10);
        expect(loop.essencePerFruit).toBeCloseTo(3, 10);
        expect(loop.coinifyBulk).toBe(10);
        expect(loop.coinsPerSuccess).toBe(15_000);
    });

    test('a fruit is worth its coinify output less the decompose fee', async () => {
        const loop = await calculateStarfruitLoop();

        expect(loop.goldInPerFruit).toBeCloseTo(3150, 6);
        // (10 + itemLevel) × 5 × bulk, from utils/alchemy-fees.js
        expect(loop.goldOutPerFruit).toBe(375);
        expect(loop.netPerFruit).toBeCloseTo(2775, 6);
    });

    test('an hour of the loop is an hour split three ways, and pays accordingly', async () => {
        const loop = await calculateStarfruitLoop();

        expect(loop.hoursPerFruit).toBeCloseTo(0.01, 10);
        expect(loop.goldPerHour).toBeCloseTo(277_500, 4);
        expect(loop.goldPerDay).toBeCloseTo(277_500 * 24, 3);

        // Decomposing is the slow part, and it is what the queue is mostly doing
        expect(loop.timeShare.decompose).toBeCloseTo(20 / 36, 6);
        expect(loop.timeShare.forage).toBeCloseTo(10 / 36, 6);
        expect(loop.timeShare.coinify).toBeCloseTo(6 / 36, 6);
        const total = loop.timeShare.forage + loop.timeShare.decompose + loop.timeShare.coinify;
        expect(total).toBeCloseTo(1, 10);
    });

    test('the fee it charges per hour is what the gold buffer is for', async () => {
        const loop = await calculateStarfruitLoop();
        // 375 a fruit, a fruit every 0.01h
        expect(loop.alchemyFeePerHour).toBeCloseTo(37_500, 4);
    });

    test('a slower alchemist earns less, because the penalty is real', async () => {
        game.skills = [{ skillHrid: '/skills/alchemy', level: 40 }];
        const loop = await calculateStarfruitLoop();

        // perLevel = 0.9/65, 25 levels short → 0.6 × (1 - 0.9×25/65)
        expect(loop.decomposeRate).toBeCloseTo(0.6 * (1 - (0.9 / 65) * 25), 8);
        // The essence is level 40, so coinify is at its own level and unpenalised
        expect(loop.coinifyRate).toBeCloseTo(0.7, 10);
        expect(loop.goldPerHour).toBeLessThan(277_500);
    });

    test('the fruit comes from its own action, not the asteroid belt', async () => {
        const loop = await calculateStarfruitLoop();
        expect(loop.items.forageActionHrid).toBe(FORAGE_ACTION);
    });
});

describe('the no-market-sell constraint', () => {
    test('the basis says so out loud', () => {
        expect(loopBasis()).toMatchObject({ gold: 'coinify', sells: false });
    });

    test('gold per hour does not move when every market price does', async () => {
        market.prices = { ...market.prices, [STARFRUIT]: 1, [ESSENCE]: 1, '/items/alchemy_essence': 1 };
        const cheap = await calculateStarfruitLoop();

        market.prices = {
            ...market.prices,
            [STARFRUIT]: 1_000_000_000,
            [ESSENCE]: 1_000_000_000,
            '/items/alchemy_essence': 1_000_000_000,
        };
        const dear = await calculateStarfruitLoop();

        expect(dear.goldPerHour).toBe(cheap.goldPerHour);
        expect(dear.netPerFruit).toBe(cheap.netPerFruit);
        expect(dear.goldInPerFruit).toBe(cheap.goldInPerFruit);
    });

    test('the coins come from the vendor formula, not from any market quote', async () => {
        const loop = await calculateStarfruitLoop();
        const essence = game.initClientData.itemDetailMap[ESSENCE];
        expect(loop.coinsPerSuccess).toBe(essence.sellPrice * essence.alchemyDetail.bulkMultiplier * 5);

        // And it follows the vendor price, which is the only thing it may follow
        essence.sellPrice = 600;
        const richer = await calculateStarfruitLoop();
        expect(richer.coinsPerSuccess).toBe(30_000);
        expect(richer.goldInPerFruit).toBeCloseTo(6300, 6);
    });

    test('a catalyst the calculator would happily buy is not one the loop assumes', async () => {
        // Free catalysts: the calculator's own combo search picks the prime
        // catalyst and quotes 0.6 × 1.25. An iron cow cannot buy one at any
        // price, so the loop must still be costed at the bare 0.6.
        market.prices = {
            ...market.prices,
            '/items/prime_catalyst': 0,
            '/items/catalyst_of_decomposition': 0,
            '/items/catalyst_of_coinification': 0,
        };
        const loop = await calculateStarfruitLoop();

        expect(loop.decomposeRate).toBeCloseTo(0.6, 10);
        expect(loop.coinifyRate).toBeCloseTo(0.7, 10);
        expect(loop.goldPerHour).toBeCloseTo(277_500, 4);
    });

    test('self-brewed tea does count, because it costs an iron cow nothing', async () => {
        const tea = '/items/catalytic_tea';
        game.initClientData = gameData({
            [tea]: {
                name: 'Catalytic Tea',
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }] },
            },
        });
        game.drinkSlots = [{ itemHrid: tea }];
        game.inventory.push({ itemHrid: tea, count: 50 });
        const loop = await calculateStarfruitLoop();

        expect(loop.decomposeRate).toBeCloseTo(0.6 * 1.05, 10);
        expect(loop.coinifyRate).toBeCloseTo(0.7 * 1.05, 10);
        expect(loop.goldPerHour).toBeGreaterThan(277_500);
    });
});

describe('one setup, whatever the market prices are', () => {
    const SPEED_TEA = '/items/ultra_alchemy_tea';
    const CATALYTIC_TEA = '/items/catalytic_tea';
    const EFFICIENCY_TEA = '/items/efficiency_tea';
    const CATALYST = '/items/catalyst_of_decomposition';
    const PRIME = '/items/prime_catalyst';

    /** Teas as the game ships them: a speed buff, a success buff, and a tea the calculator reads nothing from */
    function withTeas() {
        const detail = (name, buffs) => ({ name, consumableDetail: { buffs } });
        game.initClientData = gameData({
            [SPEED_TEA]: detail('Ultra Alchemy Tea', [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.25 }]),
            [CATALYTIC_TEA]: detail('Catalytic Tea', [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }]),
            [EFFICIENCY_TEA]: detail('Efficiency Tea', [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }]),
        });
        // actionTypeDrinkSlotsMap shape: three teas and an empty slot
        game.drinkSlots = [{ itemHrid: SPEED_TEA }, { itemHrid: CATALYTIC_TEA }, { itemHrid: EFFICIENCY_TEA }, null];
        game.inventory.push(...[SPEED_TEA, CATALYTIC_TEA, EFFICIENCY_TEA].map((itemHrid) => ({ itemHrid, count: 50 })));
        buffs.alchemyTeaBonus = 0.05;
    }

    /** The figures that describe the speed, success and fees of the loop */
    const setup = (loop) => ({
        decomposeActionsPerHour: loop.decomposeActionsPerHour,
        coinifyActionsPerHour: loop.coinifyActionsPerHour,
        decomposeRate: loop.decomposeRate,
        coinifyRate: loop.coinifyRate,
        goldPerHour: loop.goldPerHour,
    });

    test('slotted teas speed the loop the same when they are cheap, dear or unpriced', async () => {
        withTeas();
        // Essence worth enough on the market that decomposing pays, so the market search keeps the teas
        market.prices = { ...market.prices, [ESSENCE]: 1e6, [SPEED_TEA]: 1, [CATALYTIC_TEA]: 1, [EFFICIENCY_TEA]: 1 };
        const cheap = setup(await calculateStarfruitLoop());

        // Dear enough that the market search drops the teas altogether
        market.prices = { ...market.prices, [SPEED_TEA]: 1e12, [CATALYTIC_TEA]: 1e12, [EFFICIENCY_TEA]: 1e12 };
        const dear = setup(await calculateStarfruitLoop());

        // One slotted tea with no price at all
        market.prices = { ...market.prices, [SPEED_TEA]: null };
        const unpriced = setup(await calculateStarfruitLoop());

        // 20s with the +25% speed tea slotted is 16s: 225 actions an hour, not 180
        expect(cheap.decomposeActionsPerHour).toBeCloseTo(225, 6);
        expect(dear).toEqual(cheap);
        expect(unpriced).toEqual(cheap);
    });

    test('tea success comes from the drinks that set the speed, not the live buff map', async () => {
        withTeas();
        // The live map describes some other drinks: no success bonus, then a far bigger one
        for (const live of [0, 0.5]) {
            buffs.alchemyTeaBonus = live;
            const loop = await calculateStarfruitLoop();
            expect(loop.decomposeActionsPerHour).toBeCloseTo(225, 6);
            expect(loop.decomposeRate).toBeCloseTo(0.6 * 1.05, 10);
            expect(loop.coinifyRate).toBeCloseTo(0.7 * 1.05, 10);
        }
    });

    test('a catalyst the market would pick does not reach the speed, success or gold', async () => {
        withTeas();
        const none = setup(await calculateStarfruitLoop());
        market.prices = { ...market.prices, [CATALYST]: 1, [PRIME]: 1 };
        const priced = setup(await calculateStarfruitLoop());

        expect(priced).toEqual(none);
        expect(none.decomposeRate).toBeCloseTo(0.6 * 1.05, 10);
    });

    test('no slotted tea gives the plain rates whatever the prices', async () => {
        const plain = setup(await calculateStarfruitLoop());
        market.prices = { ...market.prices, [SPEED_TEA]: 1, [CATALYST]: 1, [PRIME]: 1 };
        expect(setup(await calculateStarfruitLoop())).toEqual(plain);
        expect(plain.decomposeActionsPerHour).toBeCloseTo(180, 6);
    });
});

describe('bells', () => {
    test('divides the gold rate by the price of a bell', () => {
        expect(bellsFrom(277_500, 1_000_000)).toMatchObject({ perHour: 0.2775 });
        expect(bellsFrom(10_000_000, 1_000_000)).toMatchObject({ perHour: 10, perDay: 240, perWeek: 1680 });
    });

    test('has nothing to say without a price', () => {
        expect(bellsFrom(277_500, null)).toBeNull();
        expect(bellsFrom(277_500, 0)).toBeNull();
        expect(bellsFrom(Number.NaN, 1_000_000)).toBeNull();
    });

    test('prices a bell as a tenth of a bag, the only way they are sold', () => {
        // A cheaper loose quote is not a price anyone can buy at
        market.prices = { [COWBELL]: 900_000, [COWBELL_BAG]: 9_500_000 };
        expect(cowbellPricing()).toMatchObject({ price: 950_000, source: 'bag', bag: 950_000 });

        market.prices = { [COWBELL]: 900_000 };
        expect(cowbellPricing()).toMatchObject({ price: null, source: null, quoted: false });
    });

    test('a bag priced only from the value map, with nothing listed, is not a quote to buy at', () => {
        market.prices = { [COWBELL_BAG]: 9_500_000 };
        expect(cowbellPricing()).toMatchObject({ price: 950_000, quoted: true });

        market.sources = { [COWBELL_BAG]: 'value' };
        expect(cowbellPricing()).toMatchObject({ price: 950_000, quoted: false });
        market.sources = undefined;
    });

    test('a buy-now quote takes the ask, whatever the profit pricing mode', () => {
        market.pricingMode = 'bid';
        market.prices = { [COWBELL_BAG]: 9_000_000 };
        market.asks = { [COWBELL_BAG]: 9_800_000 };
        expect(cowbellPricing()).toMatchObject({ price: 900_000, pricingMode: 'bid' });
        expect(cowbellPricing({ buyNow: true })).toMatchObject({ price: 980_000, pricingMode: 'ask' });
        market.asks = undefined;
    });

    test('reports the pricing mode it quoted under', () => {
        market.pricingMode = 'bid';
        expect(cowbellPricing().pricingMode).toBe('bid');
    });

    test('a week of the loop is priced at the cheaper bell, and the mode is carried through', async () => {
        const loop = await calculateStarfruitLoop();

        expect(loop.bellPrice).toBe(950_000);
        expect(loop.bells.perHour).toBeCloseTo(277_500 / 950_000, 10);
        expect(loop.bells.perDay).toBeCloseTo((277_500 * 24) / 950_000, 10);
        expect(loop.bells.perWeek).toBeCloseTo((277_500 * 168) / 950_000, 10);
        expect(loop.bellPricing.pricingMode).toBe('ask');
        expect(loop.pricingMode).toBe('hybrid');
    });

    test('a dearer bell buys fewer of them for the same gold', async () => {
        market.prices = { [COWBELL]: 2_000_000, [COWBELL_BAG]: 20_000_000 };
        const loop = await calculateStarfruitLoop();
        expect(loop.bellPrice).toBe(2_000_000);
        expect(loop.bells.perWeek).toBeCloseTo((277_500 * 168) / 2_000_000, 10);
    });

    test('says nothing rather than something wrong when no bell is priced', async () => {
        market.prices = {};
        const loop = await calculateStarfruitLoop();
        expect(loop.bellPrice).toBeNull();
        expect(loop.bells).toBeNull();
    });
});

describe('when the loop cannot be costed', () => {
    test('no game data at all is nothing, not a wrong number', async () => {
        game.initClientData = null;
        expect(await calculateStarfruitLoop()).toBeNull();
    });

    test('a rate of zero is named rather than divided by', async () => {
        buffs.gatheringContext = { ...foragingContext(), efficiencyMultiplier: 0 };
        const loop = await calculateStarfruitLoop();
        expect(loop.missing.length).toBeGreaterThan(0);
        expect(loop.goldPerHour).toBeUndefined();
    });

    test('an item the alchemy calculator declines is reported, not guessed at', async () => {
        game.initClientData.itemDetailMap[ESSENCE].alchemyDetail.isCoinifiable = false;
        const loop = await calculateStarfruitLoop();
        expect(loop.missing).toContain('coinifying Foraging Essence');
        expect(loop.basis.sells).toBe(false);
    });
});

describe('loop health checks', () => {
    /**
     * @param {Object} [state] - Overrides on a healthy character
     * @returns {Array<Object>} Warnings
     */
    async function warnings(state = {}) {
        const loop = await calculateStarfruitLoop();
        return loopWarnings({ coins: 10_000_000, queueLength: 3, ...state }, loop);
    }

    /**
     * @param {Array<Object>} list - Warnings
     * @param {string} id - Which one
     * @returns {Object|undefined} The warning
     */
    const find = (list, id) => list.find((entry) => entry.id === id);

    test('a healthy loop is only told about the offline window', async () => {
        const list = await warnings();
        expect(list.filter((entry) => entry.severity === 'warn')).toEqual([]);
        expect(find(list, 'offline').text).toContain(String(ASSUMED_OFFLINE_HOURS));
    });

    test('a thin gold buffer is a warning, with how long it lasts', async () => {
        const list = await warnings({ coins: LOW_GOLD_BUFFER - 1 });
        const gold = find(list, 'gold');
        expect(gold.severity).toBe('warn');
        // 2,999,999 gold against 37,500/hr of decompose fees
        expect(gold.text).toContain('80h');
    });

    test('too few queue slots is a warning that says how many', async () => {
        const list = await warnings({ queueLength: 2 });
        const queue = find(list, 'queue');
        expect(queue.severity).toBe('warn');
        expect(queue.text).toContain(`2 of the ${LOOP_QUEUE_SLOTS}`);
    });

    test('the offline window says when it is the plan’s figure and not yours', async () => {
        expect(offlineWindow()).toEqual({ hours: ASSUMED_OFFLINE_HOURS, assumed: true });
        expect((await warnings()).find((entry) => entry.id === 'offline').text).toContain('assumed offline window');
        expect((await warnings()).find((entry) => entry.id === 'offline').text).not.toContain('does not report');

        // 82 h: the 20 h base plus bought upgrades, as the game reports it
        game.characterData = { characterInfo: { offlineHourCap: 82 } };
        expect(offlineWindow()).toEqual({ hours: 82, assumed: false });
        expect((await warnings()).find((entry) => entry.id === 'offline').text).toContain(
            'Queue enough for 82h, which is your offline window'
        );
    });

    test('an unpriced cowbell is a warning of its own', async () => {
        market.prices = {};
        const list = await warnings();
        expect(find(list, 'bellprice').severity).toBe('warn');
    });
});

describe('sizing a batch of the three actions', () => {
    test('each step is sized to what the step before it actually produced', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);

        // 16h at 0.01h a fruit is 1,600 fruit, one fruit per forage action.
        expect(batch.forageActions).toBe(1600);
        expect(batch.fruit).toBeCloseTo(1600, 6);
        // Star Fruit decomposes one at a time, so one action per fruit...
        expect(batch.decomposeActions).toBe(1600);
        // ...yielding 3 essence a fruit, and coinify consumes 10 at a time.
        expect(batch.essence).toBeCloseTo(4800, 6);
        expect(batch.coinifyActions).toBe(480);
    });

    test('no step asks for more input than the step before it produced', async () => {
        const loop = await calculateStarfruitLoop();
        for (const hours of [1, 8, 16, 24, 168, 0.3, 7.77]) {
            const batch = balanceBatch(loop, hours);
            expect(batch.decomposeActions * loop.decomposeBulk).toBeLessThanOrEqual(batch.fruit + 1e-9);
            expect(batch.coinifyActions * loop.coinifyBulk).toBeLessThanOrEqual(batch.essence + 1e-9);
        }
    });

    test('the three counts add back up to the hours asked for', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);
        expect(batch.hours).toBeCloseTo(16, 3);
    });

    test('a loop that could not be costed sizes nothing rather than guessing', async () => {
        expect(balanceBatch(null, 16)).toBeNull();
        expect(balanceBatch({ missing: ['coinifying Foraging Essence'] }, 16)).toBeNull();
    });

    test('an unusable duration sizes nothing', async () => {
        const loop = await calculateStarfruitLoop();
        expect(balanceBatch(loop, 0)).toBeNull();
        expect(balanceBatch(loop, -3)).toBeNull();
        expect(balanceBatch(loop, Number.NaN)).toBeNull();
    });
});

describe('crediting what is already on hand', () => {
    test('star fruit held shrinks the forage count; essence held shrinks the decompose count', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16); // 1,600 forage, 1,600 decompose, 480 coinify

        const credited = applyHoldings(batch, loop, {
            starfruitHeld: 300,
            essenceHeld: 900, // 900 / 3 essence-per-fruit = 300 decompose actions covered
            holdingsCredited: true,
        });

        // 1,300 decomposes left to feed, 300 of them from the bag: 1,000 to forage
        expect(credited.forageActions).toBe(1600 - 300 - 300);
        expect(credited.decomposeActions).toBe(1600 - 300);
        // Coinify is sized off the total essence the batch needs, held or
        // freshly decomposed, so holding essence does not touch it.
        expect(credited.coinifyActions).toBe(batch.coinifyActions);
        expect(credited.credits).toEqual([
            { item: 'starfruit', name: 'Star Fruit', amount: 300, actionsSaved: 300 },
            { item: 'essence', name: 'Foraging Essence', amount: 900, actionsSaved: 600 },
        ]);
    });

    test('essence alone takes off the foraging that fed its decomposes: no fruit is grown for nothing', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);
        const credit = (starfruitHeld, essenceHeld) =>
            applyHoldings(batch, loop, { starfruitHeld, essenceHeld, holdingsCredited: true });

        // Enough essence for every coinify: nothing to decompose, so nothing to forage either
        const covered = credit(0, 999_999);
        expect([covered.forageActions, covered.decomposeActions, covered.coinifyActions]).toEqual([0, 0, 480]);
        expect(covered.hours).toBeCloseTo(480 / 180, 8);

        // Against a search of every smaller pair of legs: the fewest actions that still feed all the coinifies
        for (const [fruit, essence] of [
            [0, 0],
            [0, 900],
            [7, 901],
            [300, 900],
            [1500, 2400],
            [2000, 10],
        ]) {
            const made = credit(fruit, essence);
            let least = Infinity;
            for (let decompose = 0; decompose <= 1600; decompose++) {
                const essenceMade = decompose * loop.decomposeBulk * loop.essencePerFruit + essence;
                // As sized from scratch, all the essence the batch planned for is covered
                if (essenceMade < batch.essence - loop.decomposeBulk * loop.essencePerFruit) continue;
                const forage = Math.max(0, Math.ceil((decompose - fruit) / loop.fruitPerForageAction));
                least = Math.min(least, forage + decompose);
            }
            const total = made.forageActions + made.decomposeActions;
            expect(total).toBeGreaterThanOrEqual(least);
            expect(total).toBeLessThanOrEqual(least + 2);
        }
    });

    test('holding more than a leg needs zeros that leg rather than going negative', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);

        const credited = applyHoldings(batch, loop, { starfruitHeld: 999_999, essenceHeld: 0, holdingsCredited: true });

        expect(credited.forageActions).toBe(0);
        expect(credited.decomposeActions).toBe(batch.decomposeActions);
    });

    test('a credited batch reads back the hours and bells its own counts cover, not the duration asked', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16); // 1,600 forage, 1,600 decompose, 480 coinify

        // Stock covering both upstream legs: the live case of 211K fruit and 1,028K essence
        const credited = applyHoldings(batch, loop, {
            starfruitHeld: 999_999,
            essenceHeld: 999_999,
            holdingsCredited: true,
        });

        expect(credited.forageActions).toBe(0);
        expect(credited.decomposeActions).toBe(0);
        expect(credited.coinifyActions).toBe(480);
        // 480 coinify actions at 180 an hour is 2⅔h of queue, not the 16h that was asked
        expect(credited.hours).toBeCloseTo(480 / 180, 8);
        expect(credited.requestedHours).toBe(16);
        // Coinifying held essence pays 480 × 15,000 × 0.7 and spends no decompose fee
        expect(credited.gold).toBeCloseTo(480 * 15_000 * 0.7, 4);
        expect(credited.bells).toBeCloseTo((480 * 15_000 * 0.7) / loop.bellPrice, 8);
    });

    test('credits nothing, and says so, when the loop items could not be resolved', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);

        const credited = applyHoldings(batch, loop, {
            starfruitHeld: 300,
            essenceHeld: 900,
            holdingsCredited: false,
        });

        expect(credited.forageActions).toBe(batch.forageActions);
        expect(credited.decomposeActions).toBe(batch.decomposeActions);
        expect(credited.credits).toEqual([]);
        expect(credited.holdingsNote).toMatch(/could not be resolved/);
    });

    test('nothing held credits nothing, without a note', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = balanceBatch(loop, 16);

        const credited = applyHoldings(batch, loop, { starfruitHeld: 0, essenceHeld: 0, holdingsCredited: true });

        expect(credited.forageActions).toBe(batch.forageActions);
        expect(credited.decomposeActions).toBe(batch.decomposeActions);
        expect(credited.credits).toEqual([]);
        expect(credited.holdingsNote).toBe('');
    });

    test('without a batch or a loop there is nothing to credit against', async () => {
        const loop = await calculateStarfruitLoop();
        expect(applyHoldings(null, loop, { starfruitHeld: 300, holdingsCredited: true })).toBeNull();
        expect(applyHoldings({ forageActions: 10 }, null, { starfruitHeld: 300 })).toEqual({ forageActions: 10 });
    });
});

describe('duration and a cowbell target, each derived from the other', () => {
    test('the two directions agree', async () => {
        const loop = await calculateStarfruitLoop();
        for (const hours of [1, 8, 16, 24, 168]) {
            const target = bellsForHours(loop, hours);
            expect(hoursForBells(loop, target)).toBeCloseTo(hours, 8);
        }
    });

    test('the bells a duration earns are the loop’s own gold at the loop’s own bell price', async () => {
        const loop = await calculateStarfruitLoop();
        expect(bellsForHours(loop, 16)).toBeCloseTo((277_500 * 16) / loop.bellPrice, 8);
    });

    test('with no bell price there is no target, in either direction', async () => {
        market.prices = {};
        const loop = await calculateStarfruitLoop();

        expect(loop.bellPrice).toBeNull();
        expect(bellsForHours(loop, 16)).toBeNull();
        expect(hoursForBells(loop, 40)).toBeNull();
    });
});

describe('a bulk decompose is shared out over the fruit it swallows', () => {
    /** Seconds of decomposing charged to one fruit, read back off the loop */
    const decomposeSeconds = (loop) => loop.timeShare.decompose * loop.hoursPerFruit * 3600;

    /**
     * Star Fruit as the live client reports it: two fruit per decompose action,
     * ten essence per fruit, 60% base. The game's own panel reads "Uses 2 items
     * per action" and "Outputs 20 Foraging Essence" — 10 × bulk.
     * @param {number} bulkMultiplier - Fruit per decompose action
     * @returns {Object} An `initClientData` with the fruit overridden
     */
    const realStarfruit = (bulkMultiplier) =>
        gameData({
            [STARFRUIT]: {
                name: 'Star Fruit',
                itemLevel: 65,
                sellPrice: 40,
                alchemyDetail: {
                    bulkMultiplier,
                    isCoinifiable: false,
                    decomposeItems: [{ itemHrid: ESSENCE, count: 10 }],
                },
            },
        });

    test('a bulk-2 fruit is charged half a decompose action, not a whole one', async () => {
        game.initClientData = realStarfruit(2);
        const loop = await calculateStarfruitLoop();

        expect(loop.decomposeBulk).toBe(2);
        // 180 actions/hr over 2 fruit an action = 10s a fruit, not 20s
        expect(decomposeSeconds(loop)).toBeCloseTo(10, 6);
        // 10s forage + 10s decompose + (6 essence / bulk 10) / 180 actions/hr = 12s coinify
        expect(loop.hoursPerFruit * 3600).toBeCloseTo(32, 6);
        // The decompose fee is (10 + 65) × 5 × bulk = 750 for the ACTION, which
        // covers two fruit — so a fruit carries 375, not the whole 750. Charging
        // the action fee to one fruit used to cancel against the decompose time
        // being inflated by the same factor; with the time leg corrected above,
        // this leg has to be corrected too or the fee is simply doubled.
        expect(loop.goldOutPerFruit).toBe(375);
        // 0.6 coinify actions × 15,000 × 0.7 = 6,300 in, less the 375 a fruit owes
        expect(loop.goldPerHour).toBeCloseTo((6300 - 375) / (32 / 3600), 3);
    });

    test('the essence leg is untouched: a bulk-2 fruit still becomes six essence', async () => {
        game.initClientData = realStarfruit(2);
        const loop = await calculateStarfruitLoop();

        // decomposeItems.count is stated per fruit, so 10 × 0.6 — no bulk in it
        expect(loop.essencePerFruit).toBeCloseTo(6, 10);
        expect(loop.coinifyBulk).toBe(10);
    });

    test('a bulk-1 fruit is charged a whole decompose action, exactly as before', async () => {
        game.initClientData = realStarfruit(1);
        const loop = await calculateStarfruitLoop();

        expect(loop.decomposeBulk).toBe(1);
        expect(decomposeSeconds(loop)).toBeCloseTo(20, 6);
        // 10s forage + 20s decompose + 12s coinify
        expect(loop.hoursPerFruit * 3600).toBeCloseTo(42, 6);
    });

    test('a missing or zero multiplier falls back to one rather than to Infinity', async () => {
        for (const bulkMultiplier of [0, undefined]) {
            game.initClientData = realStarfruit(bulkMultiplier);
            const loop = await calculateStarfruitLoop();

            expect(loop.decomposeBulk).toBe(1);
            expect(decomposeSeconds(loop)).toBeCloseTo(20, 6);
            expect(Number.isFinite(loop.hoursPerFruit)).toBe(true);
            expect(Number.isFinite(loop.goldPerHour)).toBe(true);
        }
    });
});

describe('filling the whole time asked', () => {
    const held = (starfruitHeld, essenceHeld = 0) => ({ starfruitHeld, essenceHeld, holdingsCredited: true });
    /** Hours the three legs take, from the loop's own rates */
    const busy = (loop, b) =>
        b.forageActions / loop.forageActionsPerHour +
        b.decomposeActions / loop.decomposeActionsPerHour +
        b.coinifyActions / loop.coinifyActionsPerHour;

    test('nothing held: the same 16h batch the from-scratch sizing gives', async () => {
        const loop = await calculateStarfruitLoop();
        const batch = fillBatch(loop, 16, held(0));
        expect(batch).toMatchObject({ forageActions: 1600, decomposeActions: 1600, coinifyActions: 480 });
    });

    test('held fruit and essence are used first and the forage leg fills the rest of the time', async () => {
        const loop = await calculateStarfruitLoop();
        const credited = applyHoldings(balanceBatch(loop, 720), loop, held(40_000, 5_000));
        const filled = fillBatch(loop, 720, held(40_000, 5_000));

        // The old way left the queue busy for well under the 720h asked
        expect(credited.hours).toBeLessThan(720 * 0.9);
        expect(filled.hours).toBeLessThanOrEqual(720 + 1e-9);
        expect(filled.hours).toBeGreaterThan(720 - 0.05);
        expect(busy(loop, filled)).toBeCloseTo(filled.hours, 9);
        // more work, more bells
        expect(filled.bells).toBeGreaterThan(credited.bells);
        expect(filled.fill.trimmed).toBe(false);
    });

    test('never past the time asked, never short by more than one forage action of work', async () => {
        const loop = await calculateStarfruitLoop();
        for (const hours of [0.3, 1, 7.77, 24, 168, 720]) {
            for (const [fruit, essence] of [
                [0, 0],
                [1, 0],
                [999, 7],
                [12_345, 4_321],
            ]) {
                const b = fillBatch(loop, hours, held(fruit, essence));
                if (b.fill.trimmed) continue;
                expect(busy(loop, b)).toBeLessThanOrEqual(hours + 1e-9);
                // one more forage action would have gone past it
                const next = { ...b, forageActions: b.forageActions + 1 };
                const fr = fruit + next.forageActions;
                next.decomposeActions = Math.floor(fr / loop.decomposeBulk);
                next.coinifyActions = Math.floor((next.decomposeActions * loop.decomposeBulk * 3 + essence) / 10);
                expect(busy(loop, next)).toBeGreaterThan(hours - 1e-9);
            }
        }
    });

    test('no leg asks for more input than the leg before it makes', async () => {
        const loop = await calculateStarfruitLoop();
        for (const hours of [0.3, 5, 100]) {
            const b = fillBatch(loop, hours, held(77, 13));
            expect(b.decomposeActions * loop.decomposeBulk).toBeLessThanOrEqual(77 + b.forageActions);
            expect(b.coinifyActions * loop.coinifyBulk).toBeLessThanOrEqual(b.decomposeActions * 3 + 13);
        }
    });

    test('held stock that already fills more than the hours asked is cut to fit, with no forage', async () => {
        const loop = await calculateStarfruitLoop();
        const b = fillBatch(loop, 10, held(40_000, 5_000));

        expect(b.fill.trimmed).toBe(true);
        expect(b.forageActions).toBe(0);
        expect(busy(loop, b)).toBeLessThanOrEqual(10 + 1e-9);
        expect(busy(loop, b)).toBeGreaterThan(10 - 0.05);
        expect(b.decomposeActions).toBeLessThanOrEqual(367_751);
        expect(b.coinifyActions * 10).toBeLessThanOrEqual(b.decomposeActions * 3 + 17_172);
    });

    test('so much held essence that coinify alone is longer than the time: no decompose either', async () => {
        const loop = await calculateStarfruitLoop();
        const b = fillBatch(loop, 1, held(500, 100_000));
        expect(b.decomposeActions).toBe(0);
        expect(b.forageActions).toBe(0);
        expect(b.coinifyActions).toBe(180);
    });

    test('a bulk-2 decompose never takes the odd fruit', async () => {
        const loop = { ...(await calculateStarfruitLoop()), decomposeBulk: 2 };
        const b = fillBatch(loop, 50, held(1001));
        expect(b.decomposeActions * 2).toBeLessThanOrEqual(1001 + b.forageActions);
    });

    test('unresolved items, an uncosted loop and a bad duration size nothing', async () => {
        const loop = await calculateStarfruitLoop();
        expect(fillBatch(loop, 16, { holdingsCredited: false })).toBeNull();
        expect(fillBatch(null, 16, held(1))).toBeNull();
        expect(fillBatch(loop, 0, held(1))).toBeNull();
        expect(fillBatch(loop, Number.NaN, held(1))).toBeNull();
    });

    test('bells are null, not zero, without a cowbell price', async () => {
        const loop = { ...(await calculateStarfruitLoop()), bellPrice: null };
        expect(fillBatch(loop, 16, held(5)).bells).toBeNull();
    });
});

describe('Max: all the held fruit, no foraging', () => {
    const held = (starfruitHeld, essenceHeld = 0) => ({ starfruitHeld, essenceHeld, holdingsCredited: true });

    test('forages nothing, decomposes every fruit and coinifies what that makes plus the essence held', async () => {
        const loop = await calculateStarfruitLoop();
        const { batch } = maxBatch(loop, held(1000, 25));

        expect(batch.forageActions).toBe(0);
        expect(batch.decomposeActions).toBe(1000);
        // 1,000 fruit x 3 essence + 25 held = 3,025 essence, ten to an action
        expect(batch.coinifyActions).toBe(302);
        expect(batch.hours).toBeCloseTo(1000 / 180 + 302 / 180, 6);
        expect(batch.max.leftoverFruit).toBe(0);
    });

    test('never asks for more fruit than is held: a bulk-2 decompose leaves the odd fruit over', async () => {
        const loop = { ...(await calculateStarfruitLoop()), decomposeBulk: 2 };
        const { batch } = maxBatch(loop, held(1001));

        expect(batch.decomposeActions).toBe(500);
        expect(batch.decomposeActions * 2).toBeLessThanOrEqual(1001);
        expect(batch.max.leftoverFruit).toBe(1);
    });

    test('coinify never takes more essence than decompose is expected to make plus what is held', async () => {
        const loop = await calculateStarfruitLoop();
        for (const fruit of [1, 3, 7, 99, 1234]) {
            for (const essence of [0, 1, 9, 10, 11]) {
                const { batch } = maxBatch(loop, held(fruit, essence));
                expect(batch.coinifyActions * loop.coinifyBulk).toBeLessThanOrEqual(fruit * 3 + essence);
            }
        }
    });

    test('no fruit, less than one decompose, an unreadable inventory and an uncosted loop all say why', async () => {
        const loop = await calculateStarfruitLoop();
        expect(maxBatch(loop, held(0, 500))).toEqual({ batch: null, reason: 'You hold no Star Fruit to use.' });
        const bulk = { ...loop, decomposeBulk: 2 };
        expect(maxBatch(bulk, held(1)).batch).toBeNull();
        expect(maxBatch(bulk, held(1)).reason).toContain('less than one decompose');
        expect(maxBatch(loop, null).batch).toBeNull();
        expect(maxBatch(loop, { starfruitHeld: 50, holdingsCredited: false }).batch).toBeNull();
        expect(maxBatch(null, held(5)).batch).toBeNull();
        expect(maxBatch({ missing: ['x'] }, held(5)).batch).toBeNull();
    });

    test('which legs may stand as Repeat ∞: only those that use all of the physical stock', async () => {
        const loop = await calculateStarfruitLoop();
        const flags = (state) => maxBatch(loop, state).batch.max.unlimited;
        // plain Max
        expect(flags({ ...held(1000, 50), starfruitOwned: 1000, essenceOwned: 50 })).toEqual({
            decompose: true,
            coinify: true,
        });
        // fruit claimed elsewhere
        expect(flags({ ...held(1000, 50), starfruitOwned: 1500, essenceOwned: 50 })).toEqual({
            decompose: false,
            coinify: true,
        });
        // essence claimed elsewhere
        expect(flags({ ...held(1000, 50), starfruitOwned: 1000, essenceOwned: 90 })).toEqual({
            decompose: true,
            coinify: false,
        });
        // physical stock not known: counted
        expect(flags(held(1000, 50))).toEqual({ decompose: false, coinify: false });
    });

    test('a capped Max (the fruit cut to what the gold pays for) is never Repeat ∞ on the decompose leg', async () => {
        const loop = await calculateStarfruitLoop();
        const state = { ...held(5000, 0), starfruitOwned: 5000, essenceOwned: 0 };
        const capped = affordableBatch(loop, state, 375 * 1200, { max: true }).batch;
        expect(capped.decomposeActions).toBe(1200);
        expect(capped.max.unlimited.decompose).toBe(false);
        const viaSpec = batchForSpec(loop, { max: true, maxCap: 1200, basis: 'hours', hours: 1 }, state);
        expect(viaSpec.max.unlimited.decompose).toBe(false);
    });

    test('bells are null, not zero, without a cowbell price', async () => {
        const loop = { ...(await calculateStarfruitLoop()), bellPrice: null };
        expect(maxBatch(loop, held(100)).batch.bells).toBeNull();
    });
});

describe('review fixes to the sizing', () => {
    const held = (starfruitHeld, essenceHeld = 0) => ({ starfruitHeld, essenceHeld, holdingsCredited: true });

    test('a duration shorter than one chain of work still queues one action, as balanceBatch does', async () => {
        const loop = await calculateStarfruitLoop();
        const b = fillBatch(loop, 0.0001, held(0));
        expect(b.forageActions).toBe(1);
        expect(balanceBatch(loop, 0.0001).forageActions).toBe(1);
    });

    test('an unpriced decompose fee makes the gold and bells unknown, never free', async () => {
        const loop = { ...(await calculateStarfruitLoop()), goldOutPerFruit: Number.NaN };
        const filled = fillBatch(loop, 16, held(0));
        expect(filled.gold).toBeNull();
        expect(filled.bells).toBeNull();
        const maxed = maxBatch(loop, held(100)).batch;
        expect(maxed.gold).toBeNull();
        expect(maxed.bells).toBeNull();
    });

    test('Max with fruit held but gold under one fee says gold is the limit, not that there is no fruit', async () => {
        const loop = await calculateStarfruitLoop();
        const out = affordableBatch(loop, held(5000), 100, { max: true });
        expect(out.batch).toBeNull();
        expect(out.reason).toBe('The gold on hand does not cover even one decompose fee.');
        expect(out.reason).not.toContain('no Star Fruit');
    });

    test('batchForSpec is the one sizing: Max, hours and bells specs, a read that changes nothing', async () => {
        const loop = await calculateStarfruitLoop();
        const state = held(1000, 25);
        const spec = { max: true, maxCap: null, basis: 'hours', hours: 16 };
        const frozen = JSON.stringify(spec);
        expect(batchForSpec(loop, spec, state).forageActions).toBe(0);
        // a Max spec whose fruit is gone is null, not a duration batch
        expect(batchForSpec(loop, spec, held(0))).toBeNull();
        expect(batchForSpec(loop, { max: false, basis: 'hours', hours: 16 }, state)).toMatchObject({
            fill: expect.any(Object),
        });
        expect(batchForSpec(loop, { max: false, basis: 'bells', hours: 16 }, state).fill).toBeUndefined();
        expect(JSON.stringify(spec)).toBe(frozen);
        // a cap cuts Max's fruit
        expect(batchForSpec(loop, { max: true, maxCap: 100, basis: 'hours', hours: 1 }, state).decomposeActions).toBe(
            100
        );
        expect(batchForSpec(null, spec, state)).toBeNull();
    });
});
