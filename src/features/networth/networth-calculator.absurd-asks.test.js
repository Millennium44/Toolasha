/**
 * Net worth ignores a sell offer more than 10 times above both what an item trades for and the game's value,
 * with price checks off and the game's ranges off. The real market API, value map and resolver are used, so the
 * price goes the way it does in game. The first case is the live server on 2026-12-29: Cotton listed at ask
 * 100,000,000 with bid 21 and an average paid of 52. Trades at silly prices lift both figures, so what an item usually
 * costs is remembered from the market files: the second half replays the files of 2026-12-30.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    characterItems: [],
    listings: [],
    values: {},
    version: 0,
    itemDetailMap: {},
    actionDetailMap: {},
    houseRoomDetailMap: {},
    houseRooms: {},
    stored: new Map(),
    workerPrices: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key],
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        isFeatureEnabled: () => false,
        onSettingChange: () => {},
        onSettingsLoaded: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => fallback,
        tryGet: async () => ({ found: false }),
        set: async () => {},
        setJSON: async () => {},
        getJSON: async (key, store, fallback) => fallback,
        update: async (key, mutate) => {
            const next = mutate(game.stored.get(key));
            if (next !== undefined) game.stored.set(key, next);
        },
        isRestorePending: () => false,
    },
}));
// Without its worker the batch is worked out on the page: what the worker would have been handed is kept
vi.mock('../../utils/networth-worker-manager.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateItemValueBatch: async (_items, priceMap) => {
        game.workerPrices = priceMap;
        throw new Error('no worker here');
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
// The bench an enhanced piece is costed on; detecting it reads far more of the character than this test is about
vi.mock('../../utils/enhancement-config.js', async (importOriginal) => {
    const params = () => ({ enhancingLevel: 10, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 });
    return { ...(await importOriginal()), getEnhancingParams: params };
});
vi.mock('../../core/data-manager.js', () => {
    const initData = () => ({
        itemDetailMap: game.itemDetailMap,
        actionDetailMap: game.actionDetailMap,
        houseRoomDetailMap: game.houseRoomDetailMap,
    });
    return {
        default: {
            on: () => {},
            off: () => {},
            getInitClientData: initData,
            getCombinedData: () => ({
                characterItems: game.characterItems,
                myMarketListings: game.listings,
                characterHouseRoomMap: game.houseRooms,
                itemDetailMap: game.itemDetailMap,
            }),
            getItemDetails: (hrid) => game.itemDetailMap[hrid] ?? null,
            getMarketItemValues: () => ({ marketValuesVersion: game.version, marketItemValues: game.values }),
            getMarketListings: () => [],
            getActionDrinkSlots: () => [],
            getEquipment: () => new Map(),
            getCommunityBuffLevel: () => 0,
            getAchievementBuffFlatBoost: () => 0,
            getPersonalBuffFlatBoost: () => 0,
            getSkills: () => [],
            getCurrentCharacterId: () => 'c1',
            getCurrentCharacterName: () => 'c1',
            getHouseRoomLevel: () => 0,
            characterGuildBuffMap: null,
        },
    };
});

const marketValues = await import('../../utils/market-values.js');
const { default: marketAPI } = await import('../../api/marketplace.js');
const { getItemPrice } = await import('../../utils/market-data.js');
const { getProductionCost } = await import('../../utils/enhancement-pricing.js');
const { calculateNetworth, calculateItemValue, networthBaseValue, networthUnitValue } =
    await import('./networth-calculator.js');
const { default: networthCache } = await import('./networth-cache.js');

globalThis.window ??= globalThis;

const COTTON = '/items/cotton';
const CREDIT = '/items/red_guild_credit';
const THREAD = '/items/thread';
const SWORD = '/items/sword';

/** One market file: `{hrid: {level: {a, b, p, v}}}`, with the game's values beside it */
function market(marketData, values = {}) {
    marketAPI.marketData = marketData;
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion += 1;
    game.values = values;
    game.version += 1;
    marketValues.refreshMarketValues(Date.now() + 3600_000 * game.version);
}

const rangesOff = (off) => marketValues.adoptStoredRangeState(off, Date.now());

/** An hourly file as the client installs it, with what it teaches learned */
async function file(iso, marketData, values = {}) {
    vi.setSystemTime(new Date(iso));
    game.values = values;
    game.version += 1;
    marketValues.refreshMarketValues(Date.now() + 3600_000 * game.version);
    marketAPI._joinBands(marketValues);
    marketAPI.marketData = marketData;
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion += 1;
    await marketAPI._learnUsualPrices();
}

