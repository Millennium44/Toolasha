/**
 * Alchemy Lookup — the live path: the real `lookup()` over the instead-of-buying module's own
 * source index, bonus ranking, calculator-run cache and book-only prices. The calculator and the
 * market are the only stand-ins (as in alchemy-instead-of-buying.live.test.js).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({
    prices: {},
    marks: [],
    loaded: false,
    meaning: 'sell',
    owner: 'c1',
    /** The player lists what they sell, instead of selling to buyers */
    listing: false,
}));

const ESSENCE = '/items/goblin_essence';
const LEATHER = '/items/gobo_leather';
const BOOMSTICK = '/items/gobo_boomstick';
const SHOOTER = '/items/gobo_shooter';
const ALCHEMY_ESSENCE = '/items/alchemy_essence';
const UNPRICED = '/items/unpriced_thing';
const ORES = Array.from({ length: 12 }, (_, i) => `/items/ore_${String(i).padStart(2, '0')}`);

const ITEMS = vi.hoisted(() => ({}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => 0, getSettingValue: (id, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        currentCharacterId: 1,
        getCurrentCharacterId: () => world.owner,
        getInitClientData: () => ({ itemDetailMap: ITEMS, openableLootDropMap: {} }),
        getItemDetails: (hrid) => ITEMS[hrid] ?? null,
        getActionDrinkSlots: () => [],
        getInventory: () => [],
        getEquipment: () => new Map(),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { lastFetchTimestamp: 1, on: () => {}, off: () => {}, getPrice: (hrid) => world.prices[hrid] ?? null },
}));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        // 100 actions/hr, full success, no coin, catalyst or tea; every action rolls 10 alchemy essence an hour
        calculateCandidateResults: (actionType, itemHrid) => [
            {
                actionType,
                itemHrid,
                actionsPerHour: 100,
                successRate: 1,
                requirementCosts: [{ itemHrid, count: 1, price: 0 }],
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
                dropRevenues: [
                    ...(actionType === 'coinify' ? [{ itemHrid: '/items/coin', count: 50 }] : []),
                    { itemHrid: ALCHEMY_ESSENCE, isEssence: true, dropsPerHour: 10 },
                ],
            },
        ],
    },
}));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid, options) => {
        const entry = world.prices[hrid];
        const price = entry?.[options?.side === 'buy' || world.listing ? 'ask' : 'bid'];
        if (price == null) return { price: null, source: null, estimated: false };
        const source = entry.source ?? 'book';
        return { price, source, estimated: source === 'value' };
    },
    getPricingMode: (_context, side) => (side === 'buy' || world.listing ? 'ask' : 'bid'),
    withProfitPricingMode: (_mode, fn) => fn(),
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * 0.9,
    calculateActionsPerHour: () => 0,
    calculateTeaCostsPerHour: () => ({ totalCostPerHour: 0 }),
}));
// The saved keep list: its cache reads empty until load() has run for the character
vi.mock('./self-use-wanted.js', () => {
    const marked = (hrid) => world.loaded && world.marks.includes(hrid);
    return {
        default: {
            load: async () => {
                world.loaded = true;
                return [...world.marks];
            },
            isAlchemyOutput: (hrid) =>
                hrid === ALCHEMY_ESSENCE ||
                Object.values(ITEMS).some((d) =>
                    (d.alchemyDetail?.decomposeItems || []).some((o) => o.itemHrid === hrid)
                ),
        },
        isKeptForSelfUse: (hrid) => (world.meaning === 'sell' ? !marked(hrid) : marked(hrid)),
        keptSignature: () => `${world.meaning}|${world.marks.join(',')}`,
    };
});

const { default: alchemyLookup } = await import('./alchemy-lookup.js');
const { liveAlternatives, clearInsteadCache, BONUS_SOURCE_LIMIT } = await import('./alchemy-instead-of-buying.js');

