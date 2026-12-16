/**
 * The Upgrade analysis on the test-server rules overlay, through the real `runUpgradeAnalysis` (only the
 * simulation, the market and the character are stood in for).
 *
 * Worst failure: a test-rules figure shown as live, or a step with an item that has no live price ranked as cheap.
 * Mild: a step left unranked. Every row below is built from the overlaid data and priced on the live market.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const market = vi.hoisted(() => ({
    /** hrid → { ask, bid }: the live order book; absent means unlisted */
    books: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getGuildBuildingLevel: () => 0,
        getInventory: () => [],
        getSkills: () => [],
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        characterData: { characterAbilities: [] },
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: vi.fn((cache) => cache),
    recomputeLevelGapDebuffs: vi.fn(),
    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(() => ({ totalRevenue: 0, itemRevenues: [] })),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: (buffs) => buffs,
}));
vi.mock('../../utils/guild-credit-pricing.js', () => ({
    buildGoldPerCredit: vi.fn(() => ({})),
    priceGuildCreditCosts: vi.fn(() => ({ lines: [], total: 0, unpriced: [] })),
}));
vi.mock('../guild/guild-token-value.js', () => ({
    explainGuildTokenValue: vi.fn(() => ({ gold: null, source: 'unknown' })),
    describeGuildTokenGold: vi.fn(() => null),
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({
    default: {
        getSkillingMetricsFromOverrides: () => null,
        computeSkillingClearWithParams: () => null,
        computeEnhancingClearWithParams: () => null,
        getCombatExperienceBonus: () => 0,
    },
}));
vi.mock('./labyrinth-level-finder.js', () => ({ findMaxLabyrinthLevel: vi.fn(), defaultThreshold: () => 0.7 }));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,
    resolveItemPrice: vi.fn(),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: vi.fn(),
}));
vi.mock('../../utils/enhancement-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateEnhancement: vi.fn(),
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: vi.fn(),
    getAutoDetectedParams: vi.fn(),
    getProRatesParams: vi.fn(),
    describeParamsSource: vi.fn(() => null),
}));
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
        priceBase: (hrid) => via(hrid),
        priceAtLevel: (hrid, level) => {
            if (!(level > 0)) return via(hrid);
            const ask = getItemPrices(hrid, level)?.ask;
            return ask > 0
                ? { price: ask, unpriced: false, estimated: false }
                : { price: null, unpriced: true, estimated: false };
        },
        getCheapestProtectionPrice: vi.fn(),
        perAttemptMaterialCost: vi.fn(),
    };
});
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    heldBookCount: vi.fn(() => 0),
    explainAbilityLevelUpCost: vi.fn(() => ({ total: 12_400, books: 1, bookPrice: 12_400 })),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
    },
}));

const {
    runUpgradeAnalysis,
    estimateUpgradeSims,
    testRulesUnpricedNames,
    testRulesCostDetailNames,
    assignScores,
    planWithinBudget,
    candidateKey,
} = await import('./upgrade-advisor.js');
const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
const { getItemPrices } = await import('../../utils/market-data.js');
const { runSimulation } = await import('./combat-sim-runner.js');
const { overlayFor } = await import('./test-rules.js');
const { buildTestRulesPatch } = await import('./test-rules-patch.js');

const MAIN_HAND = '/equipment_types/main_hand';
const MAPS = ['itemDetailMap', 'actionDetailMap', 'abilityDetailMap', 'houseRoomDetailMap'];
const sword = (name, itemLevel, slash, extra = {}) => ({
    name,
    isTradable: true,
    itemLevel,
    sortIndex: itemLevel,
    equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: slash } },
    ...extra,
});
const room = (name, costs) => ({
    hrid: name,
    name,
    sortIndex: 1,
    skillHrid: '/skills/foraging',
    upgradeCostsMap: costs,
    usableInAction: [],
    actionBuffs: [{ typeHrid: '/buff_types/gathering', flatBoost: 0.1 }],
    globalBuffs: [],
    capacityBuffs: [],
});

