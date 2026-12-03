/**
 * Held copies as forced labyrinth armor in an all-fights run.
 *
 * A player held an Anchorbound Plate Legs ★ +10, worn by two of three loadouts, and the advisor offered the third
 * only a plain Anchorbound Plate Legs at an assumed +7, priced as a purchase. Loadouts reference items, so the held
 * ★ is a candidate for every loadout, and a held copy (★ or plain) is owned, not bought.
 *
 * Runs the real advisor and the real armor generator, with only the market and the simulator stood in for.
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

const state = vi.hoisted(() => ({ items: [], refinedTradable: true, tester: false, keep: true, winRate: null }));

const MAIN = '/equipment_types/main_hand';
const BODY = '/equipment_types/body';
const LEGS = '/equipment_types/legs';
const NATURE = '/damage_types/nature';
const TRIDENT = '/items/blooming_trident';
const KRAKEN_TUNIC = '/items/kraken_tunic';
const ROBE_TOP = '/items/royal_nature_robe_top';
const ROBE_BOTTOMS = '/items/royal_nature_robe_bottoms';
const ANCHOR_BODY = '/items/anchorbound_plate_body';
const ANCHOR_LEGS = '/items/anchorbound_plate_legs';
const ANCHOR_LEGS_R = '/items/anchorbound_plate_legs_refined';

const gear = (name, type, combatStats, extra = {}) => ({
    name,
    itemLevel: 95,
    isTradable: true,
    equipmentDetail: { type, combatStats },
    ...extra,
});
const itemDetailMap = () => ({
    [TRIDENT]: gear('Blooming Trident', MAIN, { magicDamage: 0.5, natureAmplify: 0.3, damageType: NATURE }),
    [KRAKEN_TUNIC]: gear('Kraken Tunic', BODY, { rangedDamage: 0.1 }),
    [ROBE_TOP]: gear('Royal Nature Robe Top', BODY, { natureAmplify: 0.12 }),
    [ROBE_BOTTOMS]: gear('Royal Nature Robe Bottoms', LEGS, { natureAmplify: 0.1 }),
    [ANCHOR_BODY]: gear('Anchorbound Plate Body', BODY, { armor: 50 }),
    [ANCHOR_LEGS]: gear('Anchorbound Plate Legs', LEGS, { armor: 40 }),
    '/items/sundering_crossbow': gear('Sundering Crossbow', MAIN, { rangedDamage: 0.4 }),
    '/items/cursed_bow': gear('Cursed Bow', '/equipment_types/two_hand', { rangedDamage: 0.6 }),
    // As the test server's game data has them: a bulwark carries no smash damage, only defensive damage
    '/items/griffin_bulwark': gear('Griffin Bulwark', '/equipment_types/two_hand', {
        attackInterval: 3600000000,
        defensiveDamage: 1.1,
    }),
    '/items/spiked_bulwark': {
        ...gear('Spiked Bulwark', '/equipment_types/two_hand', { attackInterval: 3600000000, defensiveDamage: 0.88 }),
        itemLevel: 85,
    },
    '/items/holy_bulwark': {
        ...gear('Holy Bulwark', '/equipment_types/two_hand', { attackInterval: 3600000000, defensiveDamage: 0.6 }),
        itemLevel: 70,
    },
    // The game leaves `isTradable` off untradable gear; both shapes are covered
    [ANCHOR_LEGS_R]: {
        ...gear('Anchorbound Plate Legs ★', LEGS, { armor: 55 }),
        isTradable: state.refinedTradable ? true : undefined,
    },
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.items,
        getInitClientData: () => ({ itemDetailMap: itemDetailMap() }),
        getItemDetails: (hrid) => itemDetailMap()[hrid],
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
        itemDetailMap: itemDetailMap(),
        abilityDetailMap: {},
        actionDetailMap: { '/actions/combat/fly': {} },
    })),
    calculateSimRevenue: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: () => [],
}));
// The legs decide the fight: the held ★ +10 clears most, a plain piece a little less, the robe bottoms least
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(async ({ playerDTOs, monsterHrid }) => {
        const legs = playerDTOs[0].equipment?.[LEGS];
        const winRate = state.winRate
            ? state.winRate(monsterHrid, legs)
            : legs?.hrid === ANCHOR_LEGS_R
              ? 0.8
              : legs?.hrid === ANCHOR_LEGS
                ? 0.5 + 0.01 * legs.enhancementLevel
                : 0.5;
        return { encounters: winRate * 1000, labyAttemptCount: 1000, experienceGained: {}, simulatedTime: 1 };
    }),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: { getCombatExperienceBonus: () => 0 } }));
vi.mock('./labyrinth-level-finder.js', () => ({ findMaxLabyrinthLevel: vi.fn(), defaultThreshold: () => 0.7 }));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => state.tester,
    testerGearPrice: () => (state.tester ? { price: 7_000_000, route: 'shop' } : null),
}));
vi.mock('./direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: () => 0,
    enhancementSweepParams: () => ({}),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ describeEnhancementSource: () => null }));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price,
    outputTaxRate: () => 0,
    resolveItemPrice: vi.fn((_hrid, options) => ({ price: options?.side === 'sell' ? 1_000_000 : 2_000_000 })),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: vi.fn(() => ({ ask: 5_000_000, bid: 1_000_000 })),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));

const advisor = await import('./upgrade-advisor.js');
const { compactCostLines } = await import('./cost-basis-text.js');
const { default: config } = await import('../../core/config.js');

const worn = (hrid, enhancementLevel = 0) => ({ hrid, enhancementLevel });
const fight = (name, body, legs) => ({
    monsterHrid: `/monsters/${name}`,
    monsterName: name,
    roomLevel: 50,
    loadoutName: `${name} loadout`,
    dto: { equipment: { [MAIN]: worn(TRIDENT, 10), [BODY]: body, [LEGS]: legs }, abilities: [] },
});
/** The reported shape: the ★ +10 legs in two loadouts, the robe bottoms in the third */
const reportedFights = () => [
    fight('mimic', worn(KRAKEN_TUNIC, 7), worn(ANCHOR_LEGS_R, 10)),
    fight('eye', worn(ROBE_TOP, 7), worn(ANCHOR_LEGS_R, 10)),
    fight('bat', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7)),
];
const run = (fights) =>
    advisor.runLabyrinthAllFightsAnalysis(
        {
            fights,
            crates: [],
            hours: 1,
            precision: null,
            communityBuffs: {},
            labyrinthCombatBuffs: [],
            modes: ['equipment'],
        },
        () => {}
    );