beforeEach(() => {
    clearInsteadCache();
    for (const key of Object.keys(ITEMS)) delete ITEMS[key];
    Object.assign(ITEMS, {
        [ESSENCE]: { name: 'Goblin Essence' },
        [LEATHER]: { name: 'Gobo Leather' },
        [UNPRICED]: { name: 'Unpriced Thing' },
        [ALCHEMY_ESSENCE]: { name: 'Alchemy Essence' },
        [BOOMSTICK]: {
            name: 'Gobo Boomstick',
            itemLevel: 1,
            alchemyDetail: {
                decomposeItems: [
                    { itemHrid: ESSENCE, count: 10 },
                    { itemHrid: LEATHER, count: 2 },
                    { itemHrid: UNPRICED, count: 1 },
                ],
            },
        },
        // Priced only by an estimate: never a source anyone can buy at
        [SHOOTER]: {
            name: 'Gobo Shooter',
            itemLevel: 1,
            alchemyDetail: { decomposeItems: [{ itemHrid: ESSENCE, count: 20 }] },
        },
    });
    for (const [i, hrid] of ORES.entries()) {
        ITEMS[hrid] = { name: `Ore ${i}`, itemLevel: 10, sellPrice: 10, alchemyDetail: { isCoinifiable: true } };
    }
    world.prices = {
        [ESSENCE]: { ask: 300, bid: 280 },
        [LEATHER]: { ask: 100, bid: 90 },
        [BOOMSTICK]: { ask: 600, bid: 550 },
        [SHOOTER]: { ask: 100, bid: 90, source: 'value' },
        [ALCHEMY_ESSENCE]: { ask: 5000, bid: 4500 },
    };
    ORES.forEach((hrid, i) => {
        world.prices[hrid] = { ask: 100 + i * 10, bid: 90 };
    });
    world.marks = [];
    world.loaded = false;
    world.meaning = 'sell';
    world.owner = 'c1';
    world.listing = false;
});