const cottonMarket = (a) => market({ [COTTON]: { 0: { a, b: 21, p: 52, v: 5_700_000 } } }, { [COTTON]: { 0: 26 } });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T16:06:00Z'));
    game.settings = {};
    game.characterItems = [{ itemHrid: COTTON, count: 10_000, itemLocationHrid: '/item_locations/inventory' }];
    game.listings = [];
    game.houseRooms = {};
    game.stored.clear();
    marketAPI.marketData = null;
    marketAPI._usualPrices = null;
    marketAPI._joinedBands = null;
    marketAPI.pricePatchs = {};
    game.itemDetailMap = {
        [COTTON]: {
            name: 'Cotton',
            isTradable: true,
            categoryHrid: '/item_categories/resource',
            guildCreditConversions: [{ creditItemHrid: CREDIT, itemCount: 10, creditCount: 1 }],
        },
        [THREAD]: { name: 'Thread', isTradable: true },
        [SWORD]: { name: 'Sword', isTradable: true, itemLevel: 1, enhancementCosts: [{ itemHrid: COTTON, count: 1 }] },
    };
    game.actionDetailMap = {
        '/actions/tailoring/thread': {
            type: '/action_types/tailoring',
            inputItems: [{ itemHrid: COTTON, count: 2 }],
            outputItems: [{ itemHrid: THREAD, count: 1 }],
        },
    };
    window.Toolasha = { Utils: { marketValues } };
    marketAPI.liveSourced = false;
    networthCache.clear();
    marketValues._resetMarketValues();
    rangesOff(true);
});

afterEach(() => {
    vi.useRealTimers();
    delete window.Toolasha;
});

describe('net worth and absurd sell offers', () => {
    // ask, the file's average, the game's value, level, what net worth reads the ask as
    test.each([
        ['far above both: the larger one', { ask: 1e8, paid: 52, value: 26 }, 52],
        ['the value is the larger one', { ask: 1e8, paid: 26, value: 52 }, 52],
        ['exactly 10 times above is kept', { ask: 520, paid: 52, value: 26 }, 520],
        ['just over is held', { ask: 521, paid: 52, value: 26 }, 52],
        ['only the average known', { ask: 521, paid: 52 }, 52],
        ['only the value known', { ask: 261, value: 26 }, 26],
        ['neither known', { ask: 1e8 }, 1e8],
        ['a buyer near the ask, a stale value: kept', { ask: 12_000, value: 1000, bid: 11_000 }, 12_000],
        ['held no lower than the buy offer', { ask: 1e8, value: 1000, bid: 11_000 }, 11_000],
        ['an enhanced level', { ask: 1e8, paid: 1000, value: 900, level: 7 }, 1000],
        ['the ranges on: the band does it', { ask: 1e8, paid: 52, value: 26, on: true }, null],
        ['another server’s price', { ask: 1e8, paid: 52, value: 26, foreign: true }, 1e8],
        ['price checks on: their tighter rule', { ask: 1e8, paid: 52, value: 26, checks: true }, null],
    ])('%s', (_name, { ask, paid, value, bid = 21, level = 0, on, foreign, checks }, expected) => {
        if (on) rangesOff(false);
        if (checks) game.settings.market_priceChecks = true;
        market(
            { [COTTON]: { [level]: { a: ask, b: bid, ...(paid ? { p: paid, v: 5_700_000 } : {}) } } },
            value ? { [COTTON]: { [level]: value } } : {}
        );
        marketAPI.liveSourced = Boolean(foreign);
        const read = () => marketAPI.getPrice(COTTON, level);
        const plain = read();
        const held = marketValues.withAbsurdAsksHeld(read);

        // Where another rule decides, this one adds nothing to it
        expect(held.ask).toBe(expected ?? plain.ask);
        expect(held.bid).toBe(plain.bid);
        expect(read()).toEqual(plain);
    });

    test('the cotton file: the total counts the usual price, every other reading the offer', async () => {
        cottonMarket(100_000_000);
        const read = () => [
            marketAPI.getPrice(COTTON).ask,
            getItemPrice(COTTON, { context: 'profit', side: 'sell', mode: 'ask' }),
            networthBaseValue(COTTON, 'ask').price,
        ];
        expect(read()).toEqual([1e8, 1e8, 1e8]);
        // A token is valued through the same function by the badges and the total: only the total holds it
        expect(networthBaseValue(CREDIT, 'ask').price).toBe(1e9);
        expect(networthUnitValue(CREDIT)).toBe(520);

        const data = await calculateNetworth();

        expect(data.totalNetworth).toBe(520_000);
        expect(data.currentAssets.inventory.breakdown[0]).toMatchObject({ itemHrid: COTTON, value: 520_000 });
        // The history's attribution values a unit the way the total did
        expect(networthUnitValue(COTTON)).toBe(52);
        expect(read()).toEqual([1e8, 1e8, 1e8]);
    });

    test('cached costs are not shared between net worth and the readers outside it', async () => {
        market(
            {
                [COTTON]: { 0: { a: 100_000_000, b: 21, p: 52, v: 5_700_000 } },
                [SWORD]: { 0: { a: 1000, b: 900 } },
            },
            { [COTTON]: { 0: 26 } }
        );
        game.characterItems = [{ itemHrid: THREAD, count: 3, itemLocationHrid: '/item_locations/inventory' }];
        const sword = () => calculateItemValue({ itemHrid: SWORD, enhancementLevel: 1, count: 1 });
        const productionCost = () => getProductionCost(THREAD);
        const absurd = productionCost();
        expect(absurd).toBeGreaterThan(1e8);

        // Net worth after a reader outside it, then a reader outside it after net worth
        expect(marketValues.withAbsurdAsksHeld(productionCost)).toBe(104);
        expect(productionCost()).toBe(absurd);
        expect((await calculateNetworth()).totalNetworth).toBe(312);
        // An entry a reader outside left (the badges share this cache) is not net worth's, and is not replaced
        networthCache.set(SWORD, 1, 7e9);
        const own = await sword();
        expect(own).toBeGreaterThan(1000);
        expect(own).toBeLessThan(100_000);
        expect(networthCache.get(SWORD, 1)).toBe(7e9);
    });
});