/** The row that only swaps the legs, to the given piece and level */
const legsOnly = (raw, hrid, level) =>
    raw.results.find(
        (row) =>
            Object.keys(row.candidate.addedSlots || {}).length === 1 &&
            row.candidate.addedSlots[LEGS]?.hrid === hrid &&
            row.candidate.addedSlots[LEGS]?.enhancementLevel === level
    );
const bag = (hrid, enhancementLevel) => ({
    itemHrid: hrid,
    enhancementLevel,
    count: 1,
    itemLocationHrid: '/item_locations/inventory',
});

let keepSpy;
beforeEach(() => {
    state.items = [];
    state.refinedTradable = true;
    state.tester = false;
    state.keep = true;
    state.winRate = null;
    const real = config.getSettingValue.bind(config);
    keepSpy = vi
        .spyOn(config, 'getSettingValue')
        .mockImplementation((key, fallback) => (key === 'labSim_keepReplacedGear' ? state.keep : real(key, fallback)));
});
afterEach(() => keepSpy.mockRestore());

describe('a held ★ piece another loadout wears', () => {
    test('is offered to the loadout that lacks it, at the level held, in place of the plain piece', async () => {
        // Not the loadout being worn right now, so the ★ sits in the bag
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const raw = await run(reportedFights());

        const star = legsOnly(raw, ANCHOR_LEGS_R, 10);
        expect(star).toBeDefined();
        // Reaches only the loadout without it: the other two already wear it at +10
        expect(star.fights.map((f) => f.applied)).toEqual([false, false, true]);
        expect(star.candidate.description).toBe('Royal Nature Robe Bottoms +7 → Anchorbound Plate Legs ★ +10');

        // No row proposes the plain legs at +7 while the ★ +10 is held: not alone, not in a pair
        expect(
            raw.results.some((row) =>
                Object.values(row.candidate.addedSlots || {}).some((piece) => piece.hrid === ANCHOR_LEGS)
            )
        ).toBe(false);
        // A body change paired with the held ★ is still offered
        expect(
            raw.results.some(
                (row) =>
                    row.candidate.addedSlots?.[BODY]?.hrid === ANCHOR_BODY &&
                    row.candidate.addedSlots?.[LEGS]?.hrid === ANCHOR_LEGS_R
            )
        ).toBe(true);
    });

    test('with no held ★, the plain +7 legs are still offered', async () => {
        const raw = await run(reportedFights().slice(2));
        expect(legsOnly(raw, ANCHOR_LEGS, 7)).toBeDefined();
    });

    test('a plain row never reaches a loadout wearing the better ★ copy', () => {
        const plainPair = {
            type: 'cross_slot',
            labArmor: true,
            slot: BODY,
            upgradeHrid: ANCHOR_BODY,
            upgradeLevel: 7,
            addedSlots: {
                [BODY]: { hrid: ANCHOR_BODY, enhancementLevel: 7 },
                [LEGS]: { hrid: ANCHOR_LEGS, enhancementLevel: 7 },
            },
            clearedSlots: [],
            removedItems: [],
        };
        const gameData = { itemDetailMap: itemDetailMap() };
        const [mimic, , bat] = reportedFights();
        expect(advisor.candidateAppliesToDTO(plainPair, mimic.dto, gameData)).toBe(false);
        expect(advisor.candidateAppliesToDTO(plainPair, bat.dto, gameData)).toBe(true);
    });

    test('is owned, not bought: no cost, and a breakdown that says so', async () => {
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const star = legsOnly(await run(reportedFights()), ANCHOR_LEGS_R, 10);

        expect(star.cost).toBe(0);
        expect(star.costDetail.buys).toHaveLength(1);
        expect(star.costDetail.buys[0]).toMatchObject({ hrid: ANCHOR_LEGS_R, enhancementLevel: 10, price: 0 });
        expect(star.costDetail.ladder).toMatchObject({ alreadyHeld: true, owned: true, fromLevel: 10, toLevel: 10 });
        expect(star.costDetail.ladder.claimed).toBeUndefined();
    });

    test('an untradable-shaped ★ is owned the same way', async () => {
        state.refinedTradable = false;
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const star = legsOnly(await run(reportedFights()), ANCHOR_LEGS_R, 10);
        expect(star.cost).toBe(0);
    });

    test('a ★ worn right now (not in the bag) is offered too', async () => {
        state.items = [{ ...bag(ANCHOR_LEGS_R, 10), itemLocationHrid: '/item_locations/legs' }];
        const star = legsOnly(await run(reportedFights()), ANCHOR_LEGS_R, 10);
        expect(star.cost).toBe(0);
        expect(star.fights.map((f) => f.applied)).toEqual([false, false, true]);
    });

    test('pairs the held ★ with a body piece, buying only the body', async () => {
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const raw = await run(reportedFights());
        const pair = raw.results.find(
            (row) =>
                row.candidate.addedSlots?.[BODY]?.hrid === ANCHOR_BODY &&
                row.candidate.addedSlots?.[LEGS]?.hrid === ANCHOR_LEGS_R
        );
        expect(pair).toBeDefined();
        const lines = Object.fromEntries(pair.costDetail.buys.map((line) => [line.hrid, line.price]));
        expect(lines[ANCHOR_LEGS_R]).toBe(0);
        expect(lines[ANCHOR_BODY]).toBeGreaterThan(0);
        expect(pair.cost).toBe(lines[ANCHOR_BODY]);
        // The owned line carries what the Save/Watch/Market buttons read to leave it out
        const starLine = pair.costDetail.buys.find((line) => line.hrid === ANCHOR_LEGS_R);
        expect(starLine.ladder).toMatchObject({ alreadyHeld: true, owned: true });
        // The owned piece does not make the bought body read as an enhance
        expect(pair.costDetail.source).toBe('market');
    });

    test('a held copy is owned even where the tester shop is a price source', async () => {
        state.tester = true;
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const star = legsOnly(await run(reportedFights()), ANCHOR_LEGS_R, 10);
        expect(star.cost).toBe(0);
        // A piece not held is still quoted by the shop
        state.items = [];
        expect(legsOnly(await run(reportedFights().slice(2)), ANCHOR_LEGS, 7).cost).toBe(7_000_000);
    });

    test('is never offered when no copy is held', async () => {
        const raw = await run([fight('bat', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7))]);
        expect(raw.results.some((row) => row.candidate.addedSlots?.[LEGS]?.hrid === ANCHOR_LEGS_R)).toBe(false);
        // The plain piece is still offered at the assumed +7, and bought
        expect(legsOnly(raw, ANCHOR_LEGS, 7).cost).toBeGreaterThan(0);
    });
});