/** The live game's tables: two swords, two house rooms */
function liveData() {
    return {
        versionTimestamp: '2026-11-28T19:47:26Z',
        gameVersion: 'v1',
        actionDetailMap: {},
        itemDetailMap: {
            '/items/fine_sword': sword('Fine Sword', 50, 10),
            '/items/regal_sword': sword('Regal Sword', 60, 15),
            '/items/cheese': { name: 'Cheese', isTradable: true },
        },
        abilityDetailMap: {},
        houseRoomDetailMap: {
            '/house_rooms/dairy_barn': room('Dairy Barn', { 1: [{ itemHrid: '/items/coin', count: 100 }] }),
            '/house_rooms/forge': room('Forge', { 1: [{ itemHrid: '/items/cheese', count: 10 }] }),
        },
    };
}
/** The test server's: a sword only it has, and a Forge that now costs something else */
function testData() {
    const data = liveData();
    data.versionTimestamp = '2026-12-13T08:29:09Z';
    data.itemDetailMap['/items/taurus_slasher'] = sword('Taurus Slasher', 70, 25);
    data.houseRoomDetailMap['/house_rooms/forge'] = room('Forge', { 1: [{ itemHrid: '/items/cheese', count: 99 }] });
    return data;
}

function overlay({ live = liveData(), test = testData() } = {}) {
    const patch = buildTestRulesPatch(live, test, MAPS);
    const built = overlayFor(live, patch);
    expect(built.mismatch).toBeNull();
    return { overlay: built.overlay, live };
}

/** What buildGameDataPayload copies out of the data */
const payloadOf = (data) => ({
    itemDetailMap: data.itemDetailMap,
    actionDetailMap: data.actionDetailMap,
    abilityDetailMap: data.abilityDetailMap,
    houseRoomDetailMap: data.houseRoomDetailMap,
    ...(data.testRulesPreview ? { testRulesPreview: data.testRulesPreview } : {}),
});

const HOUR = 3600 * 1e9;

beforeEach(() => {
    market.books = {
        '/items/regal_sword:5': { ask: 10_000_000, bid: 9_000_000 },
        // A listing for a piece the live market cannot have: whatever reads it must not be believed
        '/items/taurus_slasher:5': { ask: 1_000, bid: 900 },
        '/items/fine_sword:5': { ask: 2_000_000, bid: 1_800_000 },
    };
    getItemPrices.mockImplementation((hrid, level = 0) => market.books[`${hrid}:${level}`] ?? null);
    resolveItemPrice.mockImplementation((hrid, { context, side = 'sell', enhancementLevel = 0 } = {}) => {
        if (hrid === '/items/coin') return { price: 1, custom: false, missing: false, estimated: false };
        if (hrid === '/items/cheese') return { price: 50, custom: false, missing: false, estimated: false };
        if (!(enhancementLevel > 0)) return { price: 0, custom: false, missing: true, estimated: false };
        const book = getItemPrices(hrid, enhancementLevel);
        const price = context === 'profit' && side === 'sell' ? book?.bid : book?.ask;
        return price > 0
            ? { price, custom: false, missing: false, estimated: false }
            : { price: 0, custom: false, missing: true, estimated: false };
    });
    runSimulation.mockReset();
    runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
        const main = playerDTOs[0].equipment[MAIN_HAND]?.hrid;
        const damage = main === '/items/taurus_slasher' ? 1500 : main === '/items/regal_sword' ? 1200 : 1000;
        return {
            simulatedTime: hours * HOUR,
            encounters: 5 * hours,
            deaths: {},
            totalDamageDealt: { '/players/me': damage * hours * 3600 },
            experienceGained: {},
        };
    });
});

function params(extra = {}) {
    return {
        playerDTOs: [
            {
                hrid: '/players/me',
                equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 5 } },
                abilities: [],
                houseRooms: {},
            },
        ],
        playerIndex: 0,
        selfHrid: '/players/me',
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 0,
        hours: 10,
        communityBuffs: {},
        upgradeModes: ['equipment', 'house'],
        ...extra,
    };
}
const rowFor = (results, upgradeHrid) =>
    results.results.find((r) => r.candidate.upgradeHrid === upgradeHrid && r.candidate.type === 'tier');
const houseRow = (results) => results.results.find((r) => r.candidate.type === 'house' && r.candidate.bundle);

