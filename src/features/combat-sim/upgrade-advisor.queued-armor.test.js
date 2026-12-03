/**
 * Queued swaps that meet the generated forced-armor rows in an all-fights run: the queued row is priced the way
 * the generated one is (`labSim_keepReplacedGear`), and a generated pair that is only the queued piece plus
 * pieces already worn is not shown beside it.
 *
 * Runs the real advisor with only the market, the simulator and the armor generator stood in for.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('../profile/build-score-row.js', () => ({
    readOwnScore: () => null,
    ensureOwnScore: async () => null,
    ownProfileData: () => null,
    buildFingerprint: () => null,
    scorePricingStamp: () => '',
}));
vi.mock('../profile/score-calculator.js', () => ({ calculateCombatScore: async () => null }));
vi.mock('../../utils/enhancement-input-pricing.js', async () => {
    const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
    const via = (hrid) => {
        const price = resolveItemPrice(hrid, { side: 'buy', enhancementLevel: 0 })?.price;
        return price > 0
            ? { price, unpriced: false, estimated: false }
            : { price: null, unpriced: true, estimated: false };
    };
    return {
        priceMirror: () => via('/items/philosophers_mirror'),
        priceBase: (hrid) => via(hrid),
        priceAtLevel: (hrid) => via(hrid),
        getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
        perAttemptMaterialCost: () => ({ cost: 0, hasCost: false, hasMissingPrices: true }),
    };
});

const state = vi.hoisted(() => ({ sim: null, armor: [], keep: true }));

const BACK = '/equipment_types/back';
const BODY = '/equipment_types/body';
const LEGS = '/equipment_types/legs';
const MAIN = '/equipment_types/main_hand';
const SWORD = '/items/cheese_sword';
const OLD_CAPE = '/items/old_cape';
const CAPE = '/items/sinister_cape';
const TOP = '/items/royal_robe_top';
const BOTTOMS = '/items/royal_robe_bottoms';
const OLD_BOTTOMS = '/items/old_robe_bottoms';

const piece = (name, type, level = 80) => ({
    name,
    itemLevel: level,
    equipmentDetail: { type, combatStats: { slashDamage: 0.1 } },
});
const ITEM_DETAIL_MAP = {
    [SWORD]: piece('Cheese Sword', MAIN, 10),
    [OLD_CAPE]: piece('Old Cape', BACK, 90),
    [CAPE]: piece('Sinister Cape', BACK),
    [TOP]: piece('Royal Robe Top', BODY),
    [BOTTOMS]: piece('Royal Robe Bottoms', LEGS),
    [OLD_BOTTOMS]: piece('Old Robe Bottoms', LEGS, 90),
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: ITEM_DETAIL_MAP }),
        getCurrentCharacterId: () => 1,
        getGuildBuildingLevel: () => 0,
        getSkills: () => [],
        get characterData() {
            return { characterAbilities: [] };
        },
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: vi.fn(() => ({
        itemDetailMap: ITEM_DETAIL_MAP,
        abilityDetailMap: {},
        actionDetailMap: { '/actions/combat/fly': {} },
    })),
    calculateSimRevenue: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn((params) => state.sim(params)),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('./lab-armor-candidates.js', async (importOriginal) => ({
    ...(await importOriginal()),
    generateLabArmorCandidates: () => state.armor.map((candidate) => ({ ...candidate })),
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: { getCombatExperienceBonus: () => 0 } }));
vi.mock('./labyrinth-level-finder.js', () => ({ findMaxLabyrinthLevel: vi.fn(), defaultThreshold: () => 0.7 }));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
vi.mock('./direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: () => 0,
    enhancementSweepParams: () => ({}),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ describeEnhancementSource: () => null }));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price,
    outputTaxRate: () => 0,
    // Selling pays half of what buying costs, so crediting a resale is a different number from keeping the piece
    resolveItemPrice: vi.fn((_hrid, options) => ({ price: options?.side === 'sell' ? 1_000_000 : 2_000_000 })),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: vi.fn(() => ({ ask: 5_000_000, bid: 1_000_000 })),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));

const advisor = await import('./upgrade-advisor.js');
const { buildQueuedCombatCandidates } = await import('./lab-swap-check.js');
const { default: config } = await import('../../core/config.js');

const gameData = { itemDetailMap: ITEM_DETAIL_MAP, abilityDetailMap: {}, actionDetailMap: {} };
const worn = (hrid, enhancementLevel = 0) => ({ hrid, enhancementLevel });
const dto = (equipment) => ({ equipment: { [MAIN]: worn(SWORD), ...equipment }, abilities: [] });
const fight = (name, equipment) => ({
    monsterHrid: `/monsters/${name}`,
    monsterName: name,
    roomLevel: 50,
    dto: dto(equipment),
    loadoutName: `${name} loadout`,
});
const params = (fights, extra) => ({
    fights,
    crates: [],
    hours: 1,
    precision: null,
    communityBuffs: {},
    labyrinthCombatBuffs: [],
    modes: ['equipment'],
    ...extra,
});
const generatedCape = (removed) => ({
    type: 'cross_slot',
    labArmor: true,
    slot: BACK,
    currentHrid: OLD_CAPE,
    currentLevel: 0,
    upgradeHrid: CAPE,
    upgradeLevel: 0,
    addedSlots: { [BACK]: { hrid: CAPE, enhancementLevel: 0 } },
    clearedSlots: [],
    removedItems: removed,
    description: 'Old Cape → Sinister Cape',
});

const run = async (fights, queue, extra = {}) => {
    const built = queue.length ? buildQueuedCombatCandidates(queue, fights, gameData, true) : null;
    return advisor.runLabyrinthAllFightsAnalysis(
        params(fights, { extraCandidates: built?.candidates || [], ...extra }),
        () => {}
    );
};
const rowsFor = (raw, hrid) => raw.results.filter((row) => row.candidate.upgradeHrid === hrid);

let keepSpy;
beforeEach(() => {
    state.sim = async () => ({ encounters: 600, labyAttemptCount: 1000, experienceGained: {}, simulatedTime: 1 });
    state.armor = [];
    state.keep = true;
    const real = config.getSettingValue.bind(config);
    keepSpy = vi
        .spyOn(config, 'getSettingValue')
        .mockImplementation((key, fallback) => (key === 'labSim_keepReplacedGear' ? state.keep : real(key, fallback)));
});
afterEach(() => keepSpy.mockRestore());

describe('a queued item that is also a generated forced-armor row', () => {
    const fights = () => [fight('mimic', { [BACK]: worn(OLD_CAPE) })];

    test('is priced as the generated row is, with the replaced gear kept', async () => {
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const generated = rowsFor(await run(fights(), []), CAPE);
        const queued = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);

        expect(generated).toHaveLength(1);
        expect(queued).toHaveLength(1);
        expect(queued[0].candidate.checkedSwap).toBe(true);
        expect(queued[0].cost).toBe(generated[0].cost);
        expect(queued[0].candidate.keptItems).toEqual([worn(OLD_CAPE)]);
        expect(queued[0].candidate.removedItems).toEqual([]);
    });

    test('keeps the resale credit when the setting is off, as the generated row does', async () => {
        state.keep = false;
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const generated = rowsFor(await run(fights(), []), CAPE);
        const queued = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);

        expect(queued).toHaveLength(1);
        expect(queued[0].cost).toBe(generated[0].cost);
        expect(queued[0].candidate.removedItems).toEqual([worn(OLD_CAPE)]);
        // Crediting the old cape's resale is cheaper than keeping it
        state.keep = true;
        const kept = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);
        expect(kept[0].cost).toBeGreaterThan(queued[0].cost);
    });

    test('is priced the same with no generated row at all (Equipment off, or no such level generated)', async () => {
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const withRow = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);
        state.armor = [];
        const without = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);
        expect(without).toHaveLength(1);
        expect(without[0].cost).toBe(withRow[0].cost);
        expect(without[0].candidate.keptItems).toEqual([worn(OLD_CAPE)]);
        expect(without[0].candidate.removedItems).toEqual([]);
        // With the setting off it is the straight swap that sells the old piece, as Check prices it
        state.keep = false;
        const sold = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);
        expect(sold[0].cost).toBeLessThan(without[0].cost);
        expect(sold[0].candidate.removedItems).toEqual([worn(OLD_CAPE)]);
    });

    test('the pricing note says one thing: kept, never also sold', async () => {
        const [row] = rowsFor(await run(fights(), [{ hrid: CAPE, level: 0 }]), CAPE);
        const note = row.candidate.pricingNote;
        expect(note).not.toContain('less what the piece it replaces would sell for');
        expect(note).not.toContain('still worn by a loadout');
        expect(note.match(/resale is not credited/g)).toHaveLength(1);
    });

    test('the pieces an enhance route frees are kept too, not credited', async () => {
        const two = () => [fight('mimic', { [BACK]: worn(CAPE) }), fight('eye', { [BACK]: worn(OLD_CAPE) })];
        const queue = [{ hrid: CAPE, level: 3 }];
        state.keep = false;
        const credited = rowsFor(await run(two(), queue), CAPE).find((row) => row.candidate.checkedSwap);
        expect(credited.candidate.freedItems).toEqual([worn(OLD_CAPE)]);
        state.keep = true;
        const kept = rowsFor(await run(two(), queue), CAPE).find((row) => row.candidate.checkedSwap);
        expect(kept.candidate.freedItems).toEqual([]);
        expect(kept.candidate.keptItems).toEqual([worn(OLD_CAPE)]);
        // The source being enhanced stays an input the pricing can spend
        expect(kept.candidate.removedItems).toBeUndefined();
        expect(kept.cost).toBeGreaterThan(credited.cost);
    });

    test('a copy already worn stays free', async () => {
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const raw = await run(
            [fight('mimic', { [BACK]: worn(OLD_CAPE) }), fight('eye', { [BACK]: worn(CAPE) })],
            [{ hrid: CAPE, level: 0 }]
        );
        const queued = rowsFor(raw, CAPE).filter((row) => row.candidate.checkedSwap);
        expect(queued).toHaveLength(1);
        expect(queued[0].cost).toBe(0);
    });

    test('an empty queue leaves the generated row exactly as it was', async () => {
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const raw = await run(fights(), []);
        expect(rowsFor(raw, CAPE)[0].candidate.keptItems).toEqual([worn(OLD_CAPE)]);
    });
});

describe('a generated pair beside a queued single piece of it', () => {
    const generatedPair = () => ({
        type: 'cross_slot',
        labArmor: true,
        slot: BODY,
        currentHrid: null,
        currentLevel: 0,
        upgradeHrid: TOP,
        upgradeLevel: 0,
        addedSlots: { [BODY]: worn(TOP), [LEGS]: worn(BOTTOMS) },
        clearedSlots: [],
        removedItems: [],
        description: 'Royal Robe Top + Royal Robe Bottoms',
    });
    const queue = [{ hrid: TOP, level: 0 }];
    const rowsOf = (raw) => ({
        pairs: raw.results.filter((row) => Object.keys(row.candidate.addedSlots || {}).length === 2),
        queued: raw.results.filter((row) => row.candidate.checkedSwap && row.candidate.upgradeHrid === TOP),
    });

    test('with the other piece already worn the pair is the queued row and is not shown twice', async () => {
        state.armor = [generatedPair()];
        const fights = [fight('mimic', { [LEGS]: worn(BOTTOMS) })];
        // The control: without the queue the pair is a row of its own
        expect(rowsOf(await run(fights, [])).pairs).toHaveLength(1);

        const { pairs, queued } = rowsOf(await run(fights, queue));
        expect(queued).toHaveLength(1);
        expect(pairs).toHaveLength(0);
    });

    test('two fights that both wear the other piece still fold to the one row', async () => {
        state.armor = [generatedPair()];
        const fights = [
            fight('mimic', { [LEGS]: worn(BOTTOMS) }),
            fight('eye', { [LEGS]: worn(BOTTOMS), [BACK]: worn(OLD_CAPE) }),
        ];
        const { pairs, queued } = rowsOf(await run(fights, queue));
        expect(queued).toHaveLength(1);
        expect(pairs).toHaveLength(0);
    });

    test('a pair that really buys the second piece in some loadout stays', async () => {
        state.armor = [generatedPair()];
        const fights = [fight('mimic', { [LEGS]: worn(BOTTOMS) }), fight('eye', { [LEGS]: worn(OLD_BOTTOMS) })];
        const { pairs, queued } = rowsOf(await run(fights, queue));
        expect(queued).toHaveLength(1);
        expect(pairs).toHaveLength(1);
    });

    test('a pair that needs both pieces, and an empty queue, are untouched', async () => {
        state.armor = [generatedPair()];
        const fights = [fight('mimic', { [LEGS]: worn(OLD_BOTTOMS) })];
        expect(rowsOf(await run(fights, queue)).pairs).toHaveLength(1);
        expect(rowsOf(await run(fights, [])).pairs).toHaveLength(1);
    });

    test('a queued piece the pair does not hold leaves the pair alone', async () => {
        state.armor = [generatedPair()];
        const fights = [fight('mimic', { [LEGS]: worn(BOTTOMS) })];
        const raw = await run(fights, [{ hrid: CAPE, level: 0 }]);
        expect(rowsOf(raw).pairs).toHaveLength(1);
    });
});

describe('the Configure-fight run prices and folds queued armor the same way', () => {
    const single = async (equipment, queue, mode = 'equipment') => {
        const fights = [fight('mimic', equipment)];
        const built = queue.length ? buildQueuedCombatCandidates(queue, fights, gameData, true) : null;
        return advisor.runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [fights[0].dto],
                playerIndex: 0,
                monsterHrid: fights[0].monsterHrid,
                roomLevel: 50,
                crates: [],
                hours: 1,
                communityBuffs: {},
                upgradeMode: mode,
                extraCandidates: built?.candidates || [],
            },
            () => {}
        );
    };
    const generatedPair = () => ({
        type: 'cross_slot',
        labArmor: true,
        slot: BODY,
        currentHrid: null,
        currentLevel: 0,
        upgradeHrid: TOP,
        upgradeLevel: 0,
        addedSlots: { [BODY]: worn(TOP), [LEGS]: worn(BOTTOMS) },
        clearedSlots: [],
        removedItems: [],
        description: 'Royal Robe Top + Royal Robe Bottoms',
    });

    test('a queued cape keeps the replaced gear, as the generated row does', async () => {
        state.armor = [generatedCape([worn(OLD_CAPE)])];
        const generated = (await single({ [BACK]: worn(OLD_CAPE) }, [])).results.find(
            (row) => row.candidate.upgradeHrid === CAPE
        );
        const queued = (await single({ [BACK]: worn(OLD_CAPE) }, [{ hrid: CAPE, level: 0 }])).results.find(
            (row) => row.candidate.upgradeHrid === CAPE
        );
        expect(queued.candidate.checkedSwap).toBe(true);
        expect(queued.candidate.keptItems).toEqual([worn(OLD_CAPE)]);
        expect(queued.cost).toBe(generated.cost);
    });

    test('a generated pair that is only the queued piece plus a worn one is not shown beside it', async () => {
        state.armor = [generatedPair()];
        const worn1 = { [LEGS]: worn(BOTTOMS) };
        const rows = (raw) => ({
            pairs: raw.results.filter((row) => Object.keys(row.candidate.addedSlots || {}).length === 2),
            queued: raw.results.filter((row) => row.candidate.checkedSwap),
        });
        expect(rows(await single(worn1, [])).pairs).toHaveLength(1);
        const { pairs, queued } = rows(await single(worn1, [{ hrid: TOP, level: 0 }]));
        expect(queued).toHaveLength(1);
        expect(pairs).toHaveLength(0);
        // The legs piece not worn: the pair buys a second piece and stays
        const other = rows(await single({ [LEGS]: worn(OLD_BOTTOMS) }, [{ hrid: TOP, level: 0 }]));
        expect(other.pairs).toHaveLength(1);
    });
});