describe('a held plain copy', () => {
    test('is offered at its own level and priced as owned, not as a purchase', async () => {
        state.items = [bag(ANCHOR_LEGS, 10)];
        const raw = await run([fight('bat', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7))]);

        expect(legsOnly(raw, ANCHOR_LEGS, 7)).toBeUndefined();
        const held = legsOnly(raw, ANCHOR_LEGS, 10);
        expect(held.cost).toBe(0);
        expect(held.costDetail.ladder).toMatchObject({ alreadyHeld: true, owned: true });
    });

    test('a party member is priced from no inventory: the piece is bought', async () => {
        state.items = [bag(ANCHOR_LEGS, 10)];
        const row = {
            type: 'cross_slot',
            labArmor: true,
            slot: LEGS,
            currentHrid: ROBE_BOTTOMS,
            currentLevel: 7,
            upgradeHrid: ANCHOR_LEGS,
            upgradeLevel: 10,
            addedSlots: { [LEGS]: { hrid: ANCHOR_LEGS, enhancementLevel: 10 } },
            clearedSlots: [],
            removedItems: [],
            keptItems: [worn(ROBE_BOTTOMS, 7)],
        };
        const gameData = { itemDetailMap: itemDetailMap() };
        expect(advisor.calculateUpgradeCost(row, gameData, true)).toBe(0);
        expect(advisor.calculateUpgradeCost(row, gameData, false)).toBeGreaterThan(0);
        // An ordinary swap (not forced gear) to the same held copy keeps its old pricing
        expect(advisor.calculateUpgradeCost({ ...row, labArmor: false }, gameData, true)).toBeGreaterThan(0);
    });
});

