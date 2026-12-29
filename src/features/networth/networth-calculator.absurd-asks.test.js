/**
 * Net worth ignores a sell offer more than 10 times above both what an item trades for and the game's value,
 * with price checks off and the game's ranges off. The real market API, value map and resolver are used, so the
 * price goes the way it does in game. The first case is the live server on 2026-12-29: Cotton listed at ask
 * 100,000,000 with bid 21 and an average paid of 52.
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
        isRestorePending: () => false,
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
        houseRoomDetailMap: {},
    });
    return {
        default: {
            on: () => {},
            off: () => {},
            getInitClientData: initData,
            getCombinedData: () => ({
                characterItems: game.characterItems,
                myMarketListings: game.listings,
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

const cottonMarket = (a) => market({ [COTTON]: { 0: { a, b: 21, p: 52, v: 5_700_000 } } }, { [COTTON]: { 0: 26 } });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T16:06:00Z'));
    game.settings = {};
    game.characterItems = [{ itemHrid: COTTON, count: 10_000, itemLocationHrid: '/item_locations/inventory' }];
    game.listings = [];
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