describe('Upgrade analysis on the test-server rules overlay', () => {
    test('the baseline and every candidate run on the overlay, never the live tables', async () => {
        const { overlay: data } = overlay();
        const gameData = payloadOf(data);
        const out = await runUpgradeAnalysis(params(), null, { now: () => 0, gameData });
        expect(runSimulation.mock.calls.length).toBeGreaterThan(2);
        for (const [message] of runSimulation.mock.calls) {
            expect(message.gameData).toBe(gameData);
            expect(message.gameData.testRulesPreview).toBeTruthy();
        }
        expect(out.context.gameData).toBe(gameData);
        // The test-only sword is a candidate here, because the candidates came from the overlaid items
        expect(rowFor(out, '/items/taurus_slasher')).toBeTruthy();
    });

    test('a step with an item the live market cannot price is simulated and listed, unpriced, never cheap', async () => {
        const { overlay: data } = overlay();
        const out = await runUpgradeAnalysis(params(), null, { now: () => 0, gameData: payloadOf(data) });
        const test = rowFor(out, '/items/taurus_slasher');
        // A book exists for it in this fixture (the trap): the figure is not believed
        expect(test.cost).toBeNull();
        expect(test.costDetail).toMatchObject({ testRules: true, unpriced: ['Taurus Slasher'] });
        expect(test.costSource).toBeNull();
        // ...but its effect was measured
        expect(test.deltas.dps).toBeGreaterThan(0);
        // The live piece next to it keeps its price
        const live = rowFor(out, '/items/regal_sword');
        expect(Number.isFinite(live.cost)).toBe(true);
        expect(live.cost).toBeGreaterThan(0);
        expect(live.costDetail?.testRules).toBeUndefined();
    });

    test('an unpriced step stays out of the per-coin ranking and the budget plan', async () => {
        const { overlay: data } = overlay();
        const out = await runUpgradeAnalysis(params(), null, { now: () => 0, gameData: payloadOf(data) });
        assignScores(out.results);
        const test = rowFor(out, '/items/taurus_slasher');
        // Not a cheap row: no gold per point, no payback, no score
        expect(Object.values(test.goldPer).every((value) => !Number.isFinite(value))).toBe(true);
        expect(Number.isFinite(test.economics.paybackHours)).toBe(false);
        expect(test.score).toBe(0);
        expect(rowFor(out, '/items/regal_sword').score).toBeGreaterThan(0);
        const plan = planWithinBudget(out.results, 1e12, { includeUnmeasured: true });
        expect(plan.picks.map((p) => p.candidate.upgradeHrid)).not.toContain('/items/taurus_slasher');
        // Pinned by hand it is refused for want of a price, not bought as a free upgrade
        const pinned = planWithinBudget(out.results, 1e12, { required: new Set([candidateKey(test)]) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked[0]).toMatchObject({ kind: 'unpriced' });
    });

    test('a bundle that includes one room the test server repriced is unpriced as a whole, naming that room', async () => {
        const { overlay: data } = overlay();
        const gameData = payloadOf(data);
        const out = await runUpgradeAnalysis(params({ houseNonCombatBundle: true }), null, { now: () => 0, gameData });
        const bundle = houseRow(out);
        expect(bundle).toBeTruthy();
        // The Dairy Barn's own bill is the same on both servers; the Forge's is not, and the whole row is left
        // unpriced rather than showing the barn's bill as the bundle's
        expect(bundle.cost).toBeNull();
        expect(bundle.costDetail.unpriced).toEqual(['Forge']);
    });

    test('an item whose recipe changed on the test server is unpriced though it has a live price', async () => {
        const live = liveData();
        const test = testData();
        // Regal Sword is crafted from cheese on the test server only
        test.actionDetailMap['/actions/cheesesmithing/regal_sword'] = {
            hrid: '/actions/cheesesmithing/regal_sword',
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/cheese', count: 5 }],
            outputItems: [{ itemHrid: '/items/regal_sword', count: 1 }],
        };
        const { overlay: data } = overlay({ live, test });
        const out = await runUpgradeAnalysis(params(), null, { now: () => 0, gameData: payloadOf(data) });
        expect(rowFor(out, '/items/regal_sword').cost).toBeNull();
        expect(rowFor(out, '/items/regal_sword').costDetail.unpriced).toEqual(['Regal Sword']);
    });

    test('the overlay without its divergence list is read as everything differing, never as nothing', () => {
        const { overlay: data } = overlay();
        const bare = { ...payloadOf(data), testRulesPreview: { ...data.testRulesPreview } };
        const candidate = { type: 'tier', currentHrid: '/items/fine_sword', upgradeHrid: '/items/regal_sword' };
        expect(testRulesUnpricedNames(candidate, bare)).toEqual(['the test-server data']);
        // Live data has no preview: nothing is held back
        expect(testRulesUnpricedNames(candidate, payloadOf(liveData()))).toEqual([]);
    });

    test('free by design rows stay as they are: an order, a combat level, a scroll', () => {
        const { overlay: data } = overlay();
        const gd = payloadOf(data);
        for (const candidate of [
            { abilityOrder: true, type: 'ability_order' },
            { type: 'combat_level', upgradeHrid: '/items/taurus_slasher' },
            { type: 'scroll', upgradeHrid: '/items/taurus_slasher' },
        ]) {
            expect(testRulesUnpricedNames(candidate, gd)).toEqual([]);
        }
        // A drink is free to buy by design, but one only the test server has has no price to count against profit
        expect(testRulesUnpricedNames({ type: 'drink', upgradeHrid: '/items/taurus_slasher' }, gd)).toEqual([
            'Taurus Slasher',
        ]);
    });

    test('live rules are unchanged: the same step is priced from the book, with no marker', async () => {
        const live = liveData();
        // The same fixture as live data: the sword is simply an item the book lists
        live.itemDetailMap['/items/taurus_slasher'] = sword('Taurus Slasher', 70, 25);
        const out = await runUpgradeAnalysis(params(), null, { now: () => 0, gameData: payloadOf(live) });
        const row = rowFor(out, '/items/taurus_slasher');
        expect(Number.isFinite(row.cost)).toBe(true);
        expect(row.costDetail?.testRules).toBeUndefined();
        expect(out.context.gameData.testRulesPreview).toBeUndefined();
    });

    test('the up-front count reads the overlay: the sword only the test server has is one more simulation', () => {
        const { overlay: data, live } = overlay();
        const onTest = estimateUpgradeSims(params(), { gameData: payloadOf(data) });
        const onLive = estimateUpgradeSims(params(), { gameData: payloadOf(live) });
        expect(onTest).toBe(onLive + 1);
    });
});

describe('testRulesCostDetailNames: what a cost goes on to buy', () => {
    const gameData = (divergent) => {
        const overlay = {
            itemDetailMap: { '/items/taurus_core': { name: 'Taurus Core' }, '/items/ok': { name: 'Ok' } },
        };
        overlay.testRulesPreview = {};
        Object.defineProperty(overlay.testRulesPreview, 'costDivergent', { value: divergent, enumerable: false });
        return overlay;
    };
    const detail = {
        buys: [
            {
                hrid: '/items/ok',
                price: 5,
                ladder: { steps: [{ materials: [{ itemHrid: '/items/taurus_core', count: 2 }] }] },
            },
        ],
        credits: [],
    };

    test('a divergent material inside the ladder of a live-priced buy leaves the row unpriced', () => {
        expect(testRulesCostDetailNames(detail, gameData(new Set(['/items/taurus_core'])))).toEqual(['Taurus Core']);
    });

    test('a protection item, a refine input and a credit are read the same way; unaffected costs pass', () => {
        const gd = gameData(new Set(['/items/taurus_core']));
        expect(
            testRulesCostDetailNames(
                { buys: [{ hrid: '/items/ok', refineQuote: { inputs: ['/items/taurus_core'] } }] },
                gd
            )
        ).toEqual(['Taurus Core']);
        expect(testRulesCostDetailNames({ buys: [], credits: [{ hrid: '/items/taurus_core' }] }, gd)).toEqual([
            'Taurus Core',
        ]);
        expect(testRulesCostDetailNames({ buys: [{ hrid: '/items/ok' }], credits: [] }, gd)).toEqual([]);
        expect(testRulesCostDetailNames(detail, { itemDetailMap: {} })).toEqual([]);
    });
});