describe('a weapon from another line of the same style', () => {
    test('is generated and scored in the loadout it reaches', async () => {
        const crossbow = fight('fly', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7));
        crossbow.dto.equipment[MAIN] = worn('/items/sundering_crossbow', 10);
        const raw = await run([crossbow, fight('bat', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7))]);
        const bow = raw.results.find((row) => row.candidate.upgradeHrid === '/items/cursed_bow');
        expect(bow).toBeDefined();
        // Simmed in the crossbow loadout only, not in the trident one
        expect(bow.fights.map((f) => f.applied)).toEqual([true, false]);
        expect(Number.isFinite(bow.attemptsDelta)).toBe(true);
    });
});

describe('the breakdown of a forced pair with owned pieces', () => {
    const pairOf = (raw, bodyHrid, legsHrid) =>
        raw.results.find(
            (row) =>
                Object.keys(row.candidate.addedSlots || {}).length === 2 &&
                row.candidate.addedSlots[BODY]?.hrid === bodyHrid &&
                row.candidate.addedSlots[LEGS]?.hrid === legsHrid
        );
    const text = (row) => compactCostLines(row.costDetail).map((line) => line.text);

    test('one owned piece: buys the other, and names the owned one as yours', async () => {
        state.items = [bag(ANCHOR_LEGS_R, 10)];
        const pair = pairOf(await run(reportedFights()), ANCHOR_BODY, ANCHOR_LEGS_R);
        const [main] = text(pair);
        expect(main).toMatch(/^Market: buy /);
        expect(main).toContain('your Anchorbound Plate Legs ★ +10 (owned)');
        expect(main).toContain('Anchorbound Plate Body +7 for');
        expect(main).not.toContain('for 0');
    });

    test('every piece owned: nothing to buy, and neither built nor a market quote', async () => {
        state.items = [bag(ANCHOR_LEGS_R, 10), bag(ANCHOR_BODY, 8)];
        const pair = pairOf(await run(reportedFights()), ANCHOR_BODY, ANCHOR_LEGS_R);
        expect(pair.cost).toBe(0);
        expect(pair.costDetail.source).toBe('owned');
        const [main] = text(pair);
        expect(main).toBe(
            'You already own Anchorbound Plate Body +8 and Anchorbound Plate Legs ★ +10: nothing to buy.'
        );
    });
});