describe('what an item usually costs, remembered from the market files', () => {
    const CAKE = '/items/blueberry_cake';
    const YOGURT = '/items/orange_yogurt';
    const FAKE = 900_000_000_000;
    const hour = (i) => new Date(Date.parse('2026-12-29T00:06:00Z') + i * 3600_000).toISOString();
    const entry = ([a, b, p = 0, v = 0]) => ({ a: a ?? -1, b: b ?? -1, p, v });
    const heldAsk = (hrid = SWORD, level = 0, mode = 'ask') =>
        marketValues.withAbsurdAsksHeld(
            () => getItemPrice(hrid, { mode, enhancementLevel: level, marketQuote: true }) ?? null
        );

    test('the hours of the Blueberry Cake and Orange Yogurt offers: the house stays what it was', async () => {
        game.itemDetailMap[CAKE] = { name: 'Blueberry Cake', isTradable: true };
        game.itemDetailMap[YOGURT] = { name: 'Orange Yogurt', isTradable: true };
        game.houseRoomDetailMap = {
            '/house_rooms/kitchen': {
                name: 'Kitchen',
                upgradeCostsMap: {
                    1: [
                        { itemHrid: CAKE, count: 750 },
                        { itemHrid: YOGURT, count: 1500 },
                    ],
                },
            },
        };
        game.houseRooms = { '/house_rooms/kitchen': { houseRoomHrid: '/house_rooms/kitchen', level: 1 } };
        game.characterItems = [];
        // The file's hour, the cake's ask, bid, average and trades, the yogurt's
        const files = [
            ...[10, 11, 12, 13, 14, 15].map((h) => [`29T${h}`, [1295, 700, 1200, 900], [1490, 1100, 1300, 900]]),
            ['29T19', [null, 704, 50_750, 40], [1490, 1100, 1300, 900]],
            ['30T00', [900, 712, 900, 500], [1490, 1100, 1300, 900]],
            ['30T01', [896, 712, 900, 500], [1490, 1100, 1300, 900]],
            ['30T02', [1250, 712, 990, 500], [1490, 1100, 1300, 900]],
            ['30T03', [1240, 712, 990, 500], [1490, 1100, 1300, 900]],
            ['30T04', [null, 712, 1249, 9719], [1490, 1100, 1300, 900]],
            ['30T05', [null, 712], [1490, 1100, 1300, 900]],
            ['30T06', [FAKE, 712], [1490, 1100, 1300, 900]],
            ['30T07', [FAKE, 712, 1_706_359, 258], [1490, 1100, 1300, 900]],
            ['30T08', [2880, 712, 2880, 250], [null, 988, 7_568_926, 206]],
            ['30T09', [2880, 712, 2011, 417], [1490, 1100, 1300, 900]],
        ];
        for (const [at, cake, yogurt] of files) {
            await file(
                `2026-12-${at}:06:00Z`,
                { [CAKE]: { 0: entry(cake) }, [YOGURT]: { 0: entry(yogurt) } },
                { [CAKE]: { 0: 1204 }, [YOGURT]: { 0: 1300 } }
            );
            networthCache.clear();
            const house = (await calculateNetworth()).fixedAssets.houses.totalCost;
            expect(house, at).toBeGreaterThan(2_000_000);
            expect(house, at).toBeLessThan(5_000_000);
        }
    });

    // The files before (a count and one entry), the entry then read, the game's value, what the ask reads as
    const NORMAL = [1000, 700, 950, 90];
    test.each([
        ['both figures lifted, the offer far above them', [8, NORMAL], [FAKE, 700, 1.7e6, 258], 15.1e6, 1000],
        ['both lifted, the offer within 10 times of them', [8, NORMAL], [15.1e6, 700, 1.7e6, 258], 15.1e6, 1100],
        ['no offer, the average lifted', [8, NORMAL], [null, 700, 7.5e6, 206], 976, 1000],
        ['nobody bids', [8, NORMAL], [FAKE, null, 1.7e6, 258], null, 1000],
        ['a real buyer far above it', [8, NORMAL], [FAKE, 40_000, 1.7e6, 258], null, 40_000],
        ['a rise under 10 times is not held', [8, NORMAL], [9000, 700, 950, 90], 950, 9000],
        ['a dear +10 with lowball sales', [8, [5e7, 4e7, 5e7, 9], 10], [5.5e7, 4e6, 4e6, 9], 4e6, 5e7],
        ['too few files yet: the two figures', [5, NORMAL], [FAKE, 700, 1100, 258], 900, 1100],
        ['a fake offer from the first file on', [8, [FAKE, 700, 950, 90]], [FAKE, 700, 950, 90], 900, 950],
        [
            'price checks on: their tighter rule, from the usual price',
            [8, NORMAL],
            [FAKE, 700, 1.7e6, 258],
            15.1e6,
            1808,
            true,
        ],
        ['price checks on: a buyer real sales back', [8, NORMAL], [2e4, 18_000, 2e4, 90], 2e4, 18_000, true, 'bid'],
        ['price checks on: a planted one', [8, NORMAL], [FAKE, 2e5, 1.7e6, 258], 15.1e6, 1808, true, 'bid'],
    ])('%s', async (_name, [count, usual, level = 0], now, value, expected, checks = false, mode = 'ask') => {
        // The game's value before is near the price; an item without one has none
        const values = (figure) => (figure ? { [SWORD]: { [level]: figure } } : {});
        for (let i = 0; i < count; i += 1) {
            await file(hour(i), { [SWORD]: { [level]: entry(usual) } }, values(value && usual[2]));
        }
        game.settings.market_priceChecks = checks;
        await file(hour(count), { [SWORD]: { [level]: entry(now) } }, values(value));
        expect(heldAsk(SWORD, level, mode)).toBe(expected);
    });

    test('a lasting rise is followed, a fake that stands for days is not', async () => {
        const run = async (from, hours, item) => {
            for (let i = from; i < from + hours; i += 1) await file(hour(i), { [SWORD]: { 0: entry(item) } });
        };
        await run(0, 8, NORMAL);
        await run(8, 48, [FAKE, 700, 950, 90]);
        expect(heldAsk()).toBe(1000);
        await run(56, 7, [20_000, 18_000, 19_000, 90]);
        expect(heldAsk()).toBe(20_000);
        await run(63, 40, [20_000, 18_000, 19_000, 90]);
        await file(hour(103), { [SWORD]: { 0: entry([FAKE, 700, 950, 90]) } });
        expect(heldAsk()).toBe(20_000);
    });

    // What follows eight normal hours: [hour, entry], and what the last offer reads as
    const rare = (from, to, [ask, paid], every) =>
        Array.from({ length: to - from + 1 }, (_, i) => [from + i, [ask, 700, ...((i + 1) % every ? [] : [paid, 6])]]);
    test.each([
        ['a real rise is believed from its first sales, 12 hours in', rare(8, 19, [20_000, 20_000], 12), 20_000],
        [
            'one dear sale after two silent days',
            [
                [56, [9000, 700, 9000, 9]],
                [57, [FAKE, 700]],
            ],
            3138,
        ],
        ['a dip of five hours', [...rare(8, 12, [300, 300], 1), [13, [6000, 20, 6000, 9]]], 6000],
    ])('%s', async (_name, after, expected) => {
        for (let i = 0; i < 8; i += 1) await file(hour(i), { [SWORD]: { 0: entry(NORMAL) } });
        for (const [i, item] of after) await file(hour(i), { [SWORD]: { 0: entry(item) } });
        expect(heldAsk()).toBe(expected);
    });

    test('the worker is handed what the page counts, and the game’s own value is held the same way', async () => {
        const BAG = '/items/bag_of_10_cowbells';
        game.itemDetailMap[BAG] = { name: 'Bag of 10 Cowbells', isTradable: true };
        const both = (item) => ({ [SWORD]: { 0: entry(item) }, [BAG]: { 0: entry(item) } });
        const values = (figure) => ({ [SWORD]: { 0: figure }, [BAG]: { 0: figure } });
        for (let i = 0; i < 8; i += 1) await file(hour(i), both(NORMAL), values(950));
        await file(hour(8), both([null, 700, 7.5e6, 206]), values(7.5e6));
        // A level nobody lists goes to the worker, costed from the plain sword
        game.characterItems = [
            { itemHrid: SWORD, enhancementLevel: 1, count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        const page = () => networthUnitValue(SWORD);
        await calculateNetworth();
        expect([page(), game.workerPrices[`${SWORD}:0`]]).toEqual([1000, 1000]);

        game.settings.networth_valueSource = 'officialValue';
        game.settings.networth_includeCowbells = true;
        await calculateNetworth();
        expect([page(), game.workerPrices[`${SWORD}:0`]]).toEqual([1000, 1000]);
        expect(networthUnitValue('/items/cowbell')).toBe(100);

        // An enhanced piece takes the game's value through a path of its own, which the badges share
        const LEVEL = 13;
        game.settings.networth_highEnhancementUseCost = true;
        for (let i = 9; i < 17; i += 1) await file(hour(i), { [SWORD]: { [LEVEL]: entry(NORMAL) } });
        await file(hour(17), { [SWORD]: { [LEVEL]: entry(NORMAL) } }, { [SWORD]: { [LEVEL]: 7.5e6 } });
        expect(await calculateItemValue({ itemHrid: SWORD, enhancementLevel: LEVEL, count: 1 })).toBe(1000);
    });

    // The usual price is 1,000: the game's value, the best buy offer, and what the value counts as
    test.each([
        ['a real rise a buyer backs', 20_000, 18_000, 20_000],
        ['a buyer far below it', 7.5e6, 18_000, 18_000],
        ['a silly buy offer beside a normal value', 950, 1e9, 950],
        ['no buyer, only a lifted average', 50_000, null, 1000, 9000],
    ])('the game’s own value: %s', async (_name, value, bid, expected, paid) => {
        const BAG = '/items/bag_of_10_cowbells';
        const everywhere = (item) => ({ [SWORD]: { 0: entry(item), 13: entry(item) }, [BAG]: { 0: entry(item) } });
        for (let i = 0; i < 8; i += 1) await file(hour(i), everywhere(NORMAL));
        const values = { [SWORD]: { 0: value, 13: value }, [BAG]: { 0: value } };
        await file(hour(8), everywhere([null, bid, paid, paid && 90]), values);
        game.settings.networth_valueSource = 'officialValue';
        game.settings.networth_includeCowbells = true;
        game.settings.networth_highEnhancementUseCost = true;
        const enhanced = await calculateItemValue({ itemHrid: SWORD, enhancementLevel: 13, count: 1 });
        expect([networthUnitValue(SWORD), networthUnitValue('/items/cowbell') * 10, enhanced]).toEqual(
            Array(3).fill(expected)
        );
    });

    test('a file teaches once, whichever tab reads it, and live prices on the test server teach nothing', async () => {
        for (let i = 0; i < 3; i += 1) await file(hour(1), { [SWORD]: { 0: entry(NORMAL) } });
        marketAPI._usualPrices = null;
        await file(hour(1), { [SWORD]: { 0: entry(NORMAL) } });
        marketAPI.liveSourced = true;
        await file(hour(2), { [SWORD]: { 0: entry(NORMAL) } });
        const records = [...game.stored.values()].filter((record) => record.items);
        expect(records.map((record) => record.items[SWORD][0])).toEqual([
            [1000, 1, Date.parse('2026-12-29T01:00:00Z') / 3600_000],
        ]);
    });

    test('costs kept from before a new usual price are worked out again', async () => {
        for (let i = 0; i < 5; i += 1) await file(hour(i), { [SWORD]: { 0: entry(NORMAL) } });
        const { priceVersion } = marketAPI;
        // The sixth file is the one that settles it; the helper itself counts one
        await file(hour(5), { [SWORD]: { 0: entry(NORMAL) } });
        expect(marketAPI.priceVersion).toBe(priceVersion + 2);
        expect(marketAPI.changesSince(priceVersion + 1).keys).toContain(`${SWORD}:0`);
    });
});