describe('the live lookup', () => {
    test('a lookup with what-ifs leaves the tooltip line for the same item unchanged', async () => {
        const before = JSON.stringify(liveAlternatives(ESSENCE, new Set()).alternatives.map((a) => a.costPerUnit));
        const found = await alchemyLookup.lookup(ESSENCE, {
            want: 10,
            modeOf: (hrid) => (hrid === LEATHER ? 'ignore' : 'keep'),
        });
        expect(found.status).toBe('ok');
        const row = found.getIt.rows.find((r) => r.sourceHrid === BOOMSTICK);
        expect(row.ignored).toEqual([LEATHER]);
        const after = JSON.stringify(liveAlternatives(ESSENCE, new Set()).alternatives.map((a) => a.costPerUnit));
        expect(after).toBe(before);
    });

    test('a source priced only by an estimate is left out and counted', async () => {
        const found = await alchemyLookup.lookup(ESSENCE, { want: 1 });
        expect(found.getIt.rows.map((r) => r.sourceHrid)).toEqual([BOOMSTICK]);
        expect(found.getIt.unpricedSources).toBe(1);
        // An unpriced output is no price, never 0
        const line = found.getIt.rows[0].lines.find((l) => l.itemHrid === UNPRICED);
        expect(line.value).toBeNull();
        expect(found.getIt.rows[0].partlyUnpriced).toBe(true);
    });

    test('Alchemy Essence comes back from the bonus ranking, cut to the limit and marked so', async () => {
        const found = await alchemyLookup.lookup(ALCHEMY_ESSENCE, { want: 5 });
        expect(found.bonusSourceCount).toBeGreaterThan(BONUS_SOURCE_LIMIT);
        expect(found.getIt.truncated).toBe(true);
        expect(found.sourceCount).toBeLessThanOrEqual(BONUS_SOURCE_LIMIT);
        expect(found.getIt.rows.length).toBeGreaterThan(0);
        // The cheapest ores rank first
        expect(found.getIt.rows.some((r) => r.sourceHrid === ORES[0])).toBe(true);
        expect(found.getIt.rows.some((r) => r.sourceHrid === ORES[11])).toBe(false);
    });

    test('the what-ifs start from the saved list even before anything else loaded it', async () => {
        // Leather is marked: under the default "sell" meaning it is sold, everything else kept
        world.marks = [LEATHER];
        const found = await alchemyLookup.lookup(ESSENCE, { want: 1 });
        const lines = found.getIt.rows[0].lines;
        expect(lines.find((l) => l.itemHrid === LEATHER).kept).toBe(false);
        expect(alchemyLookup.initialModeOf(LEATHER)).toBe('sell');
        expect(alchemyLookup.initialModeOf(UNPRICED)).toBe('keep');
    });

    test('USE IT works the item itself out on its own actions', async () => {
        const found = await alchemyLookup.lookup(BOOMSTICK, { want: 1, heldOf: () => 2 });
        expect(found.useIt.ownBasis).toBe('held');
        expect(found.useIt.actions.map((a) => a.actionType)).toEqual(['decompose']);
        expect(found.useIt.actions[0].market).not.toBeNull();
        expect(found.getIt.rows).toEqual([]);
        expect(found.sourceCount).toBe(0);
    });

    test('a character change while the keep list loads drops the lookup', async () => {
        const pending = alchemyLookup.lookup(ESSENCE, { want: 1 });
        world.owner = 'c2';
        expect(await pending).toBeNull();
    });

    test('the Keep list rows: every alchemy output, unpriced as null', () => {
        const rows = alchemyLookup.keepListRows();
        const byHrid = Object.fromEntries(rows.map((row) => [row.hrid, row]));
        expect(Object.keys(byHrid).sort()).toEqual([ALCHEMY_ESSENCE, ESSENCE, LEATHER, UNPRICED].sort());
        expect(byHrid[ESSENCE].decomposeSources).toBe(2);
        expect(byHrid[ALCHEMY_ESSENCE].bonusDrop).toBe(true);
        expect(byHrid[UNPRICED].buy).toBeNull();
        expect(byHrid[UNPRICED].sell).toBeNull();
        expect(byHrid[LEATHER].sell).toBeCloseTo(81);
    });

    test('the item box finds names, starting matches first, and only items alchemy touches', () => {
        expect(alchemyLookup.searchItems('gob').map((r) => r.hrid)).toEqual([ESSENCE, BOOMSTICK, LEATHER, SHOOTER]);
        // "Unpriced Thing" is an output, so it counts; a name containing the text comes after
        expect(alchemyLookup.searchItems('thing').map((r) => r.hrid)).toEqual([UNPRICED]);
        expect(alchemyLookup.resolveItem('gobo boomstick')).toBe(BOOMSTICK);
        expect(alchemyLookup.resolveItem(BOOMSTICK)).toBe(BOOMSTICK);
        expect(alchemyLookup.resolveItem('nope')).toBeNull();
    });
});

describe('real buyers', () => {
    test('a lookup says whether somebody buys what an action makes, and sees an offer that came since', async () => {
        world.listing = true;
        world.prices[ESSENCE].bid = null;
        const decompose = async () =>
            (await alchemyLookup.lookup(BOOMSTICK, { want: 1, modeOf: () => 'sell' })).useIt.actions.find(
                (action) => action.actionType === 'decompose'
            ).market;
        const before = await decompose();
        // Leather's two at 90 and a tenth of an Alchemy Essence at 4,500
        expect(before.backed).toBe(false);
        expect(before.buyersPay).toBeCloseTo(630, 6);
        world.prices[ESSENCE].bid = 280;
        const after = await decompose();
        expect(after.backed).toBe(true);
        expect(after.netPerHour).toBe(before.netPerHour);
        world.listing = false;
        expect((await decompose()).backed).toBe(true);
    });
});