describe('a piece one row sells and another row wears for free (Keep gear off)', () => {
    // Loadout "mimic" wears the plain legs +10 and does better in the robe bottoms; loadout "bat" wears the robe
    // bottoms and does better in the plain legs. Row A sells the legs out of mimic, row C puts the same copy on bat
    const fights = () => [
        fight('mimic', worn(ROBE_TOP, 7), worn(ANCHOR_LEGS, 10)),
        fight('bat', worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7)),
    ];
    const rowsOf = (raw) => ({
        sells: raw.results.find(
            (row) =>
                Object.keys(row.candidate.addedSlots || {}).length === 1 &&
                row.candidate.addedSlots[LEGS]?.hrid === ROBE_BOTTOMS
        ),
        wears: legsOnly(raw, ANCHOR_LEGS, 10),
    });
    const prepare = async (mimicGain, batGain) => {
        state.keep = false;
        state.items = [bag(ANCHOR_LEGS, 10)];
        state.winRate = (monster, legs) => {
            if (monster === '/monsters/mimic') return legs?.hrid === ROBE_BOTTOMS ? 0.5 + mimicGain : 0.5;
            return legs?.hrid === ANCHOR_LEGS ? 0.5 + batGain : 0.5;
        };
        const raw = await run(fights());
        return { raw, ...rowsOf(raw) };
    };

    test('the shape: one row is credited the sale, the other prices the same copy as owned', async () => {
        const { sells, wears } = await prepare(0.2, 0.1);
        expect(sells.costDetail.credits.some((c) => c.hrid === ANCHOR_LEGS && c.price > 0)).toBe(true);
        expect(wears.costDetail.buys).toEqual([expect.objectContaining({ hrid: ANCHOR_LEGS, price: 0, owned: true })]);
    });

    test.each([
        ['the sale ranks first', 0.3, 0.1],
        ['the free wear ranks first', 0.1, 0.3],
    ])('a plan never takes both, whichever %s', async (_label, mimicGain, batGain) => {
        const { raw, sells, wears } = await prepare(mimicGain, batGain);
        const plan = advisor.planWithinBudget(raw.results, 1e12, {
            baselineFights: raw.baseline?.fights,
            includeUnmeasured: true,
        });
        const keys = plan.picks.map((pick) => advisor.candidateKey(pick));
        const both = keys.includes(advisor.candidateKey(sells)) && keys.includes(advisor.candidateKey(wears));
        expect(both).toBe(false);
        expect(keys.length).toBeGreaterThan(0);
    });

    test('pinning both is refused, saying why', async () => {
        const { raw, sells, wears } = await prepare(0.2, 0.2);
        const plan = advisor.planWithinBudget(raw.results, 1e12, {
            baselineFights: raw.baseline?.fights,
            includeUnmeasured: true,
            required: [advisor.candidateKey(sells), advisor.candidateKey(wears)],
        });
        expect(plan.picks).toEqual([]);
        expect(plan.blocked.map((b) => b.reason).join(' ')).toContain('sells a copy you hold that the other uses');
    });
});

describe('one weapon that is a step up for one loadout and a saving for another', () => {
    test('pools into two rows, each labeled for and reaching its own loadouts', async () => {
        const tank = (name, hrid) => {
            const f = fight(name, worn(ROBE_TOP, 7), worn(ROBE_BOTTOMS, 7));
            delete f.dto.equipment[MAIN];
            f.dto.equipment['/equipment_types/two_hand'] = worn(hrid, 10);
            return f;
        };
        const raw = await run([tank('holy', '/items/holy_bulwark'), tank('griffin', '/items/griffin_bulwark')]);
        const spiked = raw.results.filter((row) => row.candidate.upgradeHrid === '/items/spiked_bulwark');
        expect(spiked).toHaveLength(2);
        const saving = spiked.find((row) => row.candidate.saving);
        const step = spiked.find((row) => !row.candidate.saving);
        expect(saving.fights.map((f) => f.applied)).toEqual([false, true]);
        expect(step.fights.map((f) => f.applied)).toEqual([true, false]);
        expect(step.candidate.sidegrade).toBeUndefined();
    });
});
