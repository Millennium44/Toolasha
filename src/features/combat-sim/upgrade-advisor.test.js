/**
 * Tests for Upgrade Advisor candidate generation
 */

import { describe, test, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { readFileSync } from 'node:fs';
import { MARKET_TAX } from '../../utils/profit-constants.js';

const guild = vi.hoisted(() => ({
    /** buffHrid → detail, as initClientData.guildBuffDetailMap sends it */
    detailMap: {},
    /** shrineHrid → the level the guild has built it to */
    shrineLevels: {},
    /** Calls the advisor made to rebuild a combat buff array */
    applied: [],
}));

/** The books this character has read, which is what an ability swap is costed from */
const character = vi.hoisted(() => ({ characterAbilities: [] }));
// Items whose shared-rule base price is a partial crafting bill (a recipe input went unpriced)
const partialBase = vi.hoisted(() => new Set());

/**
 * What a guild token is worth, in gold. Null is the state a player is in when
 * neither the client nor their settings name a token→credit exchange rate, and
 * is what every test that is not about token pricing runs with.
 */
const token = vi.hoisted(() => ({ goldPerToken: null }));

/** Whether the character is Iron Cow, which pays no market sell tax on a resale */
const saleTax = vi.hoisted(() => ({ ironCow: false }));

/** What the character holds, worn and loose; empty unless a test says otherwise */
const held = vi.hoisted(() => ({ items: [] }));

/** The live character's skills (`dataManager.getSkills`); none unless a test says otherwise */
const liveSkills = vi.hoisted(() => ({ list: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getGuildBuildingLevel: (hrid) => guild.shrineLevels[hrid] || 0,
        // What the forced armor candidates read to price a piece at the level
        // you already own it at, and what merged skilling rows cap resale at
        getCurrentCharacterId: () => character.currentId,
        getInventory: () => held.items,
        // The live character's XP, which a combat level's grind time starts from when it is theirs
        getSkills: () => liveSkills.list,
        // Read by the shared params resolver, to ask whether the piece being costed could be
        // bought finished from anybody. Nothing in this suite is untradable, so the sweeps here
        // all run on whichever bench the simulator settings resolve to.
        getInitClientData: () => ({ itemDetailMap: {} }),
        // The same object throughout, so a test can put books in it
        characterData: character,
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    // Filled up front by the analysis; a test that cares about the snapshot gives it a body
    seedSimPriceCache: vi.fn((cache) => cache),
    recomputeLevelGapDebuffs: vi.fn(),

    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    // The synthesis itself is the adapter's business and is tested there; what
    // matters here is that the advisor asks for the right level and puts the
    // answer where the engine reads it
    getGuildBuffDetailMap: () => guild.detailMap,
    guildBuffMaxLevel: (detail) =>
        Math.max(
            0,
            ...Object.keys(detail?.levelCosts || {})
                .map(Number)
                .filter(Number.isFinite)
        ),
    applyGuildBuffLevel: (buffs, detail, level) => {
        guild.applied.push({ hrid: detail.hrid, level });
        return [{ typeHrid: detail.buffs[0].typeHrid, level }];
    },
}));
vi.mock('../../utils/guild-credit-pricing.js', () => ({
    buildGoldPerCredit: vi.fn(() => ({})),
    priceGuildCreditCosts: vi.fn((costs) => {
        const lines = (costs || []).map(({ itemHrid, count }) => ({
            itemHrid,
            name: itemHrid,
            count,
            goldEach: itemHrid === '/items/unpriced_credit' ? null : 100,
            gold: itemHrid === '/items/unpriced_credit' ? null : 100 * count,
        }));
        const unpriced = lines.filter((line) => line.gold === null).map((line) => line.name);
        return {
            lines,
            total: unpriced.length > 0 ? null : lines.reduce((sum, line) => sum + line.gold, 0),
            unpriced,
        };
    }),
}));
// The exchange chain itself (client rate → credit price → gold) is tested in
// guild-token-value.test.js; here only the one number it hands over matters
vi.mock('../guild/guild-token-value.js', () => {
    const valuation = () => ({
        gold: token.goldPerToken,
        creditsPerToken: 1,
        creditItemHrid: '/items/guild_credit_1',
        goldPerCredit: token.goldPerToken,
        source: token.goldPerToken ? 'client' : 'unknown',
        assumed: false,
        note: token.goldPerToken ? 'via credit exchange at 1 credit/token' : null,
    });
    return {
        explainGuildTokenValue: vi.fn(valuation),
        describeGuildTokenGold: vi.fn((tokens, _mode, options = {}) => {
            const rate = (options.valuation || valuation()).gold;
            if (!(tokens > 0) || !(rate > 0)) return null;
            return {
                gold: tokens * rate,
                text: `≈${tokens * rate}g via credit exchange`,
                title: 'priced through the guild shop exchange',
                valuation: options.valuation || valuation(),
            };
        }),
    };
});
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
const clearRate = vi.hoisted(() => ({
    /** Which skills the XP metric actually asked about */
    xpAskedFor: [],
    impl: {},
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({
    default: {
        getSkillingMetricsFromOverrides: (...args) => clearRate.impl.getSkillingMetricsFromOverrides?.(...args),
        computeSkillingClearWithParams: (...args) => clearRate.impl.computeSkillingClearWithParams?.(...args),
        computeEnhancingClearWithParams: (...args) => clearRate.impl.computeEnhancingClearWithParams?.(...args),
        combatRoomXpMultiplier: (...args) => clearRate.impl.combatRoomXpMultiplier?.(...args) ?? 1,
    },
}));
// The level finder is a binary search over simulations; these tests are about
// how many times the analysis reaches for it and what it does with the answer,
// not about the search itself (which has its own tests)
vi.mock('./labyrinth-level-finder.js', () => ({
    findMaxLabyrinthLevel: vi.fn(),
    defaultThreshold: () => 0.7,
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    // The 4% market sell tax a resale pays; `saleTax.ironCow` is the character the market never taxes
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - (saleTax.ironCow ? 0 : rate)),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - (saleTax.ironCow ? 0 : rate)),
    outputTaxRate: (rate = 0.04) => (saleTax.ironCow ? 0 : rate),
    resolveItemPrice: vi.fn(),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: vi.fn(),
}));
// Partial: the chain solve is stubbed so a test can say how many attempts a run
// takes, but the cost statistics the shared sweep reads off that solve are the
// real ones — stubbing them would test nothing
vi.mock('../../utils/enhancement-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateEnhancement: vi.fn(),
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: vi.fn(),
    getAutoDetectedParams: vi.fn(),
    getProRatesParams: vi.fn(),
    // Read by `describeEnhancementSource`, which names whose bench a sweep ran on
    describeParamsSource: vi.fn(() => null),
}));
// The enhancement pricing rules moved to utils so every bundle could share one
// copy; this file drives the advisor's use of them, not the rules themselves,
// which have their own suite in src/utils/enhancement-pricing.test.js and enhancement-input-pricing.test.js
vi.mock('../../utils/enhancement-input-pricing.js', async () => {
    // The advisor's mirror and base prices go through the shared rule; here they read the same
    // mocked resolver every other price in this file does, so each test keeps saying what they cost
    const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
    const { getItemPrices } = await import('../../utils/market-data.js');
    const via = (hrid) => {
        const price = resolveItemPrice(hrid, { side: 'buy', enhancementLevel: 0 })?.price;
        return price > 0
            ? { price, unpriced: false, estimated: false, partial: partialBase.has(hrid) }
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
    explainAbilityLevelUpCost: vi.fn(() => ({
        bookHrid: '/items/fireball',
        bookName: 'Fireball',
        books: 12.4,
        xpPerBook: 50,
        bookPrice: 1000,
        total: 12_400,
        learnBook: false,
    })),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));

const {
    generateCandidates,
    WEAPON_SAVING_SWAPS,
    meetsLevelRequirements,
    applyPathBootsSimLevel,
    addRefinedPathBootCandidates,
    runUpgradeAnalysis,
    estimateUpgradeSims,
    closeCallRows,
    resimCloseCallRows,
    RESIM_MAX_ROWS,
    RESIM_MIN_BUDGET_MS,
    applyCandidateToDTO,
    calculateUpgradeCost,
    findMatchingCharmForSkill,
    getMainTrainingSkills,
    getPrimaryTrainingSkill,
    primaryLevelsAlongside,
    runLabyrinthUpgradeAnalysis,
    runLabyrinthAllFightsAnalysis,
    labyrinthInertReason,
    runLabyrinthCombinationCheck,
    labAllFightsTrialBudget,
    matchingCostDetail,
    analysisConcurrency,
    ALL_FIGHTS_SIM_BUDGET,
    MIN_TRIAL_FRACTION,
    generateSkillingEquipmentCandidates,
    canMoveSkillingClearRate,
    runSkillingUpgradeAnalysis,
    priceMergedAcquisition,
    computeSkillingClearRatesFromEditor,
    generateLabyrinthBuffCandidates,
    generateLabyrinthBuffCandidatesFromEditor,
    generateGuildShrineCandidates,
    generateHouseCandidates,
    nonCombatHouseBundle,
    isNonCombatHouseRoom,
    houseRoomsOf,
    houseRoomAffectsCombat,
    houseRoomMovesWinRate,
    houseUpgradeMaterials,
    describeHouseScan,
    resolveCandidateModes,
    candidateAssignmentKey,
    candidateAppliesToDTO,
    applyToEquipment,
    attemptsNoise,
    rateDeltaNoisePct,
    significantDeltas,
    deathCountsDiffer,
    generateDrinkCandidates,
    drinkCapacity,
    abilitySlotUnlocks,
    slotWarnings,
    withLevelGapsFor,
    newlyUnpricedCosts,
    newlyEstimatedCosts,
    withUnknownCost,
    generateCommunityBuffCandidates,
    generateScrollCandidates,
    conflictKey,
    conflictKeys,
    planWithinBudget,
    candidateKey,
    confirmUpgradeBudgetPlan,
    valuePerMillion,
    goldPerPercent,
    replacedIn,
    widenReplacedDescription,
    heldCopyUse,
    withLoadoutClaims,
    explainUpgradeCost,
    computeEconomics,
    assignRankScores,
    assignScores,
    percentOfBest,
    RANK_PLACES,
    SCORE_METRICS,
    DEFAULT_SCORE_KEYS,
} = await import('./upgrade-advisor.js');
const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
const { getItemPrices } = await import('../../utils/market-data.js');
const { calculateEnhancement } = await import('../../utils/enhancement-calculator.js');
const { getCheapestProtectionPrice, perAttemptMaterialCost } = await import('../../utils/enhancement-input-pricing.js');
const { compactCostLines, noBuyersSentence } = await import('./cost-basis-text.js');
const { getEnhancingParams } = await import('../../utils/enhancement-config.js');
const { explainAbilityLevelUpCost, heldBookCount } = await import('../../utils/ability-cost-calculator.js');
const { runSimulation, plannedWorkerCount } = await import('./combat-sim-runner.js');
const { buildGameDataPayload, calculateSimRevenue, seedSimPriceCache } = await import('./combat-sim-adapter.js');
const { runLabyrinthSimulation } = await import('./combat-sim-runner.js');
const { findMaxLabyrinthLevel } = await import('./labyrinth-level-finder.js');
const { settingsGroups } = await import('../../core/settings-schema.js');
const config = (await import('../../core/config.js')).default;

// The advisor asks the shared pricing rule what one attempt's materials come to.
// Most tests here are not about that number, so give it a default they can ignore
// and let the ones that care override it.
// The same goes for the shared price lookup: the real one always answers with a
// `{ price }` object, so a bare `vi.fn()` returning undefined is a shape the
// callers are entitled not to guard against. Without a default here, a describe
// that does not price anything itself ("the materials behind a house level")
// only worked while some earlier test's `mockImplementation` was still
// installed, and threw on destructuring as soon as it ran first.
/**
 * `resolveItemPrice` as the conservative profit mode (the default) answers it: an enhanced level reads the
 * order book, the ask on a buy and the bid on a sale, and nothing has a production fallback above +0. A read
 * that names no context gets the ask on either side, as the real resolver gives it. A +0 read is `base`,
 * unpriced unless a test says otherwise.
 * @param {Object} [base] - What a +0 read returns
 * @returns {Function} An implementation for `resolveItemPrice`
 */
const conservativeBook =
    (base = { price: 0, custom: false, missing: true, estimated: false }) =>
    (hrid, { context, side = 'sell', enhancementLevel = 0 } = {}) => {
        if (!(enhancementLevel > 0)) return base;
        const book = getItemPrices(hrid, enhancementLevel);
        const price = context === 'profit' && side === 'sell' ? book?.bid : book?.ask;
        return price > 0
            ? { price, custom: false, missing: false, estimated: false }
            : { price: 0, custom: false, missing: true, estimated: false };
    };

beforeEach(() => {
    held.items = [];
    perAttemptMaterialCost.mockReturnValue({ cost: 0, hasCost: false, hasMissingPrices: true });
    resolveItemPrice.mockImplementation(conservativeBook());
});

const MAIN_HAND = '/equipment_types/main_hand';
const BACK = '/equipment_types/back';

describe('generateCandidates ability-swap pruning', () => {
    const gameData = {
        itemDetailMap: {
            '/items/fire_staff': {
                equipmentDetail: { type: MAIN_HAND, combatStats: { magicDamage: 1 } },
            },
        },
        abilityDetailMap: {
            '/abilities/smash': {
                name: 'Smash',
                isSpecialAbility: false,
                cooldownDuration: 5e9,
                abilityEffects: [{ combatStyleHrid: '/combat_styles/magic' }],
            },
            '/abilities/fireball': {
                name: 'Fireball',
                isSpecialAbility: false,
                cooldownDuration: 0,
                abilityEffects: [{ combatStyleHrid: '/combat_styles/magic' }],
            },
            '/abilities/water_strike': {
                name: 'Water Strike',
                isSpecialAbility: false,
                cooldownDuration: 0,
                abilityEffects: [{ combatStyleHrid: '/combat_styles/magic' }],
            },
            '/abilities/provoke': {
                name: 'Provoke',
                isSpecialAbility: false,
                cooldownDuration: 60e9,
                abilityEffects: [{ effectType: '/ability_effect_types/buff', buffs: [] }],
            },
            '/abilities/taunt': {
                name: 'Taunt',
                isSpecialAbility: false,
                cooldownDuration: 60e9,
                abilityEffects: [{ effectType: '/ability_effect_types/buff', buffs: [] }],
            },
            '/abilities/revive': {
                name: 'Revive',
                isSpecialAbility: false,
                cooldownDuration: 300e9,
                abilityEffects: [{ effectType: '/ability_effect_types/buff', buffs: [] }],
            },
        },
    };

    const candidates = (abilities, playerCount) =>
        generateCandidates(
            {
                equipment: { [MAIN_HAND]: { hrid: '/items/fire_staff' } },
                abilities,
            },
            gameData,
            'ability_swap',
            0,
            'increment',
            false,
            null,
            null,
            0,
            null,
            null,
            0,
            { playerCount }
        );

    test('solo runs omit threat and revive abilities that cannot affect one player', () => {
        const result = candidates([null, { hrid: '/abilities/smash', level: 10 }, null, null, null], 1);
        const offered = result.map((candidate) => candidate.upgradeHrid);
        expect(offered).not.toContain('/abilities/provoke');
        expect(offered).not.toContain('/abilities/taunt');
        expect(offered).not.toContain('/abilities/revive');
    });

    test('party runs retain threat and revive candidates', () => {
        const result = candidates([null, { hrid: '/abilities/smash', level: 10 }, null, null, null], 2);
        const offered = result.map((candidate) => candidate.upgradeHrid);
        expect(offered).toContain('/abilities/provoke');
        expect(offered).toContain('/abilities/taunt');
        expect(offered).toContain('/abilities/revive');
    });

    test('keeps a zero-cooldown replacement before another zero-cooldown ability', () => {
        const result = candidates(
            [null, { hrid: '/abilities/smash', level: 10 }, { hrid: '/abilities/water_strike', level: 10 }, null, null],
            1
        );
        const slotOne = result.filter((candidate) => candidate.slot === 'ability_1');
        // Ability evaluation is slot-ordered. Fireball in slot 1 can cast before
        // Water Strike in slot 2, and their default triggers/effects need not be
        // the same, so cooldown alone cannot prove this candidate is redundant.
        expect(slotOne.map((candidate) => candidate.upgradeHrid)).toContain('/abilities/fireball');
    });
});

function buildGameData() {
    return {
        actionDetailMap: {},
        itemDetailMap: {
            '/items/fine_sword': {
                name: 'Fine Sword',
                // Tradables carry `isTradable: true`; only capes and quivers lack it
                isTradable: true,
                itemLevel: 50,
                sortIndex: 1,
                equipmentDetail: {
                    type: MAIN_HAND,
                    combatStats: { slashDamage: 10 },
                },
            },
            '/items/regal_sword_refined': {
                name: 'Regal Sword (R)',
                // Tradables carry `isTradable: true`; only capes and quivers lack it
                isTradable: true,
                itemLevel: 60,
                sortIndex: 2,
                equipmentDetail: {
                    type: MAIN_HAND,
                    combatStats: { slashDamage: 15 },
                },
            },
            '/items/plain_cape': {
                name: 'Plain Cape',
                itemLevel: 50,
                sortIndex: 3,
                equipmentDetail: {
                    type: BACK,
                    combatStats: { slashDamage: 3 },
                },
            },
            '/items/grand_cape_refined': {
                name: 'Grand Cape (R)',
                itemLevel: 60,
                sortIndex: 4,
                equipmentDetail: {
                    type: BACK,
                    combatStats: { slashDamage: 5 },
                },
            },
        },
    };
}

function buildPlayer(hrid, enhancementLevel) {
    return {
        equipment: {
            [MAIN_HAND]: { hrid, enhancementLevel },
        },
    };
}

describe('generateCandidates equipment enhancement Steps', () => {
    const enh = (hrid, level, enhancementSteps) =>
        generateCandidates(
            buildPlayer(hrid, level),
            buildGameData(),
            'equipment',
            0,
            'increment',
            false,
            null,
            null,
            0,
            null,
            null,
            0,
            enhancementSteps === undefined ? {} : { enhancementSteps }
        ).filter((c) => c.type === 'enhancement');
    const levels = (candidates) => candidates.map((c) => c.upgradeLevel);

    test('the default is today: one row at the next breakpoint (+5 → +7 on a weapon)', () => {
        for (const steps of [undefined, 1, 0, '', NaN]) expect(levels(enh('/items/fine_sword', 5, steps))).toEqual([7]);
        expect(levels(enh('/items/fine_sword', 7))).toEqual([10]);
    });

    test('three steps walk the next three breakpoints from +5: +7, +10, +12, each labelled once', () => {
        const candidates = enh('/items/fine_sword', 5, 3);
        expect(levels(candidates)).toEqual([7, 10, 12]);
        expect(candidates.map((c) => c.description)).toEqual([
            'Fine Sword +5 → +7',
            'Fine Sword +5 → +10',
            'Fine Sword +5 → +12',
        ]);
        expect(new Set(candidates.map((c) => c.slot)).size).toBe(1);
    });

    test('steps start from the current level: +7 with two steps is +10 and +12', () => {
        expect(levels(enh('/items/fine_sword', 7, 2))).toEqual([10, 12]);
    });

    test('by level, three steps from +5 are +6, +7, +8 and the next breakpoint stays', () => {
        const byLevel = (level, steps) =>
            generateCandidates(
                buildPlayer('/items/fine_sword', level),
                buildGameData(),
                'equipment',
                0,
                'increment',
                false,
                null,
                null,
                0,
                null,
                null,
                0,
                { enhancementSteps: steps, enhancementStepKind: 'levels' }
            )
                .filter((c) => c.type === 'enhancement')
                .map((c) => c.upgradeLevel);
        expect(byLevel(5, 3)).toEqual([6, 7, 8]);
        expect(byLevel(7, 2)).toEqual([8, 9, 10]);
        expect(byLevel(18, 5)).toEqual([19, 20]);
    });

    test('never past the max enhancement level; a piece at the max offers nothing', () => {
        expect(levels(enh('/items/fine_sword', 18, 5))).toEqual([19, 20]);
        expect(enh('/items/fine_sword', 20, 5)).toEqual([]);
    });
});

describe('generateCandidates refined-equipment gating', () => {
    test('clamps refined recommendations below +10 up to +10', () => {
        const candidates = generateCandidates(buildPlayer('/items/fine_sword', 4), buildGameData(), 'equipment');

        // The refined tier upgrade is still suggested, but at +10 (refined items
        // cannot exist below +10). The clamp is exactly the case where the two
        // sides of the swap stop sharing a level, so the label must carry both:
        // one trailing "(+10)" would have quoted the new level for the sword
        // being handed in as well.
        const refinedTier = candidates.find((c) => c.type === 'tier' && c.upgradeHrid === '/items/regal_sword_refined');
        expect(refinedTier).toBeDefined();
        expect(refinedTier.upgradeLevel).toBe(10);
        expect(refinedTier.description).toBe('Fine Sword +4 → Regal Sword (R) +10');

        // The regular enhancement candidate on the current item is still present
        expect(candidates.some((c) => c.type === 'enhancement' && c.upgradeHrid === '/items/fine_sword')).toBe(true);
    });

    test('recommends refined gear at +10 and above', () => {
        const candidates = generateCandidates(buildPlayer('/items/fine_sword', 10), buildGameData(), 'equipment');

        const refinedTier = candidates.find((c) => c.type === 'tier' && c.upgradeHrid === '/items/regal_sword_refined');
        expect(refinedTier).toBeDefined();
        expect(refinedTier.upgradeLevel).toBe(10);
    });

    test('still generates enhancement candidates for an already-equipped refined item', () => {
        const candidates = generateCandidates(
            buildPlayer('/items/regal_sword_refined', 10),
            buildGameData(),
            'equipment'
        );

        const enhancement = candidates.find(
            (c) => c.type === 'enhancement' && c.upgradeHrid === '/items/regal_sword_refined'
        );
        expect(enhancement).toBeDefined();
        expect(enhancement.upgradeLevel).toBeGreaterThanOrEqual(10);
    });

    test('does not clamp refined capes — the back slot is exempt', () => {
        const player = {
            equipment: {
                [BACK]: { hrid: '/items/plain_cape', enhancementLevel: 4 },
            },
        };
        const candidates = generateCandidates(player, buildGameData(), 'equipment');

        const refinedCape = candidates.find((c) => c.type === 'tier' && c.upgradeHrid === '/items/grand_cape_refined');
        expect(refinedCape).toBeDefined();
        expect(refinedCape.upgradeLevel).toBe(4);
        expect(refinedCape.description).toBe('Plain Cape +4 → Grand Cape (R) +4');
    });

    test('equipped refined capes below +10 use the back breakpoints', () => {
        const player = {
            equipment: {
                [BACK]: { hrid: '/items/grand_cape_refined', enhancementLevel: 3 },
            },
        };
        const candidates = generateCandidates(player, buildGameData(), 'equipment');

        const enhancement = candidates.find(
            (c) => c.type === 'enhancement' && c.upgradeHrid === '/items/grand_cape_refined'
        );
        expect(enhancement).toBeDefined();
        // Next back-slot breakpoint after +3 is +5, not the refined table's +10
        expect(enhancement.upgradeLevel).toBe(5);
    });
});

describe('applyPathBootsSimLevel', () => {
    const swap = (upgradeHrid, upgradeLevel, extra = {}) => ({
        type: 'tier',
        currentHrid: '/items/centaur_boots',
        upgradeHrid,
        upgradeLevel,
        description: `Centaur Boots +10 → X (+${upgradeLevel})`,
        ...extra,
    });

    test('pins a base path boot to +7 when the worn piece is below +10', () => {
        const c = swap('/items/pathfinder_boots', 10, { currentLevel: 8 });
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(7);
        expect(c.description).toBe('Centaur Boots +10 → X (+7)');
    });

    test('recommends +10 when the worn boots are already +10 or higher', () => {
        const c = swap('/items/pathfinder_boots', 7, { currentLevel: 10 });
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(10);
        expect(c.description).toBe('Centaur Boots +10 → X (+10)');
    });

    test('raises a path boot below +7 up to +7 as well', () => {
        const c = swap('/items/pathbreaker_boots', 3, { currentLevel: 3 });
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(7);
    });

    test('a refined path boot lands at +7 when the worn piece is below +10', () => {
        const c = swap('/items/pathseeker_boots_refined', 10, { currentLevel: 7 });
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(7);
    });

    test('a refined path boot keeps +10 when the worn boots are +10 or higher', () => {
        const c = swap('/items/pathseeker_boots_refined', 10, { currentLevel: 12 });
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(10);
    });

    test('a refined path boot with a swapLabel redraws its description to +7', () => {
        const c = {
            type: 'tier',
            currentHrid: '/items/pathfinder_boots',
            currentLevel: 7,
            upgradeHrid: '/items/pathfinder_boots_refined',
            upgradeLevel: 10, // as left by the refined +10 clamp
            swapLabel: { from: 'Pathfinder Boots', to: ['Pathfinder Boots (R)'] },
            description: 'Pathfinder Boots +7 → Pathfinder Boots (R) +10',
        };
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(7);
        expect(c.description).toContain('Pathfinder Boots (R) +7');
    });

    test('leaves non-path-boot swaps alone', () => {
        const c = swap('/items/regal_sword_refined', 10);
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(10);
    });

    test('does not touch an enhancement candidate on an already-worn path boot', () => {
        const c = {
            type: 'enhancement',
            currentHrid: '/items/pathfinder_boots',
            upgradeHrid: '/items/pathfinder_boots',
            upgradeLevel: 12,
            description: 'Pathfinder Boots +10 → +12',
        };
        applyPathBootsSimLevel(c);
        expect(c.upgradeLevel).toBe(12);
    });
});

describe('addRefinedPathBootCandidates', () => {
    const gameData = {
        itemDetailMap: {
            '/items/pathfinder_boots_refined': { name: 'Pathfinder Boots (R)' },
            '/items/pathbreaker_boots_refined': { name: 'Pathbreaker Boots (R)' },
            '/items/pathseeker_boots_refined': { name: 'Pathseeker Boots (R)' },
        },
    };

    const baseCandidate = () => ({
        slot: '/equipment_types/feet',
        currentHrid: '/items/centaur_boots',
        currentLevel: 10,
        upgradeHrid: '/items/pathfinder_boots',
        upgradeLevel: 10,
        swapLabel: { from: 'Centaur Boots', to: ['Pathfinder Boots'] },
        description: 'Centaur Boots +10 → Pathfinder Boots +10',
        type: 'tier',
    });

    test('adds a refined sibling for a base path-boot swap', () => {
        const candidates = [baseCandidate()];
        addRefinedPathBootCandidates(candidates, gameData);
        expect(candidates).toHaveLength(2);
        const refined = candidates.find((c) => c.upgradeHrid === '/items/pathfinder_boots_refined');
        expect(refined).toBeDefined();
        expect(refined.currentHrid).toBe('/items/centaur_boots');
        expect(refined.swapLabel.to).toEqual(['Pathfinder Boots (R)']);
        expect(refined.type).toBe('tier');
    });

    test('the added refined sibling follows the worn level through the passes', () => {
        // baseCandidate wears +10, so the sibling it inherits from is recommended
        // at +10 (a +10 wearer would enhance the path boots to +10 too).
        const candidates = [baseCandidate()];
        addRefinedPathBootCandidates(candidates, gameData);
        candidates.forEach(applyPathBootsSimLevel);
        const refined = candidates.find((c) => c.upgradeHrid === '/items/pathfinder_boots_refined');
        expect(refined.upgradeLevel).toBe(10);
        expect(refined.description).toContain('Pathfinder Boots (R) +10');
    });

    test('the sibling normalizes to +7 when the worn boots are below +10', () => {
        const candidates = [{ ...baseCandidate(), currentLevel: 8 }];
        addRefinedPathBootCandidates(candidates, gameData);
        candidates.forEach(applyPathBootsSimLevel);
        const refined = candidates.find((c) => c.upgradeHrid === '/items/pathfinder_boots_refined');
        expect(refined.upgradeLevel).toBe(7);
        expect(refined.description).toContain('Pathfinder Boots (R) +7');
    });

    test('does not duplicate a refined swap that already exists for the same worn boot', () => {
        const candidates = [
            baseCandidate(),
            {
                slot: '/equipment_types/feet',
                currentHrid: '/items/centaur_boots',
                currentLevel: 10,
                upgradeHrid: '/items/pathfinder_boots_refined',
                upgradeLevel: 7,
                swapLabel: { from: 'Centaur Boots', to: ['Pathfinder Boots (R)'] },
                description: 'Centaur Boots +10 → Pathfinder Boots (R) +7',
                type: 'tier',
            },
        ];
        addRefinedPathBootCandidates(candidates, gameData);
        const refined = candidates.filter((c) => c.upgradeHrid === '/items/pathfinder_boots_refined');
        expect(refined).toHaveLength(1);
    });

    test('leaves non-path-boot candidates alone', () => {
        const candidates = [
            {
                slot: '/equipment_types/feet',
                currentHrid: '/items/centaur_boots',
                currentLevel: 10,
                upgradeHrid: '/items/collectors_boots',
                upgradeLevel: 10,
                type: 'tier',
            },
        ];
        addRefinedPathBootCandidates(candidates, gameData);
        expect(candidates).toHaveLength(1);
    });

    test('skips a base path boot whose refined form is absent from game data', () => {
        const candidates = [baseCandidate()];
        addRefinedPathBootCandidates(candidates, { itemDetailMap: {} });
        expect(candidates).toHaveLength(1);
    });
});

describe('generateCandidates combat_level mode', () => {
    test('generates one +N candidate per style-relevant combat skill', () => {
        const player = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            staminaLevel: 90,
            intelligenceLevel: 95,
            attackLevel: 100,
            meleeLevel: 100,
            defenseLevel: 88,
            rangedLevel: 110,
            magicLevel: 70,
        };
        const candidates = generateCandidates(player, buildGameData(), 'combat_level', 5);

        // Melee weapon → Ranged and Magic are irrelevant and excluded
        expect(candidates.map((c) => c.skillKey)).toEqual([
            'staminaLevel',
            'intelligenceLevel',
            'attackLevel',
            'meleeLevel',
            'defenseLevel',
        ]);
        const melee = candidates.find((c) => c.skillKey === 'meleeLevel');
        expect(melee.currentLevel).toBe(100);
        expect(melee.upgradeLevel).toBe(105);
        expect(melee.description).toBe('Melee 100 → 105');
        expect(candidates.every((c) => c.type === 'combat_level')).toBe(true);
    });

    test('ranged weapons exclude the melee and magic skills', () => {
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_bow'] = {
            name: 'Fine Bow',
            itemLevel: 50,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { rangedDamage: 12 } },
        };
        const player = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/fine_bow', enhancementLevel: 0 } },
            staminaLevel: 90,
            intelligenceLevel: 90,
            attackLevel: 90,
            meleeLevel: 90,
            defenseLevel: 90,
            rangedLevel: 90,
            magicLevel: 90,
        };
        const candidates = generateCandidates(player, gameData, 'combat_level', 5);

        // Attack stays — it trains under every style via the XP split
        expect(candidates.map((c) => c.skillKey)).toEqual([
            'staminaLevel',
            'intelligenceLevel',
            'attackLevel',
            'defenseLevel',
            'rangedLevel',
        ]);
    });

    test('magic weapons exclude the melee and ranged skills', () => {
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_staff'] = {
            name: 'Fine Staff',
            itemLevel: 50,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { magicDamage: 12 } },
        };
        const player = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/fine_staff', enhancementLevel: 0 } },
            staminaLevel: 90,
            intelligenceLevel: 90,
            attackLevel: 90,
            meleeLevel: 90,
            defenseLevel: 90,
            rangedLevel: 90,
            magicLevel: 90,
        };
        const candidates = generateCandidates(player, gameData, 'combat_level', 5);

        // Melee and Ranged are excluded for magic weapons; Attack stays
        expect(candidates.map((c) => c.skillKey)).toEqual([
            'staminaLevel',
            'intelligenceLevel',
            'attackLevel',
            'defenseLevel',
            'magicLevel',
        ]);
    });

    test('defaults the boost to 5 and combat level costs are null', () => {
        const player = { equipment: {}, staminaLevel: 50 };
        const candidates = generateCandidates(player, buildGameData(), 'combat_level', 0);

        const stamina = candidates.find((c) => c.skillKey === 'staminaLevel');
        expect(stamina.upgradeLevel).toBe(55);
        expect(calculateUpgradeCost(stamina, buildGameData())).toBeNull();
        // Unarmed counts as melee — Ranged and Magic are excluded here too
        expect(candidates.some((c) => c.skillKey === 'rangedLevel' || c.skillKey === 'magicLevel')).toBe(false);
    });

    test('per-skill target levels override the uniform boost', () => {
        const player = { equipment: {}, staminaLevel: 50, attackLevel: 100, defenseLevel: 80 };
        const targets = { staminaLevel: 60, attackLevel: 90, defenseLevel: 85 };
        const candidates = generateCandidates(player, buildGameData(), 'combat_level', 5, 'increment', false, targets);

        // attack target (90) is below current (100) → skipped; others use targets
        expect(candidates.find((c) => c.skillKey === 'attackLevel')).toBeUndefined();
        expect(candidates.find((c) => c.skillKey === 'staminaLevel').upgradeLevel).toBe(60);
        expect(candidates.find((c) => c.skillKey === 'defenseLevel').upgradeLevel).toBe(85);
        // skills without a target entry are skipped too
        expect(candidates.find((c) => c.skillKey === 'magicLevel')).toBeUndefined();
    });
});

describe('generateCandidates ability_level targets', () => {
    test('per-ability target levels override the uniform increment', () => {
        const gameData = buildGameData();
        gameData.abilityDetailMap = {
            '/abilities/cleave': { name: 'Cleave' },
            '/abilities/insanity': { name: 'Insanity' },
        };
        const player = {
            equipment: {},
            abilities: [
                { hrid: '/abilities/cleave', level: 60 },
                { hrid: '/abilities/insanity', level: 20 },
            ],
        };
        const targets = { '/abilities/insanity': 25 };
        const candidates = generateCandidates(player, gameData, 'ability_level', 5, 'increment', false, null, targets);

        // Only the targeted ability produces a candidate, at its target level;
        // Cleave has no entry and is skipped
        expect(candidates).toHaveLength(1);
        expect(candidates[0].upgradeHrid).toBe('/abilities/insanity');
        expect(candidates[0].upgradeLevel).toBe(25);
        expect(candidates[0].description).toBe('Insanity Lv20 → Lv25');
    });

    test('a target at or below the current level skips the ability', () => {
        const gameData = buildGameData();
        gameData.abilityDetailMap = { '/abilities/cleave': { name: 'Cleave' } };
        const player = { equipment: {}, abilities: [{ hrid: '/abilities/cleave', level: 60 }] };
        const candidates = generateCandidates(player, gameData, 'ability_level', 5, 'increment', false, null, {
            '/abilities/cleave': 55,
        });
        expect(candidates).toHaveLength(0);
    });
});

describe('generateCandidates ability_level next_multiple', () => {
    const NAMES = {
        '/abilities/fierce_aura': 'Fierce Aura',
        '/abilities/frenzy': 'Frenzy',
        '/abilities/berserk': 'Berserk',
        '/abilities/puncture': 'Puncture',
        '/abilities/penetrating_strike': 'Penetrating Strike',
        '/abilities/cleave': 'Cleave',
    };
    const run = (levels, step, type = 'next_multiple', targets = null) => {
        const gameData = buildGameData();
        gameData.abilityDetailMap = Object.fromEntries(Object.entries(NAMES).map(([hrid, name]) => [hrid, { name }]));
        const player = {
            equipment: {},
            abilities: levels.map((entry) => (entry ? { hrid: entry[0], level: entry[1] } : null)),
        };
        return generateCandidates(player, gameData, 'ability_level', step, type, false, null, targets);
    };
    const pairs = (candidates) => candidates.map((c) => [c.currentLevel, c.upgradeLevel]);

    test("the maintainer's hand-typed targets: 42, 61, 66, 70, 75 go to 45, 65, 70, 75, 80", () => {
        const candidates = run(
            [
                ['/abilities/fierce_aura', 42],
                ['/abilities/frenzy', 61],
                ['/abilities/berserk', 66],
                ['/abilities/puncture', 70],
                ['/abilities/penetrating_strike', 75],
            ],
            5
        );
        expect(pairs(candidates)).toEqual([
            [42, 45],
            [61, 65],
            [66, 70],
            [70, 75],
            [75, 80],
        ]);
        expect(candidates[3].description).toBe('Puncture Lv70 → Lv75');
    });

    test('levels 1 and 0 go to the first multiple', () => {
        const levels = [
            ['/abilities/frenzy', 1],
            ['/abilities/cleave', 0],
        ];
        expect(pairs(run(levels, 5))).toEqual([
            [1, 5],
            [0, 5],
        ]);
    });

    test('at the cap nothing is offered; one below goes to the cap; a step past the cap is cut to it', () => {
        expect(run([['/abilities/frenzy', 200]], 5)).toEqual([]);
        expect(pairs(run([['/abilities/frenzy', 199]], 5))).toEqual([[199, 200]]);
        expect(pairs(run([['/abilities/frenzy', 198]], 5))).toEqual([[198, 200]]);
        expect(pairs(run([['/abilities/frenzy', 195]], 10))).toEqual([[195, 200]]);
    });

    test('step 10 and step 1', () => {
        const levels = [
            ['/abilities/frenzy', 70],
            ['/abilities/berserk', 66],
        ];
        expect(pairs(run(levels, 10))).toEqual([
            [70, 80],
            [66, 70],
        ]);
        expect(pairs(run(levels, 1))).toEqual([
            [70, 71],
            [66, 67],
        ]);
    });

    test('a blank, zero, negative or NaN step does what +Levels does: falls back to 5; a fraction truncates', () => {
        for (const step of [0, -3, NaN, undefined, null]) {
            expect(pairs(run([['/abilities/frenzy', 70]], step))).toEqual([[70, 75]]);
        }
        expect(pairs(run([['/abilities/frenzy', 70]], 10.9))).toEqual([[70, 80]]);
    });

    test('the same ability in two slots gets a candidate per slot, each from its own level', () => {
        const candidates = run(
            [
                ['/abilities/frenzy', 61],
                ['/abilities/frenzy', 70],
            ],
            5
        );
        expect(pairs(candidates)).toEqual([
            [61, 65],
            [70, 75],
        ]);
        expect(candidates.map((c) => c.slot)).toEqual(['ability_0', 'ability_1']);
    });

    test('an empty slot and an ability the player has not equipped produce nothing', () => {
        const candidates = run([null, ['/abilities/frenzy', 61]], 5);
        expect(candidates.map((c) => c.upgradeHrid)).toEqual(['/abilities/frenzy']);
        expect(run([null], 5)).toEqual([]);
    });

    test('an open Targets row still takes priority over the step', () => {
        const candidates = run(
            [
                ['/abilities/frenzy', 61],
                ['/abilities/berserk', 66],
            ],
            5,
            'next_multiple',
            { '/abilities/berserk': 90 }
        );
        expect(pairs(candidates)).toEqual([[66, 90]]);
    });

    test('the other two modes are unchanged', () => {
        expect(pairs(run([['/abilities/frenzy', 70]], 5, 'increment'))).toEqual([[70, 75]]);
        expect(pairs(run([['/abilities/frenzy', 66]], 5, 'increment'))).toEqual([[66, 71]]);
        expect(pairs(run([['/abilities/frenzy', 66]], 80, 'target'))).toEqual([[66, 80]]);
    });
});

describe('generateCandidates ability_level steps', () => {
    const gen = (levels, size, type, steps, targets = null) => {
        const gameData = buildGameData();
        gameData.abilityDetailMap = Object.fromEntries(
            ['frenzy', 'puncture'].map((k) => [`/abilities/${k}`, { name: k[0].toUpperCase() + k.slice(1) }])
        );
        const player = {
            equipment: {},
            abilities: levels.map((e) => (e ? { hrid: `/abilities/${e[0]}`, level: e[1] } : null)),
        };
        return generateCandidates(
            player,
            gameData,
            'ability_level',
            size,
            type,
            false,
            null,
            targets,
            0,
            null,
            null,
            0,
            {
                abilitySteps: steps,
            }
        );
    };
    const lv = (c) => c.map((x) => x.upgradeLevel);

    test('steps 1, absent, blank, zero, negative and NaN give exactly the single row of today', () => {
        for (const steps of [1, undefined, null, 0, -2, NaN, '']) {
            expect(lv(gen([['puncture', 70]], 5, 'increment', steps))).toEqual([75]);
            expect(lv(gen([['puncture', 62]], 5, 'next_multiple', steps))).toEqual([65]);
        }
    });

    test('increment: +5, +10, +15 each labelled with its own level', () => {
        const c = gen([['puncture', 70]], 5, 'increment', 3);
        expect(lv(c)).toEqual([75, 80, 85]);
        expect(c[2].description).toBe('Puncture Lv70 → Lv85');
        expect(new Set(c.map((x) => x.slot))).toEqual(new Set(['ability_0']));
    });

    test('next_multiple: the next three multiples from 62, and a full step up from a multiple', () => {
        expect(lv(gen([['puncture', 62]], 5, 'next_multiple', 3))).toEqual([65, 70, 75]);
        expect(lv(gen([['puncture', 70]], 5, 'next_multiple', 3))).toEqual([75, 80, 85]);
    });

    test('steps never pass the max level; an ability at the max gets none', () => {
        expect(lv(gen([['puncture', 190]], 5, 'increment', 5))).toEqual([195, 200]);
        expect(lv(gen([['puncture', 195]], 10, 'increment', 3))).toEqual([200]);
        expect(lv(gen([['puncture', 198]], 5, 'next_multiple', 3))).toEqual([200]);
        expect(gen([['puncture', 200]], 5, 'increment', 3)).toEqual([]);
        expect(gen([['puncture', 200]], 5, 'next_multiple', 3)).toEqual([]);
    });

    test('steps are capped at 5 and truncated', () => {
        expect(lv(gen([['puncture', 10]], 5, 'increment', 99))).toEqual([15, 20, 25, 30, 35]);
        expect(lv(gen([['puncture', 10]], 5, 'increment', 2.9))).toEqual([15, 20]);
    });

    test('target mode and open Targets ignore steps; two slots each get their own rows', () => {
        expect(lv(gen([['puncture', 66]], 80, 'target', 3))).toEqual([80]);
        expect(lv(gen([['puncture', 66]], 5, 'increment', 3, { '/abilities/puncture': 90 }))).toEqual([90]);
        const c = gen(
            [
                ['frenzy', 61],
                ['puncture', 70],
            ],
            5,
            'increment',
            2
        );
        expect(c.map((x) => [x.slot, x.upgradeLevel])).toEqual([
            ['ability_0', 66],
            ['ability_0', 71],
            ['ability_1', 75],
            ['ability_1', 80],
        ]);
    });
});

describe('generateCandidates combat_level steps', () => {
    const gen = (levels, options, abilityTargetLevel = 0, targets = null) =>
        generateCandidates(
            { equipment: {}, ...levels },
            buildGameData(),
            'combat_level',
            abilityTargetLevel,
            'increment',
            false,
            targets,
            null,
            0,
            null,
            null,
            0,
            options
        );
    const rows = (c, key = 'staminaLevel') => c.filter((x) => x.skillKey === key).map((x) => x.upgradeLevel);

    test('no Combat Lv mode sent: +abilityTargetLevel (5 when unset), one row, as always', () => {
        expect(rows(gen({ staminaLevel: 50 }, {}, 0))).toEqual([55]);
        expect(rows(gen({ staminaLevel: 50 }, {}, 10))).toEqual([60]);
    });

    test('its own +N box replaces the borrowed ability number; steps add +N, +2N, +3N', () => {
        expect(rows(gen({ staminaLevel: 50 }, { combatLevelBoost: 3 }, 10))).toEqual([53]);
        const c = gen({ staminaLevel: 50 }, { combatLevelBoost: 5, combatLevelSteps: 3 });
        expect(rows(c)).toEqual([55, 60, 65]);
        expect(c.filter((x) => x.skillKey === 'staminaLevel').map((x) => x.description)).toEqual([
            'Stamina 50 → 55',
            'Stamina 50 → 60',
            'Stamina 50 → 65',
        ]);
        expect(c.find((x) => x.upgradeLevel === 65).levelBoost).toBe(15);
    });

    test('next multiple: 62 goes to 65, 70, 75; one already on a multiple goes a full step up', () => {
        const opts = { combatLevelType: 'next_multiple', combatLevelBoost: 5, combatLevelSteps: 3 };
        expect(rows(gen({ staminaLevel: 62 }, opts))).toEqual([65, 70, 75]);
        expect(rows(gen({ staminaLevel: 70 }, opts))).toEqual([75, 80, 85]);
        expect(rows(gen({ staminaLevel: 62 }, { combatLevelType: 'next_multiple', combatLevelBoost: 10 }))).toEqual([
            70,
        ]);
    });

    test('capped at the max level from game data; a skill at the max offers nothing', () => {
        expect(rows(gen({ staminaLevel: 198 }, { combatLevelBoost: 5, combatLevelSteps: 3 }))).toEqual([200]);
        expect(rows(gen({ staminaLevel: 199 }, { combatLevelBoost: 5 }))).toEqual([200]);
        expect(rows(gen({ staminaLevel: 200 }, { combatLevelBoost: 5, combatLevelSteps: 3 }))).toEqual([]);
        expect(rows(gen({ staminaLevel: 200 }, {}, 5))).toEqual([]);
    });

    test('an open Targets grid replaces the mode and the steps with one row per skill', () => {
        const c = gen({ staminaLevel: 50, attackLevel: 60 }, { combatLevelBoost: 5, combatLevelSteps: 3 }, 0, {
            staminaLevel: 58,
        });
        expect(c.map((x) => [x.skillKey, x.upgradeLevel])).toEqual([['staminaLevel', 58]]);
    });

    test('steps are capped at 5', () => {
        expect(rows(gen({ staminaLevel: 10 }, { combatLevelBoost: 1, combatLevelSteps: 99 }))).toEqual([
            11, 12, 13, 14, 15,
        ]);
    });
});

describe('findMatchingCharmForSkill', () => {
    const CHARM = '/equipment_types/charm';
    function charmGameData() {
        const charm = (name, itemLevel, skill) => ({
            name,
            itemLevel,
            equipmentDetail: { type: CHARM, combatStats: { focusTraining: `/skills/${skill}` } },
        });
        return {
            itemDetailMap: {
                '/items/basic_melee_charm': charm('Basic Melee Charm', 10, 'melee'),
                '/items/expert_melee_charm': charm('Expert Melee Charm', 60, 'melee'),
                '/items/basic_defense_charm': charm('Basic Defense Charm', 10, 'defense'),
                '/items/expert_defense_charm': charm('Expert Defense Charm', 60, 'defense'),
            },
        };
    }
    const equipped = { hrid: '/items/expert_melee_charm', enhancementLevel: 5 };

    test('matches the equipped charm tier for another skill, keeping enhancement', () => {
        const result = findMatchingCharmForSkill(equipped, 'defenseLevel', charmGameData());
        expect(result).toEqual({ hrid: '/items/expert_defense_charm', enhancementLevel: 5 });
    });

    test('keeps the equipped charm when it already focuses the skill', () => {
        const result = findMatchingCharmForSkill(equipped, 'meleeLevel', charmGameData());
        expect(result).toEqual({ hrid: '/items/expert_melee_charm', enhancementLevel: 5 });
    });

    test('an explicit tier overrides the equipped charm tier', () => {
        const result = findMatchingCharmForSkill(equipped, 'defenseLevel', charmGameData(), 'Basic');
        expect(result).toEqual({ hrid: '/items/basic_defense_charm', enhancementLevel: 5 });
    });

    test('tier "none" simulates without a charm', () => {
        expect(findMatchingCharmForSkill(equipped, 'defenseLevel', charmGameData(), 'none')).toBeNull();
    });

    test('falls back to the highest-level charm when nothing is equipped', () => {
        const result = findMatchingCharmForSkill(null, 'defenseLevel', charmGameData());
        expect(result).toEqual({ hrid: '/items/expert_defense_charm', enhancementLevel: 0 });
    });

    test('an explicit enhancement level overrides the equipped one, on every path', () => {
        expect(findMatchingCharmForSkill(equipped, 'defenseLevel', charmGameData(), 'Basic', 12)).toEqual({
            hrid: '/items/basic_defense_charm',
            enhancementLevel: 12,
        });
        expect(findMatchingCharmForSkill(equipped, 'meleeLevel', charmGameData(), 'auto', 3)).toEqual({
            hrid: '/items/expert_melee_charm',
            enhancementLevel: 3,
        });
        expect(findMatchingCharmForSkill(null, 'defenseLevel', charmGameData(), 'auto', 7)).toEqual({
            hrid: '/items/expert_defense_charm',
            enhancementLevel: 7,
        });
    });
});

describe('primaryLevelsAlongside', () => {
    // XP table: level L needs 1000 * L XP
    const gameData = { levelExperienceTable: Array.from({ length: 201 }, (_, level) => 1000 * level) };
    const sim = (target, primary) => ({ experienceGained: { me: { defense: target, melee: primary } } });

    test('the primary skill earns in proportion to its XP rate over the same grind', () => {
        // Defense 150 → 155 needs 5000 XP at 70%; melee earns 30% → ~2143 XP → 2 levels
        const along = primaryLevelsAlongside(
            { skillKey: 'defenseLevel', currentLevel: 150, upgradeLevel: 155 },
            'melee',
            sim(700, 300),
            gameData,
            'me',
            { meleeLevel: 150 }
        );
        expect(along.skillKey).toBe('meleeLevel');
        expect(along.label).toBe('Melee');
        expect(along.currentLevel).toBe(150);
        expect(along.upgradeLevel).toBe(152);
        expect(along.xpGained).toBeCloseTo(5000 * (300 / 700), 6);
    });

    test('no XP in the target skill means no estimate', () => {
        expect(
            primaryLevelsAlongside(
                { skillKey: 'defenseLevel', currentLevel: 150, upgradeLevel: 155 },
                'melee',
                sim(0, 300),
                gameData,
                'me',
                { meleeLevel: 150 }
            )
        ).toBeNull();
    });

    test('a bulwark with a defense charm leaves nothing for anybody else', () => {
        // Primary is defense too — caller never asks; but a zero primary rate reads as no levels
        const along = primaryLevelsAlongside(
            { skillKey: 'staminaLevel', currentLevel: 150, upgradeLevel: 151 },
            'defense',
            { experienceGained: { me: { stamina: 700, defense: 0 } } },
            gameData,
            'me',
            { defenseLevel: 150 }
        );
        expect(along.upgradeLevel).toBe(150);
    });
});

describe('getMainTrainingSkills', () => {
    test('is the weapon primary training skill alone — a spear trains attack, the charm takes the rest', () => {
        const gameData = {
            itemDetailMap: {
                '/items/spear': {
                    equipmentDetail: {
                        type: MAIN_HAND,
                        combatStats: { primaryTraining: '/skills/attack', combatStyleHrids: ['/combat_styles/stab'] },
                    },
                },
            },
            combatStyleDetailMap: {
                '/combat_styles/stab': {
                    // Real skillExpMaps include stamina/intelligence/defense too —
                    // only the offensive skills count as "main"
                    skillExpMap: {
                        '/skills/attack': 0.2,
                        '/skills/melee': 0.2,
                        '/skills/stamina': 0.2,
                        '/skills/intelligence': 0.2,
                        '/skills/defense': 0.2,
                    },
                },
            },
        };
        const player = { equipment: { [MAIN_HAND]: { hrid: '/items/spear', enhancementLevel: 0 } } };
        expect(getMainTrainingSkills(player, gameData)).toEqual(['attack']);
        expect(getPrimaryTrainingSkill(player, gameData)).toBe('attack');
    });

    test('a bulwark names defense', () => {
        const gameData = {
            itemDetailMap: {
                '/items/griffin_bulwark': {
                    equipmentDetail: {
                        type: MAIN_HAND,
                        combatStats: { primaryTraining: '/skills/defense', combatStyleHrids: ['/combat_styles/smash'] },
                    },
                },
            },
            combatStyleDetailMap: {},
        };
        const player = { equipment: { [MAIN_HAND]: { hrid: '/items/griffin_bulwark', enhancementLevel: 0 } } };
        expect(getPrimaryTrainingSkill(player, gameData)).toBe('defense');
    });

    test('defaults to melee with no weapon equipped', () => {
        expect(getMainTrainingSkills({ equipment: {} }, { itemDetailMap: {}, combatStyleDetailMap: {} })).toEqual([
            'melee',
        ]);
    });
});

describe('a swap says what it takes and what it gives, each at its own level', () => {
    test('a single-slot tier swap writes the level against both pieces', () => {
        const candidates = generateCandidates(buildPlayer('/items/fine_sword', 10), buildGameData(), 'equipment');

        const tier = candidates.find((c) => c.type === 'tier' && c.upgradeHrid === '/items/regal_sword_refined');
        expect(tier.description).toBe('Fine Sword +10 → Regal Sword (R) +10');
    });

    test('and a piece at +0 carries no level at all, rather than "+0"', () => {
        const candidates = generateCandidates(buildPlayer('/items/fine_sword', 0), buildGameData(), 'equipment');

        const tier = candidates.find((c) => c.type === 'tier' && c.upgradeHrid === '/items/regal_sword_refined');
        // Clamped to +10 on the way in, which is what the two sides differing looks like
        expect(tier.description).toBe('Fine Sword → Regal Sword (R) +10');
    });

    test('a two-piece cross-slot swap labels each piece it hands you', () => {
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/great_axe'] = {
            name: 'Great Axe',
            itemLevel: 50,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { smashDamage: 20 } },
        };
        gameData.itemDetailMap['/items/hand_axe'] = {
            name: 'Hand Axe',
            itemLevel: 60,
            equipmentDetail: { type: '/equipment_types/main_hand', combatStats: { smashDamage: 12 } },
        };
        gameData.itemDetailMap['/items/buckler'] = {
            name: 'Buckler',
            itemLevel: 55,
            equipmentDetail: { type: '/equipment_types/off_hand', combatStats: { armor: 8 } },
        };
        const player = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/great_axe', enhancementLevel: 5 } },
        };

        const cross = generateCandidates(player, gameData, 'equipment').find((c) => c.type === 'cross_slot');

        expect(cross).toBeDefined();
        expect(cross.description).toBe('Great Axe +5 → Hand Axe +5 + Buckler +5');
    });
});

describe('the charm slot is in the equipment candidates', () => {
    const CHARM = '/equipment_types/charm';

    /**
     * A charm carries only `focusTraining` — a skill hrid, not a ranked stat —
     * which is exactly the shape that used to be read as "no combat stats" and
     * skipped, so no charm level or tier ever reached the table.
     */
    function charmGameData() {
        const charm = (name, itemLevel, skill) => ({
            name,
            itemLevel,
            sortIndex: itemLevel,
            equipmentDetail: { type: CHARM, combatStats: { focusTraining: `/skills/${skill}` } },
        });
        return {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/basic_melee_charm': charm('Basic Melee Charm', 10, 'melee'),
                '/items/expert_melee_charm': charm('Expert Melee Charm', 60, 'melee'),
                '/items/grand_melee_charm': charm('Grand Melee Charm', 90, 'melee'),
                '/items/expert_magic_charm': charm('Expert Magic Charm', 60, 'magic'),
            },
        };
    }

    const wearing = (hrid, enhancementLevel = 3) => ({ equipment: { [CHARM]: { hrid, enhancementLevel } } });

    test('the equipped charm gets its next enhancement breakpoint', () => {
        const candidates = generateCandidates(wearing('/items/expert_melee_charm', 3), charmGameData(), 'equipment');

        const enhancement = candidates.find((c) => c.type === 'enhancement');
        expect(enhancement).toBeDefined();
        expect(enhancement.slot).toBe(CHARM);
        expect(enhancement.upgradeHrid).toBe('/items/expert_melee_charm');
        expect(enhancement.upgradeLevel).toBeGreaterThan(3);
    });

    test('and the next charm up, keeping the focus skill it trains', () => {
        const candidates = generateCandidates(wearing('/items/expert_melee_charm'), charmGameData(), 'equipment');

        const tier = candidates.filter((c) => c.type === 'tier' && c.slot === CHARM);
        expect(tier.map((c) => c.upgradeHrid)).toEqual(['/items/grand_melee_charm']);
        // Its enhancement level rides along, like every other tier candidate
        expect(tier[0].upgradeLevel).toBe(3);
        expect(tier[0].description).toContain('Grand Melee Charm');
    });

    test('one step at a time — the top of the family is not offered from the bottom', () => {
        const candidates = generateCandidates(wearing('/items/basic_melee_charm'), charmGameData(), 'equipment');

        const tier = candidates.filter((c) => c.type === 'tier' && c.slot === CHARM);
        expect(tier.map((c) => c.upgradeHrid)).toEqual(['/items/expert_melee_charm']);
    });

    test('the best charm of a family has no tier left to buy', () => {
        const candidates = generateCandidates(wearing('/items/grand_melee_charm'), charmGameData(), 'equipment');

        expect(candidates.filter((c) => c.type === 'tier' && c.slot === CHARM)).toHaveLength(0);
        // The enhancement candidate is still there — the charm can still improve
        expect(candidates.some((c) => c.type === 'enhancement' && c.slot === CHARM)).toBe(true);
    });

    test('changing which skill the charm trains is never offered as an upgrade', () => {
        // That is a decision about what to train, not something to rank on gold
        const candidates = generateCandidates(wearing('/items/expert_melee_charm'), charmGameData(), 'equipment');

        expect(candidates.some((c) => c.upgradeHrid === '/items/expert_magic_charm')).toBe(false);
    });
});

describe('runLabyrinthAllFightsAnalysis', () => {
    test('unions candidates across loadout styles and ranks by run-clear delta', async () => {
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_bow'] = {
            name: 'Fine Bow',
            itemLevel: 50,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { rangedDamage: 12 } },
        };
        buildGameDataPayload.mockReturnValue(gameData);

        const levels = {
            staminaLevel: 50,
            intelligenceLevel: 50,
            attackLevel: 50,
            meleeLevel: 50,
            defenseLevel: 50,
            rangedLevel: 50,
            magicLevel: 50,
        };
        const meleeDTO = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            ...levels,
        };
        const rangedDTO = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/fine_bow', enhancementLevel: 0 } },
            ...levels,
        };

        // Boosting melee improves the goblin fight only; nothing else moves
        runLabyrinthSimulation.mockImplementation(async ({ playerDTOs, monsterHrid }) => {
            let winRate = monsterHrid === '/monsters/goblin' ? 0.8 : 0.5;
            if (monsterHrid === '/monsters/goblin' && playerDTOs[0].meleeLevel === 55) winRate = 0.9;
            return { labyAttemptCount: 100, encounters: winRate * 100 };
        });

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: meleeDTO },
                    { monsterHrid: '/monsters/wisp', monsterName: 'Wisp', roomLevel: 110, dto: rangedDTO },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                abilityTargetLevel: 5,
            },
            null,
            {}
        );

        // Candidate union: melee loadout contributes Melee, ranged loadout
        // contributes Ranged; Magic stays excluded (no loadout trains it)
        expect(result.results.map((r) => r.candidate.skillKey).sort()).toEqual([
            'attackLevel',
            'defenseLevel',
            'intelligenceLevel',
            'meleeLevel',
            'rangedLevel',
            'staminaLevel',
        ]);

        expect(result.baseline.runClearChance).toBeCloseTo(0.8 * 0.5, 5);
        expect(result.baseline.expectedAttempts).toBeCloseTo(1 / 0.8 + 1 / 0.5, 5);

        // Melee gives the only improvement (fewest expected attempts) and ranks first
        expect(result.results[0].candidate.skillKey).toBe('meleeLevel');
        const meleeRow = result.results[0];
        expect(meleeRow.fights[0].winRate).toBeCloseTo(0.9, 5);
        expect(meleeRow.fights[0].winRateDelta).toBeCloseTo(0.1, 5);
        expect(meleeRow.runClearChance).toBeCloseTo(0.9 * 0.5, 5);
        expect(meleeRow.expectedAttempts).toBeCloseTo(1 / 0.9 + 1 / 0.5, 5);
        expect(meleeRow.attemptsDelta).toBeCloseTo(1 / 0.9 - 1 / 0.8, 5);
    });

    test('a priced enhancement row carries a breakdown that lands on its Cost cell; a combat level carries none', async () => {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const wearingSword = (level) => ({
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: level } },
            staminaLevel: 50,
            intelligenceLevel: 50,
            attackLevel: 50,
            meleeLevel: 50,
            defenseLevel: 50,
            rangedLevel: 50,
            magicLevel: 50,
        });
        const enhance = {
            type: 'enhancement',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            currentLevel: 3,
            upgradeHrid: '/items/fine_sword',
            upgradeLevel: 7,
            description: 'Fine Sword +3 → +7',
            isSelf: true,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: wearingSword(3) },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['combat_level'],
                extraCandidates: [enhance],
            },
            null,
            {}
        );
        const row = result.results.find((r) => r.candidate.type === 'enhancement');
        expect(row.costDetail).not.toBeNull();
        expect(row.costDetail.net ?? null).toBe(row.cost ?? null);
        for (const level of result.results.filter((r) => r.candidate.type === 'combat_level')) {
            expect(level.costDetail).toBeNull();
        }
    });

    describe('gear that cannot change a Labyrinth fight is not simulated', () => {
        const CHARM = '/equipment_types/charm';
        const TRINKET = '/equipment_types/trinket';
        // Real itemDetailMap shapes (fractions: 0.035 is +3.5% Ranged experience; 0.0035 per enhancement level)
        const withCharms = () => {
            const gameData = buildGameData();
            gameData.itemDetailMap['/items/advanced_ranged_charm'] = {
                name: 'Advanced Ranged Charm',
                isTradable: true,
                itemLevel: 50,
                sortIndex: 10,
                equipmentDetail: {
                    type: CHARM,
                    combatStats: { focusTraining: '/skills/ranged', rangedExperience: 0.035 },
                    combatEnhancementBonuses: { rangedExperience: 0.0035000000000000005 },
                },
            };
            gameData.itemDetailMap['/items/expert_task_badge'] = {
                name: 'Expert Task Badge',
                isTradable: true,
                itemLevel: 80,
                sortIndex: 11,
                equipmentDetail: {
                    type: TRINKET,
                    combatStats: { taskDamage: 0.15 },
                    noncombatStats: { taskSpeed: 0.15 },
                    combatEnhancementBonuses: { taskDamage: 0.015 },
                },
            };
            // A charm that also adds a real combat stat must still be simulated
            gameData.itemDetailMap['/items/odd_charm'] = {
                name: 'Odd Charm',
                isTradable: true,
                itemLevel: 50,
                sortIndex: 12,
                equipmentDetail: {
                    type: CHARM,
                    combatStats: { rangedExperience: 0.03, rangedDamage: 4 },
                    combatEnhancementBonuses: { rangedExperience: 0.003 },
                },
            };
            return gameData;
        };
        const enh = (hrid, name, extra = {}) => ({
            type: 'enhancement',
            slot: CHARM,
            currentHrid: hrid,
            currentLevel: 3,
            upgradeHrid: hrid,
            upgradeLevel: 7,
            description: `${name} +3 → +7`,
            isSelf: true,
            ...extra,
        });
        const run = async (equipment, gameData, extraCandidates = []) => {
            buildGameDataPayload.mockReturnValue(gameData);
            runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
            return runLabyrinthAllFightsAnalysis(
                {
                    fights: [
                        {
                            monsterHrid: '/monsters/goblin',
                            monsterName: 'Goblin',
                            roomLevel: 100,
                            dto: {
                                equipment,
                                staminaLevel: 50,
                                intelligenceLevel: 50,
                                attackLevel: 50,
                                meleeLevel: 50,
                                defenseLevel: 50,
                                rangedLevel: 50,
                                magicLevel: 50,
                            },
                        },
                    ],
                    crates: [],
                    hours: 1,
                    communityBuffs: {},
                    labyrinthCombatBuffs: [],
                    modes: ['equipment'],
                    extraCandidates,
                },
                null,
                {}
            );
        };
        const worn = (hrid) => ({ [CHARM]: { hrid, enhancementLevel: 3 } });

        test('labyrinthInertReason reads the item stats, base and per enhancement level', () => {
            const data = withCharms();
            expect(labyrinthInertReason(enh('/items/advanced_ranged_charm', 'x'), data)).toBe(
                'focusTraining, rangedExperience'
            );
            expect(labyrinthInertReason(enh('/items/expert_task_badge', 'x', { slot: TRINKET }), data)).toBe(
                'taskDamage'
            );
            // One real stat anywhere keeps it in
            expect(labyrinthInertReason(enh('/items/odd_charm', 'x'), data)).toBeNull();
            // A tier step is judged on both items
            expect(
                labyrinthInertReason(
                    { type: 'tier', currentHrid: '/items/advanced_ranged_charm', upgradeHrid: '/items/odd_charm' },
                    data
                )
            ).toBeNull();
            // Missing data is not proof of inertness
            expect(labyrinthInertReason(enh('/items/unknown_charm', 'x'), data)).toBeNull();
            expect(labyrinthInertReason(enh('/items/fine_sword', 'x', { slot: MAIN_HAND }), data)).toBeNull();
        });

        test('an XP-only charm enhancement is left out and named in skippedInert', async () => {
            const result = await run(worn('/items/advanced_ranged_charm'), withCharms());
            expect(result.results.some((r) => r.candidate.description?.startsWith('Advanced Ranged Charm'))).toBe(
                false
            );
            expect(result.skippedInert.length).toBeGreaterThan(0);
            expect(result.skippedInert.every((s) => s.description.startsWith('Advanced Ranged Charm'))).toBe(true);
        });

        test('a charm that also changes a real stat is still simulated, and nothing is skipped', async () => {
            const result = await run(worn('/items/odd_charm'), withCharms());
            expect(result.results.some((r) => r.candidate.description?.startsWith('Odd Charm'))).toBe(true);
            expect(result.skippedInert).toEqual([]);
        });

        test('the single-fight Lab analysis skips the same gear, and still simulates a queued swap', async () => {
            const runSingle = async (hrid, extraCandidates = []) => {
                buildGameDataPayload.mockReturnValue(withCharms());
                runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
                return runLabyrinthUpgradeAnalysis(
                    {
                        playerDTOs: [
                            {
                                equipment: worn(hrid),
                                abilities: [],
                                staminaLevel: 50,
                                intelligenceLevel: 50,
                                attackLevel: 50,
                                meleeLevel: 50,
                                defenseLevel: 50,
                                rangedLevel: 50,
                                magicLevel: 50,
                            },
                        ],
                        playerIndex: 0,
                        monsterHrid: '/monsters/goblin',
                        roomLevel: 100,
                        crates: [],
                        hours: 1,
                        communityBuffs: {},
                        labyrinthCombatBuffs: [],
                        upgradeMode: 'equipment',
                        extraCandidates,
                    },
                    null,
                    {}
                );
            };
            const skipped = await runSingle('/items/advanced_ranged_charm');
            expect(skipped.results.some((r) => r.candidate.description?.startsWith('Advanced Ranged Charm'))).toBe(
                false
            );
            expect(skipped.skippedInert.length).toBeGreaterThan(0);

            const odd = await runSingle('/items/odd_charm');
            expect(odd.results.some((r) => r.candidate.description?.startsWith('Odd Charm'))).toBe(true);
            expect(odd.skippedInert).toEqual([]);

            const queued = enh('/items/advanced_ranged_charm', 'Advanced Ranged Charm', {
                checkedSwap: true,
                cost: 1000,
            });
            const kept = await runSingle('/items/advanced_ranged_charm', [queued]);
            expect(kept.results.filter((r) => r.candidate.checkedSwap)).toHaveLength(1);
        });

        test('a queued Check a swap row for an XP-only charm is never skipped', async () => {
            const queued = enh('/items/advanced_ranged_charm', 'Advanced Ranged Charm', {
                checkedSwap: true,
                cost: 1000,
            });
            const result = await run(worn('/items/advanced_ranged_charm'), withCharms(), [queued]);
            const rows = result.results.filter((r) => r.candidate.checkedSwap);
            expect(rows).toHaveLength(1);
            expect(result.skippedInert.some((s) => s.description === queued.description)).toBe(false);
        });
    });

    test('a breakdown that disagrees with the Cost cell is dropped, so Watch never prices off it', () => {
        const detail = { net: 1000, gross: 1500 };
        expect(matchingCostDetail(detail, 1000, { type: 'enhancement' })).toBe(detail);
        expect(matchingCostDetail(detail, 1000.6, { type: 'enhancement' })).toBe(detail);
        expect(matchingCostDetail(detail, 2000, { type: 'enhancement' })).toBeNull();
        // Unknown agrees only with unknown, never with 0
        expect(matchingCostDetail({ net: null }, null, { type: 'enhancement' })).toEqual({ net: null });
        expect(matchingCostDetail({ net: 0 }, null, { type: 'enhancement' })).toBeNull();
        // Forced-armor and hand-checked rows keep theirs, as they always did: their notes read it
        expect(matchingCostDetail(detail, 2000, { keptItems: [{}] })).toBe(detail);
        expect(matchingCostDetail(detail, 2000, { checkedSwap: true })).toBe(detail);
        expect(matchingCostDetail(null, 1000, { type: 'enhancement' })).toBeNull();
    });

    test.each([
        // Lv42 and Lv66: Target Lv 70 takes both to 70; Next mult. of 5 to 45 and 70; +5 to 47 and 71
        ['target', 70, [70, 70]],
        ['next_multiple', 5, [45, 70]],
        ['increment', 5, [47, 71]],
    ])('a multi-fight run honours the %s ability level mode in every loadout', async (type, value, expected) => {
        const gameData = buildGameData();
        gameData.abilityDetailMap = {
            '/abilities/fierce_aura': { name: 'Fierce Aura' },
            '/abilities/cleave': { name: 'Cleave' },
        };
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        // Two loadouts holding the same character-wide levels, Cleave in a different slot in each
        const loadout = (abilities) => ({ equipment: {}, staminaLevel: 50, abilities });
        const aura = { hrid: '/abilities/fierce_aura', level: 42 };
        const cleave = { hrid: '/abilities/cleave', level: 66 };

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    {
                        monsterHrid: '/monsters/goblin',
                        monsterName: 'Goblin',
                        roomLevel: 100,
                        dto: loadout([aura, cleave]),
                    },
                    {
                        monsterHrid: '/monsters/wisp',
                        monsterName: 'Wisp',
                        roomLevel: 110,
                        dto: loadout([cleave, aura]),
                    },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['ability_level'],
                abilityTargetLevel: value,
                abilityLevelType: type,
            },
            null,
            {}
        );

        // One row per ability level, though each loadout keeps it in a different slot, and it applies to both fights
        const levels = (hrid) =>
            result.results.filter((r) => r.candidate.upgradeHrid === hrid).map((r) => r.candidate.upgradeLevel);
        expect([...levels('/abilities/fierce_aura'), ...levels('/abilities/cleave')]).toEqual(expected);
        expect(result.results.every((r) => r.candidate.appliesTo?.every(Boolean))).toBe(true);
    });

    test('a checked swap that moves an owned copy carries no purchase breakdown beside its zero cost', async () => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const wearingSword = (level) => ({
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: level } },
            staminaLevel: 50,
            meleeLevel: 50,
        });
        // The +7 is already worn in the wisp loadout, so the goblin loadout just borrows it
        const owned = {
            type: 'enhancement',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            currentLevel: 3,
            upgradeHrid: '/items/fine_sword',
            upgradeLevel: 7,
            description: 'Fine Sword +3 → +7',
            checkedSwap: true,
            isSelf: true,
            noPurchase: true,
            cost: 0,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: wearingSword(3) },
                    { monsterHrid: '/monsters/wisp', monsterName: 'Wisp', roomLevel: 110, dto: wearingSword(7) },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: [],
                extraCandidates: [owned],
            },
            null,
            {}
        );
        expect(result.results).toHaveLength(1);
        expect(result.results[0].cost).toBe(0);
        // Nothing is bought, so there is no buy-and-resell breakdown to contradict the Cost cell
        expect(result.results[0].costDetail).toBeNull();
    });

    test('a combat level is timed at the baseline XP rates and carries the weapon skill along with it', async () => {
        const gameData = buildGameData();
        gameData.levelExperienceTable = Array.from({ length: 201 }, (_, level) => level * level * 100);
        buildGameDataPayload.mockReturnValue(gameData);
        const seen = [];
        runLabyrinthSimulation.mockImplementation(async ({ playerDTOs }) => {
            seen.push(playerDTOs[0]);
            // One simulated hour: Defense earns 100/h, Melee (the sword's skill) 60/h
            return {
                labyAttemptCount: 100,
                encounters: 50,
                simulatedTime: 3600 * 1e9,
                experienceGained: { player1: { defense: 100, melee: 60 } },
            };
        });
        const dto = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            staminaLevel: 50,
            meleeLevel: 50,
            defenseLevel: 50,
            attackLevel: 50,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [{ monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto }],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { defenseLevel: 55, meleeLevel: 55 },
            },
            null,
            {}
        );

        const defense = result.results.find((r) => r.candidate.skillKey === 'defenseLevel');
        // 50 -> 55 is (55^2 - 50^2) * 100 = 52,500 XP at 100/h
        expect(defense.levelTimeHours).toBeCloseTo(525, 5);
        expect(defense.primarySkills).toEqual(['melee']);
        expect(defense.isMainSkill).toBe(false);
        // 60% of that XP lands in Melee: 250,000 + 31,500 reaches level 53
        expect(defense.alongside).toEqual([
            expect.objectContaining({ skillKey: 'meleeLevel', currentLevel: 50, upgradeLevel: 53, fights: 1 }),
        ]);
        // ... and the sim for the row was handed both levels
        expect(seen.some((d) => d.defenseLevel === 55 && d.meleeLevel === 53)).toBe(true);

        // The weapon's own skill is not boosted alongside itself
        const melee = result.results.find((r) => r.candidate.skillKey === 'meleeLevel');
        expect(melee.isMainSkill).toBe(true);
        expect(melee.alongside).toEqual([]);
        // The baseline rows do not keep the raw XP
        expect(result.baseline.fights[0].experienceGained).toBeUndefined();
    });

    test('XP rates pool each room per attempt, not by how long its sample happened to run', async () => {
        const gameData = buildGameData();
        gameData.levelExperienceTable = Array.from({ length: 201 }, (_, level) => level * level * 100);
        buildGameDataPayload.mockReturnValue(gameData);
        // Both rooms take 36 s an attempt. Goblin's sample ran 100 attempts at 1 Defense XP each;
        // Wisp's ran 10 at 100 each. One pass through both: 101 XP in 72 s, about 5,050/h.
        runLabyrinthSimulation.mockImplementation(async ({ monsterHrid }) =>
            monsterHrid === '/monsters/goblin'
                ? {
                      labyAttemptCount: 100,
                      encounters: 50,
                      simulatedTime: 3600 * 1e9,
                      experienceGained: { player1: { defense: 100 } },
                  }
                : {
                      labyAttemptCount: 10,
                      encounters: 5,
                      simulatedTime: 360 * 1e9,
                      experienceGained: { player1: { defense: 1000 } },
                  }
        );
        const dto = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            staminaLevel: 50,
            meleeLevel: 50,
            defenseLevel: 50,
            attackLevel: 50,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto },
                    { monsterHrid: '/monsters/wisp', monsterName: 'Wisp', roomLevel: 100, dto },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { defenseLevel: 55 },
            },
            null,
            {}
        );

        const defense = result.results.find((r) => r.candidate.skillKey === 'defenseLevel');
        // 52,500 XP at 101 XP per 72 s; pooling raw totals would have said 1,100 per 3,960 s (52.5 h)
        expect(defense.levelTimeHours).toBeCloseTo((52500 * 72) / 101 / 3600, 5);
    });

    test('co-trained levels are character-wide: each goes into every fight, whichever weapon earned it', async () => {
        const gameData = buildGameData();
        gameData.levelExperienceTable = Array.from({ length: 201 }, (_, level) => level * level * 100);
        gameData.itemDetailMap['/items/test_bow'] = {
            hrid: '/items/test_bow',
            name: 'Test Bow',
            equipmentDetail: { type: MAIN_HAND, combatStats: { primaryTraining: '/skills/ranged' } },
        };
        buildGameDataPayload.mockReturnValue(gameData);
        const seen = [];
        runLabyrinthSimulation.mockImplementation(async ({ playerDTOs }) => {
            seen.push(playerDTOs[0]);
            return {
                labyAttemptCount: 100,
                encounters: 50,
                simulatedTime: 3600 * 1e9,
                experienceGained: { player1: { defense: 100, melee: 60, ranged: 40 } },
            };
        });
        const levels = { staminaLevel: 50, meleeLevel: 50, rangedLevel: 50, defenseLevel: 50, attackLevel: 50 };
        const sword = { equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } }, ...levels };
        const bow = { equipment: { [MAIN_HAND]: { hrid: '/items/test_bow', enhancementLevel: 0 } }, ...levels };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: sword },
                    { monsterHrid: '/monsters/wisp', monsterName: 'Wisp', roomLevel: 100, dto: bow },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { defenseLevel: 55 },
            },
            null,
            {}
        );

        const defense = result.results.find((r) => r.candidate.skillKey === 'defenseLevel');
        // 52,500 Defense XP: 60% lands in Melee (level 53), 40% in Ranged (level 52)
        expect(defense.alongside).toEqual([
            expect.objectContaining({ skillKey: 'meleeLevel', upgradeLevel: 53, fights: 1 }),
            expect.objectContaining({ skillKey: 'rangedLevel', upgradeLevel: 52, fights: 1 }),
        ]);
        const boosted = seen.filter((d) => d.defenseLevel === 55);
        expect(boosted).toHaveLength(2);
        // Both rooms carry both levels, the bow room the Melee the sword room earned and vice versa
        for (const d of boosted) {
            expect(d.meleeLevel).toBe(53);
            expect(d.rangedLevel).toBe(52);
        }
    });

    test('a combat level with no XP to time it from still comes back, untimed', async () => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const dto = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            staminaLevel: 50,
            meleeLevel: 50,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [{ monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto }],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { meleeLevel: 60 },
            },
            null,
            {}
        );

        expect(result.results[0].levelTimeHours).toBe(Infinity);
        expect(result.results[0].alongside).toEqual([]);
    });

    test('per-skill target levels flow through to the candidate union', async () => {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });

        const dto = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            staminaLevel: 50,
            meleeLevel: 50,
        };
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [{ monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto }],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                abilityTargetLevel: 5,
                combatLevelTargets: { meleeLevel: 60 },
            },
            null,
            {}
        );

        // Only the targeted skill produces a candidate, at its target level
        expect(result.results).toHaveLength(1);
        expect(result.results[0].candidate.skillKey).toBe('meleeLevel');
        expect(result.results[0].candidate.upgradeLevel).toBe(60);
    });

    test('a weapon upgrade is only simmed against the loadouts carrying that weapon', async () => {
        // Installing a melee sword into a ranged loadout replaces the bow with a
        // sword: not an upgrade, a costume change, and it comes back as a large
        // negative for a room nobody would ever have applied it to
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_bow'] = {
            name: 'Fine Bow',
            itemLevel: 50,
            sortIndex: 5,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { rangedDamage: 12 } },
        };
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });

        const meleeDTO = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            meleeLevel: 50,
        };
        const rangedDTO = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/fine_bow', enhancementLevel: 0 } },
            rangedLevel: 50,
        };

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    { monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: meleeDTO },
                    { monsterHrid: '/monsters/wisp', monsterName: 'Wisp', roomLevel: 110, dto: rangedDTO },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                abilityTargetLevel: 5,
                modes: ['equipment'],
            },
            null,
            {}
        );

        const sword = result.results.find((r) => r.candidate.currentHrid === '/items/fine_sword');
        expect(sword.appliedFights).toBe(1);
        expect(sword.fights[0].applied).toBe(true);
        expect(sword.fights[1]).toMatchObject({ applied: false, winRateDelta: 0 });
    });

    test('and the room it does not reach keeps its baseline exactly', async () => {
        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_bow'] = {
            name: 'Fine Bow',
            itemLevel: 50,
            sortIndex: 5,
            equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { rangedDamage: 12 } },
        };
        buildGameDataPayload.mockReturnValue(gameData);
        // The ranged room would come back at a different rate if it were simmed
        // with a sword in hand; it must not be simmed at all
        // The wisp room reads completely differently with a sword in hand — so
        // if it were simmed with one, the baseline comparison would say so
        runLabyrinthSimulation.mockImplementation(async ({ monsterHrid, playerDTOs }) => {
            if (monsterHrid !== '/monsters/wisp') return { labyAttemptCount: 100, encounters: 50 };
            const armed = Boolean(playerDTOs[0].equipment?.[MAIN_HAND]);
            return { labyAttemptCount: 100, encounters: armed ? 90 : 20 };
        });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    {
                        monsterHrid: '/monsters/goblin',
                        monsterName: 'Goblin',
                        roomLevel: 100,
                        dto: { equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } } },
                    },
                    {
                        monsterHrid: '/monsters/wisp',
                        monsterName: 'Wisp',
                        roomLevel: 110,
                        // A two-hander: a main-hand sword cannot go in beside it
                        dto: {
                            equipment: {
                                '/equipment_types/two_hand': { hrid: '/items/fine_bow', enhancementLevel: 0 },
                                [BACK]: { hrid: '/items/plain_cape', enhancementLevel: 0 },
                            },
                        },
                    },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['equipment'],
            },
            null,
            {}
        );

        const sword = result.results.find(
            (r) => r.candidate.slot === MAIN_HAND && r.candidate.currentHrid === '/items/fine_sword'
        );
        expect(sword.fights[1].winRate).toBe(result.baseline.fights[1].winRate);
    });

    test('each result carries the error behind its own number', async () => {
        // Without it a lucky run on one 30% room reads as an upgrade worth
        // billions, and nothing in the table says otherwise
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 200, encounters: 100 });

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    {
                        monsterHrid: '/monsters/goblin',
                        monsterName: 'Goblin',
                        roomLevel: 100,
                        dto: { staminaLevel: 50, meleeLevel: 50 },
                    },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { meleeLevel: 60 },
            },
            null,
            {}
        );

        const row = result.results[0];
        expect(row.attemptsDeltaNoise).toBeGreaterThan(0);
        // Identical sims mean a delta of exactly zero, which is the clearest
        // case of "not measured" there is
        expect(row.significant).toBe(false);
    });

    test('fights run several at a time rather than one after another', async () => {
        // Each fight is its own worker with its own seed, so running them in
        // series left the rest of the machine idle for the length of the run
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        let running = 0;
        let peak = 0;
        runLabyrinthSimulation.mockImplementation(async () => {
            running++;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, 0));
            running--;
            return { labyAttemptCount: 100, encounters: 50 };
        });

        const fights = [0, 1, 2, 3].map((i) => ({
            monsterHrid: `/monsters/m${i}`,
            monsterName: `M${i}`,
            roomLevel: 100,
            dto: { staminaLevel: 50, meleeLevel: 50 },
        }));

        await runLabyrinthAllFightsAnalysis(
            {
                fights,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                combatLevelTargets: { meleeLevel: 60 },
            },
            null,
            {}
        );

        expect(peak).toBeGreaterThan(1);
    });

    test('the progress total counts the sims it will actually run', async () => {
        // A total that assumed every candidate against every fight would leave
        // the bar stuck short of the end, which reads as a run that hung
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        runLabyrinthSimulation.mockClear();
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        const seen = [];

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    {
                        monsterHrid: '/monsters/goblin',
                        monsterName: 'Goblin',
                        roomLevel: 100,
                        dto: { equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } } },
                    },
                    {
                        monsterHrid: '/monsters/wisp',
                        monsterName: 'Wisp',
                        roomLevel: 110,
                        dto: { equipment: { [BACK]: { hrid: '/items/plain_cape', enhancementLevel: 0 } } },
                    },
                ],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['equipment'],
            },
            (progress) => seen.push(progress),
            {}
        );
        const candidateCount = result.results.length;

        const { total } = seen[seen.length - 1];
        const everyCandidateEverywhere = 2 * (candidateCount + 1);
        expect(runLabyrinthSimulation.mock.calls.length).toBe(total);
        expect(total).toBeLessThan(everyCandidateEverywhere);
    });
});

/**
 * The two candidate sets that used to be single-fight only.
 *
 * Ability Swaps were refused outright for a multi-fight scope on size, and the
 * forced labyrinth armor sets — the Anchorbound plate, the elemental robes, and
 * the combined weapon-and-robes swaps that read as one row — were simply never
 * generated for one, so the scope that is about the whole run was missing the
 * upgrades the whole run turns on. Both are here now, and the tests are about
 * what "here" has to mean: measured only where they belong, aggregated the way
 * every other row is, priced the way the single-fight table prices them.
 */
describe('swaps and forced armor sets across a whole labyrinth', () => {
    const BODY = '/equipment_types/body';
    const LEGS = '/equipment_types/legs';
    const TWO_HAND = '/equipment_types/two_hand';

    /** Ability entries with no effects read as universal, so any weapon may cast them */
    function withAbilities(data, hrids) {
        data.abilityDetailMap = Object.fromEntries(
            hrids.map((hrid) => [hrid, { name: hrid.split('/').pop().replace(/_/g, ' ') }])
        );
        return data;
    }

    /** A melee loadout casting `hrid` at `level` from its second ability slot */
    function caster(hrid, level) {
        return {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
            abilities: [null, { hrid, level }],
            meleeLevel: 50,
        };
    }

    const fight = (name, dto) => ({
        monsterHrid: `/monsters/${name}`,
        monsterName: name,
        roomLevel: 100,
        loadoutName: name,
        dto,
    });

    beforeEach(() => {
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
    });

    test('a swap is weighed only in the loadouts that cast the ability it replaces', async () => {
        // The prefilter that makes the run finite, and the reason it is also the
        // more honest answer: "Smack → Cleave" measured against a loadout that
        // has never slotted Smack is a different change from the one the row
        // names, and the row would carry the average of the two
        buildGameDataPayload.mockReturnValue(
            withAbilities(buildGameData(), ['/abilities/smack', '/abilities/cleave', '/abilities/quick_shot'])
        );

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    fight('goblin', caster('/abilities/smack', 30)),
                    fight('wisp', caster('/abilities/cleave', 12)),
                ],
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['ability_swap'],
            },
            null,
            {}
        );

        const byDescription = new Map(result.results.map((r) => [r.candidate.description, r]));
        // The slot number and the level it was generated at are gone from the
        // row: one decision, one row, whichever slot each loadout keeps it in
        expect([...byDescription.keys()].sort()).toEqual([
            'cleave → quick shot',
            'cleave → smack',
            'smack → cleave',
            'smack → quick shot',
        ]);

        const smackRow = byDescription.get('smack → quick shot');
        expect(smackRow.appliedFights).toBe(1);
        expect(smackRow.fights[0]).toMatchObject({ monsterName: 'goblin', applied: true });
        expect(smackRow.fights[1]).toMatchObject({ monsterName: 'wisp', applied: false, winRateDelta: 0 });

        const cleaveRow = byDescription.get('cleave → smack');
        expect(cleaveRow.fights.map((f) => f.applied)).toEqual([false, true]);
    });

    test('and lands at the level that loadout holds the replaced ability at', async () => {
        // The swap rule is that the newcomer is tried at the level of the one it
        // displaces — which is a different level in every room, so the level the
        // candidate was generated with cannot be the one it is simmed at
        buildGameDataPayload.mockReturnValue(
            withAbilities(buildGameData(), ['/abilities/smack', '/abilities/quick_shot'])
        );

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    fight('goblin', caster('/abilities/smack', 30)),
                    fight('wisp', caster('/abilities/smack', 12)),
                ],
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['ability_swap'],
            },
            null,
            {}
        );

        const row = result.results.find((r) => r.candidate.description === 'smack → quick shot');
        expect(row.appliedFights).toBe(2);
        // Books are bought once, to the highest of the levels it has to serve
        expect(row.candidate.upgradeLevel).toBe(30);
        expect(row.candidate.caveat).toMatch(/level that loadout holds it at/);

        const swapped = runLabyrinthSimulation.mock.calls
            .map(([call]) => ({ monster: call.monsterHrid, ability: call.playerDTOs[0].abilities[1] }))
            .filter((call) => call.ability?.hrid === '/abilities/quick_shot');
        expect(swapped).toEqual([
            { monster: '/monsters/goblin', ability: { hrid: '/abilities/quick_shot', level: 30, triggers: null } },
            { monster: '/monsters/wisp', ability: { hrid: '/abilities/quick_shot', level: 12, triggers: null } },
        ]);
    });

    /**
     * A labyrinth's worth of gear: the Anchorbound plate every loadout can wear,
     * two elemental robe sets, and a trident in each of their elements.
     */
    function labyrinthGear() {
        const data = withAbilities(buildGameData(), ['/abilities/fireball']);
        data.abilityDetailMap['/abilities/fireball'] = {
            name: 'Fireball',
            abilityEffects: [{ damageType: '/damage_types/fire' }],
        };
        const piece = (name, type, combatStats) => ({ name, itemLevel: 95, equipmentDetail: { type, combatStats } });
        Object.assign(data.itemDetailMap, {
            '/items/anchorbound_plate_body': piece('Anchorbound Plate Body', BODY, { armor: 50 }),
            '/items/anchorbound_plate_legs': piece('Anchorbound Plate Legs', LEGS, { armor: 40 }),
            '/items/royal_nature_robe_top': piece('Royal Nature Robe Top', BODY, { natureAmplify: 0.1 }),
            '/items/royal_nature_robe_bottoms': piece('Royal Nature Robe Bottoms', LEGS, { natureAmplify: 0.08 }),
            '/items/royal_fire_robe_top': piece('Royal Fire Robe Top', BODY, { fireAmplify: 0.1 }),
            '/items/royal_fire_robe_bottoms': piece('Royal Fire Robe Bottoms', LEGS, { fireAmplify: 0.08 }),
            '/items/blooming_trident': piece('Blooming Trident', TWO_HAND, {
                magicDamage: 20,
                damageType: '/damage_types/nature',
            }),
            '/items/blazing_trident': piece('Blazing Trident', TWO_HAND, {
                magicDamage: 20,
                damageType: '/damage_types/fire',
            }),
        });
        return data;
    }

    /** The nature-trident, fire-spell loadout the combined swap exists for */
    function tridentLoadout() {
        return {
            equipment: {
                [TWO_HAND]: { hrid: '/items/blooming_trident', enhancementLevel: 7 },
                [BODY]: { hrid: '/items/royal_nature_robe_top', enhancementLevel: 7 },
                [LEGS]: { hrid: '/items/royal_nature_robe_bottoms', enhancementLevel: 7 },
            },
            abilities: [null, { hrid: '/abilities/fireball', level: 20 }],
            magicLevel: 50,
        };
    }

    test('the combined weapon-and-robes swap is offered across several fights, as one row', async () => {
        // The row the whole feature is about: "Blooming Trident + Royal Nature
        // Robe Top + Bottoms → Blazing Trident + Royal Fire Robe Top + Bottoms".
        // The tier progression cannot reach it — it is three slots at once, and
        // sideways in two of them — so it is forced in, and it was being forced
        // in for one fight only.
        buildGameDataPayload.mockReturnValue(labyrinthGear());

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [fight('mimic', tridentLoadout()), fight('gobo', tridentLoadout())],
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['equipment'],
            },
            null,
            {}
        );

        const combined = result.results.find(
            (r) =>
                r.candidate.description.includes('Blazing Trident') &&
                r.candidate.description.includes('Royal Fire Robe Bottoms')
        );
        expect(combined).toBeDefined();
        // Every piece carries its own level on both sides of the arrow, so a
        // multi-slot swap needs no key to say which level belonged to which item
        expect(combined.candidate.description).toBe(
            'Blooming Trident +7 + Royal Nature Robe Top +7 + Royal Nature Robe Bottoms +7 → ' +
                'Blazing Trident +7 + Royal Fire Robe Top +7 + Royal Fire Robe Bottoms +7'
        );
        // Both loadouts wield the trident, so both rooms are measured — and the
        // aggregate columns are the ones every other row uses
        expect(combined.appliedFights).toBe(2);
        expect(combined.fights.every((f) => f.applied)).toBe(true);
        expect(combined.avgWinDelta).toBeDefined();
        expect(combined.expectedAttempts).toBeGreaterThan(0);
        expect(combined.attemptsDeltaNoise).toBeGreaterThan(0);
    });

    test('the resale of what it replaces is still deliberately not credited', async () => {
        buildGameDataPayload.mockReturnValue(labyrinthGear());

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [fight('mimic', tridentLoadout())],
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['equipment'],
            },
            null,
            {}
        );

        const combined = result.results.find(
            (r) =>
                r.candidate.description.includes('Blazing Trident') &&
                r.candidate.description.includes('Royal Fire Robe Bottoms')
        );
        // Kept rather than sold: the labyrinth wants every element available, so
        // the price is what leaves the bank, not what nets out
        expect(combined.candidate.removedItems).toEqual([]);
        expect(combined.candidate.keptItems.map((item) => item.hrid)).toEqual([
            '/items/blooming_trident',
            '/items/royal_nature_robe_top',
            '/items/royal_nature_robe_bottoms',
        ]);
        // And the breakdown the panel writes the note from comes back with it
        expect(combined.costDetail.kept.map((k) => k.name)).toContain('Blooming Trident');
        expect(combined.costDetail.keptValue).toBeGreaterThan(0);
    });

    test('a set that comes with a weapon is not installed in a loadout swinging something else', async () => {
        // The elemental weapon variant exists to fix *this* loadout's unused
        // element. Put on a melee loadout it is a costume change, and would drag
        // that room's number into the row's average
        buildGameDataPayload.mockReturnValue(labyrinthGear());

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [
                    fight('mimic', tridentLoadout()),
                    fight('gobo', {
                        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                        abilities: [],
                        meleeLevel: 50,
                    }),
                ],
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['equipment'],
            },
            null,
            {}
        );

        const combined = result.results.find((r) => r.candidate.description.includes('Blazing Trident'));
        expect(combined.fights.map((f) => f.applied)).toEqual([true, false]);

        // The armour-only set has no such quarrel with the melee loadout: one
        // purchase, worn in both rooms
        const plate = result.results.find(
            (r) =>
                r.candidate.addedSlots?.[BODY]?.hrid === '/items/anchorbound_plate_body' &&
                r.candidate.addedSlots?.[LEGS]?.hrid === '/items/anchorbound_plate_legs'
        );
        expect(plate.appliedFights).toBe(2);
    });
});

describe('how many simulations an analysis runs at once', () => {
    // getMaxWorkers is mocked to 4 in this file
    let active = null;
    const withSettings = (values) => {
        active?.mockRestore();
        const realGetSetting = config.getSetting.bind(config);
        active = vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key, ...rest) => (key in values ? values[key] : realGetSetting(key, ...rest)));
    };
    afterEach(() => {
        active?.mockRestore();
        active = null;
    });

    test('unset, the default cap of 6 leaves the 4 workers alone', () => {
        withSettings({});
        expect(analysisConcurrency()).toBe(4);
    });

    test('the setting lowers it, and cannot raise it past the workers', () => {
        withSettings({ combatSim_maxConcurrentSims: 2 });
        expect(analysisConcurrency()).toBe(2);
        withSettings({ combatSim_maxConcurrentSims: 32 });
        expect(analysisConcurrency()).toBe(4);
    });

    test('a missing, non-number or out-of-range value never becomes 0', () => {
        for (const bad of [undefined, null, false, 'abc', NaN, 0, -3]) {
            withSettings({ combatSim_maxConcurrentSims: bad });
            expect(analysisConcurrency()).toBeGreaterThanOrEqual(1);
        }
        withSettings({ combatSim_maxConcurrentSims: 'abc' });
        expect(analysisConcurrency()).toBe(4);
    });

    test('ignoring the caps skips the setting', () => {
        withSettings({ combatSim_maxConcurrentSims: 1, combatSim_uncapThreads: true });
        expect(analysisConcurrency()).toBe(4);
    });
});

describe('what a big whole-run analysis gives up to fit', () => {
    test('a small run is not shortened at all', () => {
        expect(labAllFightsTrialBudget(ALL_FIGHTS_SIM_BUDGET, 10)).toEqual({ scale: 1, hours: 10, reduced: false });
    });

    test('a large one trades trial length, proportionally', () => {
        const budget = labAllFightsTrialBudget(ALL_FIGHTS_SIM_BUDGET * 2, 10);
        expect(budget.reduced).toBe(true);
        expect(budget.scale).toBeCloseTo(0.5, 5);
        expect(budget.hours).toBeCloseTo(5, 5);
    });

    test('but never below the floor, however large the run', () => {
        const budget = labAllFightsTrialBudget(ALL_FIGHTS_SIM_BUDGET * 1000, 10);
        expect(budget.scale).toBe(MIN_TRIAL_FRACTION);
        expect(budget.hours).toBe(10 * MIN_TRIAL_FRACTION);
    });

    test('a budget of 0 (or below) never shortens, however large the run', () => {
        expect(labAllFightsTrialBudget(1_000_000, 10, 0)).toEqual({ scale: 1, hours: 10, reduced: false });
        expect(labAllFightsTrialBudget(1_000_000, 10, -5)).toEqual({ scale: 1, hours: 10, reduced: false });
    });

    test('a custom budget moves the point where trials get shorter', () => {
        expect(labAllFightsTrialBudget(100, 10, 100)).toEqual({ scale: 1, hours: 10, reduced: false });
        const budget = labAllFightsTrialBudget(200, 10, 100);
        expect(budget).toMatchObject({ reduced: true });
        expect(budget.scale).toBeCloseTo(0.5, 5);
        expect(labAllFightsTrialBudget(ALL_FIGHTS_SIM_BUDGET * 2, 10, 5000).reduced).toBe(false);
    });

    test('the setting is what a run uses: unset never shortens', async () => {
        const fights = Array.from({ length: 100 }, (_, i) => ({
            monsterHrid: `/monsters/m${i}`,
            monsterName: `M${i}`,
            roomLevel: 100,
            dto: { staminaLevel: 50, meleeLevel: 50, equipment: {}, abilities: [] },
        }));
        buildGameDataPayload.mockReturnValue(buildGameData());
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const seen = [];
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights,
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                abilityTargetLevel: 5,
                modes: ['combat_level'],
            },
            (progress) => seen.push(progress),
            {}
        );
        expect(seen[0].plan.sims).toBeGreaterThan(ALL_FIGHTS_SIM_BUDGET);
        expect(seen[0].plan.reduced).toBe(false);
        expect(result.budget).toMatchObject({ reduced: false, trialScale: 1 });
    });

    test('the run says what it comes to before it starts, and shortens sims rather than dropping fights', async () => {
        // The rule the whole budget hangs on: a row's headline is attempts to
        // clear *every* fight, so a run that left fights out would be answering
        // a question about some other, smaller labyrinth. Trials are bounded;
        // fights never are.
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        // The player's "Shorten above N sims" setting, set to the old fixed budget
        const realGetSetting = config.getSetting.bind(config);
        const spy = vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key, ...rest) =>
                key === 'labSim_allFightsSimBudget' ? ALL_FIGHTS_SIM_BUDGET : realGetSetting(key, ...rest)
            );

        const fights = Array.from({ length: 100 }, (_, i) => ({
            monsterHrid: `/monsters/m${i}`,
            monsterName: `M${i}`,
            roomLevel: 100,
            dto: { staminaLevel: 50, meleeLevel: 50, equipment: {}, abilities: [] },
        }));
        const seen = [];
        onTestFinished(() => spy.mockRestore());

        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights,
                crates: [],
                hours: 10,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                abilityTargetLevel: 5,
                modes: ['combat_level'],
            },
            (progress) => seen.push(progress),
            {}
        );

        // Reported once, before a single simulation, while Stop still costs nothing
        const plan = seen[0].plan;
        expect(plan).toMatchObject({ fights: 100, reduced: true });
        expect(plan.sims).toBeGreaterThan(ALL_FIGHTS_SIM_BUDGET);
        expect(plan.requestedHours).toBe(10);
        expect(plan.hours).toBeLessThan(10);
        expect(result.budget).toMatchObject({ sims: plan.sims, reduced: true, requestedHours: 10 });

        // Every fight still simulated — the baseline pass alone covers all 100
        const simmed = new Set(runLabyrinthSimulation.mock.calls.map(([call]) => call.monsterHrid));
        expect(simmed.size).toBe(100);
        // And what gave instead is the time each one was allowed
        const hours = new Set(runLabyrinthSimulation.mock.calls.map(([call]) => call.hours));
        expect(Math.min(...hours)).toBeCloseTo(10 * plan.trialScale, 5);
        expect(Math.max(...hours)).toBeLessThanOrEqual(10 * plan.trialScale * 3);
    });
});

describe('whether an upgrade is about this loadout at all', () => {
    const swordDTO = {
        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 3 } },
        abilities: [{ hrid: '/abilities/fierce_aura', level: 10 }, { hrid: '/abilities/smack', level: 20 }, null],
    };

    test('a combat level is every fight, because levels are not worn', () => {
        expect(candidateAppliesToDTO({ type: 'combat_level', skillKey: 'meleeLevel' }, swordDTO)).toBe(true);
    });

    test('a tier upgrade where the piece it replaces is worn', () => {
        const candidate = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
        };

        expect(candidateAppliesToDTO(candidate, swordDTO)).toBe(true);
    });

    test('and anywhere else the same purchase would be an upgrade too', () => {
        // One purchase serves every loadout. Matching only the exact item it was
        // generated against credited it for one room and charged full price
        const candidate = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
        };
        const otherSword = { equipment: { [MAIN_HAND]: { hrid: '/items/plain_sword', enhancementLevel: 0 } } };
        const gameData = {
            itemDetailMap: {
                '/items/regal_sword_refined': {
                    itemLevel: 60,
                    equipmentDetail: { combatStats: { slashDamage: 15 } },
                },
                '/items/plain_sword': { itemLevel: 40, equipmentDetail: { combatStats: { slashDamage: 5 } } },
                '/items/master_sword': { itemLevel: 80, equipmentDetail: { combatStats: { slashDamage: 25 } } },
                '/items/fine_staff': { itemLevel: 40, equipmentDetail: { combatStats: { magicDamage: 9 } } },
            },
        };

        expect(candidateAppliesToDTO(candidate, otherSword, gameData)).toBe(true);
    });

    test('but never a step down, nor into a loadout that fights another way', () => {
        const candidate = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
        };
        const gameData = {
            itemDetailMap: {
                '/items/regal_sword_refined': {
                    itemLevel: 60,
                    equipmentDetail: { combatStats: { slashDamage: 15 } },
                },
                '/items/master_sword': { itemLevel: 80, equipmentDetail: { combatStats: { slashDamage: 25 } } },
                '/items/fine_staff': { itemLevel: 40, equipmentDetail: { combatStats: { magicDamage: 9 } } },
            },
        };
        const better = { equipment: { [MAIN_HAND]: { hrid: '/items/master_sword', enhancementLevel: 0 } } };
        const caster = { equipment: { [MAIN_HAND]: { hrid: '/items/fine_staff', enhancementLevel: 0 } } };

        expect(candidateAppliesToDTO(candidate, better, gameData)).toBe(false);
        expect(candidateAppliesToDTO(candidate, caster, gameData)).toBe(false);
    });

    test('and not into a hand that a two-hander is already using', () => {
        // A sword installed beside a bow is a kit the game would never wear;
        // trading between them is what the cross-slot candidates are for
        const candidate = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
        };
        const archer = {
            equipment: { '/equipment_types/two_hand': { hrid: '/items/fine_bow', enhancementLevel: 0 } },
        };

        expect(candidateAppliesToDTO(candidate, archer, {})).toBe(false);
    });

    test('an enhancement not once the piece is already at that level', () => {
        const candidate = {
            type: 'enhancement',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/fine_sword',
            upgradeLevel: 3,
        };

        expect(candidateAppliesToDTO(candidate, swordDTO)).toBe(false);
        expect(candidateAppliesToDTO({ ...candidate, upgradeLevel: 7 }, swordDTO)).toBe(true);
    });

    test('filling a bare slot only where the slot is bare', () => {
        const candidate = { type: 'tier', slot: BACK, currentHrid: '', upgradeHrid: '/items/plain_cape' };

        expect(candidateAppliesToDTO(candidate, swordDTO)).toBe(true);
        expect(candidateAppliesToDTO(candidate, { equipment: { [BACK]: { hrid: '/items/plain_cape' } } })).toBe(false);
    });

    test('an ability level only where the loadout casts it', () => {
        const candidate = {
            type: 'ability_level',
            slot: 'ability_1',
            upgradeHrid: '/abilities/smack',
            upgradeLevel: 30,
        };

        expect(candidateAppliesToDTO(candidate, swordDTO)).toBe(true);
        expect(candidateAppliesToDTO({ ...candidate, upgradeHrid: '/abilities/fireball' }, swordDTO)).toBe(false);
    });

    test('but an ability swap brings its own, so it applies anywhere it is not already up', () => {
        const swap = {
            type: 'ability_swap',
            slot: 'ability_0',
            upgradeHrid: '/abilities/critical_aura',
            upgradeLevel: 20,
        };

        expect(candidateAppliesToDTO(swap, swordDTO)).toBe(true);
        expect(candidateAppliesToDTO(swap, { abilities: [{ hrid: '/abilities/critical_aura', level: 20 }] })).toBe(
            false
        );
    });

    test('a cross-slot swap needs every piece it would remove', () => {
        const candidate = {
            type: 'cross_slot',
            addedSlots: { '/equipment_types/two_hand': { hrid: '/items/fine_bow' } },
            clearedSlots: [MAIN_HAND],
            removedItems: [{ hrid: '/items/fine_sword' }],
        };

        expect(candidateAppliesToDTO(candidate, swordDTO)).toBe(true);
        expect(candidateAppliesToDTO(candidate, { equipment: {} })).toBe(false);
    });

    test('nothing to apply it to is not an application', () => {
        expect(candidateAppliesToDTO({ type: 'tier', slot: MAIN_HAND }, null)).toBe(false);
        expect(candidateAppliesToDTO(null, swordDTO)).toBe(false);
    });
});

describe('generateSkillingEquipmentCandidates targetSkill filtering', () => {
    beforeEach(() => {
        // Every candidate is now priced *and* explained on generation, so both
        // price lookups have to answer rather than leaking from another describe
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 5_000_000, bid: 4_000_000 });
    });

    function skillingGameData() {
        return {
            itemDetailMap: {
                '/items/spatula': {
                    name: 'Spatula',
                    itemLevel: 50,
                    equipmentDetail: { type: '/equipment_types/tool', noncombatStats: { cookingSpeed: 0.1 } },
                },
                '/items/wisdom_necklace': {
                    name: 'Wisdom Necklace',
                    itemLevel: 50,
                    equipmentDetail: { type: '/equipment_types/neck', noncombatStats: { skillingSpeed: 0.05 } },
                },
            },
        };
    }

    test('restricts candidates to the target skill loadout when set', () => {
        const editorDTO = {
            equipment: { '/equipment_types/tool': { hrid: '/items/spatula', enhancementLevel: 0 } },
        };
        const map = {
            '/skills/alchemy': {
                '/equipment_types/neck': { hrid: '/items/wisdom_necklace', enhancementLevel: 0 },
            },
        };

        const all = generateSkillingEquipmentCandidates(editorDTO, skillingGameData(), map);
        const enhancements = all.filter((c) => c.type === 'enhancement');
        expect(enhancements.map((c) => c.currentHrid).sort()).toEqual(['/items/spatula', '/items/wisdom_necklace']);

        // The necklace is generic skilling gear, so every skill not already
        // wearing it is offered one — and each offer names the skill it is for
        const offers = all.filter((c) => c.type === 'skilling_gear');
        expect(offers.length).toBeGreaterThan(0);
        expect(offers.every((c) => c.skillKey)).toBe(true);
        expect(offers.some((c) => c.skillKey === '/skills/alchemy')).toBe(false);

        const alchemyOnly = generateSkillingEquipmentCandidates(editorDTO, skillingGameData(), map, '/skills/alchemy');
        expect(alchemyOnly.map((c) => c.currentHrid)).toEqual(['/items/wisdom_necklace']);
    });

    test('every candidate carries the breakdown its row can be expanded into', () => {
        // Without it the Skilling tab had a Cost column and no way to ask what
        // the number was made of — the one place a dash reads as free
        const editorDTO = {
            equipment: { '/equipment_types/tool': { hrid: '/items/spatula', enhancementLevel: 0 } },
        };

        const all = generateSkillingEquipmentCandidates(editorDTO, skillingGameData(), {});

        expect(all.length).toBeGreaterThan(0);
        expect(all.every((c) => c.costDetail)).toBe(true);
        for (const candidate of all) {
            expect(Array.isArray(candidate.costDetail.buys)).toBe(true);
            expect(Array.isArray(candidate.costDetail.unpriced)).toBe(true);
        }
    });

    test('a skilling piece replacing combat gear records what it keeps, so the row can say why it costs so much', () => {
        const gameData = skillingGameData();
        gameData.itemDetailMap['/items/plate_body'] = {
            name: 'Plate Body',
            itemLevel: 80,
            equipmentDetail: { type: '/equipment_types/body', combatStats: { armor: 20 }, noncombatStats: {} },
        };
        gameData.itemDetailMap['/items/lumberjack_top'] = {
            name: "Lumberjack's Top",
            itemLevel: 80,
            equipmentDetail: { type: '/equipment_types/body', noncombatStats: { woodcuttingSpeed: 0.2 } },
        };
        const editorDTO = {
            equipment: { '/equipment_types/body': { hrid: '/items/plate_body', enhancementLevel: 3 } },
        };

        const all = generateSkillingEquipmentCandidates(editorDTO, gameData, {}, '/skills/woodcutting');
        const swap = all.find((c) => c.upgradeHrid === '/items/lumberjack_top');

        expect(swap).toBeDefined();
        expect(swap.costDetail.kept?.map((k) => k.name)).toEqual(['Plate Body']);
        // The resale it deliberately does not credit, which is the whole
        // explanation for a cost that looks too high
        expect(swap.costDetail.keptValue).toBeGreaterThanOrEqual(0);
    });

    test('philo-accessory dedup keys on enhancement level, so two loadouts wearing the same ring at different levels each get their own candidate', () => {
        // Regression: the philo dedup key used to omit currentLevel, so the
        // second loadout's candidate (same slot/upgrade/current hrid, different
        // level) was silently dropped as "already seen" — and since
        // applyToEquipment matches on the exact (hrid, enhancementLevel) pair,
        // that loadout's Philosopher's-ring upgrade never got offered at all.
        const gameData = skillingGameData();
        gameData.itemDetailMap['/items/ring_of_speed'] = {
            name: 'Ring of Speed',
            itemLevel: 50,
            equipmentDetail: { type: '/equipment_types/ring', noncombatStats: {} },
        };
        gameData.itemDetailMap['/items/philosophers_ring'] = {
            name: "Philosopher's Ring",
            itemLevel: 1,
            equipmentDetail: { type: '/equipment_types/ring', noncombatStats: { skillingSpeed: 0.02 } },
        };

        const editorDTO = {
            equipment: { '/equipment_types/ring': { hrid: '/items/ring_of_speed', enhancementLevel: 10 } },
        };
        const map = {
            '/skills/alchemy': {
                '/equipment_types/ring': { hrid: '/items/ring_of_speed', enhancementLevel: 5 },
            },
        };

        const all = generateSkillingEquipmentCandidates(editorDTO, gameData, map);
        // type 'tier' is specific to addPhiloAccessoryCandidates — the generic
        // "gear you aren't wearing" generator can also offer this same item as
        // a 'skilling_gear' candidate for unrelated skills, which isn't what
        // this regression is about
        const philoCandidates = all.filter((c) => c.type === 'tier' && c.upgradeHrid === '/items/philosophers_ring');

        expect(philoCandidates.map((c) => c.currentLevel).sort((a, b) => a - b)).toEqual([5, 10]);
    });
});

describe("Philosopher's accessories are offered wherever the slot is worn", () => {
    const NECK = '/equipment_types/neck';
    const neckGameData = () => ({
        actionDetailMap: {},
        itemDetailMap: {
            '/items/necklace_of_speed': {
                name: 'Necklace Of Speed',
                itemLevel: 75,
                equipmentDetail: { type: NECK, combatStats: { attackSpeed: 0.03, castSpeed: 0.03 } },
            },
            '/items/philosophers_necklace': {
                name: "Philosopher's Necklace",
                itemLevel: 90,
                equipmentDetail: {
                    type: NECK,
                    // The real shape: every style's damage and accuracy at once
                    combatStats: {
                        attackSpeed: 0.03,
                        castSpeed: 0.03,
                        slashDamage: 0.04,
                        stabDamage: 0.04,
                        smashDamage: 0.04,
                        rangedDamage: 0.04,
                        magicDamage: 0.04,
                        slashAccuracy: 0.04,
                        stabAccuracy: 0.04,
                        smashAccuracy: 0.04,
                        rangedAccuracy: 0.04,
                        magicAccuracy: 0.04,
                        defensiveDamage: 0.04,
                    },
                },
            },
        },
    });

    test('the necklace swap applies to a loadout wearing a styleless speed necklace', () => {
        // Regression: the all-style Philosopher's Necklace tie-broke to
        // 'melee_stab' while the speed necklace read 'defensive', and the
        // role-substitution filter refused the swap in every loadout — the row
        // vanished from the all-fights table while the ring and earrings
        // (both sides styleless) sailed through.
        const dto = {
            equipment: { [NECK]: { hrid: '/items/necklace_of_speed', enhancementLevel: 5 } },
            abilities: [],
        };
        const gameData = neckGameData();
        const candidates = generateCandidates(dto, gameData, 'equipment');
        const philo = candidates.find((c) => c.upgradeHrid === '/items/philosophers_necklace');

        expect(philo).toBeTruthy();
        expect(candidateAppliesToDTO(philo, dto, gameData)).toBe(true);
    });

    test('already wearing it that high is the one refusal; lower is still an upgrade', () => {
        const gameData = neckGameData();
        const candidate = {
            slot: NECK,
            currentHrid: '/items/necklace_of_speed',
            currentLevel: 5,
            upgradeHrid: '/items/philosophers_necklace',
            upgradeLevel: 5,
            type: 'tier',
        };
        const wearingHigh = {
            equipment: { [NECK]: { hrid: '/items/philosophers_necklace', enhancementLevel: 5 } },
        };
        const wearingLow = {
            equipment: { [NECK]: { hrid: '/items/philosophers_necklace', enhancementLevel: 3 } },
        };
        expect(candidateAppliesToDTO(candidate, wearingHigh, gameData)).toBe(false);
        expect(candidateAppliesToDTO(candidate, wearingLow, gameData)).toBe(true);
    });
});

describe('the off-hand a two-hander is traded for', () => {
    const TWO_HAND = '/equipment_types/two_hand';
    const MAIN = '/equipment_types/main_hand';
    const OFF = '/equipment_types/off_hand';

    function weaponGameData() {
        return {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/cursed_bow': {
                    name: 'Cursed Bow',
                    itemLevel: 80,
                    equipmentDetail: { type: TWO_HAND, combatStats: { rangedDamage: 30, rangedAccuracy: 10 } },
                },
                '/items/sundering_crossbow': {
                    name: 'Sundering Crossbow',
                    itemLevel: 90,
                    equipmentDetail: { type: MAIN, combatStats: { rangedDamage: 25, rangedAccuracy: 8 } },
                },
                '/items/manticore_shield': {
                    name: 'Manticore Shield',
                    itemLevel: 70,
                    equipmentDetail: { type: OFF, combatStats: { rangedAccuracy: 5, armor: 2 } },
                },
                '/items/knights_aegis': {
                    name: "Knight's Aegis",
                    itemLevel: 85,
                    equipmentDetail: { type: OFF, combatStats: { slashAccuracy: 9, armor: 12 } },
                },
                '/items/plain_buckler': {
                    name: 'Plain Buckler',
                    itemLevel: 75,
                    equipmentDetail: { type: OFF, combatStats: { armor: 8 } },
                },
            },
        };
    }

    const offHandsOffered = (gameData) => {
        const player = { equipment: { [TWO_HAND]: { hrid: '/items/cursed_bow', enhancementLevel: 10 } } };
        return generateCandidates(player, gameData, 'equipment')
            .filter((c) => c.type === 'cross_slot' && c.addedSlots?.[OFF])
            .map((c) => c.addedSlots[OFF].hrid);
    };

    test('never one built for another style, however high its item level', () => {
        // A shield with melee accuracy paired with a crossbow offers a ranged
        // build a piece whose whole offensive contribution is dead weight
        expect(offHandsOffered(weaponGameData())).not.toContain('/items/knights_aegis');
    });

    test('the one that matches the weapon is offered', () => {
        expect(offHandsOffered(weaponGameData())).toContain('/items/manticore_shield');
    });

    test('and a purely defensive one, which suits anybody', () => {
        expect(offHandsOffered(weaponGameData())).toContain('/items/plain_buckler');
    });

    test('a melee weapon is offered the melee shield, which is what it is for', () => {
        const gameData = weaponGameData();
        gameData.itemDetailMap['/items/cursed_bow'].equipmentDetail.combatStats = {
            slashDamage: 30,
            slashAccuracy: 10,
        };
        gameData.itemDetailMap['/items/sundering_crossbow'].equipmentDetail.combatStats = {
            slashDamage: 25,
            slashAccuracy: 8,
        };

        expect(offHandsOffered(gameData)).toContain('/items/knights_aegis');
    });
});

describe('what a set of upgrades is worth together', () => {
    const MAIN = '/equipment_types/main_hand';

    function comboSetup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        const fights = [
            {
                monsterHrid: '/monsters/goblin',
                monsterName: 'Goblin',
                roomLevel: 100,
                dto: { equipment: { [MAIN]: { hrid: '/items/fine_sword', enhancementLevel: 0 } }, meleeLevel: 50 },
            },
        ];
        return {
            picks: [
                {
                    candidate: {
                        type: 'combat_level',
                        skillKey: 'meleeLevel',
                        slot: 'combat_level|meleeLevel',
                        upgradeLevel: 55,
                        description: 'Melee 50 → 55',
                    },
                    attemptsDelta: -1,
                },
                {
                    candidate: {
                        type: 'tier',
                        slot: MAIN,
                        currentHrid: '/items/fine_sword',
                        upgradeHrid: '/items/regal_sword_refined',
                        upgradeLevel: 10,
                        description: 'Fine Sword → Regal Sword',
                    },
                    attemptsDelta: -1,
                },
            ],
            baseline: {
                fights: [{ monsterHrid: '/monsters/goblin', roomLevel: 100, winRate: 0.5, trials: 100 }],
                expectedAttempts: 2,
            },
            context: { fights, crates: [], hours: 1, communityBuffs: {}, labyrinthCombatBuffs: [] },
            pairing: { seed: 7, rules: [] },
        };
    }

    test('the pair is simulated wearing both at once', async () => {
        const setup = comboSetup();
        runLabyrinthSimulation.mockImplementation(async ({ playerDTOs }) => {
            const dto = playerDTOs[0];
            const both = dto.meleeLevel === 55 && dto.equipment[MAIN].hrid === '/items/regal_sword_refined';
            return { labyAttemptCount: 100, encounters: both ? 80 : 50 };
        });

        const check = await runLabyrinthCombinationCheck(setup, null, {});

        expect(check.fights[0].winRate).toBeCloseTo(0.8, 5);
        expect(check.fights[0].installed).toHaveLength(2);
    });

    test('and the overlap is what the parts promised but the set did not deliver', async () => {
        // Two upgrades that both rescue the same room each got credited with
        // rescuing it; only one of them can be the reason it is now won
        const setup = comboSetup();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 66.7 });

        const check = await runLabyrinthCombinationCheck(setup, null, {});

        expect(check.summedDelta).toBe(-2);
        expect(check.attemptsDelta).toBeCloseTo(1.5 - 2, 1);
        expect(check.overlap).toBeGreaterThan(0);
    });

    test('an upgrade that does not belong in a loadout is not installed there', async () => {
        const setup = comboSetup();
        setup.context.fights[0].dto.equipment = {
            '/equipment_types/two_hand': { hrid: '/items/grand_cape_refined', enhancementLevel: 0 },
        };
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });

        const check = await runLabyrinthCombinationCheck(setup, null, {});

        expect(check.fights[0].installed).toEqual(['Melee 50 → 55']);
    });

    test('two picks for one slot are not both worn — the room gets the better one', async () => {
        // The plan buys a second chestpiece for the rooms the first cannot
        // reach; a room that both fit wears whichever is better *there*, which
        // is exactly what the second one was valued at
        const setup = comboSetup();
        setup.picks = [
            {
                candidate: {
                    type: 'tier',
                    slot: MAIN,
                    currentHrid: '/items/fine_sword',
                    upgradeHrid: '/items/regal_sword_refined',
                    upgradeLevel: 10,
                    description: 'Regal Sword',
                },
                attemptsDelta: -1,
                fights: [{ winRateDelta: 0.02 }],
            },
            {
                candidate: {
                    type: 'tier',
                    slot: MAIN,
                    currentHrid: '/items/fine_sword',
                    upgradeHrid: '/items/grand_cape_refined',
                    upgradeLevel: 10,
                    description: 'Other Sword',
                },
                attemptsDelta: -1,
                fights: [{ winRateDelta: 0.11 }],
            },
        ];
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 60 });

        const check = await runLabyrinthCombinationCheck(setup, null, {});

        expect(check.fights[0].installed).toEqual(['Other Sword']);
    });

    test('nothing to check is an error rather than a confident zero', async () => {
        const setup = comboSetup();

        await expect(runLabyrinthCombinationCheck({ ...setup, picks: [] }, null, {})).rejects.toThrow();
    });
});

describe('close-call re-sims', () => {
    /** A row as the first pass builds one, gaining `delta`% DPS for `cost` with a ±`noise`% error */
    const row = (name, cost, delta, noise, extra = {}) => ({
        candidate: { type: 'enhancement', description: name, slot: name },
        cost,
        deltas: { dps: delta, xp: 0, profit: 0, encounters: 0, deaths: 0 },
        goldPer: {
            dps: delta > 0 ? (cost * 0.01) / delta : Infinity,
            xp: Infinity,
            profit: Infinity,
            encounters: Infinity,
        },
        noise: { dps: noise, xp: noise, profit: noise, encounters: noise, deaths: noise },
        metrics: { profitPerHour: 0 },
        economics: { profitGainPerHour: 0 },
        ...extra,
    });
    const names = (rows) => rows.map((r) => r.candidate.description);

    describe('closeCallRows', () => {
        test('the leader and every row whose gold-per range reaches the leader’s worst case; a clear row stays out', () => {
            const rows = [row('A', 100, 2, 0.5), row('B', 110, 2, 0.5), row('C', 1000, 2, 0.1)];
            expect(names(closeCallRows(rows))).toEqual(['A', 'B']);
        });

        test('a leader clear of everything: nothing to re-sim', () => {
            expect(closeCallRows([row('A', 100, 5, 0.1), row('B', 1000, 2, 0.1)])).toEqual([]);
            expect(closeCallRows([row('A', 100, 5, 3)])).toEqual([]);
            expect(closeCallRows([])).toEqual([]);
        });

        test('combat levels, free rows, unpriced rows and rows with no gain take no part', () => {
            const rows = [
                row('A', 100, 2, 0.5),
                row('Level', 100, 2, 0.5, { candidate: { type: 'combat_level', description: 'Level' } }),
                row('Free', 0, 2, 0.5),
                row('NoPrice', null, 2, 0.5),
                row('Unpriced', 100, 2, 0.5, { costUnpriced: ['Coffee'] }),
                row('Worse', 100, -1, 0.5),
            ];
            expect(closeCallRows(rows)).toEqual([]);
        });

        test('at most RESIM_MAX_ROWS, closest to the leader first', () => {
            const rows = Array.from({ length: 12 }, (_, i) => row(`R${i}`, 100 + i, 2, 1));
            const close = closeCallRows(rows);
            expect(close).toHaveLength(RESIM_MAX_ROWS);
            expect(names(close)).toEqual(Array.from({ length: RESIM_MAX_ROWS }, (_, i) => `R${i}`));
        });
    });

    describe('resimCloseCallRows', () => {
        const context = (overrides = {}) => ({
            firstPassMs: 0,
            firstPassSims: 4,
            hours: 10,
            now: () => 0,
            lanes: 2,
            ...overrides,
        });
        /** Re-measures each row with its error shrunk by √multiplier, and `shift` moved onto the named rows' gain */
        const shrinking =
            (shift = {}, seen = []) =>
            async (rows, multiplier) => {
                seen.push([multiplier, names(rows)]);
                return rows.map((r) => {
                    const name = r.candidate.description;
                    const delta = r.deltas.dps + (shift[name] || 0);
                    return row(name, r.cost, delta, r.noise.dps / Math.sqrt(multiplier), { candidate: r.candidate });
                });
            };

        test('rows that separate after 2× stop there; rows never close are untouched; each re-simmed row says so', async () => {
            const rows = [row('A', 100, 2, 0.5), row('B', 110, 2, 0.5), row('C', 1000, 2, 0.1)];
            const c = rows[2];
            const seen = [];
            const out = await resimCloseCallRows(rows, { ...context(), runRound: shrinking({ A: 3 }, seen) });
            expect(seen).toEqual([[2, ['A', 'B']]]);
            expect(out).toMatchObject({ ran: true, rounds: 1, rows: 2, reason: 'separated', hours: 20 });
            expect(rows[2]).toBe(c);
            expect(rows[0].resim).toEqual({ hours: 20, multiplier: 2, rounds: 1, noiseBefore: expect.any(Object) });
            expect(rows[0].resim.noiseBefore.dps).toBe(0.5);
            expect(rows[0].noise.dps).toBeCloseTo(0.5 / Math.SQRT2);
        });

        test('still close after 2× goes on to 4×, then stops at the last multiplier', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            const seen = [];
            const out = await resimCloseCallRows(rows, { ...context(), runRound: shrinking({}, seen) });
            expect(seen.map(([m]) => m)).toEqual([2, 4]);
            expect(out).toMatchObject({ rounds: 2, reason: 'max-hours', hours: 40 });
            expect(rows[1].resim).toMatchObject({ multiplier: 4, rounds: 2 });
            expect(rows[1].resim.noiseBefore.dps).toBe(2);
        });

        test('nothing close: no round runs', async () => {
            const runRound = vi.fn();
            const rows = [row('A', 100, 5, 0.1), row('B', 1000, 2, 0.1)];
            expect(await resimCloseCallRows(rows, { ...context(), runRound })).toMatchObject({
                rounds: 0,
                rows: 0,
                reason: 'separated',
            });
            expect(runRound).not.toHaveBeenCalled();
        });

        test('a round that would not fit the time budget is not started, and nothing changes', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            const before = [...rows];
            const runRound = vi.fn();
            // 40 s first pass over 4 sims, 2 lanes: one sim ~20 s; a 2× round is (1 + 1) × 2 × 20 s = 80 s > 40 s
            const out = await resimCloseCallRows(rows, { ...context({ firstPassMs: 40_000 }), runRound });
            expect(out).toMatchObject({ rounds: 0, reason: 'time-cap', budgetMs: 40_000 });
            expect(runRound).not.toHaveBeenCalled();
            expect(rows).toEqual(before);
        });

        test('a time cap of Infinity (the setting at 0) never refuses a round, however slow the first pass', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            const runRound = vi.fn(shrinking());
            const out = await resimCloseCallRows(rows, {
                ...context({ firstPassMs: 40_000 }),
                maxBudgetMs: Infinity,
                runRound,
            });
            expect(runRound).toHaveBeenCalled();
            expect(out.reason).not.toBe('time-cap');
            expect(out.budgetMs).toBe(Infinity);
        });

        test('a custom ceiling bounds the budget, and the 30 s floor still applies below it', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            const runRound = vi.fn();
            const slow = await resimCloseCallRows(rows, {
                ...context({ firstPassMs: 3_600_000 }),
                maxBudgetMs: 2 * 60 * 1000,
                runRound,
            });
            expect(slow.budgetMs).toBe(120_000);
            const quick = await resimCloseCallRows(rows, {
                ...context({ firstPassMs: 1000 }),
                maxBudgetMs: 5 * 60 * 1000,
                runRound,
            });
            expect(quick.budgetMs).toBe(RESIM_MIN_BUDGET_MS);
        });

        test('with no ceiling passed it reads the minutes setting (default 10, 0 = none)', async () => {
            const realGetSetting = config.getSetting.bind(config);
            let minutes;
            const spy = vi
                .spyOn(config, 'getSetting')
                .mockImplementation((key, ...rest) =>
                    key === 'combatSim_resimMaxMinutes' ? minutes : realGetSetting(key, ...rest)
                );
            onTestFinished(() => spy.mockRestore());
            const run = (firstPassMs) =>
                resimCloseCallRows([row('A', 100, 2, 2), row('B', 101, 2, 2)], {
                    ...context({ firstPassMs }),
                    runRound: vi.fn(),
                });
            minutes = undefined;
            expect((await run(3_600_000)).budgetMs).toBe(10 * 60 * 1000);
            minutes = 3;
            expect((await run(3_600_000)).budgetMs).toBe(3 * 60 * 1000);
            minutes = 0;
            expect((await run(3_600_000)).budgetMs).toBe(Infinity);
        });

        test('the second round is refused once the first has used the budget', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            let clock = 0;
            const runRound = async (r, m) => {
                clock += RESIM_MIN_BUDGET_MS - 1000;
                return shrinking()(r, m);
            };
            const out = await resimCloseCallRows(rows, {
                ...context({ firstPassMs: 1000, now: () => clock }),
                runRound,
            });
            expect(out).toMatchObject({ rounds: 1, reason: 'time-cap', hours: 20 });
        });

        test('Stop during a round applies nothing from it', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            const before = [...rows];
            const out = await resimCloseCallRows(rows, { ...context(), runRound: async () => null });
            expect(out).toMatchObject({ rounds: 0, reason: 'stopped' });
            expect(rows).toEqual(before);
            expect(rows.some((r) => r.resim)).toBe(false);
        });

        test('Stop between rounds keeps the finished round', async () => {
            const rows = [row('A', 100, 2, 2), row('B', 101, 2, 2)];
            let stopped = false;
            const out = await resimCloseCallRows(rows, {
                ...context(),
                abortSignal: () => stopped,
                runRound: async (r, m) => {
                    const measured = await shrinking()(r, m);
                    stopped = true;
                    return measured;
                },
            });
            expect(out).toMatchObject({ rounds: 1, reason: 'stopped' });
            expect(rows.every((r) => r.resim?.multiplier === 2)).toBe(true);
        });
    });

    describe('in an analysis', () => {
        function setup(resimCloseCalls) {
            const gameData = buildGameData();
            buildGameDataPayload.mockReturnValue(gameData);
            calculateSimRevenue.mockReturnValue({ totalRevenue: 0, itemRevenues: [] });
            resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
            getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
            plannedWorkerCount.mockReturnValue(1);
            runSimulation.mockClear();
            // A few encounters an hour, so every gain is inside a wide error bar and the rows stay close
            runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
                const level = playerDTOs[0].equipment[MAIN_HAND]?.enhancementLevel || 0;
                return {
                    simulatedTime: hours * 3600 * 1e9,
                    encounters: 5 * hours,
                    deaths: {},
                    totalDamageDealt: { '/players/me': (1000 + level) * hours * 3600 },
                    experienceGained: {},
                };
            });
            return {
                playerDTOs: [
                    {
                        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 5 } },
                        abilities: [],
                        hrid: '/players/me',
                    },
                ],
                playerIndex: 0,
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 10,
                communityBuffs: {},
                upgradeModes: ['equipment'],
                enhancementSteps: 3,
                resimCloseCalls,
            };
        }
        const hoursRun = () => runSimulation.mock.calls.map((call) => call[0].hours);

        test('the up-front count is the total the run opens its progress with', async () => {
            const progress = [];
            const params = setup(false);
            const counted = estimateUpgradeSims({ ...params, playerDTOs: structuredClone(params.playerDTOs) });
            await runUpgradeAnalysis(params, (p) => progress.push(p), { now: () => 0 });
            expect(counted).toBeGreaterThan(1);
            expect(counted).toBe(progress[0].total);
        });

        test('off: one pass at the chosen hours, no re-sim record', async () => {
            const result = await runUpgradeAnalysis(setup(false), null, { now: () => 0 });
            expect(new Set(hoursRun())).toEqual(new Set([10]));
            expect(result.resim).toBeNull();
            expect(result.results.some((r) => r.resim)).toBe(false);
        });

        test('on: the close rows and a baseline of their own length again at 20h then 40h, stamped', async () => {
            const progress = [];
            const result = await runUpgradeAnalysis(setup(true), (p) => progress.push(p), { now: () => 0 });
            const at20 = runSimulation.mock.calls.filter((call) => call[0].hours === 20);
            // The 2× baseline is the unchanged party
            expect(at20[0][0].playerDTOs[0].equipment[MAIN_HAND].enhancementLevel).toBe(5);
            expect(result.resim).toMatchObject({ ran: true, rounds: 2, reason: 'max-hours', hours: 40 });
            const resimmed = result.results.filter((r) => r.resim);
            expect(resimmed.length).toBe(at20.length - 1);
            expect(resimmed.length).toBe(result.resim.rows);
            expect(resimmed.every((r) => r.resim.hours === 40 && r.noise.dps < r.resim.noiseBefore.dps)).toBe(true);
            // Every sim ran on one worker, as the first pass does
            expect(runSimulation.mock.calls.every((call) => call[2]?.workers === 1)).toBe(true);
            // The bar's total grew with each round and never ran past it
            const last = progress[progress.length - 1];
            expect(progress.some((p) => p.phase === 'resim')).toBe(true);
            expect(progress.every((p) => p.current <= p.total)).toBe(true);
            expect(last.current).toBe(last.total);
        });

        test('a re-simmed row’s figures sit on the table baseline: its gain there is the paired gain, same sign', async () => {
            // Longer runs read lower across the board, baseline and candidates alike: the paired gain is +1 DPS per
            // level, but a long-run row against the 10h baseline would read as a loss
            const params = setup(true);
            const sim = runSimulation.getMockImplementation();
            runSimulation.mockImplementation(async (args, ...rest) => {
                const result = await sim(args, ...rest);
                const level = args.playerDTOs[0].equipment[MAIN_HAND]?.enhancementLevel || 0;
                result.totalDamageDealt['/players/me'] = (1000 + level - args.hours / 2) * args.hours * 3600;
                return result;
            });
            const result = await runUpgradeAnalysis(params, null, { now: () => 0 });
            const resimmed = result.results.filter((r) => r.resim && r.candidate.type === 'enhancement');
            expect(resimmed.length).toBeGreaterThan(0);
            for (const r of resimmed) {
                const gain = r.metrics.dps - result.baseline.dps;
                expect(Math.sign(gain)).toBe(Math.sign(r.deltas.dps));
                expect(gain).toBeCloseTo(r.candidate.upgradeLevel - 5, 0);
                expect((gain / result.baseline.dps) * 100).toBeCloseTo(r.deltas.dps, 8);
            }
        });

        test('a re-simmed row’s time to afford divides by the table’s profit rate, as every other row’s does', async () => {
            const params = setup(true);
            // A long run earns twice the rate: a row's own long baseline would halve its time to afford
            calculateSimRevenue.mockImplementation((simResult) => {
                const hours = simResult.simulatedTime / 3600 / 1e9;
                const perHour = hours > 10 ? 2_000_000 : 1_000_000;
                return {
                    totalRevenue: perHour * hours,
                    netPerHour: perHour,
                    revenuePerHour: perHour,
                    costPerHour: 0,
                    itemRevenues: [],
                };
            });
            const result = await runUpgradeAnalysis(params, null, { now: () => 0 });
            const rate = result.baseline.profitPerHour;
            expect(rate).toBeGreaterThan(0);
            const resimmed = result.results.filter((r) => r.resim && Number.isFinite(r.candidate.cost));
            expect(resimmed.length).toBeGreaterThan(0);
            for (const r of resimmed) expect(r.economics.paybackHours).toBeCloseTo(r.candidate.cost / rate);
        });

        test('progress carries the weighted time left: none before a sim has finished, the re-sim rounds included', async () => {
            let clock = 0;
            // Every sim takes a second of the test's clock, a 2× one two and a 4× one four
            const params = setup(true);
            const sim = runSimulation.getMockImplementation();
            runSimulation.mockImplementation(async (args, ...rest) => {
                clock += 1000 * (args.hours / 10);
                return sim(args, ...rest);
            });
            const progress = [];
            await runUpgradeAnalysis(params, (p) => progress.push(p), { now: () => clock });
            expect(progress[0].remainingMs).toBeNull();
            const afterBaseline = progress.find((p) => p.description === 'Baseline complete');
            expect(afterBaseline.remainingMs).toBeGreaterThan(0);
            // A round's start adds its sims, at their multiple of the hours, to what is left
            const roundStart = progress.find((p) => p.phase === 'resim');
            const before = progress[progress.indexOf(roundStart) - 1];
            expect(roundStart.remainingMs).toBeGreaterThan(before.remainingMs);
            expect(progress[progress.length - 1].remainingMs).toBe(0);
        });

        test('Stop once the re-sims start leaves every row as the first pass measured it', async () => {
            let stopped = false;
            const first = await runUpgradeAnalysis(setup(false), null, { now: () => 0 });
            const result = await runUpgradeAnalysis(
                setup(true),
                (p) => {
                    if (p.phase === 'resim') stopped = true;
                },
                { now: () => 0, abortSignal: () => stopped }
            );
            expect(result.resim).toMatchObject({ rounds: 0, reason: 'stopped' });
            expect(result.results.some((r) => r.resim)).toBe(false);
            const dps = (res) =>
                Object.fromEntries(res.results.map((r) => [r.candidate.description, r.deltas.dps.toFixed(6)]));
            expect(dps(result)).toEqual(dps(first));
        });
    });
});

describe('how many simulations run at once', () => {
    function combatSetup(hours) {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        calculateSimRevenue.mockReturnValue({ totalRevenue: 0, itemRevenues: [] });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours,
            communityBuffs: {},
            upgradeMode: 'equipment',
        };
    }

    function trackPeak() {
        let running = 0;
        const seen = { peak: 0 };
        // Call history accumulates across tests, and this one reads it
        runSimulation.mockClear();
        runSimulation.mockImplementation(async () => {
            running++;
            seen.peak = Math.max(seen.peak, running);
            await new Promise((resolve) => setTimeout(resolve, 0));
            running--;
            return { simulatedTime: 3.6e12, deaths: 0, playerRanOutOfFood: false };
        });
        return seen;
    }

    test('several, when each simulation is only one worker', async () => {
        // A short run does not split itself, so the rest of the machine was idle
        plannedWorkerCount.mockReturnValue(1);
        const seen = trackPeak();

        await runUpgradeAnalysis(combatSetup(4), null, {});

        expect(seen.peak).toBeGreaterThan(1);
    });

    test('several at long hours too, one worker each rather than one split run', async () => {
        // Splitting a candidate across the workers makes it pay the startup and
        // the game-data clone once per chunk, and it cannot start the next
        // candidate until its own slowest chunk lands. Measured on four workers
        // that is 3.3× slower at 100 hours and never faster at any length.
        plannedWorkerCount.mockReturnValue(4);
        const seen = trackPeak();

        await runUpgradeAnalysis(combatSetup(200), null, {});

        expect(seen.peak).toBeGreaterThan(1);
    });

    test('and every sim in the analysis — baseline included — is chunked the same', async () => {
        // The shared seed pairs two runs only while they draw the same streams,
        // and the chunking decides the streams. A baseline split four ways
        // against candidates run unsplit is an independent sample, and every
        // combat-inert candidate wears the same phantom delta against it — a
        // skilling house room "improving" DPS
        plannedWorkerCount.mockReturnValue(4);
        trackPeak();

        await runUpgradeAnalysis(combatSetup(200), null, {});

        expect(runSimulation.mock.calls.length).toBeGreaterThan(1);
        expect(runSimulation.mock.calls.every((call) => call[2]?.workers === 1)).toBe(true);
    });

    test("a candidate row's error is paired from the runs' time chunks (#856)", async () => {
        plannedWorkerCount.mockReturnValue(1);
        runSimulation.mockClear();
        // Every run fights the same fights here: the row's DPS did not move, and its paired error is exactly zero
        // where the independent formula would print ±0.6%
        const chunks = Array.from({ length: 50 }, (_, i) => ({
            t: 7.2e10,
            encounters: 100 + (i % 3),
            damage: { '/players/me': 5000 + 100 * (i % 4) },
            xp: { '/players/me': 900 },
        }));
        runSimulation.mockImplementation(async () => ({
            simulatedTime: 3.6e12,
            encounters: chunks.reduce((s, c) => s + c.encounters, 0),
            totalDamageDealt: { '/players/me': chunks.reduce((s, c) => s + c.damage['/players/me'], 0) },
            experienceGained: { '/players/me': { melee: 900 * 50 } },
            deaths: {},
            timeChunks: chunks,
        }));

        const { results } = await runUpgradeAnalysis(combatSetup(1), null, {});

        expect(results.length).toBeGreaterThan(0);
        for (const row of results) {
            expect(row.noise.pairedBy.dps).toBe(true);
            expect(row.noise.dps).toBe(0);
            expect(row.significantBy.dps).toBe(false);
        }
    });

    test('one simulation failing stops the queue handing out more', async () => {
        // Otherwise the other lanes keep starting runs for an analysis whose
        // result has already been thrown away
        plannedWorkerCount.mockReturnValue(1);
        let started = 0;
        runSimulation.mockClear();
        runSimulation.mockImplementation(async () => {
            started++;
            if (started === 2) throw new Error('worker died');
            await new Promise((resolve) => setTimeout(resolve, 0));
            return { simulatedTime: 3.6e12, deaths: 0, playerRanOutOfFood: false };
        });

        await expect(runUpgradeAnalysis(combatSetup(4), null, {})).rejects.toThrow('worker died');

        // The baseline, the one that failed, and at most the lanes already in
        // flight — not the whole candidate list
        expect(started).toBeLessThanOrEqual(2 + 6);
    });

    test('and a batch never preempts itself', async () => {
        // runSimulation cancels whatever is running when it starts, which is
        // right for a button and fatal for a batch: each candidate would kill
        // the one before it
        plannedWorkerCount.mockReturnValue(1);
        trackPeak();

        await runUpgradeAnalysis(combatSetup(4), null, {});

        const batchCalls = runSimulation.mock.calls.slice(1);
        expect(batchCalls.length).toBeGreaterThan(0);
        expect(batchCalls.every((call) => call[2]?.preempt === false)).toBe(true);
    });
});

describe('how much of a gain is measurement', () => {
    const fight = (winRate, trials, monsterHrid = '/monsters/goblin', roomLevel = 100) => ({
        monsterHrid,
        roomLevel,
        winRate,
        trials,
    });

    test('a bigger sample is a smaller error', () => {
        const few = attemptsNoise([fight(0.5, 100)], [fight(0.5, 100)]);
        const many = attemptsNoise([fight(0.5, 10_000)], [fight(0.5, 10_000)]);

        expect(many).toBeLessThan(few / 5);
    });

    test('a low win rate is far noisier, because 1/p magnifies it', () => {
        // The tries figure at 5% moves twenty times as far per point of win
        // rate as it does at 50% — which is exactly where a lucky run reads as
        // an upgrade worth billions
        const middling = attemptsNoise([fight(0.5, 1000)], [fight(0.5, 1000)]);
        const desperate = attemptsNoise([fight(0.05, 1000)], [fight(0.05, 1000)]);

        expect(desperate).toBeGreaterThan(middling * 10);
    });

    test('every room the upgrade touches adds its own', () => {
        const one = attemptsNoise([fight(0.5, 1000)], [fight(0.5, 1000)]);
        const four = attemptsNoise(
            [fight(0.5, 1000, '/monsters/a'), fight(0.5, 1000, '/monsters/b')],
            [fight(0.5, 1000, '/monsters/a'), fight(0.5, 1000, '/monsters/b')]
        );

        expect(four).toBeCloseTo(one * Math.SQRT2, 5);
    });

    test('rooms it does not touch add none', () => {
        // They are not simulated — the number is copied from the baseline, so
        // it carries no error of its own into the comparison
        expect(attemptsNoise([], [fight(0.5, 1000)])).toBe(0);
    });

    test('a certain win is not an infinite error', () => {
        expect(Number.isFinite(attemptsNoise([fight(1, 1000)], [fight(1, 1000)]))).toBe(true);
        expect(Number.isFinite(attemptsNoise([fight(0, 1000)], [fight(0, 1000)]))).toBe(true);
    });
});

describe('what cannot be bought together', () => {
    const SMACK = '/abilities/smack';
    const POKE = '/abilities/poke';
    const FIREBALL = '/abilities/fireball';
    /** Whether the planner would refuse to buy both */
    const sharesConflict = (a, b) => conflictKeys(a).some((key) => conflictKeys(b).includes(key));

    test('two upgrades to one slot are alternatives', () => {
        const boots = (hrid) => ({ type: 'tier', slot: '/equipment_types/feet', upgradeHrid: hrid });

        expect(conflictKey(boots('/items/a'))).toBe(conflictKey(boots('/items/b')));
    });

    test('different slots are not', () => {
        expect(conflictKey({ type: 'tier', slot: '/equipment_types/feet' })).not.toBe(
            conflictKey({ type: 'tier', slot: '/equipment_types/head' })
        );
    });

    test('a two-hander competes with a main hand, whatever the slot names say', () => {
        const twoHand = { type: 'tier', slot: '/equipment_types/two_hand' };
        const mainHand = { type: 'tier', slot: '/equipment_types/main_hand' };
        const swap = {
            type: 'cross_slot',
            addedSlots: { '/equipment_types/main_hand': {} },
            clearedSlots: ['/equipment_types/two_hand'],
        };

        expect(conflictKey(twoHand)).toBe(conflictKey(mainHand));
        expect(conflictKey(swap)).toBe(conflictKey(twoHand));
    });

    test('two targets for one ability are one purchase, not two', () => {
        const level = (upgradeLevel) => ({
            type: 'ability_level',
            slot: 'ability_1',
            upgradeHrid: '/abilities/fireball',
            upgradeLevel,
        });

        expect(conflictKey(level(50))).toBe(conflictKey(level(60)));
    });

    test('nor are two levels of one combat skill', () => {
        expect(conflictKey({ type: 'combat_level', skillKey: 'meleeLevel', upgradeLevel: 105 })).toBe(
            conflictKey({ type: 'combat_level', skillKey: 'meleeLevel', upgradeLevel: 110 })
        );
    });

    test('a swap conflicts at both ends: the book it buys and the ability it displaces', () => {
        const swap = { type: 'ability_swap', slot: 'ability_1', replacesHrid: SMACK, upgradeHrid: FIREBALL };

        expect(conflictKeys(swap)).toEqual(expect.arrayContaining([`ability:${SMACK}`, `ability:${FIREBALL}`]));
    });

    test('two swaps into one equipped ability share a key', () => {
        const into = (newcomer) => ({
            type: 'ability_swap',
            slot: 'ability_1',
            replacesHrid: SMACK,
            upgradeHrid: newcomer,
        });

        expect(sharesConflict(into(FIREBALL), into(POKE))).toBe(true);
    });

    test('so do two offers of one newcomer', () => {
        const from = (outgoing, slot) => ({
            type: 'ability_swap',
            slot,
            replacesHrid: outgoing,
            upgradeHrid: FIREBALL,
        });

        expect(sharesConflict(from(SMACK, 'ability_1'), from(POKE, 'ability_2'))).toBe(true);
    });

    test('a free-slot fill has only the one end, and still collides with a swap for the same book', () => {
        const fill = { type: 'ability_swap', slot: 'ability_2', fillsFreeSlot: true, upgradeHrid: FIREBALL };
        const swap = { type: 'ability_swap', slot: 'ability_1', replacesHrid: SMACK, upgradeHrid: FIREBALL };

        expect(conflictKeys(fill)).toEqual([`ability:${FIREBALL}`, 'ability_fill:ability_2']);
        expect(sharesConflict(fill, swap)).toBe(true);
    });

    test('levelling an ability collides with swapping it away', () => {
        const level = { type: 'ability_level', slot: 'ability_1', upgradeHrid: SMACK, upgradeLevel: 60 };
        const swap = { type: 'ability_swap', slot: 'ability_1', replacesHrid: SMACK, upgradeHrid: FIREBALL };

        expect(sharesConflict(level, swap)).toBe(true);
    });

    test('unrelated swaps share nothing', () => {
        const a = { type: 'ability_swap', slot: 'ability_1', replacesHrid: SMACK, upgradeHrid: FIREBALL };
        const b = { type: 'ability_swap', slot: 'ability_2', replacesHrid: POKE, upgradeHrid: '/abilities/entangle' };

        expect(sharesConflict(a, b)).toBe(false);
    });
});

describe('the value figure a row is ranked on', () => {
    test('a plain purchase is attempts saved per million', () => {
        expect(valuePerMillion(2_000_000, 4)).toBe(2);
    });

    test('a swap whose resale beats its purchase is the best value there is', () => {
        // Selling a Cursed Bow +7 funded a Sundering Crossbow +7 with 17.7M
        // left over; `cost > 0` read that as "no coin price" and the table's
        // best row lost its Cost and Per-1M cells and its place in the ranking
        expect(valuePerMillion(-17_700_000, 2.5)).toBe(Infinity);
        expect(valuePerMillion(0, 2.5)).toBe(Infinity);
    });

    test('costing nothing does not rank a row that does not help', () => {
        expect(valuePerMillion(-17_700_000, 0)).toBeNull();
        expect(valuePerMillion(-17_700_000, -1)).toBeNull();
    });

    test('a row with no coin price at all has no value figure', () => {
        expect(valuePerMillion(null, 5)).toBeNull();
        expect(valuePerMillion(undefined, 5)).toBeNull();
    });
});

describe('what a budget buys', () => {
    const pick = (over = {}) => ({
        candidate: { type: 'tier', slot: over.slot || '/equipment_types/feet', upgradeHrid: over.hrid || '/items/x' },
        cost: over.cost ?? 100,
        attemptsDelta: over.attemptsDelta ?? -1,
        attemptsSavedPerMillion: over.per ?? 10,
        significant: over.significant ?? true,
    });

    // Three rooms, all at a 50% win rate, so each is two expected attempts
    const BASELINE = [0, 1, 2].map((i) => ({ monsterHrid: `/monsters/m${i}`, roomLevel: 100, winRate: 0.5 }));
    /** A candidate that lifts the named rooms to `winRate` and misses the rest */
    const covering = (rooms, over = {}) => ({
        ...pick(over),
        fights: BASELINE.map((fight, i) =>
            rooms.includes(i) ? { ...fight, winRate: over.winRate ?? 1, applied: true } : { ...fight, applied: false }
        ),
        attemptsDelta: -1,
    });
    const planFor = (results, budget) => planWithinBudget(results, budget, { baselineFights: BASELINE });

    test('best value first, until the money runs out', () => {
        const plan = planWithinBudget(
            [
                pick({ cost: 100, attemptsDelta: -0.5, slot: '/equipment_types/head' }),
                pick({ cost: 100, attemptsDelta: -2, slot: '/equipment_types/feet' }),
            ],
            100
        );

        expect(plan.picks).toHaveLength(1);
        expect(plan.picks[0].candidate.slot).toBe('/equipment_types/feet');
        expect(plan.skipped.some((s) => s.reason === 'over budget')).toBe(true);
    });

    test('two pieces for one slot, when they serve different rooms', () => {
        // One chestpiece for the melee loadouts and one for the casters is two
        // purchases doing two jobs, not a mistake
        const plan = planFor([covering([0], { hrid: '/items/a' }), covering([1, 2], { hrid: '/items/b' })], 1000);

        expect(plan.picks).toHaveLength(2);
        expect(plan.picks.map((p) => p.rooms).sort()).toEqual([1, 2]);
    });

    test('but not a second piece for the rooms the first already covers', () => {
        const plan = planFor(
            [covering([0, 1, 2], { hrid: '/items/a', cost: 10 }), covering([0, 1], { hrid: '/items/b', cost: 10 })],
            1000
        );

        expect(plan.picks).toHaveLength(1);
        expect(plan.skipped.some((s) => s.reason.includes('already cover'))).toBe(true);
    });

    test('a folded queued ability that takes a slot off Y conflicts with a generated Y to Z swap', () => {
        const folded = covering([0, 1, 2], { cost: 10 });
        folded.candidate = {
            type: 'ability_swap',
            slot: 'ability_1',
            upgradeHrid: '/abilities/x',
            checkedAbility: true,
            replacesAny: ['/abilities/y'],
        };
        const generated = covering([0, 1, 2], { cost: 10 });
        generated.candidate = {
            type: 'ability_swap',
            slot: 'ability_2',
            upgradeHrid: '/abilities/z',
            replacesHrid: '/abilities/y',
        };
        expect(planFor([folded, generated], 1000).picks).toHaveLength(1);
    });

    test('two folded queued auras that fill the same empty slot are never both bought', () => {
        const aura = (hrid) => {
            const row = covering([0, 1, 2], { cost: 10 });
            row.candidate = {
                type: 'ability_swap',
                slot: 'ability_1',
                upgradeHrid: hrid,
                checkedAbility: true,
                fillsAny: ['ability_1'],
            };
            return row;
        };
        expect(planFor([aura('/abilities/critical_aura'), aura('/abilities/fierce_aura')], 1000).picks).toHaveLength(1);
        // Nor alongside a generated fill of that slot
        const generatedFill = covering([0, 1, 2], { cost: 10 });
        generatedFill.candidate = {
            type: 'ability_swap',
            slot: 'ability_1',
            upgradeHrid: '/abilities/mystic_aura',
            fillsFreeSlot: true,
        };
        expect(planFor([aura('/abilities/critical_aura'), generatedFill], 1000).picks).toHaveLength(1);
    });

    test('a second piece is valued only at what it adds', () => {
        // The cheap piece is the best thing room 0 can wear; the broad one is
        // better than nothing in room 1 and worse than the first in room 0, so
        // only room 1 is its to claim
        const plan = planFor(
            [
                covering([0], { hrid: '/items/sharp', cost: 5, winRate: 1 }),
                covering([0, 1], { hrid: '/items/broad', cost: 20, winRate: 0.75 }),
            ],
            1000
        );

        expect(plan.picks.map((p) => p.candidate.upgradeHrid)).toEqual(['/items/sharp', '/items/broad']);
        // 2 tries at 50% down to 1.333 at 75% — and only in room 1
        expect(plan.picks[1].marginalAttemptsSaved).toBeCloseTo(2 - 1 / 0.75, 3);
    });

    test('and a piece nobody would wear any more is taken back out', () => {
        // Bought early because it was cheap, then beaten everywhere it applied:
        // leaving it in the plan spends gold on a piece that never gets worn
        const plan = planFor(
            [
                covering([0], { hrid: '/items/cheap', cost: 1, winRate: 0.6 }),
                covering([0, 1, 2], { hrid: '/items/better', cost: 20, winRate: 1 }),
            ],
            1000
        );

        expect(plan.picks.map((p) => p.candidate.upgradeHrid)).toEqual(['/items/better']);
        expect(plan.totalCost).toBe(20);
        expect(plan.skipped.some((s) => s.reason.includes('covers every room'))).toBe(true);
    });

    test('a replacement is priced net of the piece it displaces', () => {
        // 1 coin for +2 rooms-worth and 100 for +100 in the same slot, with exactly 100
        // coins: bought in ratio order the pair costs 101, but the second makes the
        // first pointless, so it fits on its own and the whole budget goes on it
        const results = [
            covering([0], { hrid: '/items/cheap', cost: 1, winRate: 0.6 }),
            covering([0, 1, 2], { hrid: '/items/better', cost: 100, winRate: 1 }),
        ];
        const plan = planFor(results, 100);

        expect(plan.picks.map((p) => p.candidate.upgradeHrid)).toEqual(['/items/better']);
        expect(plan.totalCost).toBe(100);
        expect(plan.skipped.some((s) => s.reason.includes('covers every room'))).toBe(true);
    });

    test('after a replacement the per-pick gains still add up to the plan total', () => {
        // The replacement was valued while the cheap piece stood; once that piece is
        // gone its listed gain has to be the whole of what it saves, not the increment
        const plan = planFor(
            [
                covering([0], { hrid: '/items/cheap', cost: 1, winRate: 0.6 }),
                covering([0, 1, 2], { hrid: '/items/better', cost: 100, winRate: 1 }),
            ],
            100
        );

        expect(plan.picks).toHaveLength(1);
        expect(plan.picks[0].marginalAttemptsSaved).toBeCloseTo(3, 6);
        const listed = plan.picks.reduce((sum, p) => sum + p.marginalAttemptsSaved, 0);
        expect(listed).toBeCloseTo(plan.attemptsSaved, 6);
    });

    test('a refunding swap that a stronger piece displaces does not fund that piece', () => {
        // Budget 100: the -250 swap is taken first, which would make room for the
        // 300-coin replacement; but the replacement discards the swap and its
        // credit, leaving 300 spent against 100
        const results = [
            covering([0], { hrid: '/items/refund', cost: -250, winRate: 0.6 }),
            covering([0, 1, 2], { hrid: '/items/strong', cost: 300, winRate: 1 }),
        ];
        const plan = planFor(results, 100);

        expect(plan.totalCost).toBeLessThanOrEqual(100);
        expect(plan.picks.map((p) => p.candidate.upgradeHrid)).toEqual(['/items/refund']);
        expect(plan.totalCost).toBe(-250);
        expect(plan.skipped.find((s) => s.result.candidate.upgradeHrid === '/items/strong').reason).toBe('over budget');
    });

    test('a skill level is still one purchase, however many rooms it touches', () => {
        const level = (upgradeLevel, cost) => ({
            ...covering([0, 1, 2], { cost }),
            candidate: { type: 'combat_level', skillKey: 'meleeLevel', upgradeLevel },
        });

        const plan = planFor([level(55, 10), level(60, 10)], 1000);

        expect(plan.picks).toHaveLength(1);
    });

    test('nothing whose gain is inside the noise', () => {
        const plan = planWithinBudget([pick({ per: 99, significant: false })], 1000);

        expect(plan.picks).toHaveLength(0);
        expect(plan.skipped[0].reason).toContain('noise');
    });

    test('unless you ask for it anyway', () => {
        const plan = planWithinBudget([pick({ per: 99, significant: false })], 1000, { includeUnmeasured: true });

        expect(plan.picks).toHaveLength(1);
    });

    test('and nothing priceless, since a budget is in coins', () => {
        const plan = planWithinBudget([{ ...pick(), cost: null }], 1000);

        expect(plan.picks).toHaveLength(0);
    });

    test('nor anything that made the run worse', () => {
        const plan = planWithinBudget([pick({ attemptsDelta: 0.4 }), pick({ attemptsDelta: 0 })], 1000);

        expect(plan.picks).toHaveLength(0);
    });

    test('a zero budget buys nothing that costs coin, and does not throw', () => {
        const plan = planWithinBudget([pick({ cost: 100 }), pick({ cost: 250, slot: '/equipment_types/head' })], 0);

        expect(plan.picks).toHaveLength(0);
        expect(plan.totalCost).toBe(0);
        expect(plan.skipped.every((s) => s.reason === 'over budget')).toBe(true);
    });

    test('a zero budget still takes a swap that pays for itself and helps', () => {
        // A refund does not spend from the budget, so a budget of nothing can
        // still afford it — leaving it out would forgo a strictly-good swap
        const plan = planWithinBudget([pick({ cost: -50, attemptsDelta: -1 })], 0);

        expect(plan.picks).toHaveLength(1);
        expect(plan.totalCost).toBe(-50);
    });

    test('a budget below the cheapest candidate plans nothing rather than crashing', () => {
        const plan = planWithinBudget([pick({ cost: 5000 }), pick({ cost: 9000, slot: '/equipment_types/head' })], 100);

        expect(plan.picks).toHaveLength(0);
        expect(plan.totalCost).toBe(0);
        expect(plan.skipped.some((s) => s.reason === 'over budget')).toBe(true);
    });

    test('the totals are what was actually picked', () => {
        const plan = planWithinBudget(
            [
                pick({ per: 20, cost: 100, attemptsDelta: -2, slot: '/equipment_types/feet' }),
                pick({ per: 10, cost: 250, attemptsDelta: -1, slot: '/equipment_types/head' }),
            ],
            1000
        );

        expect(plan.totalCost).toBe(350);
        expect(plan.attemptsSaved).toBe(3);
    });

    describe('one book, one slot', () => {
        // A budget planner that keyed a swap on the incoming ability alone bought
        // two books to read one; keyed on the outgoing one alone it bought the
        // same stack twice. Both directions have to hold at once.
        const swap = (replacesHrid, upgradeHrid, over = {}) => ({
            ...covering([0, 1, 2], over),
            candidate: {
                type: 'ability_swap',
                slot: over.slot || 'ability_1',
                replacesHrid,
                upgradeHrid,
            },
        });

        test('two swaps into the same equipped ability buy one book', () => {
            const plan = planFor(
                [
                    swap('/abilities/smack', '/abilities/fireball', { cost: 10 }),
                    swap('/abilities/smack', '/abilities/poke', { cost: 10 }),
                ],
                1000
            );

            expect(plan.picks).toHaveLength(1);
            expect(plan.totalCost).toBe(10);
        });

        test('one newcomer offered for two slots is still one book', () => {
            const plan = planFor(
                [
                    swap('/abilities/smack', '/abilities/fireball', { cost: 10, slot: 'ability_1' }),
                    swap('/abilities/poke', '/abilities/fireball', { cost: 10, slot: 'ability_2' }),
                ],
                1000
            );

            expect(plan.picks).toHaveLength(1);
            expect(plan.totalCost).toBe(10);
        });

        test('two swaps sharing neither end are two purchases', () => {
            const plan = planFor(
                [
                    swap('/abilities/smack', '/abilities/fireball', { cost: 10, slot: 'ability_1' }),
                    swap('/abilities/poke', '/abilities/entangle', { cost: 10, slot: 'ability_2' }),
                ],
                1000
            );

            expect(plan.picks).toHaveLength(2);
            expect(plan.totalCost).toBe(20);
        });

        test('the loser is skipped for the reason it was actually skipped', () => {
            const plan = planFor(
                [
                    swap('/abilities/smack', '/abilities/fireball', { cost: 10 }),
                    swap('/abilities/smack', '/abilities/poke', { cost: 10 }),
                ],
                1000
            );

            expect(plan.skipped).toHaveLength(1);
            expect(plan.skipped[0].reason).toBe('a pick already uses what this needs');
        });
    });

    test('and the saving counts each room once, not once per piece', () => {
        // Two pieces both lifting room 0 from two attempts to one is still one
        // attempt saved there, whichever of them the room wears
        const plan = planFor(
            [covering([0], { hrid: '/items/a', cost: 10 }), covering([0, 1], { hrid: '/items/b', cost: 10 })],
            1000
        );

        expect(plan.attemptsSaved).toBeCloseTo(2, 5);
    });
});

describe('confirmUpgradeBudgetPlan', () => {
    const PLAYER_HRID = '/players/p1';

    /** A context shaped like `runUpgradeAnalysis` hands back alongside its rows */
    function baseContext(gameData, over = {}) {
        return {
            gameData,
            playerDTOs: [
                {
                    hrid: PLAYER_HRID,
                    equipment: {
                        [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 },
                        [BACK]: { hrid: '/items/plain_cape', enhancementLevel: 0 },
                    },
                },
            ],
            playerIndex: 0,
            playerHrid: PLAYER_HRID,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            seed: 42,
            precision: null,
            baselineResult: {
                simulatedTime: 3600 * 1e9,
                experienceGained: {},
                deaths: {},
                encounters: 0,
                totalDamageDealt: {},
            },
            baseline: { xpPerHour: 0, profitPerHour: 0, deathsPerHour: 0, encountersPerHour: 0, dps: 0 },
            ...over,
        };
    }

    const swordPick = (over = {}) => ({
        candidate: {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 0,
            description: 'Sword upgrade',
        },
        cost: 1000,
        ...over,
    });
    const capePick = (over = {}) => ({
        candidate: {
            type: 'tier',
            slot: BACK,
            currentHrid: '/items/plain_cape',
            upgradeHrid: '/items/grand_cape_refined',
            upgradeLevel: 0,
            description: 'Cape upgrade',
        },
        cost: 500,
        ...over,
    });

    beforeEach(() => {
        runSimulation.mockReset();
        calculateSimRevenue.mockReset();
    });

    test("applies every chosen pick to one DTO and simulates once, at the plan's own seed", async () => {
        const gameData = buildGameData();
        calculateSimRevenue.mockImplementation((simResult) => ({ netPerHour: simResult.profit || 0 }));
        runSimulation.mockImplementation(async ({ playerDTOs }) => {
            const dto = playerDTOs[0];
            const hasSword = dto.equipment[MAIN_HAND].hrid === '/items/regal_sword_refined';
            const hasCape = dto.equipment[BACK].hrid === '/items/grand_cape_refined';
            return {
                simulatedTime: 3600 * 1e9,
                experienceGained: {},
                deaths: {},
                encounters: 10,
                totalDamageDealt: {},
                profit: (hasSword ? 100 : 0) + (hasCape ? 50 : 0),
            };
        });

        const picks = [swordPick(), capePick()];
        const result = await confirmUpgradeBudgetPlan(picks, baseContext(gameData));

        expect(runSimulation).toHaveBeenCalledTimes(1);
        const [callParams, , callOptions] = runSimulation.mock.calls[0];
        // Both picks landed on the one DTO the sim actually ran
        expect(callParams.playerDTOs[0].equipment[MAIN_HAND].hrid).toBe('/items/regal_sword_refined');
        expect(callParams.playerDTOs[0].equipment[BACK].hrid).toBe('/items/grand_cape_refined');
        // Same seed and worker count as the passes the plan was built from —
        // otherwise the combined figure would be noise, not a measurement
        expect(callParams.seed).toBe(42);
        expect(callOptions).toEqual({ workers: 1 });
        expect(result.ok).toBe(true);
        expect(result.metrics.profitPerHour).toBe(150);
        expect(result.totalCost).toBe(1500);
        // The context's own player DTO is a template, not something the run mutates
        expect(baseContext(gameData).playerDTOs[0].equipment[MAIN_HAND].hrid).toBe('/items/fine_sword');
    });

    test('confirming a basket does not change what was picked', async () => {
        const gameData = buildGameData();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
        runSimulation.mockResolvedValue({
            simulatedTime: 3600 * 1e9,
            experienceGained: {},
            deaths: {},
            encounters: 0,
            totalDamageDealt: {},
        });

        const picks = [swordPick(), capePick()];
        const before = JSON.stringify(picks);
        await confirmUpgradeBudgetPlan(picks, baseContext(gameData));

        expect(JSON.stringify(picks)).toBe(before);
    });

    test('two picks for the same slot cannot be worn together, and it says so instead of a number', async () => {
        const gameData = buildGameData();
        const picks = [
            swordPick({ candidate: { ...swordPick().candidate, description: 'Sword A' } }),
            swordPick({
                candidate: { ...swordPick().candidate, upgradeHrid: '/items/other_sword', description: 'Sword B' },
            }),
        ];

        const result = await confirmUpgradeBudgetPlan(picks, baseContext(gameData));

        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/cannot both be worn/);
        expect(runSimulation).not.toHaveBeenCalled();
    });

    test('an empty basket is refused rather than simulated', async () => {
        const result = await confirmUpgradeBudgetPlan([], baseContext(buildGameData()));

        expect(result.ok).toBe(false);
        expect(runSimulation).not.toHaveBeenCalled();
    });

    test('a context with nothing usable in it is refused rather than guessed at', async () => {
        const result = await confirmUpgradeBudgetPlan([swordPick()], {});

        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/no longer available/);
        expect(runSimulation).not.toHaveBeenCalled();
    });
});

/**
 * A token row steps up from a level, and which level that is stopped being
 * obvious once the Lab Sim could simulate tokens the character has not bought.
 * A run made under Damage 8 that offers "Damage Lv3 → Lv4" is pricing a
 * purchase the sims already assumed — the row and the simulation have to agree
 * on where the character is standing.
 */
describe('which levels the labyrinth token rows step up from', () => {
    const byName = (candidates, name) => candidates.find((c) => c.description.startsWith(name));

    test('the live character, when nothing else is said', () => {
        character.characterInfo = { labyrinthCombatDamageLevel: 3 };

        expect(byName(generateLabyrinthBuffCandidates(), 'Combat Damage')).toMatchObject({
            currentLevel: 3,
            description: 'Combat Damage Lv3→4',
        });

        delete character.characterInfo;
    });

    test('and the levels being simulated, when they are', () => {
        character.characterInfo = { labyrinthCombatDamageLevel: 3 };

        const candidate = byName(generateLabyrinthBuffCandidates({ labyrinthCombatDamageLevel: 8 }), 'Combat Damage');

        expect(candidate).toMatchObject({ currentLevel: 8, description: 'Combat Damage Lv8→9' });
        // Nine levels in rather than one, so the token price is the ninth's
        expect(candidate.tokenCost).toBe(40 * 9);

        delete character.characterInfo;
    });

    test('a token simulated at its cap stops being offered, whatever the character owns', () => {
        character.characterInfo = { labyrinthCombatDamageLevel: 0 };

        const candidates = generateLabyrinthBuffCandidates({ labyrinthCombatDamageLevel: 12 });

        expect(byName(candidates, 'Combat Damage')).toBeUndefined();
        expect(byName(candidates, 'Attack Speed')).toBeDefined();

        delete character.characterInfo;
    });

    test('and a character the client cannot read is offered nothing rather than nine level-ones', () => {
        delete character.characterInfo;

        expect(generateLabyrinthBuffCandidates()).toEqual([]);
    });
});

describe('labyrinth token candidates for the skilling tab', () => {
    const byName = (candidates, name) => candidates.find((c) => c.description.startsWith(name));

    test('the Experience token is offered, not filtered out', () => {
        // It buys no clear rate, so both of the old filters — category
        // 'skilling' here, combat-only there — dropped it and it appeared in
        // neither tab at any level
        const candidates = generateLabyrinthBuffCandidatesFromEditor({
            speed: 0,
            efficiency: 0,
            success: 0,
            doubleProgress: 0,
            experience: 0,
        });

        const experience = byName(candidates, 'Experience');
        expect(experience).toBeDefined();
        expect(experience.category).toBe('experience');
        expect(experience.editorKey).toBe('experience');
        expect(experience.step).toBe(0.01);
    });

    test('and costs 80 tokens a level, not the 40 every other token costs', () => {
        const candidates = generateLabyrinthBuffCandidatesFromEditor({ experience: 0, speed: 0 });

        expect(byName(candidates, 'Experience').tokenCost).toBe(80);
        expect(byName(candidates, 'Skilling Speed').tokenCost).toBe(40);
    });

    test('with the cost rising by one level each time', () => {
        const atThree = generateLabyrinthBuffCandidatesFromEditor({ experience: 3 });
        const experience = byName(atThree, 'Experience');

        expect(experience.currentLevel).toBe(3);
        expect(experience.tokenCost).toBe(320);
        expect(experience.description).toBe('Experience Lv3→4');
    });

    test('a maxed Experience token stops being offered', () => {
        const candidates = generateLabyrinthBuffCandidatesFromEditor({ experience: 12, speed: 0 });

        expect(byName(candidates, 'Experience')).toBeUndefined();
        expect(byName(candidates, 'Skilling Speed')).toBeDefined();
    });

    test('the skilling tokens still come through unchanged', () => {
        const candidates = generateLabyrinthBuffCandidatesFromEditor({
            speed: 1,
            efficiency: 0,
            success: 0,
            doubleProgress: 0,
            experience: 0,
        });

        expect(candidates.map((c) => c.category).sort()).toEqual([
            'experience',
            'skilling',
            'skilling',
            'skilling',
            'skilling',
        ]);
        expect(byName(candidates, 'Skilling Speed').tokenCost).toBe(80);
        expect(byName(candidates, 'Success Rate').metric).toBe('successBonus');
    });
});

describe('where a skilling upgrade lands', () => {
    const TOOL = '/equipment_types/milking_tool';
    const BODY = '/equipment_types/body';
    const payload = { hrid: '/items/celestial_brush', enhancementLevel: 5 };

    test('a piece bought for one skill goes into that skill alone', () => {
        const map = {
            '/skills/milking': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 0 } },
            '/skills/crafting': {},
        };
        applyToEquipment({ skillKey: '/skills/milking', slot: TOOL }, payload, { equipment: {} }, map, null);

        expect(map['/skills/milking'][TOOL]).toBe(payload);
        expect(map['/skills/crafting'][TOOL]).toBeUndefined();
    });

    test('a skill with no loadout gets a kit of its own rather than the shared one', () => {
        // Its room runs in the base kit, so writing the piece there would put a
        // Milking outfit into every other skill that also has no loadout
        const dto = { equipment: { [BODY]: { hrid: '/items/plain_shirt', enhancementLevel: 0 } } };
        const map = {};

        applyToEquipment({ skillKey: '/skills/milking', slot: TOOL }, payload, dto, map, null);

        expect(map['/skills/milking'][TOOL]).toBe(payload);
        expect(map['/skills/milking'][BODY]).toEqual(dto.equipment[BODY]);
        expect(dto.equipment[TOOL]).toBeUndefined();
    });

    test('enhancing an item you own upgrades it in every kit wearing it', () => {
        const candidate = { slot: TOOL, currentHrid: '/items/basic_brush', currentLevel: 3 };
        const dto = { equipment: { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 3 } } };
        const map = {
            '/skills/milking': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 3 } },
        };

        applyToEquipment(candidate, payload, dto, map, null);

        expect(dto.equipment[TOOL]).toBe(payload);
        expect(map['/skills/milking'][TOOL]).toBe(payload);
    });

    test('but not a second copy of it worn at a different level', () => {
        // Matching on hrid alone dragged the +7 copy down to the +5 this
        // candidate was about, which reads as an upgrade making things worse
        const candidate = { slot: TOOL, currentHrid: '/items/basic_brush', currentLevel: 3 };
        const map = {
            '/skills/milking': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 3 } },
            '/skills/foraging': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 7 } },
        };

        applyToEquipment(candidate, payload, { equipment: {} }, map, null);

        expect(map['/skills/milking'][TOOL]).toBe(payload);
        expect(map['/skills/foraging'][TOOL].enhancementLevel).toBe(7);
    });

    test('and only the skill under analysis when one skill is being analysed', () => {
        const candidate = { slot: TOOL, currentHrid: '/items/basic_brush', currentLevel: 3 };
        const map = {
            '/skills/milking': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 3 } },
            '/skills/foraging': { [TOOL]: { hrid: '/items/basic_brush', enhancementLevel: 3 } },
        };

        applyToEquipment(candidate, payload, { equipment: {} }, map, '/skills/milking');

        expect(map['/skills/milking'][TOOL]).toBe(payload);
        expect(map['/skills/foraging'][TOOL]).not.toBe(payload);
    });
});

describe('calculateUpgradeCost for items without high-level listings', () => {
    test('uses the market ask when the target enhancement level has a listing', () => {
        getItemPrices.mockReturnValue({ ask: 200_000_000, bid: 150_000_000 });
        resolveItemPrice.mockImplementation((hrid, { side }) => {
            if (side === 'sell') return { price: 1_000_000 };
            return { price: 5_000_000 };
        });

        const cost = calculateUpgradeCost(
            {
                type: 'tier',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 10,
                upgradeHrid: '/items/regal_sword_refined',
                upgradeLevel: 10,
            },
            buildGameData()
        );

        // The old sword's 1M sells for 960K after the 4% market tax
        expect(cost).toBe(199_040_000);
    });

    test('falls back to base price plus enhancement cost when the level has no listing', () => {
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/enhance_mat' ? { ask: 100_000, bid: 90_000 } : null
        );
        resolveItemPrice.mockImplementation((hrid, { enhancementLevel, side }) => {
            if (side === 'sell') return { price: 1_000_000 };
            if (enhancementLevel === 10) return { price: 0 };
            return { price: 5_000_000 };
        });
        calculateEnhancement.mockReturnValue({ attempts: 3, protectionCount: 0 });
        getCheapestProtectionPrice.mockReturnValue({ price: 0 });
        // The per-attempt bill is the shared rule's answer; what this test is
        // about is that the sweep's figure is added to the base price at all
        perAttemptMaterialCost.mockReturnValue({ cost: 100_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({
            enhancingLevel: 100,
            toolBonus: 0,
            speedBonus: 0,
            teas: {},
            guzzlingBonus: 1,
        });

        const gameData = buildGameData();
        gameData.itemDetailMap['/items/regal_sword_refined'].enhancementCosts = [
            { itemHrid: '/items/enhance_mat', count: 1 },
        ];

        const cost = calculateUpgradeCost(
            {
                type: 'tier',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 10,
                upgradeHrid: '/items/regal_sword_refined',
                upgradeLevel: 10,
            },
            gameData
        );

        // Base price (5M) + enhancement path cost - sell current (1M); the exact
        // enhance cost depends on the mocked attempt count, so just assert the shape
        expect(cost).toBeGreaterThan(4_000_000);
    });

    test('reports unknown (null) instead of free when the item has no enhancement recipe', () => {
        getItemPrices.mockReturnValue(null);
        resolveItemPrice.mockImplementation((hrid, { enhancementLevel, side }) => {
            if (side === 'sell') return { price: 1_000_000 };
            if (enhancementLevel === 10) return { price: 0 };
            return { price: 5_000_000 };
        });

        // buildGameData()'s items carry no enhancementCosts — pricing a +10 buy
        // is impossible, and reporting 0 would rank this as the best-value upgrade
        const cost = calculateUpgradeCost(
            {
                type: 'tier',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 10,
                upgradeHrid: '/items/regal_sword_refined',
                upgradeLevel: 10,
            },
            buildGameData()
        );

        expect(cost).toBeNull();
    });

    test('does not price an enhanced tier swap from materials alone when its base item is unpriced', () => {
        getItemPrices.mockReturnValue(null);
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({ price: side === 'sell' ? 1_000_000 : null }));
        calculateEnhancement.mockReturnValue({ attempts: 3, protectionCount: 0 });
        getCheapestProtectionPrice.mockReturnValue({ price: 0 });
        perAttemptMaterialCost.mockReturnValue({ cost: 100_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({
            enhancingLevel: 100,
            toolBonus: 0,
            speedBonus: 0,
            teas: {},
            guzzlingBonus: 1,
        });

        const gameData = buildGameData();
        gameData.itemDetailMap['/items/regal_sword_refined'].enhancementCosts = [
            { itemHrid: '/items/enhance_mat', count: 1 },
        ];
        const candidate = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            currentLevel: 10,
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
        };

        expect(calculateUpgradeCost(candidate, gameData)).toBeNull();
        expect(explainUpgradeCost(candidate, gameData).unpriced).toEqual(['Regal Sword (R)']);
        expect(
            calculateUpgradeCost(
                {
                    type: 'cross_slot',
                    addedSlots: { '/equipment_types/two_hand': { hrid: candidate.upgradeHrid, enhancementLevel: 10 } },
                    removedItems: [{ hrid: candidate.currentHrid, enhancementLevel: 10 }],
                },
                gameData
            )
        ).toBeNull();
    });

    test('enhancement candidates report unknown when the enhance path cannot be priced', () => {
        getItemPrices.mockReturnValue(null);
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));

        const cost = calculateUpgradeCost(
            {
                type: 'enhancement',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 5,
                upgradeHrid: '/items/fine_sword',
                upgradeLevel: 10,
            },
            buildGameData()
        );

        expect(cost).toBeNull();
    });

    test('returns null instead of 0 when no price is known at all', () => {
        getItemPrices.mockReturnValue(null);
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));

        const cost = calculateUpgradeCost(
            {
                type: 'tier',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 5,
                upgradeHrid: '/items/regal_sword_refined',
                upgradeLevel: 10,
            },
            buildGameData()
        );

        expect(cost).toBeNull();
    });
});

/**
 * What an enhancement path is quoted at.
 *
 * The material rule itself now lives in `utils/enhancement-pricing.js` and is
 * tested there — a one-sided book cross-fills rather than falling through to a
 * vendor price, and trainee charms take the one shop-price constant. What is
 * left for this suite is the advisor's own two decisions: that it asks the
 * shared rule rather than carrying a transcription of it, and that protection
 * nobody can price makes a protected strategy *unavailable* rather than free.
 * A zero read as a price made the most-protected path win every comparison on a
 * quote it had no basis for.
 */
describe('pricing an enhancement path', () => {
    /** Wire the mocks this suite shares. */
    function setup() {
        resolveItemPrice.mockImplementation((hrid, { side }) =>
            side === 'sell' ? { price: 1_000_000 } : { price: 5_000_000 }
        );
        // The chain is solved from the level the piece is at, so a +5 → +6 run
        // is one attempt. An unprotected failure falls all the way to +0, which
        // is why the unprotected run costs the whole climb rather than one step.
        calculateEnhancement.mockImplementation(({ targetLevel, startLevel = 0, protectFrom }) =>
            protectFrom > 0
                ? { attempts: targetLevel - startLevel, protectionCount: 1 }
                : { attempts: targetLevel, protectionCount: 0 }
        );
        getCheapestProtectionPrice.mockReturnValue({ price: null, itemHrid: null });
        perAttemptMaterialCost.mockReturnValue({ cost: 90_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({
            enhancingLevel: 100,
            toolBonus: 0,
            speedBonus: 0,
            teas: {},
            guzzlingBonus: 1,
        });

        const gameData = buildGameData();
        gameData.itemDetailMap['/items/fine_sword'].enhancementCosts = [{ itemHrid: '/items/enhance_mat', count: 1 }];
        gameData.itemDetailMap['/items/enhance_mat'] = { name: 'Mat', sellPrice: 100 };
        getItemPrices.mockReturnValue(null);
        return gameData;
    }

    /**
     * The cost of taking the fine sword from +5 to +6.
     * @param {Object} gameData - Game data payload
     * @returns {number|null} Cost, or null when it cannot be priced
     */
    function enhanceCost(gameData) {
        return calculateUpgradeCost(
            {
                type: 'enhancement',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 5,
                upgradeHrid: '/items/fine_sword',
                upgradeLevel: 6,
            },
            gameData
        );
    }

    test('the bill is the shared per-attempt figure times the attempts', () => {
        const gameData = setup();

        // Only the unprotected run can be priced here, and an unprotected
        // failure drops to +0 — six attempts at 90,000 the attempt
        expect(enhanceCost(gameData)).toBe(540_000);

        // The item's own recipe is what gets priced, through the shared rule
        expect(perAttemptMaterialCost).toHaveBeenCalledWith(gameData.itemDetailMap['/items/fine_sword']);
    });

    test('unpriceable protection does not make a protected path free', () => {
        const gameData = setup();
        // Protecting takes one attempt against the unprotected six, so at a
        // price of zero it would undercut the unprotected path every time
        getCheapestProtectionPrice.mockReturnValue({ price: null, itemHrid: null });

        expect(enhanceCost(gameData)).toBe(540_000);
    });

    test('protection that has a price is used, and can win', () => {
        const gameData = setup();
        getCheapestProtectionPrice.mockReturnValue({ price: 10_000, itemHrid: '/items/mirror_of_protection' });

        // One attempt at 90,000 plus one protection at 10,000, against 540,000
        expect(enhanceCost(gameData)).toBe(100_000);
    });

    test('a recipe nothing in which can be priced is unknown, not free', () => {
        const gameData = setup();
        perAttemptMaterialCost.mockReturnValue({ cost: 0, hasCost: false, hasMissingPrices: true });

        expect(enhanceCost(gameData)).toBeNull();
    });
});

describe('Philosopher accessory candidates', () => {
    const NECK = '/equipment_types/neck';
    const RING = '/equipment_types/ring';

    function buildJewelryGameData() {
        return {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/necklace_of_speed': {
                    name: 'Necklace Of Speed',
                    itemLevel: 60,
                    equipmentDetail: { type: NECK, combatStats: { slashDamage: 2 } },
                },
                '/items/philosophers_necklace': {
                    name: "Philosopher's Necklace",
                    itemLevel: 60,
                    equipmentDetail: { type: NECK, combatStats: { slashDamage: 1 } },
                },
                '/items/philosophers_ring': {
                    name: "Philosopher's Ring",
                    itemLevel: 60,
                    equipmentDetail: { type: RING, combatStats: { slashDamage: 1 } },
                },
            },
        };
    }

    test('offers the philo accessory at +5 even when current jewelry is enhanced higher', () => {
        const player = { equipment: { [NECK]: { hrid: '/items/necklace_of_speed', enhancementLevel: 12 } } };

        const candidates = generateCandidates(player, buildJewelryGameData(), 'equipment');
        const philo = candidates.find((c) => c.upgradeHrid === '/items/philosophers_necklace');

        expect(philo).toBeDefined();
        expect(philo.upgradeLevel).toBe(5);
        expect(philo.currentLevel).toBe(12);
    });

    test('does not offer a philo swap when the philo accessory is already worn', () => {
        const player = { equipment: { [NECK]: { hrid: '/items/philosophers_necklace', enhancementLevel: 3 } } };

        const candidates = generateCandidates(player, buildJewelryGameData(), 'equipment');
        const philoSwaps = candidates.filter(
            (c) => c.type === 'tier' && c.upgradeHrid === '/items/philosophers_necklace'
        );

        expect(philoSwaps).toHaveLength(0);
    });

    test('skips jewelry slots with nothing equipped', () => {
        const player = { equipment: { [NECK]: null } };

        const candidates = generateCandidates(player, buildJewelryGameData(), 'equipment');

        expect(candidates.filter((c) => c.upgradeHrid?.startsWith('/items/philosophers_'))).toHaveLength(0);
    });

    test('skilling candidates also include the philo accessory at +5', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));
        getItemPrices.mockReturnValue(null);
        const gameData = buildJewelryGameData();
        gameData.itemDetailMap['/items/necklace_of_speed'].equipmentDetail.noncombatStats = { skillingSpeed: 1 };

        const editorDTO = { equipment: { [NECK]: { hrid: '/items/necklace_of_speed', enhancementLevel: 12 } } };
        const candidates = generateSkillingEquipmentCandidates(editorDTO, gameData);
        const philo = candidates.find((c) => c.upgradeHrid === '/items/philosophers_necklace');

        expect(philo).toBeDefined();
        expect(philo.upgradeLevel).toBe(5);
    });
});

describe('tier progression sidegrade guard', () => {
    function buildSiblingGameData() {
        return {
            actionDetailMap: {},
            itemDetailMap: {
                // Two T50 melee swords: same slot, same role, same item level
                '/items/sword_a': {
                    name: 'Sword A',
                    itemLevel: 50,
                    sortIndex: 1,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: 10 } },
                },
                '/items/sword_b': {
                    name: 'Sword B',
                    itemLevel: 50,
                    sortIndex: 2,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: 10 } },
                },
                '/items/sword_c': {
                    name: 'Sword C',
                    itemLevel: 70,
                    sortIndex: 3,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: 20 } },
                },
            },
        };
    }

    test('skips a same-item-level sibling and suggests the next real tier instead', () => {
        const candidates = generateCandidates(buildPlayer('/items/sword_a', 5), buildSiblingGameData(), 'equipment');
        const tiers = candidates.filter((c) => c.type === 'tier');

        // Sword B is the immediate neighbour but the same tier: never named as the next tier. Weapons are the one
        // exception to leaving it out (maintainer, 2026-12-02): another weapon line of the same tier is its own
        // row, marked a sidegrade, for the sim to score
        const swordB = tiers.filter((c) => c.upgradeHrid === '/items/sword_b');
        expect(swordB).toHaveLength(1);
        expect(swordB[0].sidegrade).toBe(true);
        const swordC = tiers.find((c) => c.upgradeHrid === '/items/sword_c');
        expect(swordC).toBeDefined();
        expect(swordC.sidegrade).toBeUndefined();
    });

    test('a same-item-level sibling outside the weapon slots is still left out', () => {
        const NECK_SLOT = '/equipment_types/neck';
        const necklace = (name, itemLevel, damage) => ({
            name,
            itemLevel,
            sortIndex: 1,
            equipmentDetail: { type: NECK_SLOT, combatStats: { slashDamage: damage } },
        });
        const gameData = {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/necklace_a': necklace('Necklace A', 50, 10),
                '/items/necklace_b': necklace('Necklace B', 50, 10),
                '/items/necklace_c': necklace('Necklace C', 70, 20),
            },
        };
        const dto = buildPlayer('/items/sword_a', 5);
        dto.equipment = { [NECK_SLOT]: { hrid: '/items/necklace_a', enhancementLevel: 5 } };
        const tiers = generateCandidates(dto, gameData, 'equipment').filter((c) => c.type === 'tier');
        expect(tiers.some((c) => c.upgradeHrid === '/items/necklace_b')).toBe(false);
        expect(tiers.some((c) => c.upgradeHrid === '/items/necklace_c')).toBe(true);
    });

    test('still suggests a refined variant sharing the base item level', () => {
        const gameData = buildSiblingGameData();
        gameData.itemDetailMap['/items/sword_a_refined'] = {
            name: 'Sword A (R)',
            itemLevel: 50,
            sortIndex: 4,
            equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: 14 } },
        };

        const candidates = generateCandidates(buildPlayer('/items/sword_a', 10), gameData, 'equipment');
        const tiers = candidates.filter((c) => c.type === 'tier');

        expect(tiers.some((c) => c.upgradeHrid === '/items/sword_a_refined')).toBe(true);
    });
});

describe('melee damage styles form separate tier groups', () => {
    function buildMeleeStyleGameData() {
        return {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/fine_spear': {
                    name: 'Fine Spear',
                    itemLevel: 50,
                    sortIndex: 1,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { stabDamage: 10 } },
                },
                // Higher tier, but slash — a spear user swinging it trains nothing it has
                '/items/regal_sword': {
                    name: 'Regal Sword',
                    itemLevel: 60,
                    sortIndex: 2,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { slashDamage: 15 } },
                },
                '/items/regal_mace': {
                    name: 'Regal Mace',
                    itemLevel: 60,
                    sortIndex: 3,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { smashDamage: 15 } },
                },
                '/items/furious_spear': {
                    name: 'Furious Spear',
                    itemLevel: 70,
                    sortIndex: 4,
                    equipmentDetail: { type: MAIN_HAND, combatStats: { stabDamage: 20 } },
                },
            },
        };
    }

    test('a stab user is offered the next stab weapon, not the cheaper slash/smash neighbours', () => {
        const candidates = generateCandidates(
            buildPlayer('/items/fine_spear', 5),
            buildMeleeStyleGameData(),
            'equipment'
        );
        const tiers = candidates.filter((c) => c.type === 'tier');

        expect(tiers.some((c) => c.upgradeHrid === '/items/furious_spear')).toBe(true);
        expect(tiers.some((c) => c.upgradeHrid === '/items/regal_sword')).toBe(false);
        expect(tiers.some((c) => c.upgradeHrid === '/items/regal_mace')).toBe(false);
    });

    test('accuracy-only melee gear splits by style too', () => {
        const gameData = buildMeleeStyleGameData();
        gameData.itemDetailMap['/items/fine_spear'].equipmentDetail.combatStats = { stabAccuracy: 10 };
        gameData.itemDetailMap['/items/furious_spear'].equipmentDetail.combatStats = { stabAccuracy: 20 };
        gameData.itemDetailMap['/items/regal_sword'].equipmentDetail.combatStats = { slashAccuracy: 15 };

        const candidates = generateCandidates(buildPlayer('/items/fine_spear', 5), gameData, 'equipment');
        const tiers = candidates.filter((c) => c.type === 'tier');

        expect(tiers.some((c) => c.upgradeHrid === '/items/furious_spear')).toBe(true);
        expect(tiers.some((c) => c.upgradeHrid === '/items/regal_sword')).toBe(false);
    });
});

describe('resolveCandidateModes', () => {
    test('uses the checked sets and drops the food pseudo-mode', () => {
        expect(resolveCandidateModes(['equipment', 'house', 'food'])).toEqual(['equipment', 'house']);
    });

    test('deduplicates repeated sets', () => {
        expect(resolveCandidateModes(['equipment', 'equipment'])).toEqual(['equipment']);
    });

    test('expands the legacy combined mode', () => {
        expect(resolveCandidateModes(undefined, 'combined')).toEqual(['equipment', 'ability_level']);
    });

    test('passes a legacy single mode through', () => {
        expect(resolveCandidateModes(undefined, 'ability_swap')).toEqual(['ability_swap']);
    });

    test('falls back to equipment with nothing specified', () => {
        expect(resolveCandidateModes(undefined, undefined)).toEqual(['equipment']);
        expect(resolveCandidateModes([], undefined)).toEqual(['equipment']);
    });
});

describe('house upgrade candidates', () => {
    const ROOM_TAGGED = { usableInActionTypeMap: { '/action_types/combat': true } };
    const BUFF_TAGGED = { typeHrid: '/buff_types/mystery', usableInActionTypeMap: { '/action_types/combat': true } };
    const COMBAT_TYPE_BUFF = { typeHrid: '/buff_types/armor' };
    const SKILL_BUFF = {
        typeHrid: '/buff_types/action_speed',
        usableInActionTypeMap: { '/action_types/brewing': true },
    };

    function houseGameData() {
        return {
            houseRoomDetailMap: {
                '/house_rooms/dojo': {
                    name: 'Dojo',
                    actionBuffs: [COMBAT_TYPE_BUFF],
                    upgradeCostsMap: {
                        4: [
                            { itemHrid: '/items/coin', count: 1_000_000 },
                            { itemHrid: '/items/lumber', count: 10 },
                        ],
                        5: [{ itemHrid: '/items/coin', count: 2_000_000 }],
                    },
                },
                '/house_rooms/brewery': {
                    name: 'Brewery',
                    actionBuffs: [SKILL_BUFF],
                    upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 100 }] },
                },
                '/house_rooms/gym': {
                    name: 'Gym',
                    globalBuffs: [COMBAT_TYPE_BUFF],
                    upgradeCostsMap: {},
                },
            },
        };
    }

    describe('combat relevance', () => {
        test('accepts a room tagged for combat on the room itself', () => {
            expect(houseRoomAffectsCombat({ ...ROOM_TAGGED, actionBuffs: [SKILL_BUFF] })).toBe(true);
        });

        test('accepts a room whose buff is tagged for combat', () => {
            expect(houseRoomAffectsCombat({ actionBuffs: [BUFF_TAGGED] })).toBe(true);
        });

        test('accepts a room whose buff type the combat engine reads', () => {
            expect(houseRoomAffectsCombat({ globalBuffs: [COMBAT_TYPE_BUFF] })).toBe(true);
        });

        test('rejects a skilling-only room', () => {
            expect(houseRoomAffectsCombat({ actionBuffs: [SKILL_BUFF] })).toBe(false);
        });

        test('rejects a room with no buffs at all', () => {
            expect(houseRoomAffectsCombat({ name: 'Empty' })).toBe(false);
            expect(houseRoomAffectsCombat(null)).toBe(false);
        });
    });

    test('offers one level per combat-relevant room and skips skilling rooms', () => {
        const candidates = generateHouseCandidates(
            { houseRooms: { '/house_rooms/dojo': 3, '/house_rooms/brewery': 0, '/house_rooms/gym': 0 } },
            houseGameData()
        );

        expect(candidates.map((c) => c.roomHrid).sort()).toEqual(['/house_rooms/dojo', '/house_rooms/gym']);
        const dojo = candidates.find((c) => c.roomHrid === '/house_rooms/dojo');
        expect(dojo.currentLevel).toBe(3);
        expect(dojo.upgradeLevel).toBe(4);
        expect(dojo.description).toBe('Dojo Lv3 → Lv4');
    });

    test('skips rooms already at the level cap', () => {
        const candidates = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 8 } }, houseGameData());
        expect(candidates.some((c) => c.roomHrid === '/house_rooms/dojo')).toBe(false);
    });

    test('jumps straight to a target level when one is given', () => {
        const candidates = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 3 } }, houseGameData(), 6);
        const dojo = candidates.find((c) => c.roomHrid === '/house_rooms/dojo');

        expect(dojo.upgradeLevel).toBe(6);
        expect(dojo.description).toBe('Dojo Lv3 → Lv6');
    });

    test('skips rooms already at or above the target level', () => {
        const candidates = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 6 } }, houseGameData(), 6);
        expect(candidates.some((c) => c.roomHrid === '/house_rooms/dojo')).toBe(false);
    });

    test('per-room targets take precedence over the uniform target', () => {
        const candidates = generateHouseCandidates(
            { houseRooms: { '/house_rooms/dojo': 3, '/house_rooms/gym': 0 } },
            houseGameData(),
            5,
            { '/house_rooms/dojo': 7 }
        );

        // Dojo follows its own target; Gym was left blank in the grid, so it's skipped
        expect(candidates).toHaveLength(1);
        expect(candidates[0].roomHrid).toBe('/house_rooms/dojo');
        expect(candidates[0].upgradeLevel).toBe(7);
    });

    test('per-room target at or below the current level skips the room', () => {
        const candidates = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 5 } }, houseGameData(), 0, {
            '/house_rooms/dojo': 5,
        });
        expect(candidates).toHaveLength(0);
    });

    test('clamps a target level above the cap', () => {
        const candidates = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 3 } }, houseGameData(), 99);
        expect(candidates.find((c) => c.roomHrid === '/house_rooms/dojo').upgradeLevel).toBe(8);
    });

    describe('All non-combat rooms +1', () => {
        const WISDOM = { typeHrid: '/buff_types/wisdom' };
        const RARE = { typeHrid: '/buff_types/rare_find' };
        const EFFICIENCY = { typeHrid: '/buff_types/efficiency' };
        function bundleGameData() {
            const data = houseGameData();
            data.houseRoomDetailMap['/house_rooms/dairy_barn'] = {
                name: 'Dairy Barn',
                actionBuffs: [EFFICIENCY],
                globalBuffs: [WISDOM, RARE],
                upgradeCostsMap: {
                    3: [{ itemHrid: '/items/coin', count: 500 }],
                    4: [{ itemHrid: '/items/coin', count: 900 }],
                },
            };
            data.houseRoomDetailMap['/house_rooms/brewery'].upgradeCostsMap = {
                1: [{ itemHrid: '/items/coin', count: 100 }],
                2: [
                    { itemHrid: '/items/coin', count: 200 },
                    { itemHrid: '/items/lumber', count: 4 },
                ],
            };
            data.houseRoomDetailMap['/house_rooms/empty'] = { name: 'Empty', upgradeCostsMap: {} };
            return data;
        }
        const player = {
            houseRooms: { '/house_rooms/dojo': 3, '/house_rooms/brewery': 1, '/house_rooms/dairy_barn': 2 },
        };

        test('a non-combat room has buffs but none that can change a fight; combat rooms and buff-less rooms are not', () => {
            const map = bundleGameData().houseRoomDetailMap;
            expect(isNonCombatHouseRoom(map['/house_rooms/dairy_barn'])).toBe(true);
            expect(isNonCombatHouseRoom(map['/house_rooms/brewery'])).toBe(true);
            expect(isNonCombatHouseRoom(map['/house_rooms/dojo'])).toBe(false);
            expect(isNonCombatHouseRoom(map['/house_rooms/gym'])).toBe(false);
            expect(isNonCombatHouseRoom(map['/house_rooms/empty'])).toBe(false);
        });

        test('one candidate raising every non-combat room one level, labelled plainly', () => {
            const bundle = nonCombatHouseBundle(player, bundleGameData());
            expect(bundle).toMatchObject({
                type: 'house',
                slot: 'house|non_combat_all',
                bundle: true,
                levelsBought: 2,
            });
            expect(bundle.rooms.map((r) => [r.roomHrid, r.currentLevel, r.upgradeLevel])).toEqual([
                ['/house_rooms/brewery', 1, 2],
                ['/house_rooms/dairy_barn', 2, 3],
            ]);
            expect(bundle.description).toBe('All non-combat rooms +1 (2 rooms: Brewery, Dairy Barn)');
        });

        test('only with the option; independent of the Lv box, Steps and Targets; with Combat rooms only too', () => {
            const plain = generateHouseCandidates(player, bundleGameData(), 0, null, {});
            expect(plain.some((c) => c.bundle)).toBe(false);
            const options = { nonCombatBundle: true, steps: 3, skipSkillingRooms: true };
            const withBundle = generateHouseCandidates(
                player,
                bundleGameData(),
                6,
                { '/house_rooms/dojo': 5 },
                options
            );
            const bundle = withBundle.find((c) => c.bundle);
            expect(bundle.rooms.map((r) => r.upgradeLevel)).toEqual([2, 3]);
            // Combat rooms only left the non-combat rooms out on their own; the bundle still raises them
            expect(withBundle.filter((c) => !c.bundle).map((c) => c.roomHrid)).toEqual(['/house_rooms/dojo']);
        });

        test('rooms at the max are left out; none left is no candidate', () => {
            const atMax = { houseRooms: { '/house_rooms/brewery': 8, '/house_rooms/dairy_barn': 2 } };
            expect(nonCombatHouseBundle(atMax, bundleGameData()).rooms.map((r) => r.roomHrid)).toEqual([
                '/house_rooms/dairy_barn',
            ]);
            const allMax = { houseRooms: { '/house_rooms/brewery': 8, '/house_rooms/dairy_barn': 8 } };
            expect(nonCombatHouseBundle(allMax, bundleGameData())).toBeNull();
            expect(
                generateHouseCandidates(allMax, bundleGameData(), 0, null, { nonCombatBundle: true }).some(
                    (c) => c.bundle
                )
            ).toBe(false);
        });

        test('priced as the sum of every room’s bill; one unpriced room leaves the whole row unpriced and named', () => {
            resolveItemPrice.mockImplementation((hrid) => ({ price: hrid === '/items/lumber' ? 50 : 0 }));
            const bundle = nonCombatHouseBundle(player, bundleGameData());
            expect(calculateUpgradeCost(bundle, bundleGameData())).toBe(200 + 4 * 50 + 500);
            expect(houseUpgradeMaterials(bundle, bundleGameData()).map((m) => [m.itemHrid, m.count])).toEqual([
                ['/items/lumber', 4],
            ]);

            resolveItemPrice.mockImplementation(() => ({ price: 0 }));
            expect(calculateUpgradeCost(bundle, bundleGameData())).toBeNull();
            expect(explainUpgradeCost(bundle, bundleGameData()).unpriced).toEqual(['Brewery']);
        });

        test('applied, every room goes up; it conflicts with each room it raises', () => {
            const bundle = nonCombatHouseBundle(player, bundleGameData());
            const dto = applyCandidateToDTO({ equipment: {}, houseRooms: { '/house_rooms/dojo': 3 } }, bundle);
            expect(dto.houseRooms).toEqual({
                '/house_rooms/dojo': 3,
                '/house_rooms/brewery': 2,
                '/house_rooms/dairy_barn': 3,
            });
            // A Brewery row as the generator writes one (it would only offer it with Combat rooms only off
            // and a combat buff on the room, which this fixture's Brewery lacks)
            const brewery = {
                type: 'house',
                slot: 'house|/house_rooms/brewery',
                roomHrid: '/house_rooms/brewery',
                roomName: 'Brewery',
                currentLevel: 1,
                upgradeLevel: 2,
            };
            const shared = conflictKeys(bundle).filter((key) => conflictKeys(brewery).includes(key));
            expect(shared).toEqual(['house:house|/house_rooms/brewery']);
            // A single room keeps the key it always had
            expect(conflictKeys(brewery)).toEqual([`house:${brewery.slot}`]);
            expect(houseRoomsOf(brewery)).toEqual([
                { roomHrid: '/house_rooms/brewery', roomName: 'Brewery', currentLevel: 1, upgradeLevel: 2 },
            ]);
        });
    });

    describe('Steps', () => {
        const dojo = (candidates) =>
            candidates.filter((c) => c.roomHrid === '/house_rooms/dojo').map((c) => c.upgradeLevel);
        const rooms = (dojoLevel) => ({ houseRooms: { '/house_rooms/dojo': dojoLevel, '/house_rooms/gym': 7 } });

        test('one step (or none, blank, 0) is exactly today: the Lv box, else one level up', () => {
            for (const steps of [1, undefined, 0, '', NaN]) {
                expect(dojo(generateHouseCandidates(rooms(3), houseGameData(), 0, null, { steps }))).toEqual([4]);
                expect(dojo(generateHouseCandidates(rooms(3), houseGameData(), 6, null, { steps }))).toEqual([6]);
            }
        });

        test('three steps: +1, +2, +3 per room, each its own row and label, the Lv box not read', () => {
            const candidates = generateHouseCandidates(rooms(3), houseGameData(), 6, null, { steps: 3 });
            expect(dojo(candidates)).toEqual([4, 5, 6]);
            expect(candidates.filter((c) => c.roomHrid === '/house_rooms/dojo').map((c) => c.description)).toEqual([
                'Dojo Lv3 → Lv4',
                'Dojo Lv3 → Lv5',
                'Dojo Lv3 → Lv6',
            ]);
            // Gym at 7 stops at the max of 8: one row, nothing past the cap
            expect(candidates.filter((c) => c.roomHrid === '/house_rooms/gym').map((c) => c.upgradeLevel)).toEqual([8]);
            expect(
                candidates.find((c) => c.upgradeLevel === 6 && c.roomHrid === '/house_rooms/dojo').levelsBought
            ).toBe(3);
        });

        test('a room at the max offers nothing; an open Targets grid replaces the steps', () => {
            expect(dojo(generateHouseCandidates(rooms(8), houseGameData(), 0, null, { steps: 3 }))).toEqual([]);
            const candidates = generateHouseCandidates(
                rooms(3),
                houseGameData(),
                0,
                { '/house_rooms/dojo': 7 },
                {
                    steps: 3,
                }
            );
            expect(candidates.map((c) => [c.roomHrid, c.upgradeLevel])).toEqual([['/house_rooms/dojo', 7]]);
        });

        test('each step costs every level from where the room is now', () => {
            resolveItemPrice.mockImplementation((hrid) => ({ price: hrid === '/items/lumber' ? 2_000 : 0 }));
            const [one, two] = generateHouseCandidates(rooms(3), houseGameData(), 0, null, { steps: 2 });
            expect(calculateUpgradeCost(one, houseGameData())).toBe(1_000_000 + 10 * 2_000);
            expect(calculateUpgradeCost(two, houseGameData())).toBe(1_000_000 + 10 * 2_000 + 2_000_000);
        });

        test('reaches the house set through generateCandidates as houseSteps', () => {
            const candidates = generateCandidates(
                { equipment: {}, ...rooms(3) },
                houseGameData(),
                'house',
                0,
                'increment',
                false,
                null,
                null,
                0,
                null,
                null,
                0,
                { houseSteps: 2 }
            );
            expect(dojo(candidates)).toEqual([4, 5]);
        });
    });

    test('costs coins at face value plus the market price of each material', () => {
        resolveItemPrice.mockImplementation((hrid) => ({ price: hrid === '/items/lumber' ? 2_000 : 0 }));

        const cost = calculateUpgradeCost(
            { type: 'house', roomHrid: '/house_rooms/dojo', currentLevel: 3, upgradeLevel: 4 },
            houseGameData()
        );

        expect(cost).toBe(1_000_000 + 10 * 2_000);
    });

    test('sums every level when jumping more than one', () => {
        resolveItemPrice.mockImplementation((hrid) => ({ price: hrid === '/items/lumber' ? 2_000 : 0 }));

        const cost = calculateUpgradeCost(
            { type: 'house', roomHrid: '/house_rooms/dojo', currentLevel: 3, upgradeLevel: 5 },
            houseGameData()
        );

        expect(cost).toBe(1_000_000 + 10 * 2_000 + 2_000_000);
    });

    test('reports unknown when a material has no price', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));

        const cost = calculateUpgradeCost(
            { type: 'house', roomHrid: '/house_rooms/dojo', currentLevel: 3, upgradeLevel: 4 },
            houseGameData()
        );

        expect(cost).toBe(null);
    });

    test('reports unknown when any level in the span has no cost recipe', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 2_000 }));

        const cost = calculateUpgradeCost(
            // Level 6 has no recipe in the fixture
            { type: 'house', roomHrid: '/house_rooms/dojo', currentLevel: 3, upgradeLevel: 6 },
            houseGameData()
        );

        expect(cost).toBe(null);
    });

    test('reports unknown when the level has no cost recipe', () => {
        const cost = calculateUpgradeCost(
            { type: 'house', roomHrid: '/house_rooms/gym', currentLevel: 0, upgradeLevel: 1 },
            houseGameData()
        );

        expect(cost).toBe(null);
    });

    describe('describeHouseScan', () => {
        test('counts rooms, buffed rooms, combat rooms and upgradable rooms', () => {
            const scan = describeHouseScan({ houseRooms: { '/house_rooms/dojo': 8 } }, houseGameData());

            expect(scan).toEqual({ rooms: 3, withBuffs: 3, combatRelevant: 2, belowCap: 1 });
        });

        test('reports zeroes with no house data', () => {
            expect(describeHouseScan({}, {})).toEqual({ rooms: 0, withBuffs: 0, combatRelevant: 0, belowCap: 0 });
        });
    });
});

describe('candidateAssignmentKey', () => {
    const BODY = '/equipment_types/body';
    const LEGS = '/equipment_types/legs';

    test('a pair is distinct from either piece alone', () => {
        const bodyOnly = { type: 'cross_slot', addedSlots: { [BODY]: { hrid: '/items/a', enhancementLevel: 7 } } };
        const legsOnly = { type: 'cross_slot', addedSlots: { [LEGS]: { hrid: '/items/b', enhancementLevel: 7 } } };
        const pair = {
            type: 'cross_slot',
            addedSlots: {
                [BODY]: { hrid: '/items/a', enhancementLevel: 7 },
                [LEGS]: { hrid: '/items/b', enhancementLevel: 7 },
            },
        };

        const keys = [bodyOnly, legsOnly, pair].map(candidateAssignmentKey);
        expect(new Set(keys).size).toBe(3);
    });

    test('two pairs sharing a body piece stay distinct', () => {
        const withB = {
            type: 'cross_slot',
            addedSlots: {
                [BODY]: { hrid: '/items/a', enhancementLevel: 7 },
                [LEGS]: { hrid: '/items/b', enhancementLevel: 7 },
            },
        };
        const withC = {
            type: 'cross_slot',
            addedSlots: {
                [BODY]: { hrid: '/items/a', enhancementLevel: 7 },
                [LEGS]: { hrid: '/items/c', enhancementLevel: 7 },
            },
        };

        expect(candidateAssignmentKey(withB)).not.toBe(candidateAssignmentKey(withC));
    });

    test('a single-slot cross_slot matches the equivalent tier candidate', () => {
        const tier = { type: 'tier', slot: BODY, upgradeHrid: '/items/a', upgradeLevel: 7 };
        const crossSlot = {
            type: 'cross_slot',
            slot: BODY,
            addedSlots: { [BODY]: { hrid: '/items/a', enhancementLevel: 7 } },
            clearedSlots: [],
        };

        expect(candidateAssignmentKey(crossSlot)).toBe(candidateAssignmentKey(tier));
    });

    test('slot order does not change the key', () => {
        const a = {
            type: 'cross_slot',
            addedSlots: {
                [BODY]: { hrid: '/items/a', enhancementLevel: 7 },
                [LEGS]: { hrid: '/items/b', enhancementLevel: 7 },
            },
        };
        const b = {
            type: 'cross_slot',
            addedSlots: {
                [LEGS]: { hrid: '/items/b', enhancementLevel: 7 },
                [BODY]: { hrid: '/items/a', enhancementLevel: 7 },
            },
        };

        expect(candidateAssignmentKey(a)).toBe(candidateAssignmentKey(b));
    });

    test('a weapon swap that clears slots differs from one that does not', () => {
        const twoHand = {
            type: 'cross_slot',
            addedSlots: { '/equipment_types/two_hand': { hrid: '/items/w', enhancementLevel: 7 } },
            clearedSlots: ['/equipment_types/main_hand', '/equipment_types/off_hand'],
        };
        const bare = {
            type: 'cross_slot',
            addedSlots: { '/equipment_types/two_hand': { hrid: '/items/w', enhancementLevel: 7 } },
            clearedSlots: [],
        };

        expect(candidateAssignmentKey(twoHand)).not.toBe(candidateAssignmentKey(bare));
    });

    test('enhancement levels separate the same item at different levels', () => {
        const plus7 = { type: 'tier', slot: BODY, upgradeHrid: '/items/a', upgradeLevel: 7 };
        const plus10 = { type: 'tier', slot: BODY, upgradeHrid: '/items/a', upgradeLevel: 10 };
        expect(candidateAssignmentKey(plus7)).not.toBe(candidateAssignmentKey(plus10));
    });

    test('non-equipment candidates key off their own type', () => {
        const house = { type: 'house', slot: 'house|/house_rooms/dojo', upgradeLevel: 4 };
        const level = { type: 'combat_level', slot: 'combat_level|meleeLevel', upgradeLevel: 105 };
        const ability = { type: 'ability_level', slot: 'ability_1', upgradeHrid: '/abilities/x', upgradeLevel: 75 };

        const keys = [house, level, ability].map(candidateAssignmentKey);
        expect(new Set(keys).size).toBe(3);
        expect(keys[0]).toContain('house');
        expect(keys[1]).toContain('combat_level');
    });
});

describe('explainUpgradeCost', () => {
    const BODY = '/equipment_types/body';
    const LEGS = '/equipment_types/legs';

    function costGameData() {
        return {
            itemDetailMap: {
                // Tradables carry `isTradable: true`, as itemDetailMap sends them
                '/items/fire_top': { name: 'Fire Top', isTradable: true, equipmentDetail: { type: BODY } },
                '/items/fire_bottoms': { name: 'Fire Bottoms', isTradable: true, equipmentDetail: { type: LEGS } },
                '/items/nature_top': { name: 'Nature Top', isTradable: true, equipmentDetail: { type: BODY } },
            },
        };
    }

    test('an unlisted enhancement explains the incremental path charged by the row', () => {
        getItemPrices.mockReturnValue(null);
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({ price: side === 'sell' ? 1_000_000 : 5_000_000 }));
        calculateEnhancement.mockReturnValue({ attempts: 3, protectionCount: 0 });
        getCheapestProtectionPrice.mockReturnValue({ price: 0 });
        perAttemptMaterialCost.mockReturnValue({ cost: 100_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({
            enhancingLevel: 100,
            toolBonus: 0,
            speedBonus: 0,
            teas: {},
            guzzlingBonus: 1,
        });
        const gameData = costGameData();
        gameData.itemDetailMap['/items/fire_top'].enhancementCosts = [{ itemHrid: '/items/enhance_mat', count: 1 }];
        const candidate = {
            type: 'enhancement',
            slot: BODY,
            currentHrid: '/items/fire_top',
            currentLevel: 4,
            upgradeHrid: '/items/fire_top',
            upgradeLevel: 7,
        };

        const cost = calculateUpgradeCost(candidate, gameData);
        const detail = explainUpgradeCost(candidate, gameData);
        expect(cost).toBeGreaterThan(0);
        expect(detail).toMatchObject({ net: cost, gross: cost, credit: 0, source: 'sim', enhancementPath: true });
        expect(detail.buys).toEqual([]);
        expect(detail.credits).toEqual([]);
    });

    test('a listed enhancement breakdown uses the same ask and bid as its ranked cost', () => {
        getItemPrices.mockImplementation((_hrid, level) =>
            level === 7 ? { ask: 5_000_000, bid: 4_500_000 } : { ask: 3_000_000, bid: 2_000_000 }
        );
        // A +0 production fallback may differ from the order book, but the
        // enhancement row is ranked on the two listings above.
        resolveItemPrice.mockImplementation(conservativeBook({ price: 500_000 }));
        const candidate = {
            type: 'enhancement',
            slot: BODY,
            currentHrid: '/items/fire_top',
            currentLevel: 4,
            upgradeHrid: '/items/fire_top',
            upgradeLevel: 7,
        };

        const detail = explainUpgradeCost(candidate, costGameData());
        // The +4 sells into its 2M bid and pays 1.92M after tax
        expect(detail).toMatchObject({ gross: 5_000_000, credit: 1_920_000, net: 3_080_000, source: 'market' });
        expect(detail.net).toBe(calculateUpgradeCost(candidate, costGameData()));
        expect(detail.creditCapped).toBe(false);
    });

    test('an outlier bid on the current level is capped at the purchase, never paying the row', () => {
        // Philosopher's Necklace +10 → +12 on the test server, 2026-09-26: the
        // +12 asked 108M while a +10 bid sat at 312B. Crediting that bid ranked
        // the row as handing back 311.9B and put it first in every ladder
        getItemPrices.mockImplementation((_hrid, level) =>
            level === 12 ? { ask: 108_000_000, bid: 100_000_000 } : { ask: 400_000_000_000, bid: 312_000_000_000 }
        );
        const candidate = {
            type: 'enhancement',
            slot: '/item_locations/neck',
            currentHrid: '/items/philosophers_necklace',
            currentLevel: 10,
            upgradeHrid: '/items/philosophers_necklace',
            upgradeLevel: 12,
        };

        const cost = calculateUpgradeCost(candidate, costGameData());
        const detail = explainUpgradeCost(candidate, costGameData());
        expect(cost).toBe(0);
        expect(detail).toMatchObject({
            gross: 108_000_000,
            credit: 108_000_000,
            net: 0,
            source: 'market',
            creditApplied: true,
            creditCapped: true,
            // The proceeds the cap cut, after tax, and the bid they came from
            rawCredit: 299_520_000_000,
            rawBid: 312_000_000_000,
        });
        expect(detail.buys).toEqual([expect.objectContaining({ enhancementLevel: 12, price: 108_000_000 })]);
        // The line says what was credited, and keeps the bid it was capped from
        expect(detail.credits).toEqual([
            expect.objectContaining({
                enhancementLevel: 10,
                price: 108_000_000,
                rawPrice: 299_520_000_000,
                grossPrice: 312_000_000_000,
            }),
        ]);
    });

    test('itemises every purchase in a multi-slot swap', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 5_000_000, bid: 4_000_000 });

        const detail = explainUpgradeCost(
            {
                type: 'cross_slot',
                addedSlots: {
                    [BODY]: { hrid: '/items/fire_top', enhancementLevel: 7 },
                    [LEGS]: { hrid: '/items/fire_bottoms', enhancementLevel: 7 },
                },
                removedItems: [{ hrid: '/items/nature_top', enhancementLevel: 7 }],
            },
            costGameData()
        );

        expect(detail.buys.map((b) => b.name)).toEqual(['Fire Top', 'Fire Bottoms']);
        expect(detail.credits.map((c) => c.name)).toEqual(['Nature Top']);
        expect(detail.credit).toBe(960_000);
    });

    test('a sold piece with no sale price is flagged, and the row is still charged the full buy', () => {
        resolveItemPrice.mockImplementation((_hrid, { side } = {}) => ({ price: side === 'sell' ? null : 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 5_000_000, bid: 4_000_000 });
        const candidate = {
            type: 'cross_slot',
            addedSlots: { [BODY]: { hrid: '/items/fire_top', enhancementLevel: 7 } },
            removedItems: [{ hrid: '/items/nature_top', enhancementLevel: 7 }],
        };

        const detail = explainUpgradeCost(candidate, costGameData());

        expect(detail.credits).toEqual([expect.objectContaining({ name: 'Nature Top', price: 0, noSalePrice: true })]);
        // The cost stays the full purchase: the conservative reading
        expect(detail.net).toBe(detail.gross);
        expect(detail.net).not.toBeNull();
    });

    test('a sold piece that does have a sale price is not flagged', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 5_000_000, bid: 4_000_000 });
        const detail = explainUpgradeCost(
            {
                type: 'cross_slot',
                addedSlots: { [BODY]: { hrid: '/items/fire_top', enhancementLevel: 7 } },
                removedItems: [{ hrid: '/items/nature_top', enhancementLevel: 7 }],
            },
            costGameData()
        );
        expect(detail.credits[0].noSalePrice).toBeUndefined();
    });

    test('names the unpriced item that makes a cost unknown', () => {
        // No listing at +7 and no enhancement recipe leaves the buy price unknown
        getItemPrices.mockReturnValue({ ask: 0, bid: 0 });
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));

        const detail = explainUpgradeCost(
            {
                type: 'cross_slot',
                addedSlots: { [BODY]: { hrid: '/items/fire_top', enhancementLevel: 7 } },
                removedItems: [],
            },
            costGameData()
        );

        expect(detail.unpriced).toEqual(['Fire Top']);
        expect(detail.gross).toBe(null);
        expect(detail.net).toBe(null);
    });

    test('a figure with a sweep in it names whose enhancing stats it ran on', () => {
        // A `sim` figure is half a simulated enhance path, and the same path
        // costs different money on different benches. The row's detail is where
        // that gets said — in the same word the enhancement tooltip's chip uses
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/enhance_mat' ? { ask: 100_000, bid: 90_000 } : null
        );
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        calculateEnhancement.mockReturnValue({ attempts: 3, protectionCount: 0 });
        getCheapestProtectionPrice.mockReturnValue({ price: 0 });
        perAttemptMaterialCost.mockReturnValue({ cost: 100_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({
            enhancingLevel: 100,
            toolBonus: 0,
            speedBonus: 0,
            teas: {},
            guzzlingBonus: 1,
            paramsSource: 'auto',
        });

        const gameData = costGameData();
        gameData.itemDetailMap['/items/fire_top'].itemLevel = 50;
        gameData.itemDetailMap['/items/fire_top'].enhancementCosts = [{ itemHrid: '/items/enhance_mat', count: 1 }];

        const detail = explainUpgradeCost(
            { type: 'tier', slot: BODY, upgradeHrid: '/items/fire_top', upgradeLevel: 7, removedItems: [] },
            gameData
        );

        expect(detail.source).toBe('sim');
        expect(detail.enhanceSource).toMatchObject({ kind: 'yours', label: 'Yours' });
    });

    test('a base priced from a partial crafting bill leaves the enhanced buy unpriced, not cheaper', () => {
        // The +7 has no listing, so its price is base + enhance path; a base whose craft bill counted an
        // unpriced ingredient as 0 would make the whole candidate look cheaper by that ingredient
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/enhance_mat' ? { ask: 100_000, bid: 90_000 } : null
        );
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        calculateEnhancement.mockReturnValue({ attempts: 3, protectionCount: 0 });
        getCheapestProtectionPrice.mockReturnValue({ price: 0 });
        perAttemptMaterialCost.mockReturnValue({ cost: 100_000, hasCost: true, hasMissingPrices: false });
        getEnhancingParams.mockReturnValue({ enhancingLevel: 100, teas: {}, paramsSource: 'auto' });
        const gameData = costGameData();
        gameData.itemDetailMap['/items/fire_top'].itemLevel = 50;
        gameData.itemDetailMap['/items/fire_top'].enhancementCosts = [{ itemHrid: '/items/enhance_mat', count: 1 }];
        const candidate = {
            type: 'tier',
            slot: BODY,
            upgradeHrid: '/items/fire_top',
            upgradeLevel: 7,
            removedItems: [],
        };

        expect(explainUpgradeCost(candidate, gameData).gross).toBeGreaterThan(0);
        partialBase.add('/items/fire_top');
        try {
            const detail = explainUpgradeCost(candidate, gameData);
            expect(detail.gross).toBe(null);
            expect(detail.unpriced).toContain('Fire Top');
        } finally {
            partialBase.delete('/items/fire_top');
        }
    });

    test('a figure the market quoted outright ran no sweep, and says nothing about benches', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 5_000_000, bid: 4_000_000 });

        const detail = explainUpgradeCost(
            { type: 'tier', slot: BODY, upgradeHrid: '/items/fire_top', upgradeLevel: 7, removedItems: [] },
            costGameData()
        );

        expect(detail.source).toBe('market');
        expect(detail.enhanceSource).toBeNull();
    });

    test('an enhancement row falling back to the sweep names the bench too', () => {
        // Both levels listed is a market delta and runs no sweep; anything else
        // falls through to the enhance path, which is nothing but one
        getItemPrices.mockReturnValue({ ask: 0, bid: 0 });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getEnhancingParams.mockReturnValue({ enhancingLevel: 100, teas: {}, paramsSource: 'auto' });

        const detail = explainUpgradeCost(
            {
                type: 'enhancement',
                slot: BODY,
                currentHrid: '/items/fire_top',
                currentLevel: 4,
                upgradeLevel: 7,
                removedItems: [],
            },
            costGameData()
        );

        expect(detail.source).toBe('sim');
        expect(detail.enhanceSource?.label).toBe('Yours');
    });

    test('reports no credit when nothing is replaced', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));
        getItemPrices.mockReturnValue({ ask: 3_000_000, bid: 2_000_000 });

        const detail = explainUpgradeCost(
            {
                type: 'cross_slot',
                addedSlots: { [BODY]: { hrid: '/items/fire_top', enhancementLevel: 7 } },
                removedItems: [],
            },
            costGameData()
        );

        expect(detail.credits).toEqual([]);
        expect(detail.credit).toBe(0);
        expect(detail.net).toBe(detail.gross);
    });
});

describe('what an ability upgrade costs', () => {
    const levelUp = {
        type: 'ability_level',
        slot: 'ability_1',
        currentHrid: '/abilities/fireball',
        currentLevel: 48,
        upgradeHrid: '/abilities/fireball',
        upgradeLevel: 53,
    };
    const gameData = { levelExperienceTable: [0, 100, 200], itemDetailMap: {} };
    const swap = { type: 'ability_swap', upgradeHrid: '/abilities/critical_aura', upgradeLevel: 20 };

    beforeEach(() => {
        character.characterAbilities = [];
    });

    test('it is books, not a listing for the ability at that level', () => {
        // An ability is not an item: asking the market for "fireball +53" finds
        // nothing, and the row reads "no price found" for something anyone can
        // buy books for today
        const detail = explainUpgradeCost(levelUp, gameData);

        expect(detail.books).toMatchObject({ bookName: 'Fireball', bookPrice: 1000 });
        expect(detail.buys).toEqual([]);
        expect(detail.gross).toBe(12_400);
    });

    test('nothing is credited back, because levels cannot be sold', () => {
        const detail = explainUpgradeCost(levelUp, gameData);

        expect(detail.credits).toEqual([]);
        expect(detail.credit).toBe(0);
        expect(detail.net).toBe(detail.gross);
    });

    test('it is priced from where the ability is now', () => {
        explainUpgradeCost(levelUp, gameData);

        // XP at the current level, not from zero — the books already read count
        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 0, 53, { heldBooks: 0 });
    });

    test("books already in the bag come off what the live character buys, and never a stranger's", () => {
        vi.mocked(heldBookCount).mockReturnValue(7);
        try {
            explainUpgradeCost(levelUp, gameData);
            expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 0, 53, {
                heldBooks: 7,
            });

            explainUpgradeCost(levelUp, gameData, false);
            expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 0, 53, {
                heldBooks: 0,
            });
        } finally {
            vi.mocked(heldBookCount).mockReturnValue(0);
        }
    });

    test('a swap to an unread ability whose books are in the bag is not a fresh purchase', () => {
        vi.mocked(heldBookCount).mockReturnValue(3);
        try {
            expect(explainUpgradeCost(swap, gameData).freshBook).toBe(false);
        } finally {
            vi.mocked(heldBookCount).mockReturnValue(0);
        }
    });

    test('a level-up is priced from the experience already into the level', () => {
        // An ability part-way to its next level has already read some of the
        // books; pricing from the level floor bought them all over again and
        // overstated every ability row by up to a level's worth of books
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 48, experience: 99_999 }];
        explainUpgradeCost(levelUp, gameData);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 99_999, 53, {
            heldBooks: 0,
        });
    });

    test('a live book that disagrees about its level falls back to the floor', () => {
        // Experience is a position within a level; carried onto a different
        // level it means nothing, so the floor is the honest reading
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 47, experience: 99_999 }];
        explainUpgradeCost(levelUp, gameData);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 0, 53, { heldBooks: 0 });
    });

    test('a swap to an ability you have never read is learned from scratch', () => {
        const detail = explainUpgradeCost(swap, gameData);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 0, 0, 20, {
            heldBooks: 0,
        });
        expect(detail.freshBook).toBe(true);
        expect(detail.ownedFromLevel).toBeNull();
    });

    test('but one already in the book bag is topped up from where it is', () => {
        // Quoting the whole path again for a book sitting at Lv14 prices an
        // afternoon's reading as a fresh 900M ability, which is what sank
        // perfectly affordable swaps to the bottom of the table
        character.characterAbilities = [
            { abilityHrid: '/abilities/critical_aura', level: 14, experience: 12_345 },
            { abilityHrid: '/abilities/fireball', level: 48, experience: 99 },
        ];
        const detail = explainUpgradeCost(swap, gameData);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 14, 12_345, 20, {
            heldBooks: 0,
        });
        expect(detail.freshBook).toBe(false);
        expect(detail.ownedFromLevel).toBe(14);
    });

    test("a stranger's swap is not priced off the live character's book bag", () => {
        // The book at Lv14 above belongs to the character actually playing —
        // pricing an imported profile's or a party member's row from it would
        // quote a fireball-level book path as "already at Lv14" for someone who
        // never read a page of it. isSelf: false must price it as unread.
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 14, experience: 12_345 }];
        const detail = explainUpgradeCost(swap, gameData, false);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 0, 0, 20, {
            heldBooks: 0,
        });
        expect(detail.freshBook).toBe(true);
        expect(detail.ownedFromLevel).toBeNull();
    });

    test('the cost the table ranks on reads the same book bag the breakdown prints', () => {
        // `calculateUpgradeCost` is what the ranking uses and `explainUpgradeCost`
        // is what the row prints. They must price a swap from the same place: a
        // book sitting at Lv14 that the breakdown calls a top-up but the Cost
        // column quotes as a fresh path is the exact bug fresh-book pricing was
        // introduced to kill, and it came back when the isSelf flag was threaded
        // through the breakdown and not through here.
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 14, experience: 12_345 }];
        calculateUpgradeCost(swap, gameData);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 14, 12_345, 20, {
            heldBooks: 0,
        });
    });

    test("the ranking cost of a stranger's swap still ignores the live book bag", () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 14, experience: 12_345 }];
        calculateUpgradeCost(swap, gameData, false);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 0, 0, 20, {
            heldBooks: 0,
        });
    });

    test("a stranger's level-up ignores the live character owning the same ability at the same level", () => {
        // `owned` used to be read unconditionally for level-ups too, not just
        // swaps — a live character who happens to own Fireball at Lv48 with XP
        // banked would silently donate that XP to any other player's Lv48
        // Fireball row, understating what they need to buy
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 48, experience: 99_999 }];
        explainUpgradeCost(levelUp, gameData, false);

        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/fireball', 48, 0, 53, { heldBooks: 0 });
    });

    test('an owned book with no experience recorded starts at its level, not at zero', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 1 }];
        explainUpgradeCost(swap, gameData);

        // levelExperienceTable[1] — the floor of the level it is on, which is
        // the same reading a level-up candidate takes
        expect(explainAbilityLevelUpCost).toHaveBeenLastCalledWith('/abilities/critical_aura', 1, 100, 20, {
            heldBooks: 0,
        });
    });

    test('a book already past the target buys nothing, not a negative number of books', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 40, experience: 50_000 }];
        explainAbilityLevelUpCost.mockReturnValueOnce({
            bookName: 'Critical Aura',
            books: -8,
            bookPrice: 1000,
            total: -8000,
        });
        const detail = explainUpgradeCost(swap, gameData);

        expect(detail.books.books).toBe(0);
        expect(detail.net).toBe(0);
    });

    test('a fill of a book already at the level wanted is marked as owned, not slotted', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 20, experience: 50_000 }];
        explainAbilityLevelUpCost.mockReturnValueOnce({
            bookName: 'Critical Aura',
            books: 0,
            bookPrice: 1000,
            total: 0,
        });
        const detail = explainUpgradeCost({ ...swap, fillsFreeSlot: true }, gameData);

        expect(detail.ownedNotSlotted).toBe(true);
        expect(detail.net).toBe(0);
    });

    test('and one you own that still needs books is not', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 14, experience: 12_345 }];
        const detail = explainUpgradeCost(swap, gameData);

        expect(detail.ownedNotSlotted).toBe(false);
    });

    test('an unlisted book you already own is free, not unpriceable', () => {
        // Zero books is free whatever the market says; reading the clamp off the
        // price left an ability you own showing "no price" for buying nothing
        character.characterAbilities = [{ abilityHrid: '/abilities/critical_aura', level: 20, experience: 50_000 }];
        explainAbilityLevelUpCost.mockReturnValueOnce({
            bookName: 'Critical Aura',
            books: -3,
            bookPrice: null,
            total: null,
        });
        const detail = explainUpgradeCost({ ...swap, fillsFreeSlot: true }, gameData);

        expect(detail.net).toBe(0);
        expect(detail.unpriced).toEqual([]);
        expect(detail.ownedNotSlotted).toBe(true);
    });

    test('a level-up is never a fresh book, however the swap rule reads', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 48, experience: 4321 }];
        const detail = explainUpgradeCost(levelUp, gameData);

        expect(detail.freshBook).toBe(false);
        expect(detail.ownedFromLevel).toBeNull();
    });

    test('an ability nobody is selling costs unknown rather than nothing', () => {
        explainAbilityLevelUpCost.mockReturnValueOnce({
            bookName: 'Fireball',
            books: 12,
            bookPrice: null,
            total: null,
        });

        expect(calculateUpgradeCost(levelUp, gameData)).toBe(null);
    });

    test('and the cost is the books, when there is a price', () => {
        expect(calculateUpgradeCost(levelUp, gameData)).toBe(12_400);
    });
});

describe('computeEconomics', () => {
    const base = { profitPerHour: 1000 };

    test('payback is cost over current profit, repay is cost over the gain', () => {
        const e = computeEconomics(10_000, base, { profitPerHour: 1500 });
        expect(e.profitGainPerHour).toBe(500);
        expect(e.paybackHours).toBe(10); // 10,000 / 1,000
        expect(e.repayHours).toBe(20); // 10,000 / 500
    });

    test('an upgrade that does not raise profit never repays', () => {
        const e = computeEconomics(10_000, base, { profitPerHour: 1000 });
        expect(e.repayHours).toBe(Infinity);
        // Still affordable, though — payback is about the wallet, not the upgrade
        expect(e.paybackHours).toBe(10);
    });

    test('a profit loss never repays rather than reporting a negative period', () => {
        const e = computeEconomics(10_000, base, { profitPerHour: 400 });
        expect(e.profitGainPerHour).toBe(-600);
        expect(e.repayHours).toBe(Infinity);
    });

    test('unknown cost is unknown, never free', () => {
        const e = computeEconomics(null, base, { profitPerHour: 1500 });
        expect(e.paybackHours).toBe(Infinity);
        expect(e.repayHours).toBe(Infinity);
    });

    test('a free upgrade costs no time on either measure', () => {
        const e = computeEconomics(0, base, { profitPerHour: 1500 });
        expect(e.paybackHours).toBe(0);
        expect(e.repayHours).toBe(0);
    });

    test('a free change that earns nothing more never repays, though it costs nothing to make', () => {
        // Ultra Melee Coffee to Melee Coffee: cost 0, 2.3M/hr less profit, read as Repay "free" and ROI 0%.
        // A swap that hands gold back (a negative cost) is judged the same way
        for (const cost of [0, -5000]) {
            for (const profitPerHour of [400, 1000]) {
                const e = computeEconomics(cost, { profitPerHour: 1000 }, { profitPerHour });
                expect([e.paybackHours, e.repayHours, e.roiAnnualPct]).toEqual([0, Infinity, null]);
            }
        }
    });

    test('payback preserves the cost ordering, which is why it is not scored', () => {
        // Every row divides by the same baseline rate, so payback cannot reorder
        // candidates relative to Cost — the claim the column tooltip makes
        const costs = [500, 10_000, 2_500, 40_000];
        const paybacks = costs.map((c) => computeEconomics(c, base, { profitPerHour: 1500 }).paybackHours);

        const byCost = [...costs].sort((a, b) => a - b);
        const byPayback = costs
            .map((c, i) => [c, paybacks[i]])
            .sort((a, b) => a[1] - b[1])
            .map(([c]) => c);
        expect(byPayback).toEqual(byCost);
    });

    test('nothing is affordable on zero profit', () => {
        const e = computeEconomics(10_000, { profitPerHour: 0 }, { profitPerHour: 500 });
        expect(e.paybackHours).toBe(Infinity);
        expect(e.repayHours).toBe(20); // the gain still repays it
    });
});

describe('assignRankScores', () => {
    const row = (name, dps, xp, profit, repayHours) => ({
        candidate: { description: name },
        goldPer: { dps, xp, profit },
        economics: { repayHours },
    });

    test('awards descending points and sums them into a score', () => {
        const rows = [row('best', 1, 1, 1, 1), row('second', 2, 2, 2, 2)];
        assignRankScores(rows);

        // Four metrics, first place in each
        expect(rows[0].score).toBe(RANK_PLACES * 4);
        expect(rows[1].score).toBe((RANK_PLACES - 1) * 4);
        expect(rows[0].rankPoints.dps).toMatchObject({ place: 1, points: RANK_PLACES });
    });

    test('an all-rounder can outscore a single-column winner', () => {
        const rows = [
            row('spiky', 1, 900, 900, 900), // wins DPS outright, last everywhere else
            row('rounded', 2, 2, 2, 2), // second in all four
        ];
        assignRankScores(rows);

        expect(rows[1].score).toBeGreaterThan(rows[0].score);
    });

    test('ties share a placing rather than being split by list order', () => {
        const rows = [row('a', 5, 5, 5, 5), row('b', 5, 5, 5, 5)];
        assignRankScores(rows);

        expect(rows[0].score).toBe(rows[1].score);
        expect(rows[0].rankPoints.dps.place).toBe(1);
        expect(rows[1].rankPoints.dps.place).toBe(1);
    });

    test('unmeasurable metrics score nothing instead of ranking last', () => {
        const rows = [row('known', 1, 1, 1, 1), row('unknown', Infinity, Infinity, Infinity, Infinity)];
        assignRankScores(rows);

        expect(rows[1].score).toBe(0);
        expect(rows[1].rankPoints).toEqual({});
    });

    test('only the top placings earn points', () => {
        const rows = Array.from({ length: RANK_PLACES + 3 }, (_, i) => row(`r${i}`, i + 1, i + 1, i + 1, i + 1));
        assignRankScores(rows);

        expect(rows[RANK_PLACES - 1].score).toBe(4); // last scoring place, 1 point per metric
        expect(rows[RANK_PLACES].score).toBe(0);
    });
});

describe('assignScores', () => {
    const row = (name, dps, xp, profit, repayHours) => ({
        candidate: { description: name },
        goldPer: { dps, xp, profit },
        economics: { repayHours },
    });

    test('the best row in every column scores 100, and the rest their share of the best', () => {
        const rows = [row('best', 1, 1, 1, 1), row('half', 2, 2, 2, 2)];
        assignScores(rows);

        // Four columns carry figures; encounters and deaths have none, so they
        // are left out of the average rather than counted as zeroes for everyone
        expect(rows[0].score).toBe(100);
        expect(rows[1].score).toBe(50);
        expect(rows[0].scoreParts.dps).toMatchObject({ pct: 100, place: 1 });
        expect(rows[1].scoreParts.dps).toMatchObject({ pct: 50, place: 2 });
        expect(rows[0].scoreParts.encounters).toBeUndefined();
    });

    test('the live Combat levels case: 3.8h vs 17.2h per 0.01% DPS reads 100 vs 22, not 5 vs 4', () => {
        const rows = [row('Melee', 3.8), row('Attack', 17.2)];
        assignScores(rows, { keys: ['dps'] });

        expect(Math.round(rows[0].score)).toBe(100);
        expect(Math.round(rows[1].score)).toBe(22);
    });

    test('the Score is the average of the column scores', () => {
        // DPS: 100 vs 50; EXP: 25 vs 100
        const rows = [row('a', 10, 40), row('b', 20, 10)];
        assignScores(rows, { keys: ['dps', 'xp'] });

        expect(rows[0].score).toBeCloseTo((100 + 25) / 2, 9);
        expect(rows[1].score).toBeCloseTo((50 + 100) / 2, 9);
    });

    test('a narrow winner no longer scores what an outright winner does', () => {
        const narrow = [row('first', 100), row('second', 101)];
        const outright = [row('first', 100), row('second', 500)];
        assignScores(narrow, { keys: ['dps'] });
        assignScores(outright, { keys: ['dps'] });

        expect(narrow[1].score).toBeGreaterThan(99);
        expect(outright[1].score).toBe(20);
    });

    test('an all-rounder can outscore a single-column winner', () => {
        const rows = [
            row('spiky', 1, 900, 900, 900), // wins DPS outright, far behind everywhere else
            row('rounded', 2, 2, 2, 2), // half the best DPS, best in the other three
        ];
        assignScores(rows);

        expect(rows[1].score).toBeGreaterThan(rows[0].score);
    });

    test('ties share a score and a place rather than being split by list order', () => {
        const rows = [row('a', 5, 5, 5, 5), row('b', 5, 5, 5, 5)];
        assignScores(rows);

        expect(rows[0].score).toBe(100);
        expect(rows[1].score).toBe(100);
        expect(rows[0].scoreParts.dps.place).toBe(1);
        expect(rows[1].scoreParts.dps.place).toBe(1);
    });

    test('a single row is the best of what was measured', () => {
        const rows = [row('only', 7, 3, 9, 12)];
        assignScores(rows);

        expect(rows[0].score).toBe(100);
    });

    test('a row with no improvement scores 0 in that column, and 0 overall when it has none anywhere', () => {
        const rows = [row('known', 1, 1, 1, 1), row('unknown', Infinity, Infinity, Infinity, Infinity)];
        assignScores(rows);

        expect(rows[1].score).toBe(0);
        expect(rows[1].scoreParts.dps).toMatchObject({ pct: 0, place: null });
    });

    test('a missing figure counts as 0 rather than being skipped, so a worse row cannot outrank a good one', () => {
        // "lucky" is best at DPS by a hair and has nothing anywhere else (the
        // Intelligence-style row that makes most things worse); "solid" is
        // nearly as good at DPS and has a figure in every column. Skipping the
        // missing columns would score lucky 100 and put it on top.
        const rows = [row('lucky', 10, null, Infinity, undefined), row('solid', 11, 10, 10, 10)];
        assignScores(rows);

        expect(rows[1].score).toBeGreaterThan(rows[0].score);
        expect(rows[0].score).toBeCloseTo(100 / 4, 9);
    });

    test('a column in which no row has a figure is left out of every average', () => {
        const rows = [row('a', 10, Infinity), row('b', 20, Infinity)];
        assignScores(rows, { keys: ['dps', 'xp'] });

        expect(rows[0].score).toBe(100);
        expect(rows[1].score).toBe(50);
        expect(rows[0].scoreParts.xp).toBeUndefined();
    });

    test('free and pays-for-itself rows score 100, and purchases are measured against the cheapest purchase', () => {
        const rows = [row('pays back', -40_000), row('free', 0), row('cheap', 1000), row('dear', 4000)];
        assignScores(rows, { keys: ['dps'] });

        expect(rows.map((r) => Math.round(r.score))).toEqual([100, 100, 100, 25]);
        // The places still say which free-or-better row hands back the most
        expect(rows.map((r) => r.scoreParts.dps.place)).toEqual([1, 2, 3, 4]);
    });

    test('a column whose every figure is free still scores, without dividing by zero', () => {
        const rows = [row('a', 0), row('b', 0)];
        assignScores(rows, { keys: ['dps'] });

        expect(rows[0].score).toBe(100);
        expect(rows[1].score).toBe(100);
    });

    test('a row carries the breakdown of one scale at a time', () => {
        const rows = [row('a', 1, 1, 1, 1), row('b', 2, 2, 2, 2)];
        assignRankScores(rows);
        assignScores(rows);
        expect(rows[0].rankPoints).toBeUndefined();
        expect(rows[0].scoreParts.dps).toMatchObject({ pct: 100, place: 1 });

        assignRankScores(rows);
        expect(rows[0].scoreParts).toBeUndefined();
        expect(rows[0].rankPoints.dps).toMatchObject({ place: 1, points: RANK_PLACES });
    });

    test('every Score is finite and between 0 and 100', () => {
        const rows = [row('a', -5, 0, 1e-9, 1e12), row('b', 3, Infinity, null, 0), row('c', NaN, 7, 9, Infinity)];
        assignScores(rows);

        for (const r of rows) {
            expect(Number.isFinite(r.score)).toBe(true);
            expect(r.score).toBeGreaterThanOrEqual(0);
            expect(r.score).toBeLessThanOrEqual(100);
        }
    });
});

describe('percentOfBest', () => {
    test('cheaper-is-better: best ÷ row', () => {
        expect(percentOfBest([2, 4, 8], true).map((c) => c.pct)).toEqual([100, 50, 25]);
    });

    test('higher-is-better: row ÷ best, with a loss or nothing at 0 and unbounded at 100', () => {
        const column = percentOfBest([200, 100, -50, 0, null, Infinity], false);
        expect(column.map((c) => c.pct)).toEqual([100, 50, 0, 0, 0, 100]);
        expect(column.map((c) => c.place)).toEqual([2, 3, null, null, null, 1]);
    });

    test('a column with nothing usable is null', () => {
        expect(percentOfBest([Infinity, null, NaN], true)).toBeNull();
        expect(percentOfBest([0, -3, null], false)).toBeNull();
        expect(percentOfBest([], true)).toBeNull();
    });

    test('a best of zero is not divided by', () => {
        expect(percentOfBest([0, 5], true).map((c) => c.pct)).toEqual([100, 100]);
    });
});

describe('ROI and configurable scoring', () => {
    const base = { profitPerHour: 1000 };

    test('ROI annualises the profit gain against the outlay', () => {
        // 500/hr extra on a 10,000 outlay = 4,380,000 a year = 43,800%
        const e = computeEconomics(10_000, base, { profitPerHour: 1500 });
        expect(e.roiAnnualPct).toBeCloseTo(43_800, 5);
    });

    test('ROI is unknown rather than zero when the cost is unknown', () => {
        expect(computeEconomics(null, base, { profitPerHour: 1500 }).roiAnnualPct).toBeNull();
    });

    test('ROI ranks identically to repay time, which is why scoring both double-counts', () => {
        const rows = [10_000, 50_000, 25_000].map((cost) => computeEconomics(cost, base, { profitPerHour: 1500 }));

        const byRepay = [...rows].sort((a, b) => a.repayHours - b.repayHours);
        const byRoi = [...rows].sort((a, b) => b.roiAnnualPct - a.roiAnnualPct);
        expect(byRoi).toEqual(byRepay);
    });

    test('only the selected metrics contribute to the score', () => {
        const row = (dps, xp) => ({
            candidate: {},
            goldPer: { dps, xp, profit: Infinity, encounters: Infinity, deaths: Infinity },
            economics: { repayHours: Infinity, roiAnnualPct: null },
        });
        const rows = [row(1, 900), row(900, 1)];

        assignRankScores(rows, { keys: ['dps'] });
        expect(rows[0].score).toBe(RANK_PLACES);
        expect(rows[1].score).toBe(RANK_PLACES - 1);
        expect(rows[0].rankPoints.xp).toBeUndefined();

        // Scoring the other metric alone flips the order
        assignRankScores(rows, { keys: ['xp'] });
        expect(rows[1].score).toBe(RANK_PLACES);
    });

    test('higher-is-better metrics rank downward', () => {
        const row = (roi) => ({ candidate: {}, goldPer: {}, economics: { roiAnnualPct: roi } });
        const rows = [row(100), row(900)];

        assignRankScores(rows, { keys: ['roi'] });
        expect(rows[1].score).toBe(RANK_PLACES); // the bigger return places first
        expect(rows[0].score).toBe(RANK_PLACES - 1);
    });

    test('an empty selection scores nothing rather than throwing', () => {
        const rows = [{ candidate: {}, goldPer: { dps: 1 }, economics: { repayHours: 1 } }];
        assignRankScores(rows, { keys: [] });
        expect(rows[0].score).toBe(0);
    });

    test('every default score key is a real metric, and ROI is not among them', () => {
        const known = SCORE_METRICS.map((m) => m.key);
        for (const key of DEFAULT_SCORE_KEYS) expect(known).toContain(key);
        expect(DEFAULT_SCORE_KEYS).not.toContain('roi');
    });
});

describe('default score selection', () => {
    test('counts every gold-per metric plus repay, and not ROI', () => {
        expect([...DEFAULT_SCORE_KEYS].sort()).toEqual(['deaths', 'dps', 'encounters', 'profit', 'repay', 'xp'].sort());
    });

    test('the Time column is not among the scored metrics', () => {
        // It is cost divided by a constant, so it duplicates Cost exactly
        expect(SCORE_METRICS.map((m) => m.key)).not.toContain('payback');
    });
});

describe('applying one candidate to a player', () => {
    const player = () => ({
        hrid: '/players/me',
        magicLevel: 100,
        abilities: [{ hrid: '/abilities/fierce_aura', level: 10, triggers: ['keep me'] }, null, null, null, null],
        equipment: { '/equipment_types/head': { hrid: '/items/hat', enhancementLevel: 2 } },
    });

    test('a piece of equipment lands in its slot', () => {
        const dto = applyCandidateToDTO(player(), {
            slot: '/equipment_types/head',
            upgradeHrid: '/items/better_hat',
            upgradeLevel: 5,
            type: 'enhancement',
        });

        expect(dto.equipment['/equipment_types/head']).toEqual({ hrid: '/items/better_hat', enhancementLevel: 5 });
    });

    test('levelling the ability already slotted keeps its triggers', () => {
        // They were configured on purpose; a level-up is not a reason to lose them
        const dto = applyCandidateToDTO(player(), {
            slot: 'ability_0',
            upgradeHrid: '/abilities/fierce_aura',
            upgradeLevel: 25,
        });

        expect(dto.abilities[0]).toMatchObject({ level: 25, triggers: ['keep me'] });
    });

    test('swapping in a different one does not inherit them', () => {
        const dto = applyCandidateToDTO(player(), {
            slot: 'ability_0',
            upgradeHrid: '/abilities/critical_aura',
            upgradeLevel: 20,
        });

        expect(dto.abilities[0]).toEqual({ hrid: '/abilities/critical_aura', level: 20, triggers: null });
    });

    test('a combat level sets the skill', () => {
        const dto = applyCandidateToDTO(player(), {
            type: 'combat_level',
            skillKey: 'magicLevel',
            upgradeLevel: 110,
        });

        expect(dto.magicLevel).toBe(110);
    });

    test('a house room raises the room, and touches no equipment slot', () => {
        // Without a branch of its own it fell through to the equipment write at
        // the bottom, storing the room under a slot named after it: the
        // character simulated completely unchanged, and every house row came
        // back a confident +0.00%
        const dto = applyCandidateToDTO(
            { ...player(), houseRooms: { '/house_rooms/dairy_barn': 3 } },
            {
                type: 'house',
                slot: 'house|/house_rooms/dairy_barn',
                roomHrid: '/house_rooms/dairy_barn',
                currentLevel: 3,
                upgradeLevel: 4,
            }
        );

        expect(dto.houseRooms['/house_rooms/dairy_barn']).toBe(4);
        expect(Object.keys(dto.equipment)).toEqual(['/equipment_types/head']);
        expect(dto.equipment['/equipment_types/head']).toEqual({ hrid: '/items/hat', enhancementLevel: 2 });
    });

    test('a room the character has never built starts from nothing', () => {
        const dto = applyCandidateToDTO(player(), {
            type: 'house',
            roomHrid: '/house_rooms/observatory',
            currentLevel: 0,
            upgradeLevel: 1,
        });

        expect(dto.houseRooms).toEqual({ '/house_rooms/observatory': 1 });
    });

    test('and the player it was given is never touched', () => {
        // A dozen candidates measured against a DTO carrying the last one's
        // change would each be measuring the pile rather than the piece
        const original = player();
        applyCandidateToDTO(original, {
            slot: '/equipment_types/head',
            upgradeHrid: '/items/better_hat',
            upgradeLevel: 5,
        });

        expect(original.equipment['/equipment_types/head'].hrid).toBe('/items/hat');
    });
});

describe('guild shrine candidates', () => {
    const FORCE = {
        hrid: '/guild_buffs/force_combat',
        shrineHrid: '/guild_shrines/force',
        isCombat: true,
        buffs: [{ typeHrid: '/buff_types/damage', ratioBoost: 0.003, ratioBoostLevelBonus: 0.003 }],
        levelCosts: {
            4: { guildTokenCost: 40, creditCosts: [{ itemHrid: '/items/guild_credit_1', count: 30 }] },
            5: { guildTokenCost: 50, creditCosts: [] },
        },
    };
    const RARITY_SKILLING = {
        hrid: '/guild_buffs/rarity_skilling',
        shrineHrid: '/guild_shrines/rarity',
        isCombat: false,
        buffs: [{ typeHrid: '/buff_types/rare_find', flatBoost: 0.01, flatBoostLevelBonus: 0.01 }],
        levelCosts: { 1: { guildTokenCost: 10, creditCosts: [] } },
    };
    const FORCE_SKILLING = {
        hrid: '/guild_buffs/force_skilling',
        shrineHrid: '/guild_shrines/force',
        isCombat: false,
        buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.002, flatBoostLevelBonus: 0.002 }],
        levelCosts: { 1: { guildTokenCost: 10, creditCosts: [] } },
    };

    beforeEach(() => {
        guild.detailMap = {
            '/guild_buffs/force_combat': FORCE,
            '/guild_buffs/rarity_skilling': RARITY_SKILLING,
            '/guild_buffs/force_skilling': FORCE_SKILLING,
        };
        guild.shrineLevels = {};
        guild.applied = [];
        // No exchange rate is the default state; the tests about token pricing
        // set one for themselves
        token.goldPerToken = null;
    });

    test('one level up from where the character is', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        expect(candidate).toMatchObject({
            type: 'guild_shrine',
            buffHrid: '/guild_buffs/force_combat',
            currentLevel: 3,
            upgradeLevel: 4,
            guildTokenCost: 40,
            description: 'Force Shrine Lv3 → Lv4',
        });
    });

    test('nothing past the top of the cost table', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 5 } };
        expect(generateGuildShrineCandidates(dto)).toEqual([]);
    });

    describe('a target level', () => {
        test('buys every level up to it, and charges for all of them', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [candidate] = generateGuildShrineCandidates(dto, { targetLevel: 5 });

            expect(candidate).toMatchObject({
                currentLevel: 3,
                upgradeLevel: 5,
                levelsBought: 2,
                // 40 for Lv4 plus 50 for Lv5, not just the last one
                guildTokenCost: 90,
                description: 'Force Shrine Lv3 → Lv5',
            });
            expect(candidate.creditCosts).toEqual([{ itemHrid: '/items/guild_credit_1', count: 30 }]);
        });

        test('the benefit is measured at the target, so that is the level applied', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [candidate] = generateGuildShrineCandidates(dto, { targetLevel: 5 });
            applyCandidateToDTO({ equipment: {}, guildShrineLevels: {}, guildCombatBuffs: [] }, candidate);

            expect(guild.applied).toEqual([{ hrid: '/guild_buffs/force_combat', level: 5 }]);
        });

        test('is clamped to the top of the cost table rather than dropping the shrine', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [candidate] = generateGuildShrineCandidates(dto, { targetLevel: 40 });

            expect(candidate.upgradeLevel).toBe(5);
        });

        test('skips a buff already at or past it instead of offering a no-op', () => {
            // One number typed once, against shrines sitting at different levels
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 4 } };

            expect(generateGuildShrineCandidates(dto, { targetLevel: 4 })).toEqual([]);
            expect(generateGuildShrineCandidates(dto, { targetLevel: 3 })).toEqual([]);
        });

        test('the cap warning still reads off the guild building, not the target', () => {
            guild.shrineLevels['/guild_shrines/force'] = 4;
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [candidate] = generateGuildShrineCandidates(dto, { targetLevel: 5 });

            expect(candidate.needsShrineLevel).toBe(5);
            expect(candidate.shrineLevelKnown).toBe(true);
        });

        test('costs the whole span in gold, so the ranking is not the last level only', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [oneUp] = generateGuildShrineCandidates(dto);
            const [toTop] = generateGuildShrineCandidates(dto, { targetLevel: 5 });

            expect(calculateUpgradeCost(oneUp, buildGameData())).toBe(3000);
            // Lv5 adds tokens but no credits, so the gold half is unchanged —
            // and the token count is what grew
            expect(calculateUpgradeCost(toTop, buildGameData())).toBe(3000);
            expect(toTop.guildTokenCost).toBeGreaterThan(oneUp.guildTokenCost);
        });

        test('reaches the shrine set through generateCandidates', () => {
            const dto = { equipment: {}, guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const [candidate] = generateCandidates(
                dto,
                buildGameData(),
                'guild_shrine',
                0,
                'increment',
                false,
                null,
                null,
                0,
                null,
                null,
                5
            );

            expect(candidate.upgradeLevel).toBe(5);
        });

        test('left unset, every caller still gets the single level it always got', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };

            expect(generateGuildShrineCandidates(dto, { targetLevel: 0 })[0].upgradeLevel).toBe(4);
            expect(generateGuildShrineCandidates(dto)[0].upgradeLevel).toBe(4);
        });
    });

    describe('Steps', () => {
        const levels = (candidates) => candidates.map((c) => c.upgradeLevel);

        test('one step is today: the target, else one level up', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            expect(levels(generateGuildShrineCandidates(dto, { steps: 1 }))).toEqual([4]);
            expect(levels(generateGuildShrineCandidates(dto, { steps: 1, targetLevel: 5 }))).toEqual([5]);
        });

        test('+1, +2 ... each costed from the current level, stopping at the top of the cost table', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const candidates = generateGuildShrineCandidates(dto, { steps: 3, targetLevel: 5 });
            expect(levels(candidates)).toEqual([4, 5]);
            expect(candidates.map((c) => c.guildTokenCost)).toEqual([40, 90]);
            expect(candidates.map((c) => c.description)).toEqual(['Force Shrine Lv3 → Lv4', 'Force Shrine Lv3 → Lv5']);
            expect(
                generateGuildShrineCandidates({ guildShrineLevels: { '/guild_buffs/force_combat': 5 } }, { steps: 3 })
            ).toEqual([]);
        });

        test('with Guild-allowed only, a step past the guild building is not offered', () => {
            guild.shrineLevels['/guild_shrines/force'] = 4;
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            expect(levels(generateGuildShrineCandidates(dto, { steps: 3, capToGuildLevel: true }))).toEqual([4]);
            // Without the cap the row past the building says what it needs
            const open = generateGuildShrineCandidates(dto, { steps: 3 });
            expect(open.map((c) => c.needsShrineLevel)).toEqual([null, 5]);
        });

        test('per-shrine targets replace the steps', () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            const candidates = generateGuildShrineCandidates(dto, {
                steps: 3,
                perBuffTargets: { '/guild_buffs/force_combat': 5 },
            });
            expect(levels(candidates)).toEqual([5]);
        });
    });

    /**
     * One Lv box across five shrines sitting at five different levels is the
     * same complaint the House grid answered: the number that is a two-level
     * purchase for one shrine is a no-op for the next. These are the House
     * grid's semantics, which is the point — the two grids must mean the same
     * thing by a blank box or neither can be trusted.
     */
    describe('per-shrine targets', () => {
        const AEGIS = {
            hrid: '/guild_buffs/aegis_combat',
            shrineHrid: '/guild_shrines/aegis',
            isCombat: true,
            buffs: [{ typeHrid: '/buff_types/armor', flatBoost: 1, flatBoostLevelBonus: 1 }],
            levelCosts: {
                2: { guildTokenCost: 20, creditCosts: [] },
                3: { guildTokenCost: 30, creditCosts: [] },
                4: { guildTokenCost: 40, creditCosts: [] },
            },
        };

        beforeEach(() => {
            guild.detailMap['/guild_buffs/aegis_combat'] = AEGIS;
        });

        const dto = () => ({
            guildShrineLevels: { '/guild_buffs/force_combat': 3, '/guild_buffs/aegis_combat': 1 },
        });

        test('each shrine gets the level its own box asks for', () => {
            const byHrid = Object.fromEntries(
                generateGuildShrineCandidates(dto(), {
                    perBuffTargets: { '/guild_buffs/force_combat': 5, '/guild_buffs/aegis_combat': 3 },
                }).map((candidate) => [candidate.buffHrid, candidate])
            );

            expect(byHrid['/guild_buffs/force_combat'].upgradeLevel).toBe(5);
            expect(byHrid['/guild_buffs/aegis_combat'].upgradeLevel).toBe(3);
            expect(byHrid['/guild_buffs/aegis_combat'].levelsBought).toBe(2);
        });

        test('a shrine the grid does not name is left out — a blank box means skip', () => {
            const hrids = generateGuildShrineCandidates(dto(), {
                perBuffTargets: { '/guild_buffs/aegis_combat': 3 },
            }).map((candidate) => candidate.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/aegis_combat']);
        });

        test('and one named at or below where it already is, the same way', () => {
            expect(
                generateGuildShrineCandidates(dto(), { perBuffTargets: { '/guild_buffs/force_combat': 3 } })
            ).toEqual([]);
        });

        test('the grid wins over the single Lv box while it is open', () => {
            const hrids = generateGuildShrineCandidates(dto(), {
                targetLevel: 5,
                perBuffTargets: { '/guild_buffs/aegis_combat': 4 },
            }).map((candidate) => candidate.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/aegis_combat']);
        });

        test('an explicit 0 drops that shrine from the run', () => {
            const hrids = generateGuildShrineCandidates(dto(), {
                perBuffTargets: { '/guild_buffs/force_combat': 0, '/guild_buffs/aegis_combat': 3 },
            }).map((candidate) => candidate.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/aegis_combat']);
        });

        test('a negative target — a blank box in the grid — steps that shrine one level', () => {
            const byHrid = Object.fromEntries(
                generateGuildShrineCandidates(dto(), {
                    perBuffTargets: { '/guild_buffs/force_combat': -1, '/guild_buffs/aegis_combat': 3 },
                }).map((candidate) => [candidate.buffHrid, candidate])
            );

            expect(byHrid['/guild_buffs/force_combat'].upgradeLevel).toBe(4);
            expect(byHrid['/guild_buffs/force_combat'].levelsBought).toBe(1);
            expect(byHrid['/guild_buffs/aegis_combat'].upgradeLevel).toBe(3);
        });

        test('a target past the cost table is clamped rather than priced off the end', () => {
            const [candidate] = generateGuildShrineCandidates(dto(), {
                perBuffTargets: { '/guild_buffs/aegis_combat': 40 },
            });

            expect(candidate.upgradeLevel).toBe(4);
        });

        test('and the whole map reaches the set through generateCandidates', () => {
            const hrids = generateCandidates(
                { equipment: {}, ...dto() },
                buildGameData(),
                'guild_shrine',
                0,
                'increment',
                false,
                null,
                null,
                0,
                null,
                null,
                0,
                { guildShrineTargets: { '/guild_buffs/aegis_combat': 4 } }
            ).map((candidate) => candidate.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/aegis_combat']);
        });
    });

    /**
     * Three times now a Lab Sim control has been drawn, saved, restored and
     * ignored, because the wrapper it was handed to never destructured the field:
     * `guildShrineCapToGuild` (the Guild-allowed checkbox), and `precision` (the
     * Precision, Max fights and Uncapped controls, which governed nothing on the
     * single-fight run because its baseline fell back to the plain hours budget).
     * Each was invisible — a table with too many rows, or a sample size nobody
     * quotes, looks exactly like a correct one.
     *
     * The shape is always the same: `params` is a bag, an undeclared key is
     * `undefined` rather than an error, and JavaScript says nothing. So rather
     * than pin the fields one at a time as they are found, this reads what the
     * panel actually passes and requires the wrapper to have taken it.
     */
    describe('every field the panel passes is a field the wrapper takes', () => {
        const advisorSource = readFileSync(new URL('./upgrade-advisor.js', import.meta.url), 'utf8');
        const panelSource = readFileSync(new URL('./lab-sim-ui.js', import.meta.url), 'utf8');

        /** Deliberately handed over and deliberately not read, with the reason. */
        const IGNORED = {
            gameData: 'the wrapper builds its own with buildGameDataPayload(); the panel copy is never consulted',
        };

        /** The names bound out of `params` by one exported wrapper. */
        const destructuredBy = (fn) => {
            const at = advisorSource.indexOf(`export async function ${fn}(`);
            expect(at, `${fn} not found`).toBeGreaterThan(-1);
            const segment = advisorSource.slice(at, at + 6000);
            const body = segment.slice(segment.indexOf('const {') + 7, segment.indexOf('} = params;'));
            return new Set(
                body
                    .split('\n')
                    .map((line) => line.trim().match(/^([A-Za-z_$][\w$]*)/))
                    .filter(Boolean)
                    .map((match) => match[1])
            );
        };

        /**
         * Top-level keys of the first object literal passed to one call.
         *
         * Line-based and depth-counted rather than a character scan: the call
         * spans arrow functions, template literals and comments whose braces a
         * naive scan mistakes for the literal's own, which made an earlier
         * version report identifiers out of nested code as if they were keys.
         */
        const passedTo = (fn) => {
            const at = panelSource.indexOf(`await ${fn}(`);
            expect(at, `no call to ${fn} in the panel`).toBeGreaterThan(-1);
            const lines = panelSource.slice(at, at + 8000).split('\n');
            const keys = [];
            let depth = 0;
            for (const line of lines) {
                const trimmed = line.trim();
                const key = trimmed.match(/^([A-Za-z_$][\w$]*)\s*[,:]/);
                if (depth === 1 && key) keys.push(key[1]);
                depth += (line.match(/[{[]/g) || []).length - (line.match(/[}\]]/g) || []).length;
                if (depth <= 0 && keys.length) break;
            }
            return keys;
        };

        test.each(['runLabyrinthUpgradeAnalysis', 'runLabyrinthAllFightsAnalysis'])('%s', (fn) => {
            const taken = destructuredBy(fn);
            const dropped = passedTo(fn).filter((key) => !taken.has(key) && !(key in IGNORED));

            expect(
                dropped,
                `${fn} is handed these and never binds them, so they are silently undefined inside it. ` +
                    'Destructure each, or add it to IGNORED above with the reason it is right to drop.'
            ).toEqual([]);
        });
    });

    /**
     * The cap and the per-shrine targets are two halves of one decision, read off
     * the same `options` bag by `generateCandidates`. They went out of step once:
     * `runUpgradeAnalysis` forwarded both, while the two labyrinth wrappers
     * forwarded only the targets — so Lab Sim's checkbox was drawn, saved and
     * restored while the table still ranked shrine levels the guild cannot sell.
     * Nothing about that is visible in a result, since the uncapped rows look like
     * ordinary rows, so this pins the two together at the source rather than at a
     * figure.
     */
    describe('the guild cap travels with the per-shrine targets', () => {
        const source = readFileSync(new URL('./upgrade-advisor.js', import.meta.url), 'utf8');
        const sourceLines = source.split(/\r?\n/).filter((line) => !/^\s*\*/.test(line));

        test('every analysis entry point that takes targets also takes the cap', () => {
            const takesTargets = sourceLines.filter((line) => /^\s*guildShrineTargets = null,$/.test(line));
            const takesCap = sourceLines.filter((line) => /^\s*guildShrineCapToGuild = false,$/.test(line));

            expect(takesTargets.length).toBeGreaterThanOrEqual(3);
            // The skilling analysis takes the cap alone (its targets are the combat grid's), so the cap is
            // never on fewer entry points than the targets
            expect(takesCap.length).toBeGreaterThanOrEqual(takesTargets.length);
        });

        test('every options bag that forwards targets also forwards the cap', () => {
            const forwarding = sourceLines
                .filter((line) => /guildShrineTargets/.test(line))
                .filter((line) => !/perBuffTargets/.test(line))
                .filter((line) => !/guildShrineTargets = null,/.test(line));

            expect(forwarding.length).toBeGreaterThanOrEqual(3);
            for (const line of forwarding) {
                expect(line, `forwards targets without the cap: ${line.trim()}`).toMatch(/guildShrineCapToGuild/);
            }
        });
    });

    describe('capped to what the guild built', () => {
        const AEGIS = {
            hrid: '/guild_buffs/aegis_combat',
            shrineHrid: '/guild_shrines/aegis',
            isCombat: true,
            buffs: [{ typeHrid: '/buff_types/armor', flatBoost: 1, flatBoostLevelBonus: 1 }],
            levelCosts: {
                1: { guildTokenCost: 10, creditCosts: [] },
                2: { guildTokenCost: 20, creditCosts: [] },
                3: { guildTokenCost: 30, creditCosts: [] },
            },
        };

        beforeEach(() => {
            guild.detailMap['/guild_buffs/aegis_combat'] = AEGIS;
        });

        const dto = () => ({
            guildShrineLevels: { '/guild_buffs/force_combat': 3, '/guild_buffs/aegis_combat': 0 },
        });

        test('a shrine the guild has not built at all is left out', () => {
            guild.shrineLevels['/guild_shrines/force'] = 5;

            const hrids = generateGuildShrineCandidates(dto(), { capToGuildLevel: true }).map((c) => c.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/force_combat']);
        });

        test('and a target above the building level stops at it', () => {
            guild.shrineLevels['/guild_shrines/force'] = 4;

            const [candidate] = generateGuildShrineCandidates(dto(), {
                capToGuildLevel: true,
                perBuffTargets: { '/guild_buffs/force_combat': 5 },
            });

            expect(candidate.upgradeLevel).toBe(4);
            expect(candidate.needsShrineLevel).toBeNull();
        });

        test('a shrine already at its guild-allowed level offers nothing', () => {
            guild.shrineLevels['/guild_shrines/force'] = 3;
            guild.shrineLevels['/guild_shrines/aegis'] = 2;

            const hrids = generateGuildShrineCandidates(dto(), { capToGuildLevel: true }).map((c) => c.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/aegis_combat']);
        });

        test('unchecked, the unbuilt shrine comes back with its needs-a-level note', () => {
            guild.shrineLevels['/guild_shrines/force'] = 3;

            const byHrid = Object.fromEntries(
                generateGuildShrineCandidates(dto()).map((candidate) => [candidate.buffHrid, candidate])
            );

            expect(byHrid['/guild_buffs/aegis_combat']).toBeDefined();
            expect(byHrid['/guild_buffs/force_combat'].needsShrineLevel).toBe(4);
        });

        test('no guild building data at all is unknown, not a cap that empties the table', () => {
            // Every shrine reads 0 when nothing reached the client; capping on
            // that would silently drop every row
            const hrids = generateGuildShrineCandidates(dto(), { capToGuildLevel: true }).map((c) => c.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/force_combat', '/guild_buffs/aegis_combat']);
        });

        test('a guild that built only skilling shrines is still capped on the combat side', () => {
            // The "nothing arrived" valve has to read every shrine, not the half
            // in scope: a real guild that has built the Rarity Shrine and no
            // combat shrine reads 0 across the combat set, and taking that for
            // missing data hands the table back the "Lv0 → Lv1 in a shrine nobody
            // built" row the cap exists to remove — with the guild's own data on
            // screen the whole time
            guild.shrineLevels['/guild_shrines/rarity'] = 3;

            expect(generateGuildShrineCandidates(dto(), { capToGuildLevel: true })).toEqual([]);
        });

        test('and the flag reaches the set through generateCandidates', () => {
            guild.shrineLevels['/guild_shrines/force'] = 5;

            const hrids = generateCandidates(
                { equipment: {}, ...dto() },
                buildGameData(),
                'guild_shrine',
                0,
                'increment',
                false,
                null,
                null,
                0,
                null,
                null,
                0,
                { guildShrineCapToGuild: true }
            ).map((candidate) => candidate.buffHrid);

            expect(hrids).toEqual(['/guild_buffs/force_combat']);
        });
    });

    test('a player whose guild we know nothing about gets no candidates', () => {
        // Not the same as a guildless character: an imported DTO simply carries
        // no shrine levels, and guessing zero would invent a purchase for them
        expect(generateGuildShrineCandidates({})).toEqual([]);
    });

    test('a level past what the guild has built is still offered, and says so', () => {
        guild.shrineLevels['/guild_shrines/force'] = 3;
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        expect(candidate.needsShrineLevel).toBe(4);
        expect(candidate.shrineLevelKnown).toBe(true);
    });

    test('a shrine level that never reached the client is unknown, not a cap', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        expect(candidate.needsShrineLevel).toBeNull();
        expect(candidate.shrineLevelKnown).toBe(false);
    });

    test('skilling candidates cover only buffs the clear-rate metrics can measure', () => {
        const dto = { guildShrineLevels: {} };
        const hrids = generateGuildShrineCandidates(dto, { combat: false }).map((c) => c.buffHrid);

        // Rare find changes a run and changes none of the numbers reported, so a
        // row for it could only ever read 0.00%
        expect(hrids).toEqual(['/guild_buffs/force_skilling']);
    });

    test('with no exchange rate for tokens, cost is the credit gold and says so', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        expect(calculateUpgradeCost(candidate, buildGameData())).toBe(3000);

        const detail = explainUpgradeCost(candidate, buildGameData());
        expect(detail.guild).toMatchObject({ tokens: 40, shrineName: 'Force', tokenGold: null, creditGold: 3000 });
        expect(detail.net).toBe(3000);
        expect(detail.guild.rankedNote).toContain('credit half only');
    });

    test('a shrine with no exchange rate is flagged partial, and the budget plan carries the flag', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);
        const detail = explainUpgradeCost(candidate, buildGameData());

        // Still rankable on the credit half
        expect(detail.net).toBe(3000);
        expect(detail.partialCost).toBe('guild tokens not priced');

        const plan = planWithinBudget(
            [{ candidate, cost: detail.net, costDetail: detail, attemptsDelta: -1, significant: true }],
            10_000
        );
        expect(plan.picks).toHaveLength(1);
        expect(plan.partialCostPicks).toEqual([candidate.description]);
    });

    test('a shrine whose tokens are priced is not flagged partial', () => {
        token.goldPerToken = 50;
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);
        const detail = explainUpgradeCost(candidate, buildGameData());
        expect(detail.partialCost).toBeUndefined();
        const plan = planWithinBudget(
            [{ candidate, cost: detail.net, costDetail: detail, attemptsDelta: -1, significant: true }],
            10_000
        );
        expect(plan.partialCostPicks).toEqual([]);
    });

    describe('the partial-cost flag survives each real analysis path into a budget plan', () => {
        const levels = { staminaLevel: 50, intelligenceLevel: 50, attackLevel: 50, meleeLevel: 50 };
        const shrine = () => {
            const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
            return generateGuildShrineCandidates(dto)[0];
        };
        const planOf = (rows) =>
            planWithinBudget(
                rows.map((row) => ({ ...row, attemptsDelta: -1, significant: true })),
                1_000_000
            );
        beforeEach(() => {
            token.goldPerToken = null;
            buildGameDataPayload.mockReturnValue(buildGameData());
            calculateSimRevenue.mockReturnValue({ totalRevenue: 0, itemRevenues: [] });
            resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
            getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
            runLabyrinthSimulation.mockImplementation(async () => ({ labyAttemptCount: 100, encounters: 50 }));
            runSimulation.mockImplementation(async () => ({
                simulatedTime: 3.6e12,
                deaths: 0,
                playerRanOutOfFood: false,
            }));
        });

        test('Lab all-fights', async () => {
            const result = await runLabyrinthAllFightsAnalysis(
                {
                    fights: [
                        {
                            monsterHrid: '/monsters/m0',
                            monsterName: 'M0',
                            roomLevel: 100,
                            dto: { equipment: {}, ...levels },
                        },
                    ],
                    crates: [],
                    hours: 1,
                    communityBuffs: {},
                    labyrinthCombatBuffs: [],
                    modes: [],
                    extraCandidates: [shrine()],
                },
                null,
                {}
            );
            const row = result.results.find((r) => r.candidate.type === 'guild_shrine');
            expect(planOf([row]).partialCostPicks).toEqual(['Force Shrine Lv3 → Lv4']);
        });

        test('Lab single-fight', async () => {
            const result = await runLabyrinthUpgradeAnalysis(
                {
                    playerDTOs: [{ equipment: {}, abilities: [], ...levels, guildShrineLevels: {} }],
                    playerIndex: 0,
                    monsterHrid: '/monsters/goblin',
                    roomLevel: 100,
                    crates: [],
                    hours: 1,
                    communityBuffs: {},
                    labyrinthCombatBuffs: [],
                    upgradeMode: 'ability_swap',
                    extraCandidates: [shrine()],
                },
                null,
                {}
            );
            const row = result.results.find((r) => r.candidate.type === 'guild_shrine');
            expect(planOf([row]).partialCostPicks).toEqual(['Force Shrine Lv3 → Lv4']);
        });

        test('Combat Sim runUpgradeAnalysis', async () => {
            const result = await runUpgradeAnalysis(
                {
                    playerDTOs: [{ equipment: {}, abilities: [], hrid: '/players/me' }],
                    playerIndex: 0,
                    zoneHrid: '/actions/combat/fly',
                    difficultyTier: 0,
                    hours: 1,
                    communityBuffs: {},
                    upgradeMode: 'equipment',
                    extraCandidates: [shrine()],
                },
                null,
                {}
            );
            const row = result.results.find((r) => r.candidate.type === 'guild_shrine');
            expect(planOf([row]).partialCostPicks).toEqual(['Force Shrine Lv3 → Lv4']);
        });
    });

    test('both halves are priced on the profit Buy side, not a pinned ask', async () => {
        token.goldPerToken = 50;
        const { priceGuildCreditCosts } = await import('../../utils/guild-credit-pricing.js');
        const { explainGuildTokenValue } = await import('../guild/guild-token-value.js');
        priceGuildCreditCosts.mockClear();
        explainGuildTokenValue.mockClear();
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        explainUpgradeCost(candidate, buildGameData());

        expect(priceGuildCreditCosts.mock.calls[0][1]).toEqual({ side: 'buy', context: 'profit' });
        expect(explainGuildTokenValue.mock.calls[0][1]).toEqual({ context: 'profit', defaultRates: true });
    });

    test('a priced token is folded into the cost, with both halves still reported', () => {
        token.goldPerToken = 50;
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);

        // 30 credits at 100 each, plus 40 tokens at 50 each
        expect(calculateUpgradeCost(candidate, buildGameData())).toBe(5000);

        const detail = explainUpgradeCost(candidate, buildGameData());
        expect(detail.guild).toMatchObject({ tokens: 40, creditGold: 3000, tokenGold: 2000, goldPerToken: 50 });
        expect(detail.guild.tokenNote).toContain('via credit exchange');
        expect(detail.guild.rankedNote).toContain('credits plus tokens');
        expect(detail.net).toBe(5000);
    });

    test('an unpriced credit stays unknown rather than being rescued by the token half', () => {
        token.goldPerToken = 50;
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);
        candidate.creditCosts = [{ itemHrid: '/items/unpriced_credit', count: 5 }];

        expect(calculateUpgradeCost(candidate, buildGameData())).toBeNull();
    });

    test('the ranking flips when the token half is the larger one', () => {
        // Two levels a player could buy: one cheap in credits and enormously
        // expensive in tokens, one the other way round. Ranked on credits alone
        // the first wins; ranked on what it actually costs, it does not
        const tokenHeavy = {
            type: 'guild_shrine',
            guildTokenCost: 1000,
            creditCosts: [{ itemHrid: '/items/guild_credit_1', count: 10 }],
        };
        const creditHeavy = {
            type: 'guild_shrine',
            guildTokenCost: 1,
            creditCosts: [{ itemHrid: '/items/guild_credit_1', count: 30 }],
        };
        const cheaper = () =>
            calculateUpgradeCost(tokenHeavy, buildGameData()) < calculateUpgradeCost(creditHeavy, buildGameData())
                ? 'tokenHeavy'
                : 'creditHeavy';

        token.goldPerToken = null;
        expect(cheaper()).toBe('tokenHeavy');

        token.goldPerToken = 50;
        expect(cheaper()).toBe('creditHeavy');
    });

    test('an unpriced credit leaves the cost unknown rather than free', () => {
        const dto = { guildShrineLevels: { '/guild_buffs/force_combat': 3 } };
        const [candidate] = generateGuildShrineCandidates(dto);
        candidate.creditCosts = [{ itemHrid: '/items/unpriced_credit', count: 5 }];

        expect(calculateUpgradeCost(candidate, buildGameData())).toBeNull();
    });

    test('applying one moves the level and rebuilds the combat buffs behind it', () => {
        const dto = applyCandidateToDTO(
            { equipment: {}, guildShrineLevels: { '/guild_buffs/force_combat': 3 }, guildCombatBuffs: [] },
            {
                type: 'guild_shrine',
                buffHrid: '/guild_buffs/force_combat',
                upgradeLevel: 4,
            }
        );

        expect(dto.guildShrineLevels['/guild_buffs/force_combat']).toBe(4);
        expect(guild.applied).toEqual([{ hrid: '/guild_buffs/force_combat', level: 4 }]);
        expect(dto.guildCombatBuffs).toEqual([{ typeHrid: '/buff_types/damage', level: 4 }]);
    });

    test('a skilling shrine moves the level and leaves the combat buffs alone', () => {
        const dto = applyCandidateToDTO(
            { equipment: {}, guildShrineLevels: {}, guildCombatBuffs: [{ typeHrid: '/buff_types/damage' }] },
            {
                type: 'guild_shrine',
                buffHrid: '/guild_buffs/force_skilling',
                upgradeLevel: 1,
            }
        );

        expect(dto.guildShrineLevels['/guild_buffs/force_skilling']).toBe(1);
        expect(guild.applied).toEqual([]);
        expect(dto.guildCombatBuffs).toEqual([{ typeHrid: '/buff_types/damage' }]);
    });

    test('the shrine level is one purchase, so the plan never buys two of it', () => {
        expect(conflictKey({ type: 'guild_shrine', buffHrid: '/guild_buffs/force_combat' })).toBe(
            'guild:/guild_buffs/force_combat'
        );
    });
});

describe('how much of a combat delta is measurement', () => {
    const run = (encounters, deaths) => ({ encounters, deaths: { player1: deaths } });

    test('a bigger sample is a smaller error', () => {
        const few = rateDeltaNoisePct(run(100, 2), run(100, 2), 'player1');
        const many = rateDeltaNoisePct(run(10_000, 2), run(10_000, 2), 'player1');

        expect(many.dps).toBeLessThan(few.dps);
        expect(many.dps).toBeCloseTo(Math.sqrt(2 / 10_000) * 100, 6);
    });

    test('both runs contribute, added in quadrature', () => {
        const noise = rateDeltaNoisePct(run(400, 1), run(100, 1), 'player1');

        expect(noise.profit).toBeCloseTo(Math.sqrt(1 / 400 + 1 / 100) * 100, 6);
    });

    test('deaths are counted, not summed, so a handful of them is enormous', () => {
        const noise = rateDeltaNoisePct(run(5_000, 2), run(5_000, 2), 'player1');

        expect(noise.deaths).toBeGreaterThan(noise.dps * 10);
    });

    test('a run with no deaths at all does not divide by zero', () => {
        const noise = rateDeltaNoisePct(run(5_000, 0), run(5_000, 0), 'player1');

        expect(Number.isFinite(noise.deaths)).toBe(true);
    });

    test('a gain inside the error is not a gain', () => {
        const noise = { dps: 2, profit: 2 };
        const verdict = significantDeltas({ dps: 1.5, profit: 9 }, noise);

        expect(verdict.dps).toBe(false);
        expect(verdict.profit).toBe(true);
    });

    test('an unmeasurable error leaves the delta believed rather than discarded', () => {
        expect(significantDeltas({ dps: 0.1 }, {}).dps).toBe(true);
    });
});

describe('an upgrade that pays for itself', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    test('costs less than nothing rather than being floored at free', () => {
        getItemPrices.mockReturnValue({ ask: 10_000_000, bid: 9_000_000 });
        resolveItemPrice.mockImplementation((hrid, { side }) =>
            side === 'sell' ? { price: 50_000_000 } : { price: 10_000_000 }
        );

        const cost = calculateUpgradeCost(
            {
                type: 'tier',
                slot: MAIN_HAND,
                currentHrid: '/items/regal_sword_refined',
                currentLevel: 10,
                upgradeHrid: '/items/fine_sword',
                upgradeLevel: 10,
            },
            buildGameData()
        );

        // 50M resale pays 48M after tax
        expect(cost).toBe(-38_000_000);
    });

    // Not an enhancement, though: the same item at a lower level outbidding the
    // higher level's ask is an outlier order, and its credit is capped at the
    // purchase — see 'an outlier bid on the current level is capped…'
    test('an enhancement whose current level outbids the target ask is capped at free, not refunded', () => {
        getItemPrices.mockImplementation((hrid, level) =>
            level === 10 ? { ask: 1_000_000, bid: 900_000 } : { ask: 5_000_000, bid: 4_000_000 }
        );

        const cost = calculateUpgradeCost(
            {
                type: 'enhancement',
                slot: MAIN_HAND,
                currentHrid: '/items/fine_sword',
                currentLevel: 7,
                upgradeLevel: 10,
            },
            buildGameData()
        );

        expect(cost).toBe(0);
    });

    test('the budget planner spends it rather than discarding it as malformed', () => {
        const refunding = {
            candidate: { type: 'tier', slot: '/equipment_types/head', upgradeHrid: '/items/a' },
            cost: -50,
            attemptsDelta: -1,
            significant: true,
        };
        const plan = planWithinBudget([refunding], 10);

        expect(plan.picks).toHaveLength(1);
        expect(plan.totalCost).toBe(-50);
    });

    test('and the bigger refund is taken first, not the one with the thinnest gain', () => {
        const entry = (hrid, slot, cost, attemptsDelta) => ({
            candidate: { type: 'tier', slot, upgradeHrid: hrid },
            cost,
            attemptsDelta,
            significant: true,
        });
        const plan = planWithinBudget(
            [
                entry('/items/small', '/equipment_types/head', -10, -0.01),
                entry('/items/big', '/equipment_types/feet', -900, -5),
            ],
            0
        );

        expect(plan.picks[0].candidate.upgradeHrid).toBe('/items/big');
    });
});

/** A pouch the game data does not describe: its drink bar is taken as full */
const FULL_POUCH = { '/equipment_types/pouch': { hrid: '/items/test_pouch', enhancementLevel: 0 } };

describe('drink candidates', () => {
    const COFFEE_FAMILY = '/buff_uniques/power_coffee';

    function drinkGameData() {
        const coffee = (hrid, name, itemLevel, family = COFFEE_FAMILY) => [
            hrid,
            {
                name,
                itemLevel,
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    hitpointRestore: 0,
                    manapointRestore: 0,
                    cooldownDuration: 300,
                    buffs: [{ uniqueHrid: family, typeHrid: '/buff_types/damage', flatBoost: 0.05 }],
                    defaultCombatTriggers: [{ dependencyHrid: '/combat_trigger_dependencies/self' }],
                },
            },
        ];
        return {
            itemDetailMap: Object.fromEntries([
                coffee('/items/power_coffee', 'Power Coffee', 20),
                coffee('/items/super_power_coffee', 'Super Power Coffee', 50),
                coffee('/items/ultra_power_coffee', 'Ultra Power Coffee', 80),
                coffee('/items/wisdom_coffee', 'Wisdom Coffee', 30, '/buff_uniques/wisdom_coffee'),
                // Restores hitpoints, so it belongs to the food search, not here
                [
                    '/items/healing_tea',
                    {
                        name: 'Healing Tea',
                        itemLevel: 10,
                        categoryHrid: '/item_categories/drink',
                        consumableDetail: {
                            hitpointRestore: 100,
                            cooldownDuration: 10,
                            buffs: [{ uniqueHrid: '/buff_uniques/tea', typeHrid: '/buff_types/damage' }],
                        },
                    },
                ],
            ]),
        };
    }

    beforeEach(() => {
        resolveItemPrice.mockImplementation(() => ({ price: 1000 }));
    });

    test('walks one tier up in a family already being drunk', () => {
        const player = { equipment: FULL_POUCH, drinks: [{ hrid: '/items/power_coffee' }, null, null] };
        const candidates = generateDrinkCandidates(player, drinkGameData());
        const tierUp = candidates.find((c) => c.currentHrid === '/items/power_coffee');

        expect(tierUp.upgradeHrid).toBe('/items/super_power_coffee');
        expect(tierUp.description).toBe('Power Coffee → Super Power Coffee');
        expect(tierUp.drinkIndex).toBe(0);
    });

    test('offers the best of a family you run none of, into the free slot', () => {
        const player = { equipment: FULL_POUCH, drinks: [{ hrid: '/items/power_coffee' }, null, null] };
        const candidates = generateDrinkCandidates(player, drinkGameData());
        const added = candidates.find((c) => c.currentHrid === null);

        expect(added.upgradeHrid).toBe('/items/wisdom_coffee');
        expect(added.drinkIndex).toBe(1);
        expect(added.description).toBe('Add Wisdom Coffee');
    });

    test('a family at its top tier still offers lower tiers for economic comparison', () => {
        const player = { equipment: FULL_POUCH, drinks: [{ hrid: '/items/ultra_power_coffee' }, null, null] };
        const candidates = generateDrinkCandidates(player, drinkGameData());

        expect(candidates.filter((c) => c.buffFamily === COFFEE_FAMILY).map((c) => c.upgradeHrid)).toEqual([
            '/items/power_coffee',
            '/items/super_power_coffee',
        ]);
    });

    test('a full bar offers replacements but no free-slot additions', () => {
        const player = {
            drinks: [{ hrid: '/items/ultra_power_coffee' }, { hrid: '/items/wisdom_coffee' }, { hrid: '/items/x' }],
        };

        const candidates = generateDrinkCandidates(player, drinkGameData());
        expect(candidates).toHaveLength(2);
        expect(candidates.every((c) => c.currentHrid === '/items/ultra_power_coffee' && !c.fillsFreeDrinkSlot)).toBe(
            true
        );
    });

    test('a drink that restores hitpoints is the food search, not this', () => {
        const player = { equipment: FULL_POUCH, drinks: [null, null, null] };
        const candidates = generateDrinkCandidates(player, drinkGameData());

        expect(candidates.some((c) => c.upgradeHrid === '/items/healing_tea')).toBe(false);
    });

    test('cost is zero, because the hourly spend is already in Profit/hr', () => {
        expect(calculateUpgradeCost({ type: 'drink', upgradeHrid: '/items/x' }, drinkGameData())).toBe(0);
    });

    test('two coffees of one family conflict, whichever slots they sit in', () => {
        expect(conflictKey({ type: 'drink', buffFamily: COFFEE_FAMILY, slot: 'drink_0' })).toBe(
            conflictKey({ type: 'drink', buffFamily: COFFEE_FAMILY, slot: 'drink_2' })
        );
    });

    test('a drink lands in its slot with the item’s own triggers', () => {
        const dto = applyCandidateToDTO(
            { drinks: [null, null, null] },
            { type: 'drink', drinkIndex: 1, upgradeHrid: '/items/wisdom_coffee', triggers: [{ value: 3 }] }
        );

        expect(dto.drinks[1]).toEqual({ hrid: '/items/wisdom_coffee', triggers: [{ value: 3 }] });
    });
});

describe('community buff candidates', () => {
    test('one level up from wherever the buff is now', () => {
        const candidates = generateCommunityBuffCandidates({ comExp: 4, comDrop: 0 });

        expect(candidates.map((c) => [c.buffKey, c.currentLevel, c.upgradeLevel])).toEqual([
            ['comExp', 4, 5],
            ['comDrop', 0, 1],
        ]);
    });

    test('the server sitting at Lv20 (Max) is not "no upgrades" — that emptied the whole set', () => {
        // 20 is the game's cap — a maxed buff reads "Level: 20 (Max)" — and both
        // buffs live there most of the time. Returning nothing for a capped buff
        // meant an analysis with only Community ticked produced zero candidates
        // and the equipment-shaped "ensure equipment is configured" message
        const candidates = generateCommunityBuffCandidates({ comExp: 20, comDrop: 20 });

        expect(candidates).toHaveLength(2);
        expect(candidates.every((c) => c.measuresLoss)).toBe(true);
        expect(candidates.every((c) => c.upgradeLevel === 0)).toBe(true);
        expect(candidates[0].description).toContain('what the buff is worth');
    });

    test('a buff below the cap still gets an ordinary one-level-up row', () => {
        const candidates = generateCommunityBuffCandidates({ comExp: 3, comDrop: 19 });

        expect(candidates.map((c) => c.upgradeLevel)).toEqual([4, 20]);
        expect(candidates.every((c) => c.measuresLoss === false)).toBe(true);
        expect(candidates[1].description).toContain('Lv19 → Lv20');
    });

    test('a level past the cap is still read as capped, not as a further upgrade', () => {
        const candidates = generateCommunityBuffCandidates({ comExp: 21, comDrop: 30 });

        expect(candidates.every((c) => c.measuresLoss)).toBe(true);
        expect(candidates.every((c) => c.upgradeLevel === 0)).toBe(true);
    });

    test('a run with only Community ticked ranks both buffs', async () => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
        runSimulation.mockResolvedValue({
            simulatedTime: 3600 * 1e9,
            encounters: 100,
            deaths: { player1: 0 },
            totalDamageDealt: { player1: 1000 },
            experienceGained: { player1: { attack: 1000 } },
        });

        const { results } = await runUpgradeAnalysis({
            playerDTOs: [{ hrid: 'player1', equipment: {}, abilities: [], drinks: [] }],
            playerIndex: 0,
            zoneHrid: '/actions/combat/zone',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: { comExp: 20, comDrop: 20 },
            upgradeModes: ['community_buff'],
        });

        expect(results.map((r) => r.candidate.buffKey).sort()).toEqual(['comDrop', 'comExp']);
    });

    test('a community buff is every fight, not a piece of gear a loadout might not wear', () => {
        // It is an argument to the simulation rather than something on the DTO,
        // so the equipment test below it answered "this loadout is not wearing
        // community_buff|comExp" and dropped the row from a multi-fight run
        expect(candidateAppliesToDTO({ type: 'community_buff', buffKey: 'comExp' }, { equipment: {} })).toBe(true);
    });

    test('unknown rather than free, so it lands in the unpriced group', () => {
        expect(calculateUpgradeCost({ type: 'community_buff', buffKey: 'comExp' }, buildGameData())).toBe(null);
    });

    test('nothing on the character changes — it is an argument to the sim', () => {
        const player = { equipment: {}, drinks: [] };
        const dto = applyCandidateToDTO(player, { type: 'community_buff', buffKey: 'comExp', upgradeLevel: 5 });

        expect(dto).toEqual(player);
    });
});

describe('scroll candidates', () => {
    test('a scroll the player is not carrying is offered as one to add', () => {
        const candidates = generateScrollCandidates({ scrollBuffs: [] });

        expect(candidates.every((c) => c.enable && !c.measuresLoss)).toBe(true);
        expect(candidates[0].description).toContain('Add');
    });

    test('a scroll already active is measured by turning it off, not read as a gain', () => {
        const candidates = generateScrollCandidates({ scrollBuffs: ['/buff_types/damage'] });
        const damage = candidates.find((c) => c.buffTypeHrid === '/buff_types/damage');

        expect(damage.enable).toBe(false);
        expect(damage.measuresLoss).toBe(true);
        expect(damage.description).toContain('what the scroll is worth');
    });

    test('every combat scroll is offered — DPS, loot and the two dual-purpose ones', () => {
        const candidates = generateScrollCandidates({ scrollBuffs: [] });
        expect(candidates.map((c) => c.buffTypeHrid)).toEqual([
            '/buff_types/damage',
            '/buff_types/attack_speed',
            '/buff_types/cast_speed',
            '/buff_types/critical_rate',
            '/buff_types/combat_drop_quantity',
            '/buff_types/wisdom',
            '/buff_types/rare_find',
        ]);
    });

    test('a scroll carries no price, so it lands in the unpriced group', () => {
        expect(calculateUpgradeCost({ type: 'scroll', buffTypeHrid: '/buff_types/damage' }, buildGameData())).toBe(
            null
        );
    });

    test('turning a scroll on writes it onto the DTO', () => {
        const dto = applyCandidateToDTO(
            { equipment: {}, drinks: [], scrollBuffs: [] },
            { type: 'scroll', buffTypeHrid: '/buff_types/rare_find', enable: true }
        );
        expect(dto.scrollBuffs).toEqual(['/buff_types/rare_find']);
    });

    test('turning a scroll off removes it from the DTO', () => {
        const dto = applyCandidateToDTO(
            { equipment: {}, drinks: [], scrollBuffs: ['/buff_types/wisdom', '/buff_types/rare_find'] },
            { type: 'scroll', buffTypeHrid: '/buff_types/wisdom', enable: false }
        );
        expect(dto.scrollBuffs).toEqual(['/buff_types/rare_find']);
    });

    test('a scroll applies to no Labyrinth fight, the only caller of candidateAppliesToDTO', () => {
        // The worker clears scrollBuffs in every Labyrinth sim, so a Lab row for one could only report noise
        expect(candidateAppliesToDTO({ type: 'scroll', buffTypeHrid: '/buff_types/wisdom' }, { equipment: {} })).toBe(
            false
        );
    });

    test('a scroll’s two answers about one buff can never both be taken', () => {
        expect(conflictKeys({ type: 'scroll', buffTypeHrid: '/buff_types/wisdom' })).toEqual([
            'scroll:/buff_types/wisdom',
        ]);
    });
});

describe('trinkets are listed, but their taskDamage stays out of the ranking', () => {
    const TRINKET = '/equipment_types/trinket';

    function trinketGameData() {
        const data = buildGameData();
        data.itemDetailMap['/items/task_badge'] = {
            name: 'Task Badge',
            itemLevel: 50,
            sortIndex: 1,
            equipmentDetail: { type: TRINKET, combatStats: { taskDamage: 0.05 } },
        };
        data.itemDetailMap['/items/task_crystal'] = {
            name: 'Task Crystal',
            itemLevel: 70,
            sortIndex: 2,
            equipmentDetail: { type: TRINKET, combatStats: { taskDamage: 0.1 } },
        };
        // Trinkets carry no offensive stat, so they classify as utility gear and
        // upgrade along the crafting chain rather than a role tier ladder
        data.actionDetailMap['/actions/crafting/task_crystal'] = {
            upgradeItemHrid: '/items/task_badge',
            outputItems: [{ itemHrid: '/items/task_crystal' }],
        };
        return data;
    }

    test('a worn trinket produces a tier candidate instead of being skipped', () => {
        const player = { equipment: { [TRINKET]: { hrid: '/items/task_badge', enhancementLevel: 0 } } };
        const candidates = generateCandidates(player, trinketGameData(), 'equipment');

        expect(candidates.some((c) => c.upgradeHrid === '/items/task_crystal')).toBe(true);
    });

    test('and every trinket row says the ranked delta excludes the task bonus', () => {
        const player = { equipment: { [TRINKET]: { hrid: '/items/task_badge', enhancementLevel: 0 } } };
        const candidates = generateCandidates(player, trinketGameData(), 'equipment');

        expect(candidates.every((c) => c.caveat?.includes('not in the ranked delta'))).toBe(true);
    });

    test('the caveat names what the stat would be worth on task', () => {
        const player = { equipment: { [TRINKET]: { hrid: '/items/task_badge', enhancementLevel: 0 } } };
        const candidates = generateCandidates(player, trinketGameData(), 'equipment');
        const tierUp = candidates.find((c) => c.upgradeHrid === '/items/task_crystal');

        // The number is the item's own taskDamage, not a simulated gain — the
        // sims behind these rows run off task, where it contributes nothing
        expect(tierUp.caveat).toContain('+10.0% task damage');
    });
});

describe('the grind time for combat levels', () => {
    test('levels bought make the grind faster, so the estimate is not one division', async () => {
        // Two identical analyses differing only in how much faster the boosted
        // run earns XP; the faster one must not simply take the same time
        const analysisFor = async (boostedXp) => {
            buildGameDataPayload.mockReturnValue({
                ...buildGameData(),
                levelExperienceTable: Array.from({ length: 40 }, (_, level) => level * 1_000_000),
            });
            calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
            runSimulation.mockImplementation(async ({ playerDTOs }) => ({
                simulatedTime: 3600 * 1e9,
                encounters: 1000,
                deaths: { player1: 0 },
                totalDamageDealt: { player1: 1000 },
                experienceGained: {
                    player1: { attack: playerDTOs[0].attackLevel > 10 ? boostedXp : 100_000 },
                },
            }));

            const { results } = await runUpgradeAnalysis({
                playerDTOs: [{ hrid: 'player1', equipment: {}, abilities: [], attackLevel: 10, drinks: [] }],
                playerIndex: 0,
                zoneHrid: '/actions/combat/zone',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeModes: ['combat_level'],
                abilityTargetLevel: 20,
                combatLevelTargets: { attackLevel: 30 },
            });
            return results.find((r) => r.candidate.type === 'combat_level');
        };

        const flat = await analysisFor(100_000);
        const faster = await analysisFor(400_000);

        expect(flat.levelXpSpeedup).toBeCloseTo(1, 6);
        // The same XP gap, earned at a rate that climbs to 4× — strictly faster
        // than the flat run, and strictly slower than if it were 4× throughout
        expect(faster.levelTimeHours).toBeLessThan(flat.levelTimeHours);
        expect(faster.levelTimeHours).toBeGreaterThan(flat.levelTimeHours / 4);
    });

    describe('whose XP the grind starts from', () => {
        afterEach(() => {
            liveSkills.list = [];
        });

        /** Attack 10 → 30 for player1, the live character 90% of the way through their own Attack 10 */
        const grindFor = async (selfHrid) => {
            buildGameDataPayload.mockReturnValue({
                ...buildGameData(),
                levelExperienceTable: Array.from({ length: 40 }, (_, level) => level * 1_000_000),
            });
            calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
            // Melee is the weapon's skill, so Attack's grind also times Melee along with it
            runSimulation.mockImplementation(async () => ({
                simulatedTime: 3600 * 1e9,
                encounters: 1000,
                deaths: { player1: 0 },
                totalDamageDealt: { player1: 1000 },
                experienceGained: { player1: { attack: 100_000, melee: 100_000 } },
            }));
            liveSkills.list = [
                { skillHrid: '/skills/attack', level: 10, experience: 10_900_000 },
                { skillHrid: '/skills/melee', level: 10, experience: 10_900_000 },
            ];
            const { results } = await runUpgradeAnalysis({
                playerDTOs: [
                    {
                        hrid: 'player1',
                        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                        abilities: [],
                        attackLevel: 10,
                        meleeLevel: 10,
                        drinks: [],
                    },
                ],
                playerIndex: 0,
                selfHrid,
                zoneHrid: '/actions/combat/zone',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeModes: ['combat_level'],
                abilityTargetLevel: 20,
                combatLevelTargets: { attackLevel: 30 },
            });
            return results.find((r) => r.candidate.skillKey === 'attackLevel');
        };

        test("a party member at the live character's level is timed from the start of that level", async () => {
            const row = await grindFor('someone_else');
            // 30M - 10M at 100K/h; the live character's 10.9M is not theirs
            expect(row.levelTimeHours).toBeCloseTo(200, 6);
            // Melee earns as much over the same 20M: 10M + 20M reaches level 30, not the live 10.9M + 20M
            expect(row.alongside).toEqual(expect.objectContaining({ skillKey: 'meleeLevel', upgradeLevel: 30 }));
            expect(row.alongside.xpGained).toBeCloseTo(20_000_000, 0);
            // The combined run carries its own error and verdict, for a card that shows the combined gain
            expect(row.alongside.metrics).toBeTruthy();
            expect(row.alongside.noise).toEqual(expect.any(Object));
            expect(row.alongside.significantBy).toEqual(expect.any(Object));
        });

        test("the live character's own row starts from their live XP", async () => {
            const row = await grindFor('player1');
            expect(row.levelTimeHours).toBeCloseTo(191, 6);
            expect(row.alongside.xpGained).toBeCloseTo(19_100_000, 0);
        });
    });
});

describe('the XP a skilling labyrinth room pays out', () => {
    beforeEach(() => {
        clearRate.xpAskedFor = [];
        clearRate.impl = {
            getSkillingMetricsFromOverrides: (skillId) => ({ skillId }),
            computeSkillingClearWithParams: (metrics) => {
                clearRate.xpAskedFor.push(metrics.skillId);
                return { clearChance: 0.5, xpPerRoom: 1000 };
            },
            computeEnhancingClearWithParams: (metrics) => {
                clearRate.xpAskedFor.push(metrics.skillId);
                return { clearChance: 0.5, xpPerRoom: 4000 };
            },
        };
        buildGameDataPayload.mockReturnValue(buildGameData());
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));
    });

    const analyse = () =>
        runSkillingUpgradeAnalysis({
            editorDTO: {
                equipment: {},
                houseRooms: {},
                tokenUpgrades: { experience: 0 },
                communityBuffLevels: {},
                enhancingLevel: 100,
                alchemyLevel: 100,
            },
            roomLevel: 100,
            crateHrids: [],
        });

    test('an enhancing room counts, now that it reports an XP figure', async () => {
        const { results } = await analyse();
        const experience = results.find((r) => r.metricType === 'xpPerRoom');

        // The skip used to leave enhancing out of the average entirely
        expect(clearRate.xpAskedFor).toContain('enhancing');
        expect(experience.xpPerRoom).toBeGreaterThan(0);
    });

    test('and it is averaged in on its own model, not the generic skilling one', async () => {
        const { results } = await analyse();
        const experience = results.find((r) => r.metricType === 'xpPerRoom');

        // Nine ordinary rooms at 1000 plus the enhancing room at 4000, over ten
        // rooms. Skipping enhancing gave 1000; averaging it in as an ordinary
        // skilling room would give 1000 too — only its own model gives 1300
        expect(experience.xpPerRoom).toBeCloseTo(1300, 6);
    });
});

/**
 * Ability swaps, once the community build guide decides what to offer.
 *
 * The old generator offered every style-compatible ability for every slot,
 * which for a fire mage meant simulating Puncture — a stab ability the build
 * cannot use, in a slot the guide has an answer for. The guide narrows the
 * question to the build the weapon says you are playing, and these tests are
 * about the three rules that narrowing has to obey: only this archetype's
 * abilities, only in place of abilities the guide did not ask for (the aura's
 * OR-half excepted), and a full fallback to the old behaviour whenever the
 * archetype cannot be read rather than a confident wrong answer.
 */
describe('guide-driven ability swaps', () => {
    const TWO_HAND_SLOT = '/equipment_types/two_hand';

    /** Every ability these tests need, as game data. Auras are special-slot. */
    const ABILITIES = {
        '/abilities/critical_aura': { name: 'Critical Aura', isSpecialAbility: true },
        '/abilities/fierce_aura': { name: 'Fierce Aura', isSpecialAbility: true },
        '/abilities/mystic_aura': { name: 'Mystic Aura', isSpecialAbility: true },
        '/abilities/invincible': { name: 'Invincible', isSpecialAbility: true },
        '/abilities/frenzy': { name: 'Frenzy' },
        '/abilities/berserk': { name: 'Berserk' },
        '/abilities/precision': { name: 'Precision' },
        '/abilities/puncture': { name: 'Puncture' },
        '/abilities/maim': { name: 'Maim' },
        '/abilities/shield_bash': { name: 'Shield Bash' },
        '/abilities/retribution': { name: 'Retribution' },
        '/abilities/toughness': { name: 'Toughness' },
        '/abilities/spikeshell': { name: 'Spikeshell' },
        '/abilities/elemental_affinity': { name: 'Elemental Affinity' },
        '/abilities/smoke_burst': { name: 'Smoke Burst' },
        '/abilities/fireball': { name: 'Fireball' },
        '/abilities/entangle': { name: 'Entangle' },
        '/abilities/smack': { name: 'Smack' },
    };

    const ITEMS = {
        '/items/blazing_trident': {
            name: 'Blazing Trident',
            equipmentDetail: {
                type: TWO_HAND_SLOT,
                combatStats: { magicDamage: 50, damageType: '/damage_types/fire' },
            },
        },
        '/items/griffin_bulwark': {
            name: 'Griffin Bulwark',
            equipmentDetail: { type: TWO_HAND_SLOT, combatStats: { smashDamage: 40 } },
        },
        '/items/furious_spear': {
            name: 'Furious Spear',
            equipmentDetail: { type: MAIN_HAND, combatStats: { stabDamage: 40 } },
        },
        '/items/driftwood_bat': {
            name: 'Driftwood Bat',
            equipmentDetail: { type: MAIN_HAND, combatStats: {} },
        },
    };

    const data = () => ({ actionDetailMap: {}, itemDetailMap: ITEMS, abilityDetailMap: ABILITIES });

    /** A loadout: one weapon in `slot`, and the ability bar as given */
    const loadout = (slot, hrid, abilities) => ({ equipment: { [slot]: { hrid } }, abilities });

    const swaps = (dto, options) =>
        generateCandidates(dto, data(), 'ability_swap', 0, 'increment', false, null, null, 0, null, null, 0, options);

    const incoming = (candidates) => [...new Set(candidates.map((c) => c.upgradeHrid))].sort();

    beforeEach(() => {
        character.characterAbilities = [];
    });

    /** A fire mage with one off-guide ability and two empty slots */
    const fireMage = () =>
        loadout(TWO_HAND_SLOT, '/items/blazing_trident', [
            { hrid: '/abilities/critical_aura', level: 20 },
            { hrid: '/abilities/elemental_affinity', level: 40 },
            { hrid: '/abilities/smack', level: 30 },
            null,
            null,
        ]);

    test('a fire mage is offered the fire set and nothing from another build', () => {
        const candidates = swaps(fireMage());

        expect(incoming(candidates)).toEqual([
            '/abilities/fireball',
            '/abilities/mystic_aura',
            '/abilities/precision',
            '/abilities/smoke_burst',
        ]);
        // Not one melee, ranged or other-element ability in sight — the old
        // generator offered all of them
        for (const stranger of ['/abilities/puncture', '/abilities/maim', '/abilities/entangle', '/abilities/frenzy']) {
            expect(incoming(candidates)).not.toContain(stranger);
        }
    });

    test('the off-guide ability is what gets replaced', () => {
        const candidates = swaps(fireMage());
        const replaced = new Set(candidates.filter((c) => c.replacesHrid).map((c) => c.replacesHrid));

        // Smack is not in the fire set, so it is the one on the way out; the
        // Elemental Affinity the guide asked for is left exactly where it is
        expect(replaced).toContain('/abilities/smack');
        expect(replaced).not.toContain('/abilities/elemental_affinity');
    });

    test('except the aura, which its OR-alternative may replace', () => {
        const candidates = swaps(fireMage());
        const auraSwap = candidates.find((c) => c.upgradeHrid === '/abilities/mystic_aura');

        // Critical Aura is on-guide, and would be untouchable under the rule
        // above — but Mystic Aura is the other half of the same OR, which is
        // the choice the guide is actually asking the player to make
        expect(auraSwap).toMatchObject({
            slot: 'ability_0',
            replacesHrid: '/abilities/critical_aura',
            upgradeLevel: 20,
        });
    });

    test('and the empty slots get filled, at the level of the book you own', () => {
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 37, experience: 0 }];
        const filled = swaps(fireMage()).filter((c) => !c.replacesHrid);

        // One candidate per ability, filed under an empty slot — not one per ability per empty slot. The two empty
        // slots are shared out, so two distinct abilities are not both filed under the first
        expect(filled).toHaveLength(3);
        expect(filled.map((c) => c.slot)).toEqual(['ability_3', 'ability_4', 'ability_3']);
        expect(incoming(filled)).toEqual(['/abilities/fireball', '/abilities/precision', '/abilities/smoke_burst']);
        const fireball = filled.find((c) => c.upgradeHrid === '/abilities/fireball');
        expect(fireball.upgradeLevel).toBe(37);
        expect(fireball.description).toBe('Empty slot → Fireball (Lv37)');
        // One you have never read is what the book would get you
        expect(filled.find((c) => c.upgradeHrid === '/abilities/precision').upgradeLevel).toBe(1);
    });

    test("an imported or party member's empty slots fill at Lv1, not the live character's book level", () => {
        // The Lv37 Fireball above belongs to whoever is actually playing. Simming
        // an imported profile or a party member with `isSelf: false` must not
        // credit them with a book they never read — the loadout guide has no way
        // to know what is in a stranger's book bag, so it can only offer what
        // buying the book fresh would get: Lv1
        character.characterAbilities = [{ abilityHrid: '/abilities/fireball', level: 37, experience: 0 }];
        const filled = swaps(fireMage(), { isSelf: false }).filter((c) => !c.replacesHrid);

        expect(filled.find((c) => c.upgradeHrid === '/abilities/fireball').upgradeLevel).toBe(1);
    });

    test('a wark gets the defensive set, not the mace set its damage type says', () => {
        const wark = loadout(TWO_HAND_SLOT, '/items/griffin_bulwark', [
            { hrid: '/abilities/invincible', level: 10 },
            { hrid: '/abilities/smack', level: 30 },
            null,
            null,
            null,
        ]);
        const candidates = swaps(wark);

        expect(incoming(candidates)).toEqual([
            '/abilities/precision',
            '/abilities/retribution',
            '/abilities/shield_bash',
            '/abilities/spikeshell',
            '/abilities/toughness',
        ]);
        // A bulwark measures as smash, and the mace build's Frenzy/Berserk/aura
        // are exactly what a wark does not run
        expect(incoming(candidates)).not.toContain('/abilities/frenzy');
        expect(incoming(candidates)).not.toContain('/abilities/critical_aura');
        // Invincible fills the special slot and is already slotted, so nothing
        // is offered against it
        expect(candidates.some((c) => c.replacesHrid === '/abilities/invincible')).toBe(false);
    });

    test('aura-only narrows to just the aura choice', () => {
        const candidates = swaps(fireMage(), { auraSwapsOnly: true });

        // Only the other aura is offered; the signature (Fireball) and the rest
        // of the guide's set are left out — aura-only is only about which aura.
        expect(incoming(candidates)).toEqual(['/abilities/mystic_aura']);
        expect(candidates.some((c) => c.replacesHrid === '/abilities/elemental_affinity')).toBe(false);
    });

    test('aura-only does not reach a wark signature — its aura slot is Invincible', () => {
        const wark = loadout(TWO_HAND_SLOT, '/items/griffin_bulwark', [
            { hrid: '/abilities/invincible', level: 10 },
            { hrid: '/abilities/smack', level: 30 },
            null,
            null,
            null,
        ]);
        // A wark's aura group is just Invincible (no OR alternative) and it is
        // equipped, so aura-only offers nothing: the signature group (Shield
        // Bash / Retribution) is no longer reached.
        expect(incoming(swaps(wark, { auraSwapsOnly: true }))).toEqual([]);
    });

    test('a loadout already running the whole guide is offered nothing at all', () => {
        const done = loadout(MAIN_HAND, '/items/furious_spear', [
            { hrid: '/abilities/fierce_aura', level: 20 },
            { hrid: '/abilities/frenzy', level: 20 },
            { hrid: '/abilities/berserk', level: 20 },
            { hrid: '/abilities/precision', level: 20 },
            { hrid: '/abilities/puncture', level: 20 },
        ]);

        // Everything but the other aura, which is the one comparison left
        expect(incoming(swaps(done))).toEqual(['/abilities/critical_aura']);
    });

    test('a slot fill goes into whichever slot the loadout it is measured against has spare', () => {
        // Pooled across a labyrinth, a fill is one decision — "start casting
        // Fireball" — measured against every loadout with room for it. The slot
        // index it was generated with belongs to one bar, and writing to it in
        // another would overwrite an ability that loadout chose on purpose
        const fill = swaps(fireMage()).find((c) => c.upgradeHrid === '/abilities/fireball' && c.fillsFreeSlot);
        expect(fill.slot).toBe('ability_3');

        const otherBar = {
            abilities: [
                { hrid: '/abilities/mystic_aura', level: 20 },
                null,
                { hrid: '/abilities/precision', level: 10 },
                { hrid: '/abilities/smoke_burst', level: 10 },
                { hrid: '/abilities/elemental_affinity', level: 10 },
            ],
        };
        expect(candidateAppliesToDTO(fill, otherBar)).toBe(true);
        expect(applyCandidateToDTO(otherBar, fill).abilities[1]).toMatchObject({ hrid: '/abilities/fireball' });
        // And the abilities it had are all still there
        expect(applyCandidateToDTO(otherBar, fill).abilities[3].hrid).toBe('/abilities/smoke_burst');
    });

    test('and does not apply to a loadout with no room for it', () => {
        const fill = swaps(fireMage()).find((c) => c.upgradeHrid === '/abilities/fireball' && c.fillsFreeSlot);
        const fullBar = {
            abilities: [
                { hrid: '/abilities/mystic_aura', level: 20 },
                { hrid: '/abilities/precision', level: 10 },
                { hrid: '/abilities/smoke_burst', level: 10 },
                { hrid: '/abilities/elemental_affinity', level: 10 },
                { hrid: '/abilities/smack', level: 10 },
            ],
        };
        expect(candidateAppliesToDTO(fill, fullBar)).toBe(false);
        // Nor to one already casting it
        const already = { abilities: [null, { hrid: '/abilities/fireball', level: 5 }, null, null, null] };
        expect(candidateAppliesToDTO(fill, already)).toBe(false);
    });

    test('an unreadable weapon falls all the way back to every compatible ability', () => {
        // A weapon with no damage stats places no build, and a wrong build
        // would hide the swaps that matter — so the old behaviour stands
        const unknown = loadout(MAIN_HAND, '/items/driftwood_bat', [
            { hrid: '/abilities/critical_aura', level: 20 },
            { hrid: '/abilities/smack', level: 30 },
            null,
            null,
            null,
        ]);
        const offered = incoming(swaps(unknown));

        expect(offered).toContain('/abilities/puncture');
        expect(offered).toContain('/abilities/entangle');
        expect(offered).toContain('/abilities/maim');
        // And it is genuinely everything: every non-special ability in the data
        // bar the one already slotted
        expect(offered.length).toBe(Object.keys(ABILITIES).length - 2);
    });
});

/**
 * Which house rooms a labyrinth combat table is allowed to offer.
 *
 * A lab Upgrade run showed "Mystical Study Lv2 → Lv3" with a win-rate delta
 * identical to an unrelated row's — the baseline's own sampling noise, wearing a
 * room's name. Every house room in the game grants a global experience and
 * rare-find buff just for existing, both of which the combat engine reads, so
 * `houseRoomAffectsCombat` admitted all seventeen rooms including the ten
 * skilling ones. That is the right answer for the combat sim's Upgrade tab,
 * whose table has profit and XP columns those buffs genuinely move, and the
 * wrong one for a table that ranks nothing but the share of attempts that clear.
 */
describe('house rooms a win rate can feel', () => {
    const global = (typeHrid) => ({ typeHrid });
    const scoped = (typeHrid, actionType) => ({ typeHrid, usableInActionTypeMap: { [actionType]: true } });

    // What every room carries, and what admitted the whole house
    const GLOBALS = [global('/buff_types/wisdom'), global('/buff_types/rare_find')];

    const DAIRY_BARN = {
        name: 'Dairy Barn',
        globalBuffs: GLOBALS,
        actionBuffs: [scoped('/buff_types/efficiency', '/action_types/milking')],
    };
    const ARMORY = {
        name: 'Armory',
        globalBuffs: GLOBALS,
        actionBuffs: [scoped('/buff_types/armor', '/action_types/combat')],
    };
    const XP_ONLY_COMBAT_ROOM = {
        name: 'Mystical Study',
        globalBuffs: GLOBALS,
        actionBuffs: [scoped('/buff_types/wisdom', '/action_types/combat')],
    };

    test('skipping skilling rooms is opt-in', () => {
        expect(settingsGroups.combat.settings.combatSim_upgradeSkipSkillingRooms.default).toBe(false);
        expect(config.getSetting('combatSim_upgradeSkipSkillingRooms')).toBe(false);
    });

    test('a skilling room is no longer admitted on the global buffs every room grants', () => {
        // The old test still holds — this is the pair that makes the point
        expect(houseRoomAffectsCombat(DAIRY_BARN)).toBe(true);
        expect(houseRoomMovesWinRate(DAIRY_BARN)).toBe(false);
    });

    test('a room granting a fighting stat is kept', () => {
        expect(houseRoomMovesWinRate(ARMORY)).toBe(true);
    });

    test('and a combat-tagged buff that only pays experience is not a fighting stat', () => {
        expect(houseRoomMovesWinRate(XP_ONLY_COMBAT_ROOM)).toBe(false);
    });

    test('loot buffs are excluded too — this table prices no drops', () => {
        for (const typeHrid of [
            '/buff_types/rare_find',
            '/buff_types/combat_drop_rate',
            '/buff_types/combat_drop_quantity',
        ]) {
            expect(houseRoomMovesWinRate({ globalBuffs: [global(typeHrid)] })).toBe(false);
        }
    });

    test('every fighting stat the engine reads keeps its room', () => {
        for (const typeHrid of [
            '/buff_types/damage',
            '/buff_types/armor',
            '/buff_types/accuracy',
            '/buff_types/evasion',
            '/buff_types/attack_speed',
            '/buff_types/cast_speed',
            '/buff_types/critical_rate',
            '/buff_types/physical_amplify',
            '/buff_types/fire_resistance',
            '/buff_types/life_steal',
            '/buff_types/hp_regen',
            '/buff_types/tenacity',
        ]) {
            expect(houseRoomMovesWinRate({ globalBuffs: [global(typeHrid)] })).toBe(true);
        }
    });

    test('a buff type this version has never heard of is kept when the game says it is combat', () => {
        // Forward compatibility in the one direction that matters: a stat added
        // next patch should show up as an upgrade, not be silently dropped
        expect(houseRoomMovesWinRate({ actionBuffs: [scoped('/buff_types/moon_phase', '/action_types/combat')] })).toBe(
            true
        );
    });

    test('a room with no buffs at all is nothing, either way round', () => {
        expect(houseRoomMovesWinRate({ name: 'Empty' })).toBe(false);
        expect(houseRoomMovesWinRate(null)).toBe(false);
    });

    const houseData = {
        houseRoomDetailMap: {
            '/house_rooms/dairy_barn': {
                ...DAIRY_BARN,
                upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 1 }] },
            },
            '/house_rooms/armory': { ...ARMORY, upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 1 }] } },
        },
    };

    test('the generator offers both sets of rooms or one, depending on which question is asked', () => {
        const all = generateHouseCandidates({ houseRooms: {} }, houseData).map((c) => c.roomHrid);
        const winRate = generateHouseCandidates({ houseRooms: {} }, houseData, 0, null, { winRateOnly: true }).map(
            (c) => c.roomHrid
        );
        const skipSkilling = generateHouseCandidates({ houseRooms: {} }, houseData, 0, null, {
            skipSkillingRooms: true,
        }).map((c) => c.roomHrid);
        const passedThroughAdvisor = generateCandidates(
            { houseRooms: {} },
            houseData,
            'house',
            0,
            'increment',
            false,
            null,
            null,
            0,
            null,
            null,
            0,
            { skipSkillingRooms: true }
        ).map((c) => c.roomHrid);

        expect(all.sort()).toEqual(['/house_rooms/armory', '/house_rooms/dairy_barn']);
        expect(winRate).toEqual(['/house_rooms/armory']);
        expect(skipSkilling).toEqual(['/house_rooms/armory']);
        expect(passedThroughAdvisor).toEqual(['/house_rooms/armory']);
    });

    test('and the scan counts the same rooms the generator offers', () => {
        expect(describeHouseScan({ houseRooms: {} }, houseData).combatRelevant).toBe(2);
        expect(describeHouseScan({ houseRooms: {} }, houseData, { winRateOnly: true }).combatRelevant).toBe(1);
    });

    test('the completed analysis explains an empty filtered set using that same filtered set', async () => {
        buildGameDataPayload.mockReturnValue({ ...buildGameData(), ...houseData });
        calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
        runSimulation.mockResolvedValue({
            simulatedTime: 3600 * 1e9,
            encounters: 100,
            deaths: { player1: 0 },
            totalDamageDealt: { player1: 1000 },
            experienceGained: { player1: { attack: 1000 } },
        });
        const getSetting = vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key, fallback = false) =>
                key === 'combatSim_upgradeSkipSkillingRooms' ? true : fallback
            );

        try {
            const analysis = await runUpgradeAnalysis({
                playerDTOs: [
                    {
                        hrid: 'player1',
                        equipment: {},
                        abilities: [],
                        drinks: [],
                        houseRooms: { '/house_rooms/armory': 8 },
                    },
                ],
                playerIndex: 0,
                zoneHrid: '/actions/combat/zone',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeModes: ['house'],
            });

            expect(analysis.results).toEqual([]);
            expect(analysis.houseScan).toMatchObject({ combatRelevant: 1, belowCap: 0 });
        } finally {
            getSetting.mockRestore();
        }
    });
});

/**
 * Buying several house levels at once.
 *
 * "Mystical Study Lv2 → Lv5" is one row and one simulation rather than three of
 * each, and its cost is levels 3, 4 and 5 added together.
 */
describe('a house target level', () => {
    const roomData = {
        houseRoomDetailMap: {
            '/house_rooms/dojo': {
                name: 'Dojo',
                actionBuffs: [{ typeHrid: '/buff_types/damage' }],
                upgradeCostsMap: {
                    3: [{ itemHrid: '/items/coin', count: 1_000_000 }],
                    4: [{ itemHrid: '/items/coin', count: 2_000_000 }],
                    5: [{ itemHrid: '/items/coin', count: 4_000_000 }],
                },
            },
        },
    };

    test('one row spans every level between where you are and where you asked for', () => {
        const [candidate] = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 2 } }, roomData, 5);

        expect(candidate).toMatchObject({ currentLevel: 2, upgradeLevel: 5, levelsBought: 3 });
        expect(candidate.description).toBe('Dojo Lv2 → Lv5');
    });

    test('and it is costed at all of them, not just the last', () => {
        const [candidate] = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 2 } }, roomData, 5);

        expect(calculateUpgradeCost(candidate, roomData)).toBe(7_000_000);
    });

    test('a target above the cap is the cap rather than a room the game has not got', () => {
        const [candidate] = generateHouseCandidates({ houseRooms: { '/house_rooms/dojo': 2 } }, roomData, 99);

        expect(candidate.upgradeLevel).toBe(8);
    });
});

/** What a house level actually buys, for the row's Market handoff. */
describe('the materials behind a house level', () => {
    const gameData = {
        itemDetailMap: {
            '/items/lumber': { name: 'Lumber' },
            '/items/bag_of_10_cowbells': { name: 'Bag of 10 Cowbells' },
        },
        houseRoomDetailMap: {
            '/house_rooms/dojo': {
                upgradeCostsMap: {
                    3: [
                        { itemHrid: '/items/coin', count: 5_000_000 },
                        { itemHrid: '/items/lumber', count: 100 },
                    ],
                    4: [
                        { itemHrid: '/items/lumber', count: 200 },
                        { itemHrid: '/items/bag_of_10_cowbells', count: 2 },
                    ],
                },
            },
        },
    };

    test('counts are summed across the levels in the jump, and coins left out', () => {
        const materials = houseUpgradeMaterials(
            { roomHrid: '/house_rooms/dojo', currentLevel: 2, upgradeLevel: 4 },
            gameData
        );

        expect(materials.map((m) => m.itemHrid)).not.toContain('/items/coin');
        expect(materials.find((m) => m.itemHrid === '/items/lumber').count).toBe(300);
        expect(materials.find((m) => m.itemHrid === '/items/bag_of_10_cowbells').count).toBe(2);
    });

    test('a room the game data has nothing for is an empty list rather than a throw', () => {
        expect(houseUpgradeMaterials({ roomHrid: '/house_rooms/nowhere' }, gameData)).toEqual([]);
        expect(houseUpgradeMaterials({}, null)).toEqual([]);
    });
});

/** Several community buff levels in one row. */
describe('a community buff target level', () => {
    test('the row spans from where the buff is to where it was asked for', () => {
        const [expBuff] = generateCommunityBuffCandidates({ comExp: 3, comDrop: 3 }, 8);

        expect(expBuff).toMatchObject({ currentLevel: 3, upgradeLevel: 8, levelsBought: 5 });
        expect(expBuff.description).toContain('Lv3 → Lv8');
    });

    test('a target at or below where it already is falls back to one level up', () => {
        const [expBuff] = generateCommunityBuffCandidates({ comExp: 9 }, 4);

        expect(expBuff.upgradeLevel).toBe(10);
    });

    test('and the ceiling is 20, whatever was typed', () => {
        const [expBuff] = generateCommunityBuffCandidates({ comExp: 3 }, 99);

        expect(expBuff.upgradeLevel).toBe(20);
    });

    test('a buff already at the ceiling still measures the loss rather than a level 21', () => {
        const [expBuff] = generateCommunityBuffCandidates({ comExp: 20 }, 20);

        expect(expBuff).toMatchObject({ measuresLoss: true, upgradeLevel: 0, levelsBought: 0 });
    });
});

/**
 * What a swap is allowed to sell.
 *
 * A skilling piece replacing combat armour arrives carrying `keptItems` and an
 * empty `removedItems` — the skilling generator's way of saying "this trade
 * sells nothing" — and the costing has to honour it. It did not: the tier branch
 * read `currentHrid` directly and credited the plate anyway, producing the
 * −410,000,000 the Skilling tab was showing.
 */
describe('crediting the resale of what a swap replaces', () => {
    const gameData = {
        itemDetailMap: {
            '/items/new': { name: 'New', isTradable: true },
            '/items/old': { name: 'Old', isTradable: true },
        },
    };

    beforeEach(() => {
        resolveItemPrice.mockImplementation((hrid, { side }) => ({
            price: side === 'sell' ? 400_000_000 : 10_000_000,
        }));
        // A listing at the level being bought, so the buy side is the market
        // rather than a simulated enhance path this test is not about
        getItemPrices.mockReturnValue({ ask: 10_000_000, bid: 9_000_000 });
    });

    const candidate = (over = {}) => ({
        type: 'skilling_gear',
        slot: '/equipment_types/body',
        currentHrid: '/items/old',
        currentLevel: 8,
        upgradeHrid: '/items/new',
        upgradeLevel: 5,
        ...over,
    });

    test('an ordinary trade still nets the old piece off the new one', () => {
        expect(calculateUpgradeCost(candidate(), gameData)).toBe(10_000_000 - 384_000_000);
    });

    test('a swap that keeps what it replaces is priced at the new piece alone', () => {
        const kept = candidate({
            keptItems: [{ hrid: '/items/old', enhancementLevel: 8 }],
            removedItems: [],
        });

        expect(calculateUpgradeCost(kept, gameData)).toBe(10_000_000);
    });

    test('and the breakdown agrees with the ranked figure rather than contradicting it', () => {
        const kept = candidate({
            keptItems: [{ hrid: '/items/old', enhancementLevel: 8 }],
            removedItems: [],
        });
        const detail = explainUpgradeCost(kept, gameData);

        expect(detail.credits).toEqual([]);
        expect(detail.net).toBe(10_000_000);
    });
});

describe('what a cross-slot swap displaces', () => {
    const TWO_HAND = '/equipment_types/two_hand';
    const OFF_HAND = '/equipment_types/off_hand';
    const gameData = {
        itemDetailMap: {
            '/items/cursed_bow': { name: 'Cursed Bow' },
            '/items/sundering_crossbow': { name: 'Sundering Crossbow' },
            '/items/manticore_shield': { name: 'Manticore Shield' },
            '/items/vampiric_bow': { name: 'Vampiric Bow' },
        },
    };

    test('a two-hander traded for a one-hander and a shield names the two-hander', () => {
        // The bow is in the slot the swap *clears*, not in either slot it adds
        // to, so a walk of `addedSlots` alone finds two empty slots and reports
        // that the swap displaces nothing
        const candidate = {
            type: 'cross_slot',
            addedSlots: {
                [MAIN_HAND]: { hrid: '/items/sundering_crossbow', enhancementLevel: 7 },
                [OFF_HAND]: { hrid: '/items/manticore_shield', enhancementLevel: 7 },
            },
            clearedSlots: [TWO_HAND],
        };
        const dto = { equipment: { [TWO_HAND]: { hrid: '/items/cursed_bow', enhancementLevel: 7 } } };

        expect(replacedIn(candidate, dto, gameData)).toBe('Cursed Bow +7');
    });

    test('and a one-hander and shield traded for a two-hander names both of them', () => {
        const candidate = {
            type: 'cross_slot',
            addedSlots: { [TWO_HAND]: { hrid: '/items/vampiric_bow', enhancementLevel: 5 } },
            clearedSlots: [MAIN_HAND, OFF_HAND],
        };
        const dto = {
            equipment: {
                [MAIN_HAND]: { hrid: '/items/sundering_crossbow', enhancementLevel: 7 },
                [OFF_HAND]: { hrid: '/items/manticore_shield', enhancementLevel: 0 },
            },
        };

        expect(replacedIn(candidate, dto, gameData)).toBe('Sundering Crossbow +7 + Manticore Shield');
    });

    test('a slot named on both sides is not counted twice', () => {
        const candidate = {
            type: 'cross_slot',
            addedSlots: { [MAIN_HAND]: { hrid: '/items/sundering_crossbow', enhancementLevel: 7 } },
            clearedSlots: [MAIN_HAND],
        };
        const dto = { equipment: { [MAIN_HAND]: { hrid: '/items/vampiric_bow', enhancementLevel: 1 } } };

        expect(replacedIn(candidate, dto, gameData)).toBe('Vampiric Bow +1');
    });
});

describe('a forced gear row for a piece the character already owns', () => {
    const CAPE = '/items/grand_cape_refined';
    const copy = (enhancementLevel, itemLocationHrid) => ({
        itemHrid: CAPE,
        enhancementLevel,
        count: 1,
        itemLocationHrid,
    });
    const forced = (level, extra = {}) => ({
        type: 'cross_slot',
        labArmor: true,
        slot: BACK,
        currentHrid: '/items/plain_cape',
        currentLevel: 5,
        upgradeHrid: CAPE,
        upgradeLevel: level,
        addedSlots: { [BACK]: { hrid: CAPE, enhancementLevel: level } },
        clearedSlots: [],
        removedItems: [],
        keptItems: [{ hrid: '/items/plain_cape', enhancementLevel: 5 }],
        ...extra,
    });
    afterEach(() => {
        held.items = [];
    });

    test('a worn copy at the row level is free, though it is the only one and above +5', () => {
        held.items = [copy(7, '/item_locations/back')];
        expect(calculateUpgradeCost(forced(7), buildGameData())).toBe(0);
    });

    test('a bag copy another loadout wears is free too: it is referenced, not consumed', () => {
        held.items = [copy(7, '/item_locations/inventory')];
        const claims = new Map([[`${CAPE}@7`, 1]]);
        const row = withLoadoutClaims(forced(7), claims);
        expect(calculateUpgradeCost(row, buildGameData())).toBe(0);
        const ladder = explainUpgradeCost(row, buildGameData()).ladder;
        expect(ladder).toMatchObject({ alreadyHeld: true, owned: true, fromLevel: 7, toLevel: 7 });
        expect(ladder.claimed).toBeUndefined();
    });

    // #1041: two copies at one level are two copies, but only the ones a row may actually touch
    const NECK = '/equipment_types/neck';
    // The fixture has no enhancing data for the cape, so an enhance row is unpriced; its ladder is what the
    // ledger reads, so it gets a stand-in cost
    const asRow = (name, slot, candidate) => {
        const cost = calculateUpgradeCost(candidate, buildGameData());
        return {
            candidate: { type: 'cross_slot', slot, upgradeHrid: `/items/${name}`, description: name },
            cost: Number.isFinite(cost) ? cost : 10,
            costDetail: explainUpgradeCost(candidate, buildGameData()),
            attemptsDelta: -1,
            significant: true,
        };
    };
    // A plain swap to the cape: the same row without `labArmor`, so only a bag spare is free for it
    const swap = (level) => forced(level, { labArmor: false });
    const names = (plan) => plan.picks.map((pick) => pick.candidate.description).sort();

    test('the ladder counts the copies a row may use at its level', () => {
        held.items = [copy(7, '/item_locations/back'), copy(7, '/item_locations/inventory')];
        expect(explainUpgradeCost(forced(7), buildGameData()).ladder).toMatchObject({
            alreadyHeld: true,
            fromLevel: 7,
            copiesAtLevel: 2,
        });
        // A plain swap can only take a spare, so the worn copy does not count for it
        expect(explainUpgradeCost(swap(7), buildGameData()).ladder).toMatchObject({
            alreadyHeld: true,
            copiesAtLevel: 1,
        });
        // The enhance above them starts from the spare
        expect(explainUpgradeCost(forced(9), buildGameData()).ladder).toMatchObject({
            alreadyHeld: false,
            fromLevel: 7,
            fromEquipped: false,
        });
        held.items = [copy(7, '/item_locations/back')];
        expect(explainUpgradeCost(forced(7), buildGameData()).ladder.copiesAtLevel).toBe(1);
    });

    test('a worn +7 and a spare +7 let a forced row wear one while another row enhances the other', () => {
        held.items = [copy(7, '/item_locations/back'), copy(7, '/item_locations/inventory')];
        const rows = [asRow('wear', BACK, forced(7)), asRow('enh', NECK, forced(9))];
        expect(names(planWithinBudget(rows, 1e12, { singleLoadout: true }))).toEqual(['enh', 'wear']);
        const pinned = planWithinBudget(rows, 1e12, { singleLoadout: true, required: rows.map(candidateKey) });
        expect(pinned.blocked ?? []).toEqual([]);
        expect(names(pinned)).toEqual(['enh', 'wear']);
    });

    test('a swap that needs the spare still clashes with an enhance of that spare', () => {
        held.items = [copy(7, '/item_locations/back'), copy(7, '/item_locations/inventory')];
        const rows = [asRow('swap', BACK, swap(7)), asRow('enh', NECK, forced(9))];
        expect(planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
    });

    test('one copy still cannot be both worn and enhanced', () => {
        held.items = [copy(7, '/item_locations/back'), copy(3, '/item_locations/inventory')];
        // The best +7 is protected, so the enhance starts from the +3: a different key, both taken
        const apart = [asRow('wear', BACK, forced(7)), asRow('enh', NECK, forced(9))];
        expect(names(planWithinBudget(apart, 1e12, { singleLoadout: true }))).toEqual(['enh', 'wear']);
        // One bag +3 only: the enhance takes it, and a row wearing that +3 has nothing else at +3
        held.items = [copy(3, '/item_locations/inventory')];
        const rows = [asRow('wear', BACK, forced(3)), asRow('enh', NECK, forced(9))];
        expect(planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
    });

    test('an enhancement row met by the only worn copy clashes with one that enhances that copy', () => {
        // Codex on #1045: a worn +4 alone; one loadout asks +3 (already met by it), another +5 (enhances it)
        held.items = [copy(4, '/item_locations/back')];
        const enh = (level) => ({
            type: 'enhancement',
            slot: BACK,
            currentHrid: CAPE,
            currentLevel: 4,
            upgradeHrid: CAPE,
            upgradeLevel: level,
        });
        const met = explainUpgradeCost(enh(3), buildGameData()).ladder;
        expect(met).toMatchObject({ alreadyHeld: true, fromLevel: 4, fromEquipped: true });
        expect(explainUpgradeCost(enh(5), buildGameData()).ladder).toMatchObject({ fromLevel: 4, fromEquipped: true });
        const rows = [asRow('met', BACK, enh(3)), asRow('up', NECK, enh(5))];
        expect(planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
        const pinned = planWithinBudget(rows, 1e12, { singleLoadout: true, required: rows.map(candidateKey) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked[0].kind).toBe('conflict');
    });

    test('a copy the row itself takes off is not counted as a spare for another row', () => {
        held.items = [copy(7, '/item_locations/inventory'), copy(7, '/item_locations/inventory')];
        const selling = forced(7, { labArmor: false, removedItems: [{ hrid: CAPE, enhancementLevel: 7 }] });
        expect(explainUpgradeCost(selling, buildGameData()).ladder.copiesAtLevel).toBe(1);
        const rows = [asRow('swap', BACK, selling), asRow('enh', NECK, forced(9))];
        expect(planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
    });

    test('two enhances of the same copy clash however many copies are held', () => {
        held.items = [copy(7, '/item_locations/back'), copy(7, '/item_locations/inventory')];
        const rows = [asRow('enh9', BACK, forced(9)), asRow('enh10', NECK, forced(10))];
        expect(planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
        const pinned = planWithinBudget(rows, 1e12, { singleLoadout: true, required: rows.map(candidateKey) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked[0].reason).toMatch(/both enhance the same copy you hold/);
    });

    test('a stack of three spares counts as three for a swap', () => {
        held.items = [{ ...copy(7, '/item_locations/inventory'), count: 3 }];
        expect(explainUpgradeCost(swap(7), buildGameData()).ladder.copiesAtLevel).toBe(3);
        const rows = [asRow('swap', BACK, swap(7)), asRow('enh', NECK, forced(9))];
        expect(names(planWithinBudget(rows, 1e12, { singleLoadout: true }))).toEqual(['enh', 'swap']);
    });

    test('a row above the best owned copy still prices the steps', () => {
        held.items = [copy(7, '/item_locations/back')];
        const cost = calculateUpgradeCost(forced(9), buildGameData());
        expect(cost).not.toBe(0);
    });

    test('a party member row reads no inventory', () => {
        held.items = [copy(7, '/item_locations/back')];
        expect(calculateUpgradeCost(forced(7), buildGameData(), false)).not.toBe(0);
    });

    test('an in-place level-up of the worn piece is not made free by owning it', () => {
        held.items = [copy(7, '/item_locations/back')];
        const levelUp = {
            type: 'enhancement',
            slot: BACK,
            currentHrid: CAPE,
            currentLevel: 7,
            upgradeHrid: CAPE,
            upgradeLevel: 7,
        };
        expect(calculateUpgradeCost(levelUp, buildGameData())).not.toBe(0);
    });
});

describe('one owned copy used by several rows of a budget plan', () => {
    const CLOAK = '/items/enchanted_cloak';
    const ladder = (over) => ({ itemHrid: CLOAK, fromLevel: 10, toLevel: 10, fresh: false, isSelf: true, ...over });
    const row = (name, slot, costDetail) => ({
        candidate: { type: 'cross_slot', slot, upgradeHrid: `/items/${name}`, description: name },
        cost: 10,
        costDetail,
        attemptsDelta: -1,
        significant: true,
    });
    const free = (name, slot) => row(name, slot, { ladder: ladder({ alreadyHeld: true, owned: true }) });
    const enhance = (name, slot) => row(name, slot, { ladder: ladder({ alreadyHeld: false, toLevel: 12 }) });

    test('a row that equips the copy and a row that enhances it are not both taken', () => {
        const plan = planWithinBudget(
            [free('forced', '/equipment_types/back'), enhance('enh', '/equipment_types/neck')],
            1000,
            {
                singleLoadout: true,
            }
        );
        expect(plan.picks).toHaveLength(1);
    });

    test('two rows that only equip the same owned copy are both taken', () => {
        const plan = planWithinBudget([free('a', '/equipment_types/back'), free('b', '/equipment_types/neck')], 1000, {
            singleLoadout: true,
        });
        expect(plan.picks).toHaveLength(2);
    });

    const sized = (r, cost, gain, ladderOver = {}) => ({
        ...r,
        cost,
        attemptsDelta: -gain,
        costDetail: { ladder: { ...r.costDetail.ladder, ...ladderOver } },
    });

    test('a later enhance of the same copy that replaces the earlier pick is not a clash', () => {
        const slot = '/equipment_types/back';
        const small = sized(enhance('small', slot), 10, 1, { fromLevel: 5, toLevel: 11 });
        const large = sized(enhance('large', slot), 100, 3, { fromLevel: 5, toLevel: 12 });
        const plan = planWithinBudget([small, large], 1000, { singleLoadout: true });
        expect(plan.picks.map((pick) => pick.candidate.description)).toEqual(['large']);
    });

    test('a replaced pick gives its copy back, so a row on that copy is no longer refused', () => {
        const slot = '/equipment_types/back';
        const small = sized(enhance('small', slot), 10, 1, { fromLevel: 5, toLevel: 11 });
        const large = sized(enhance('large', slot), 100, 3, { fromLevel: 6, toLevel: 12 });
        const other = sized(free('other', '/equipment_types/neck'), 10, 1, { fromLevel: 5 });
        // `small` consumes the +5, is replaced by `large` (a different copy), so the +5 is free to equip again
        const plan = planWithinBudget([small, large, other], 1000, { singleLoadout: true });
        expect(plan.picks.map((pick) => pick.candidate.description).sort()).toEqual(['large', 'other']);
    });

    test('a genuine clash is reported as the conflict the seeded retry looks for', () => {
        const plan = planWithinBudget(
            [free('forced', '/equipment_types/back'), enhance('enh', '/equipment_types/neck')],
            1000,
            {
                singleLoadout: true,
            }
        );
        expect(plan.skipped.map((entry) => entry.reason)).toContain('a pick already uses what this needs');
    });

    test('a pinned free row keeps an enhance row on its copy out of the plan', () => {
        const forced = free('forced', '/equipment_types/back');
        const enh = enhance('enh', '/equipment_types/neck');
        const plan = planWithinBudget([forced, enh], 1000, { singleLoadout: true, required: [candidateKey(forced)] });
        expect(plan.picks.map((pick) => pick.candidate.description)).toEqual(['forced']);
    });

    test('two pins that need the same copy in conflicting ways block the plan', () => {
        const forced = free('forced', '/equipment_types/back');
        const enh = enhance('enh', '/equipment_types/neck');
        const plan = planWithinBudget([forced, enh], 1000, {
            singleLoadout: true,
            required: [candidateKey(forced), candidateKey(enh)],
        });
        expect(plan.picks).toEqual([]);
        expect(plan.blocked[0].kind).toBe('conflict');
        expect(plan.blocked[0].reason).toMatch(/copy you hold/);
    });

    // #1041: a worn +10 and a spare +10 are two copies, so one row can equip one while another enhances the other
    const two = (r) => ({ ...r, costDetail: { ladder: { ...r.costDetail.ladder, copiesAtLevel: 2 } } });

    test('two copies at one level let an equip row and an enhance row both be taken', () => {
        const plan = planWithinBudget(
            [two(free('forced', '/equipment_types/back')), two(enhance('enh', '/equipment_types/neck'))],
            1000,
            { singleLoadout: true }
        );
        expect(plan.picks.map((pick) => pick.candidate.description).sort()).toEqual(['enh', 'forced']);
    });

    test('two copies at one level let both such rows be pinned', () => {
        const forced = two(free('forced', '/equipment_types/back'));
        const enh = two(enhance('enh', '/equipment_types/neck'));
        const plan = planWithinBudget([forced, enh], 1000, {
            singleLoadout: true,
            required: [candidateKey(forced), candidateKey(enh)],
        });
        expect(plan.blocked ?? []).toEqual([]);
        expect(plan.picks).toHaveLength(2);
    });

    test('two copies still refuse a second enhance of the copy one already enhances', () => {
        const rows = [
            two(free('forced', '/equipment_types/back')),
            two(enhance('enh', '/equipment_types/neck')),
            two(enhance('enh2', '/equipment_types/ring')),
        ];
        expect(planWithinBudget(rows, 1000, { singleLoadout: true }).picks).toHaveLength(2);
        const pinned = planWithinBudget(rows, 1000, { singleLoadout: true, required: rows.map(candidateKey) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked.map((entry) => entry.kind)).toEqual(['conflict']);
        expect(pinned.blocked[0].reason).toMatch(/both enhance the same copy you hold/);
    });

    test('an enhance of the worn copy leaves a swap its spare, but a forced row with one copy still clashes', () => {
        const worn = (r) => ({ ...r, costDetail: { ladder: { ...r.costDetail.ladder, fromEquipped: true } } });
        const swapOnly = (r) => ({ ...r, costDetail: { ladder: { ...r.costDetail.ladder, owned: undefined } } });
        const enhWorn = worn(enhance('enh', '/equipment_types/neck'));
        const withSwap = planWithinBudget([swapOnly(free('swap', '/equipment_types/back')), enhWorn], 1000, {
            singleLoadout: true,
        });
        expect(withSwap.picks).toHaveLength(2);
        // A forced row may wear the worn copy itself, so with one copy it clashes with enhancing it
        const withForced = planWithinBudget([free('forced', '/equipment_types/back'), enhWorn], 1000, {
            singleLoadout: true,
        });
        expect(withForced.picks).toHaveLength(1);
    });

    test('the ledger reads copies from the ladder, one when it does not say', () => {
        expect(heldCopyUse(two(free('a', '/equipment_types/back')))).toMatchObject({ mode: 'relies', copies: 2 });
        expect(heldCopyUse(free('a', '/equipment_types/back'))).toMatchObject({ copies: 1, withWorn: true });
        expect(heldCopyUse(enhance('enh', '/equipment_types/neck'))).toMatchObject({
            mode: 'consumes',
            fromEquipped: false,
        });
    });

    test('rows on different copies, a fresh ladder and a party row are not tied together', () => {
        const other = enhance('c', '/equipment_types/neck');
        other.costDetail.ladder.fromLevel = 5;
        const plan = planWithinBudget([free('forced', '/equipment_types/back'), other], 1000, { singleLoadout: true });
        expect(plan.picks).toHaveLength(2);
        expect(heldCopyUse({ costDetail: { ladder: ladder({ fresh: true }) } })).toBeNull();
        expect(heldCopyUse({ costDetail: { ladder: ladder({ isSelf: false }) } })).toBeNull();
    });
});

describe('naming every piece a forced gear row replaces across fights', () => {
    const gameData = {
        itemDetailMap: {
            '/items/chimerical_quiver': { name: 'Chimerical Quiver' },
            '/items/enchanted_cloak': { name: 'Enchanted Cloak' },
            '/items/sinister_cape_refined': { name: 'Sinister Cape (R)' },
        },
    };
    const wearing = (hrid, enhancementLevel) => ({ dto: { equipment: { [BACK]: { hrid, enhancementLevel } } } });
    const row = () => ({
        type: 'cross_slot',
        labArmor: true,
        slot: BACK,
        upgradeHrid: '/items/sinister_cape_refined',
        upgradeLevel: 7,
        addedSlots: { [BACK]: { hrid: '/items/sinister_cape_refined', enhancementLevel: 7 } },
        clearedSlots: [],
        description: 'Chimerical Quiver +5 → Sinister Cape ★ +7',
    });
    const quiver = wearing('/items/chimerical_quiver', 5);
    const cloak = wearing('/items/enchanted_cloak', 5);

    test('different pieces in different fights are all named, joined by a slash', () => {
        const widened = widenReplacedDescription(row(), [true, true, true], [quiver, cloak, quiver], gameData);
        expect(widened.description).toBe('Chimerical Quiver +5 / Enchanted Cloak +5 → Sinister Cape ★ +7');
        // One line per slot: the new piece beside each distinct piece it takes off there
        expect(widened.replacedSlots).toEqual([
            {
                slot: BACK,
                to: { hrid: '/items/sinister_cape_refined', label: 'Sinister Cape (R) +7' },
                from: [
                    { hrid: '/items/chimerical_quiver', label: 'Chimerical Quiver +5' },
                    { hrid: '/items/enchanted_cloak', label: 'Enchanted Cloak +5' },
                ],
            },
        ]);
    });

    test('a loadout with the slot empty adds "nothing", and one already wearing the new piece adds none', () => {
        const empty = { dto: { equipment: {} } };
        const wearingIt = wearing('/items/sinister_cape_refined', 7);
        const widened = widenReplacedDescription(
            row(),
            [true, true, true, true],
            [quiver, cloak, empty, wearingIt],
            gameData
        );
        expect(widened.replacedSlots[0].from.map((piece) => piece.label)).toEqual([
            'Chimerical Quiver +5',
            'Enchanted Cloak +5',
            'nothing',
        ]);
    });

    test('the key does not change, so pins and exclusions filed under it still match', () => {
        const before = candidateKey({ ...row() });
        const widened = { ...row(), ...widenReplacedDescription(row(), [true, true], [quiver, cloak], gameData) };
        expect(widened.description).not.toBe(row().description);
        expect(candidateKey(widened)).toBe(before);
        // A row widened again from an already-widened one keeps the first identity
        const again = widenReplacedDescription(widened, [true, true], [quiver, cloak], gameData);
        expect(again.keyDescription).toBe(row().description);
    });

    test('one piece replaced everywhere leaves the row alone', () => {
        expect(widenReplacedDescription(row(), [true, true], [quiver, quiver], gameData)).toEqual({});
    });

    test('a fight the row does not reach does not contribute its piece', () => {
        expect(widenReplacedDescription(row(), [true, false], [quiver, cloak], gameData)).toEqual({});
    });

    test('a fight that wears nothing in the slot adds no name, and a row that is not forced gear is untouched', () => {
        const empty = { dto: { equipment: {} } };
        expect(widenReplacedDescription(row(), [true, true], [quiver, empty], gameData)).toEqual({});
        const plain = { ...row(), labArmor: undefined };
        expect(widenReplacedDescription(plain, [true, true], [quiver, cloak], gameData)).toEqual({});
    });
});

describe('the gold-per-percent figure a lab table sorts on', () => {
    test('a purchase is its cost over the percentage points it buys', () => {
        expect(goldPerPercent(2_000_000, 2)).toBe(1_000_000);
    });

    test('a row with no gain, or no coin price, has no figure to rank on', () => {
        expect(goldPerPercent(2_000_000, 0)).toBe(Infinity);
        expect(goldPerPercent(2_000_000, -1)).toBe(Infinity);
        expect(goldPerPercent(null, 2)).toBe(Infinity);
        expect(goldPerPercent(undefined, 2)).toBe(Infinity);
    });

    test('costing nothing beats every purchase instead of sorting with the unpriced', () => {
        // `cost ? cost / delta : Infinity` sent a free upgrade that helps to the
        // bottom of an ascending Gold/1% sort, beside the rows nobody could price
        expect(goldPerPercent(0, 2)).toBe(0);
        expect(goldPerPercent(0, 2)).toBeLessThan(goldPerPercent(2_000_000, 2));
    });

    test('a swap funded by its own resale is ordered by the credit, biggest first', () => {
        // Dividing a credit by the gain makes the *worst* paying-for-itself swap
        // the one that sorts first: a 1M refund for a hair of win rate reads as
        // −20M/%, ahead of a 17.7M refund for five points at −3.5M/%
        const great = goldPerPercent(-17_700_000, 5);
        const feeble = goldPerPercent(-1_000_000, 0.05);

        expect(great).toBeLessThan(feeble);
        expect(feeble).toBeLessThan(goldPerPercent(0, 2));
    });
});

describe('the skilling escalation walk only climbs items the clear-rate model can see', () => {
    const NECK = '/equipment_types/neck';

    beforeEach(() => {
        clearRate.impl = {
            getSkillingMetricsFromOverrides: (skillId) => ({ skillId }),
            computeSkillingClearWithParams: () => ({ clearChance: 0.5, xpPerRoom: 1000 }),
            computeEnhancingClearWithParams: () => ({ clearChance: 0.5, xpPerRoom: 1000 }),
        };
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));
        getItemPrices.mockReturnValue(null);
    });

    test('reads only the stats the model is built from, base and enhancement bonuses alike', () => {
        const item = (noncombatStats, noncombatEnhancementBonuses) => ({
            equipmentDetail: { noncombatStats, noncombatEnhancementBonuses },
        });

        expect(canMoveSkillingClearRate(item({ skillingSpeed: 0.05 }))).toBe(true);
        expect(canMoveSkillingClearRate(item({ brewingEfficiency: 0.03 }))).toBe(true);
        expect(canMoveSkillingClearRate(item({ alchemySuccess: 0.02 }))).toBe(true);
        expect(canMoveSkillingClearRate(item({ gatheringQuantity: 0.04 }))).toBe(true);
        // Zero base, growing with enhancement: still measurable
        expect(canMoveSkillingClearRate(item({}, { skillingSpeed: 0.002 }))).toBe(true);

        // Experience feeds xpPerRoom, never the clear rate; rare find feeds nothing here
        expect(canMoveSkillingClearRate(item({ skillingExperience: 0.05 }))).toBe(false);
        expect(canMoveSkillingClearRate(item({ skillingRareFind: 0.05 }))).toBe(false);
        expect(canMoveSkillingClearRate(item({}))).toBe(false);
        expect(canMoveSkillingClearRate(null)).toBe(false);
    });

    test('an experience-only Philosopher swap keeps its +5 instead of being requoted at +20', async () => {
        // The walk exists for breakpoint jumps that land between improvement
        // thresholds. A Philosopher's accessory carries no stat the clear-rate
        // model reads, so its delta stays zero at EVERY level - and the walk
        // used to climb it to +20 anyway, quoting a cost twenty levels deep on
        // a row whose payoff never moved
        buildGameDataPayload.mockReturnValue({
            actionDetailMap: {},
            itemDetailMap: {
                '/items/necklace_of_speed': {
                    name: 'Necklace Of Speed',
                    itemLevel: 60,
                    equipmentDetail: { type: NECK, noncombatStats: { skillingSpeed: 0.05 } },
                },
                '/items/philosophers_necklace': {
                    name: "Philosopher's Necklace",
                    itemLevel: 90,
                    equipmentDetail: {
                        type: NECK,
                        combatStats: { stabDamage: 0.05 },
                        noncombatStats: { skillingExperience: 0.05 },
                    },
                },
            },
        });

        const { results } = await runSkillingUpgradeAnalysis({
            editorDTO: {
                equipment: { [NECK]: { hrid: '/items/necklace_of_speed', enhancementLevel: 12 } },
                houseRooms: {},
                tokenUpgrades: {},
                communityBuffLevels: {},
            },
            roomLevel: 100,
            crateHrids: [],
        });

        const philo = results.find((r) => r.candidate.upgradeHrid === '/items/philosophers_necklace');
        expect(philo).toBeDefined();
        expect(philo.candidate.upgradeLevel).toBe(5);
        expect(philo.clearRateDelta).toBe(0);

        // The worn speed necklace CAN move the clear rate, so under the same
        // flat mock its walk runs to the cap - proof the gate discriminates
        // rather than switching the escalation off for everybody
        const speed = results.find(
            (r) => r.candidate.type === 'enhancement' && r.candidate.currentHrid === '/items/necklace_of_speed'
        );
        expect(speed.candidate.upgradeLevel).toBe(20);
    });
});

describe('the skilling analysis prices another player at their own sale tax', () => {
    const NECK = '/equipment_types/neck';

    beforeEach(() => {
        clearRate.impl = {
            getSkillingMetricsFromOverrides: (skillId) => ({ skillId }),
            computeSkillingClearWithParams: () => ({ clearChance: 0.5, xpPerRoom: 1000 }),
            computeEnhancingClearWithParams: () => ({ clearChance: 0.5, xpPerRoom: 1000 }),
        };
        // Every piece sells and buys for the same 1,000,000, so the trade-in is the only thing tax touches
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue(null);
        buildGameDataPayload.mockReturnValue({
            actionDetailMap: {},
            itemDetailMap: {
                '/items/necklace_of_speed': {
                    name: 'Necklace Of Speed',
                    itemLevel: 60,
                    equipmentDetail: { type: NECK, noncombatStats: { skillingSpeed: 0.05 } },
                },
                '/items/philosophers_necklace': {
                    name: "Philosopher's Necklace",
                    itemLevel: 90,
                    equipmentDetail: {
                        type: NECK,
                        combatStats: { stabDamage: 0.05 },
                        noncombatStats: { skillingExperience: 0.05 },
                    },
                },
            },
        });
    });

    const costOfPhilo = async (editorDTO, extra = {}) => {
        const { results } = await runSkillingUpgradeAnalysis({
            editorDTO: {
                equipment: { [NECK]: { hrid: '/items/necklace_of_speed', enhancementLevel: 0 } },
                houseRooms: {},
                tokenUpgrades: {},
                communityBuffLevels: {},
                ...editorDTO,
            },
            roomLevel: 100,
            crateHrids: [],
            ...extra,
        });
        const philo = results.find((r) => r.candidate.upgradeHrid === '/items/philosophers_necklace');
        expect(philo).toBeDefined();
        return philo;
    };

    test('an imported Iron Cow trades the worn piece in untaxed; the same DTO as the live character does not', async () => {
        const imported = await costOfPhilo({ gameMode: '/game_mode/ironcow' }, { isSelf: false });
        const self = await costOfPhilo({ gameMode: '/game_mode/ironcow' }, { isSelf: true });
        const omitted = await costOfPhilo({ gameMode: '/game_mode/ironcow' });
        // Selling the worn necklace brings in all of its price when nothing is taxed
        expect(imported.costDetail.credit).toBe(1_000_000);
        expect(imported.candidate.saleTaxRate).toBe(0);
        expect(self.costDetail.credit).toBeLessThan(1_000_000);
        expect(self.candidate).not.toHaveProperty('saleTaxRate');
        // Omitting isSelf is the live character, as before
        expect(omitted.costDetail.credit).toBe(self.costDetail.credit);
    });

    test('an imported market player is taxed at the market rate, the same as the combat analysis', async () => {
        const imported = await costOfPhilo({}, { isSelf: false });
        expect(imported.candidate.saleTaxRate).toBe(MARKET_TAX);
    });

    test("only the live character's skilling shrine rows carry their id, which their Shrine walk button needs", async () => {
        guild.detailMap = {
            '/guild_buffs/force_skilling': {
                shrineHrid: '/guild_shrines/force',
                isCombat: false,
                buffs: [{ typeHrid: '/buff_types/efficiency' }],
                levelCosts: { 1: { guildTokenCost: 10, creditCosts: [] } },
            },
        };
        character.currentId = 'char1';
        const shrineRow = async (isSelf) => {
            const { results } = await runSkillingUpgradeAnalysis({
                editorDTO: { equipment: {}, houseRooms: {}, tokenUpgrades: {}, guildShrineLevels: {} },
                roomLevel: 100,
                crateHrids: [],
                isSelf,
            });
            return results.find((r) => r.candidate.type === 'guild_shrine').candidate;
        };

        try {
            expect((await shrineRow(true)).ownerCharacterId).toBe('char1');
            expect(await shrineRow(false)).not.toHaveProperty('ownerCharacterId');
        } finally {
            delete character.currentId;
            guild.detailMap = {};
        }
    });
});

describe('runLabyrinthUpgradeAnalysis ranked by room levels', () => {
    /**
     * A labyrinth analysis over a handful of named candidates, with every
     * candidate beating the baseline by a different margin so the shortlist has
     * an unambiguous order.
     * @param {Object} over - Extra params for the analysis
     * @returns {Promise<Object>} The analysis result
     */
    const runWithCandidates = async (over = {}) => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        let call = 0;
        runLabyrinthSimulation.mockImplementation(async () => {
            const winRate = call === 0 ? 0.5 : 0.5 + call * 0.01;
            call++;
            return { labyAttemptCount: 100, encounters: Math.round(winRate * 100) };
        });
        const extraCandidates = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
            type: 'combat_level',
            // Distinct slots: candidates are deduped on the assignment key, and
            // for a combat level that key is the slot, not the skill
            slot: `level_${name}`,
            skillKey: `${name}Level`,
            upgradeLevel: 60,
            description: `Candidate ${name}`,
        }));
        return runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], staminaLevel: 50 }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                extraCandidates,
                ...over,
            },
            null,
            {}
        );
    };

    test('is off unless asked for, so today’s table is unchanged', async () => {
        const result = await runWithCandidates();
        expect(findMaxLabyrinthLevel).not.toHaveBeenCalled();
        expect(result.roomLevels).toBeNull();
    });

    test('runs the expensive search on the shortlist only, plus one baseline', async () => {
        findMaxLabyrinthLevel.mockImplementation(async ({ playerDTOs }) => ({
            maxLevel: playerDTOs[0]?.aLevel === 60 ? 137 : 130,
            cleared: true,
            aborted: false,
        }));
        const result = await runWithCandidates({ rankByRoomLevels: true, roomLevelShortlistSize: 2 });

        expect(findMaxLabyrinthLevel).toHaveBeenCalledTimes(3);
        expect(result.roomLevels.baselineLevel).toBe(130);
        // 130 finishes floor 5 (its band tops out at 120); 137 does not reach 6
        expect(result.roomLevels.baselineFloor).toBe(5);
        const measured = result.results.filter((r) => r.roomLevelMeasured);
        expect(measured).toHaveLength(2);
    });

    test('every search of one run shares its seed, so equal loadouts read equal levels', async () => {
        findMaxLabyrinthLevel.mockImplementation(async () => ({ maxLevel: 130, cleared: true, aborted: false }));
        await runWithCandidates({ rankByRoomLevels: true, roomLevelShortlistSize: 5 });

        const seeds = findMaxLabyrinthLevel.mock.calls.map(([params]) => params.seed);
        expect(seeds.length).toBeGreaterThan(1);
        expect(Number.isFinite(seeds[0])).toBe(true);
        expect(new Set(seeds).size).toBe(1);
    });

    test('a candidate that moves the cleared level reports the gain, one that does not reports +0', async () => {
        findMaxLabyrinthLevel.mockImplementation(async ({ playerDTOs }) => ({
            maxLevel: playerDTOs[0]?.eLevel === 60 ? 145 : 130,
            cleared: true,
            aborted: false,
        }));
        const result = await runWithCandidates({ rankByRoomLevels: true, roomLevelShortlistSize: 5 });

        const gained = result.results.find((r) => r.candidate.skillKey === 'eLevel');
        expect(gained.roomLevelDelta).toBe(15);
        expect(gained.floorReached).toBe(6);
        const flat = result.results.find((r) => r.candidate.skillKey === 'aLevel');
        expect(flat.roomLevelDelta).toBe(0);
        expect(flat.roomLevelMeasured).toBe(true);
    });

    test('cancelling stops the pass where it stands', async () => {
        let searches = 0;
        findMaxLabyrinthLevel.mockImplementation(async () => {
            searches++;
            return { maxLevel: 130, cleared: true, aborted: false };
        });
        buildGameDataPayload.mockReturnValue(buildGameData());
        let call = 0;
        runLabyrinthSimulation.mockImplementation(async () => {
            const winRate = call === 0 ? 0.5 : 0.5 + call * 0.01;
            call++;
            return { labyAttemptCount: 100, encounters: Math.round(winRate * 100) };
        });
        const result = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], staminaLevel: 50 }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                rankByRoomLevels: true,
                roomLevelShortlistSize: 5,
                extraCandidates: ['a', 'b', 'c'].map((name) => ({
                    type: 'combat_level',
                    slot: `level_${name}`,
                    skillKey: `${name}Level`,
                    upgradeLevel: 60,
                    description: `Candidate ${name}`,
                })),
            },
            null,
            // Cancelled once the baseline search and one candidate are done
            { abortSignal: () => searches >= 2 }
        );

        expect(searches).toBe(2);
        expect(result.roomLevels.aborted).toBe(true);
    });
});

describe('a labyrinth combat room pays its award on a win, which the sim does not record (#660 L03)', () => {
    const run = async () => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        // 100 attempts per run: the baseline wins half at 60s an attempt; the gear wins 75% at 40s; the Experience
        // buff changes neither
        runLabyrinthSimulation.mockImplementation(async ({ communityBuffs, playerDTOs }) => {
            const stronger = playerDTOs[0].aLevel === 60;
            return {
                labyAttemptCount: 100,
                encounters: stronger ? 75 : 50,
                simulatedTime: 100 * (stronger ? 40 : 60) * 1e9,
                // What the sim does record in a lab win: nothing
                experienceGained: {},
                comExp: communityBuffs?.comExp,
            };
        });
        clearRate.impl.combatRoomXpMultiplier = vi.fn((dto, crates, level) => 1.1 + level * 0.01);
        const result = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], staminaLevel: 50 }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: ['/items/wisdom_crate'],
                tokenLevels: { labyrinthExperienceLevel: 9 },
                hours: 1,
                communityBuffs: { comExp: 3 },
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                extraCandidates: [
                    {
                        type: 'combat_level',
                        slot: 'level_a',
                        skillKey: 'aLevel',
                        upgradeLevel: 60,
                        description: 'Candidate a',
                    },
                    {
                        type: 'community_buff',
                        buffKey: 'comExp',
                        upgradeLevel: 5,
                        description: 'Experience buff 3 → 5',
                    },
                ],
            },
            null,
            {}
        );
        return result;
    };

    afterEach(() => {
        clearRate.impl.combatRoomXpMultiplier = undefined;
    });

    test('the baseline and the community row are paid from the win rate, the crates and the buff level', async () => {
        const { baseline, results } = await run();

        // 50% of attempts win, each worth 100 × 50 × (1 + 0.1 + 3%) at the running buff level
        expect(baseline.xpPerRoom).toBeCloseTo(0.5 * 5000 * 1.13, 6);
        expect(clearRate.impl.combatRoomXpMultiplier).toHaveBeenCalledWith(
            expect.objectContaining({ staminaLevel: 50 }),
            ['/items/wisdom_crate'],
            3,
            9
        );
        const community = results.find((r) => r.candidate.type === 'community_buff');
        expect(community.xpPerRoom).toBeCloseTo(0.5 * 5000 * 1.15, 6);
        expect(community.xpPerRoomDelta).toBeCloseTo(0.5 * 5000 * 0.02, 6);
        expect(clearRate.impl.combatRoomXpMultiplier).toHaveBeenCalledWith(
            expect.objectContaining({ staminaLevel: 50 }),
            ['/items/wisdom_crate'],
            5,
            9
        );
    });

    test('win-rate rows carry the XP/hr they add, so a saturated room can still be ranked on it', async () => {
        const { roomXpPerHour } = await import('../combat/labyrinth-formulas.js');
        const { baseline, results } = await run();
        const gear = results.find((r) => r.candidate.type === 'combat_level');
        const perClear = 5000 * 1.13;

        const baseHour = roomXpPerHour(perClear, 60 / 0.5, 0.5);
        const gearHour = roomXpPerHour(perClear, 40 / 0.75, 0.75);
        expect(baseline.xpPerHour).toBeCloseTo(baseHour, 6);
        expect(gear.xpPerHourDelta).toBeCloseTo(gearHour - baseHour, 6);
        expect(gear.xpPerHourDelta).toBeGreaterThan(0);
        // An Experience buff with the same fights adds only its bonus
        const community = results.find((r) => r.candidate.type === 'community_buff');
        expect(community.xpPerHourDelta).toBeCloseTo(roomXpPerHour(5000 * 1.15, 60 / 0.5, 0.5) - baseHour, 6);
    });
});

describe('a lab upgrade that changes the experience a build earns shows it in XP/hr', () => {
    const wisdom = (uniqueHrid, flatBoost, flatBoostLevelBonus = 0) => ({
        uniqueHrid,
        typeHrid: '/buff_types/wisdom',
        ratioBoost: 0,
        ratioBoostLevelBonus: 0,
        flatBoost,
        flatBoostLevelBonus,
        startTime: '0001-01-01T00:00:00Z',
        duration: 0,
    });
    const CHARM = '/equipment_types/charm';
    const data = () => {
        const base = buildGameData();
        base.itemDetailMap['/items/sword'] = {
            name: 'Sword',
            equipmentDetail: {
                type: MAIN_HAND,
                combatStats: {
                    combatStyleHrids: ['/combat_styles/slash'],
                    damageType: '/damage_types/physical',
                    attackInterval: 3e9,
                    primaryTraining: '/skills/melee',
                },
                combatEnhancementBonuses: {},
            },
        };
        // The game's scale: a fraction, so 0.05 is 5% melee experience and each +1 adds 0.1%
        base.itemDetailMap['/items/melee_charm'] = {
            name: 'Melee Charm',
            equipmentDetail: {
                type: CHARM,
                combatStats: { focusTraining: '/skills/melee', meleeExperience: 0.05 },
                combatEnhancementBonuses: { meleeExperience: 0.001 },
            },
        };
        return {
            ...base,
            houseRoomDetailMap: {
                '/house_rooms/gym': {
                    name: 'Gym',
                    actionBuffs: [],
                    globalBuffs: [wisdom('/buff_uniques/house', 0.01, 0.01)],
                },
            },
            combatStyleDetailMap: {
                '/combat_styles/slash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
            },
            abilityDetailMap: {},
            enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level),
            abilitySlotsLevelRequirementList: [0, 1, 1, 1, 1, 1],
        };
    };

    afterEach(() => {
        clearRate.impl.combatRoomXpMultiplier = undefined;
    });

    test('a charm and a house room each count at their own level, at an unchanged win rate', async () => {
        const { buildRoomExperience, roomXpMultiplier } = await import('./room-experience.js');
        const { roomXpPerHour } = await import('../combat/labyrinth-formulas.js');
        const gameData = data();
        buildGameDataPayload.mockReturnValue(gameData);
        clearRate.impl.combatRoomXpMultiplier = (dto) => roomXpMultiplier(0.5, buildRoomExperience(dto, gameData));
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 100, simulatedTime: 6000e9 });

        const { baseline, results } = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [
                    {
                        hrid: 'player1',
                        staminaLevel: 50,
                        intelligenceLevel: 50,
                        attackLevel: 50,
                        meleeLevel: 50,
                        defenseLevel: 50,
                        rangedLevel: 1,
                        magicLevel: 1,
                        debuffOnLevelGap: 0,
                        equipment: {
                            [MAIN_HAND]: { hrid: '/items/sword', enhancementLevel: 0 },
                            [CHARM]: { hrid: '/items/melee_charm', enhancementLevel: 0 },
                        },
                        abilities: [],
                        food: [],
                        drinks: [],
                        houseRooms: { '/house_rooms/gym': 1 },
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
                extraCandidates: [
                    {
                        type: 'enhancement',
                        slot: CHARM,
                        currentHrid: '/items/melee_charm',
                        currentLevel: 0,
                        upgradeHrid: '/items/melee_charm',
                        upgradeLevel: 10,
                        checkedSwap: true,
                        noPurchase: true,
                        cost: 0,
                        description: 'Melee Charm +10',
                    },
                    {
                        type: 'house',
                        slot: '/house_rooms/gym',
                        roomHrid: '/house_rooms/gym',
                        currentLevel: 1,
                        upgradeLevel: 4,
                        description: 'Gym 1 → 4',
                    },
                ],
            },
            null,
            {}
        );

        const perHour = (multiplier) => roomXpPerHour(5000 * multiplier, 60, 1);
        // 0.5 from the run and 0.01 from the room, all of it to melee at the charm's 5%
        expect(baseline.xpPerHour).toBeCloseTo(perHour(1.51 * 1.05), 6);
        const row = (type) => results.find((r) => r.candidate.type === type);
        expect(row('enhancement').winRateDelta).toBe(0);
        expect(row('enhancement').xpPerHourDelta).toBeCloseTo(perHour(1.51 * 1.06) - perHour(1.51 * 1.05), 6);
        expect(row('house').xpPerHourDelta).toBeCloseTo(perHour(1.54 * 1.05) - perHour(1.51 * 1.05), 6);
    });
});

/**
 * One Philosopher's Necklace upgrade used to come out of the Skilling tab as
 * three rows: a gear row per skill and a tier row per worn copy, each raised to
 * its own level before anything merged them, with the raised per-skill rows
 * still labelled "+5" because the relabel pattern needed the text to end in the
 * level and theirs ends in "(crafting)".
 */
describe('one skilling purchase is one row, raised to one level for every kit', () => {
    const NECK = '/equipment_types/neck';
    const SPEED = '/items/necklace_of_speed';
    const PHILO = '/items/philosophers_necklace';
    const BREWING = '/skills/brewing';
    const CRAFTING = '/skills/crafting';

    /** The level of Philosopher's Necklace each room needs before it clears more often */
    let needs;

    const itemDetailMap = {
        [SPEED]: {
            name: 'Necklace Of Speed',
            itemLevel: 60,
            isTradable: true,
            equipmentDetail: { type: NECK, noncombatStats: { skillingSpeed: 0.05 } },
        },
        // The real necklace moves the clear rate (it carries skilling speed);
        // an experience-only fixture could not reproduce the escalation at all
        [PHILO]: {
            name: "Philosopher's Necklace",
            itemLevel: 90,
            isTradable: true,
            equipmentDetail: { type: NECK, noncombatStats: { skillingSpeed: 0.1, skillingExperience: 0.05 } },
        },
    };

    const worn = (hrid, enhancementLevel) => ({ [NECK]: { hrid, enhancementLevel } });

    beforeEach(async () => {
        needs = { brewing: 7, crafting: 9 };
        const { buildOverridesForSkill } = await import('./skilling-sim-helpers.js');
        buildOverridesForSkill.mockImplementation((state) => ({ equipment: state.equipment }));
        clearRate.impl = {
            getSkillingMetricsFromOverrides: (skillId, _type, overrides) => ({
                skillId,
                neck: overrides?.equipment?.[NECK] || null,
            }),
            computeSkillingClearWithParams: (metrics) => {
                const neck = metrics.neck;
                const level = neck?.hrid === PHILO ? neck.enhancementLevel || 0 : -1;
                return { clearChance: level >= (needs[metrics.skillId] ?? Infinity) ? 0.8 : 0.5, xpPerRoom: 1000 };
            },
            computeEnhancingClearWithParams: () => ({ clearChance: 0.5, xpPerRoom: 1000 }),
        };
        buildGameDataPayload.mockReturnValue({ actionDetailMap: {}, itemDetailMap });
        // Distinct prices by item and level, so a credit at the wrong level or a
        // credit taken twice changes the figure
        const priceOf = (hrid, level = 0) => (hrid === PHILO ? 1_000_000 : hrid === SPEED ? 100_000 : 0) * (1 + level);
        resolveItemPrice.mockImplementation((hrid, options = {}) => {
            const price = priceOf(hrid, options.enhancementLevel || 0);
            return { price, custom: false, missing: !price, estimated: false };
        });
        getItemPrices.mockImplementation((hrid, level) => ({ ask: priceOf(hrid, level), bid: priceOf(hrid, level) }));
    });

    const analyse = (kits, roomSkills = [BREWING, CRAFTING], equipment = worn(SPEED, 5)) =>
        runSkillingUpgradeAnalysis({
            editorDTO: { equipment, houseRooms: {}, tokenUpgrades: {}, communityBuffLevels: {} },
            roomLevel: Object.fromEntries(roomSkills.map((skill) => [skill, 100])),
            crateHrids: [],
            skillEquipmentMap: kits,
        });

    // The overrides mock is shared by the whole file; leave it as the next block expects
    afterEach(async () => {
        const { buildOverridesForSkill } = await import('./skilling-sim-helpers.js');
        buildOverridesForSkill.mockReset();
    });

    const philoRows = (results) => results.filter((r) => r.candidate.upgradeHrid === PHILO);

    /** One kit's part of a merged necklace purchase, for the pricing tests */
    const part = (skillKey, level) => ({
        candidate: {
            skillKey,
            slot: NECK,
            currentHrid: SPEED,
            currentLevel: level,
            upgradeHrid: PHILO,
            upgradeLevel: 5,
            type: 'skilling_gear',
        },
        cost: null,
        costDetail: null,
    });

    test('a raised per-skill row is labelled with the level it is quoted at', async () => {
        // Nothing worn in the neck, so the crafting gear row is the only Philosopher
        // row: it is raised from +5 to the +9 crafting needs
        const { results } = await analyse({ [CRAFTING]: {} }, [CRAFTING], {});
        const rows = philoRows(results);

        expect(rows).toHaveLength(1);
        expect(rows[0].candidate.upgradeLevel).toBe(9);
        expect(rows[0].candidate.description).toBe("Philosopher's Necklace +9 (crafting)");
    });

    test('the gear row names the level of the piece it replaces', async () => {
        needs = { crafting: 5 };
        const { results } = await analyse({ [CRAFTING]: worn(SPEED, 5) }, [CRAFTING], {});
        const [row] = philoRows(results);

        expect(row.candidate.description).toBe("Necklace Of Speed +5 → Philosopher's Necklace +5 (crafting)");
    });

    test('kits whose own searches would stop at different levels get one row at one level', async () => {
        // Brewing alone would stop at +7, crafting alone at +9: separate rows before
        const kits = { [BREWING]: worn(SPEED, 5), [CRAFTING]: worn(SPEED, 5) };
        const { results } = await analyse(kits);
        const rows = philoRows(results);

        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(row.candidate.upgradeLevel).toBe(7);
        expect(row.candidate.members.every((m) => m.upgradeLevel === 7)).toBe(true);
        expect(row.candidate.skillKeys).toEqual([BREWING, CRAFTING]);
        expect(row.candidate.description).toBe("Necklace Of Speed +5 → Philosopher's Necklace +7 (brewing, crafting)");
        // Brewing clears more at +7, crafting does not yet: the average of the two
        expect(row.clearRateDelta).toBeCloseTo(0.15, 9);

        // Priced as one purchase at that level: the necklace bought once, the one
        // Necklace of Speed sold once
        const once = calculateUpgradeCost(
            {
                slot: NECK,
                upgradeHrid: PHILO,
                upgradeLevel: 7,
                currentHrid: '',
                currentLevel: 0,
                type: 'skilling_gear',
                removedItems: [{ hrid: SPEED, enhancementLevel: 5 }],
                keptItems: [],
            },
            { actionDetailMap: {}, itemDetailMap }
        );
        expect(Number.isFinite(once)).toBe(true);
        expect(row.cost).toBe(once);
    });

    test('a tier row and a gear row for the same necklace are one row', async () => {
        // Brewing's kit wears the same Necklace of Speed: the Philosopher tier row
        // (no skill on it) and brewing's gear row are the same purchase
        needs = { brewing: 5 };
        const { results } = await analyse({ [BREWING]: worn(SPEED, 5) }, [BREWING]);
        const rows = philoRows(results);

        expect(rows).toHaveLength(1);
        // Gear rows come for every labyrinth skill; the row reaches the one room run
        const types = new Set(rows[0].candidate.members.map((m) => m.type));
        expect(types).toEqual(new Set(['skilling_gear', 'tier']));
        expect(rows[0].candidate.skillKeys).toEqual([BREWING]);
    });

    test('the Rooms, Tries and per-skill breakdown read the merged row at its level', async () => {
        const kits = { [BREWING]: worn(SPEED, 5), [CRAFTING]: worn(SPEED, 5) };
        const { results } = await analyse(kits);
        const [row] = philoRows(results);
        // The combined row, at the one level all its parts are applied at
        expect(row.candidate.members?.map((m) => m.upgradeLevel)).toEqual(
            row.candidate.members?.map(() => row.candidate.upgradeLevel)
        );
        expect(row.candidate.members?.length).toBeGreaterThan(1);
        const { createSkillingEvaluator, annotateRoomsReached } = await import('./lab-skilling-goals.js');
        const evaluate = createSkillingEvaluator({
            computeRates: computeSkillingClearRatesFromEditor,
            gameData: { actionDetailMap: {}, itemDetailMap },
            crateHrids: [],
        });
        const roomLevel = { [BREWING]: 100, [CRAFTING]: 100 };
        const baseSetup = {
            dto: { equipment: worn(SPEED, 5), houseRooms: {}, tokenUpgrades: {}, communityBuffLevels: {} },
            skillEquipmentMap: kits,
        };
        await annotateRoomsReached({ rows: [row], baseSetup, evaluate, roomLevel, yieldFn: async () => {} });

        expect(row.rooms).toEqual({ affected: 1, total: 2 });
        const brewing = row.breakdownLines.find((l) => l.skillHrid === BREWING);
        const crafting = row.breakdownLines.find((l) => l.skillHrid === CRAFTING);
        expect(brewing).toMatchObject({ before: 0.5, after: 0.8, affected: true });
        expect(crafting).toMatchObject({ before: 0.5, after: 0.5, affected: false });
        expect(row.triesDelta).toBeCloseTo(1 / 0.8 - 1 / 0.5, 9);
    });

    test('one owned Necklace of Speed read at +0 and +5 in two kits is sold once, at +5', () => {
        // Worn, so it sits in characterItems at its slot
        held.items = [{ itemHrid: SPEED, enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/neck' }];
        const priced = [];
        const { cost, costDetail } = priceMergedAcquisition(
            [part(BREWING, 0), part(CRAFTING, 5)],
            { itemDetailMap },
            {
                price: (candidate) => {
                    priced.push(candidate.removedItems);
                    return 1000 - 100 * candidate.removedItems.length;
                },
                explain: () => ({}),
            }
        );

        expect(priced[0]).toEqual([{ hrid: SPEED, enhancementLevel: 5 }]);
        expect(cost).toBe(900);
        expect(costDetail.ownershipNotes).toEqual([
            'Necklace Of Speed read at +0 in brewing but you own one at +5; not credited twice',
        ]);
    });

    test("another player's pieces are credited as their kits report them, not matched to the live inventory", () => {
        // The live character owns one Speed necklace; the analysed teammate wears two different ones
        held.items = [{ itemHrid: SPEED, enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/neck' }];
        const priced = [];
        const { costDetail } = priceMergedAcquisition(
            [part(BREWING, 0), part(CRAFTING, 5)],
            { itemDetailMap },
            {
                isSelf: false,
                price: (candidate) => {
                    priced.push(candidate.removedItems);
                    return 1000;
                },
                explain: () => ({}),
            }
        );

        expect(priced[0]).toEqual([
            { hrid: SPEED, enhancementLevel: 0 },
            { hrid: SPEED, enhancementLevel: 5 },
        ]);
        expect(costDetail.ownershipNotes).toBeUndefined();
    });

    test('two copies owned at the two levels the kits read are both sold', () => {
        held.items = [
            { itemHrid: SPEED, enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/neck' },
            { itemHrid: SPEED, enhancementLevel: 0, count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        const priced = [];
        const { costDetail } = priceMergedAcquisition(
            [part(BREWING, 0), part(CRAFTING, 5)],
            { itemDetailMap },
            {
                price: (candidate) => {
                    priced.push(candidate.removedItems);
                    return 1000;
                },
                explain: () => ({}),
            }
        );

        expect(priced[0]).toEqual([
            { hrid: SPEED, enhancementLevel: 5 },
            { hrid: SPEED, enhancementLevel: 0 },
        ]);
        expect(costDetail.ownershipNotes).toBeUndefined();
    });

    test('a freed piece with no sale price is flagged on its merged credit line, not shown as 0 back', () => {
        const NOSALE = '/items/unsellable_ring';
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === NOSALE
                ? { price: null, custom: false, missing: true, estimated: false }
                : { price: 100, custom: false, missing: false, estimated: false }
        );
        const enhance = {
            candidate: { skillKey: BREWING, type: 'enhancement', currentHrid: PHILO, currentLevel: 3, upgradeLevel: 5 },
            cost: 500,
            costDetail: { buys: [], credits: [], gross: 500, credit: 0, net: 500, unpriced: [] },
        };
        const freeing = {
            candidate: {
                skillKey: CRAFTING,
                type: 'skilling_gear',
                currentHrid: NOSALE,
                currentLevel: 0,
                upgradeHrid: PHILO,
                upgradeLevel: 5,
                removedItems: [
                    { hrid: NOSALE, enhancementLevel: 0 },
                    { hrid: SPEED, enhancementLevel: 5 },
                ],
            },
            cost: null,
            costDetail: null,
        };
        const { costDetail } = priceMergedAcquisition(
            [enhance, freeing],
            { itemDetailMap },
            {
                // Each priced piece sold takes 100 off the purchase; the unsellable ring takes nothing off
                price: (candidate) =>
                    1000 - 100 * (candidate.removedItems || []).filter((i) => i.hrid === SPEED).length,
                explain: () => ({}),
            }
        );

        const ring = costDetail.credits.find((line) => line.hrid === NOSALE);
        const speed = costDetail.credits.find((line) => line.hrid === SPEED);
        expect(ring).toMatchObject({ price: 0, noSalePrice: true });
        expect(speed.noSalePrice).toBeUndefined();
    });

    test('an unsellable piece listed last keeps the remainder as a real credit and is not flagged', () => {
        const NOSALE = '/items/unsellable_ring';
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === NOSALE
                ? { price: null, custom: false, missing: true, estimated: false }
                : { price: 100, custom: false, missing: false, estimated: false }
        );
        const enhance = {
            candidate: { skillKey: BREWING, type: 'enhancement', currentHrid: PHILO, currentLevel: 3, upgradeLevel: 5 },
            cost: 500,
            costDetail: { buys: [], credits: [], gross: 500, credit: 0, net: 500, unpriced: [] },
        };
        const freeing = {
            candidate: {
                skillKey: CRAFTING,
                type: 'skilling_gear',
                currentHrid: SPEED,
                currentLevel: 5,
                upgradeHrid: PHILO,
                upgradeLevel: 5,
                removedItems: [
                    { hrid: SPEED, enhancementLevel: 5 },
                    { hrid: NOSALE, enhancementLevel: 0 },
                ],
            },
            cost: null,
            costDetail: null,
        };
        const { costDetail } = priceMergedAcquisition(
            [enhance, freeing],
            { itemDetailMap },
            {
                // The purchase falls 130 for the pair but only 100 for the ring-free piece: the last line takes 30
                price: (candidate) =>
                    1000 -
                    (candidate.removedItems?.length === 2
                        ? 130
                        : 100 * (candidate.removedItems || []).filter((i) => i.hrid === SPEED).length),
                explain: () => ({}),
            }
        );

        const ring = costDetail.credits.find((line) => line.hrid === NOSALE);
        expect(ring.price).toBe(30);
        expect(ring.noSalePrice).toBeUndefined();
    });
});

describe('ability order candidates', () => {
    const A = '/abilities/a';
    const B = '/abilities/b';
    const C = '/abilities/c';
    const D = '/abilities/d';
    const AURA = '/abilities/aura';
    const orderGameData = (zero = []) => ({
        ...buildGameData(),
        abilityDetailMap: Object.fromEntries(
            [AURA, A, B, C, D].map((hrid) => [
                hrid,
                {
                    name: `Name ${hrid.split('/').pop().toUpperCase()}`,
                    isSpecialAbility: hrid === AURA,
                    cooldownDuration: zero.includes(hrid) ? 0 : 10e9,
                },
            ])
        ),
    });
    const loadout = (hrids) => ({
        hrid: 'player1',
        equipment: {},
        drinks: [],
        abilities: hrids.map((hrid, i) => ({
            hrid,
            level: 10 + i,
            triggers: hrid === B ? [{ marker: 'b-trigger' }] : null,
        })),
    });
    const orderOf = (dto) => dto.abilities.slice(1).map((ability) => ability.hrid);

    test('every other order of four ordinary abilities, special slot fixed, current order excluded', () => {
        const candidates = generateCandidates(loadout([AURA, A, B, C, D]), orderGameData(), 'ability_order');
        expect(candidates).toHaveLength(23);
        expect(candidates.every((c) => c.type === 'ability_order' && c.cost === 0)).toBe(true);
        expect(candidates.some((c) => c.order.join('|') === [A, B, C, D].join('|'))).toBe(false);
        expect(new Set(candidates.map((c) => c.description)).size).toBe(23);
        const keys = candidates.map(candidateAssignmentKey);
        expect(new Set(keys).size).toBe(keys.length);
    });

    test('names the order with the game ability names', () => {
        const [first] = generateCandidates(loadout([AURA, A, B]), orderGameData(), 'ability_order');
        expect(first.description).toBe('Order: Name B → Name A');
    });

    test('abilities with no cooldown stay last', () => {
        const candidates = generateCandidates(loadout([AURA, A, B, C, D]), orderGameData([D]), 'ability_order');
        // 3 cooling abilities in 6 orders, D fixed last, minus the current one
        expect(candidates).toHaveLength(5);
        expect(candidates.every((c) => c.order[3] === D)).toBe(true);
    });

    test('nothing to reorder with fewer than two ordinary abilities', () => {
        expect(generateCandidates(loadout([AURA, A]), orderGameData(), 'ability_order')).toEqual([]);
    });

    test('applying an order keeps the special slot, levels and triggers', () => {
        const candidates = generateCandidates(loadout([AURA, A, B, C]), orderGameData(), 'ability_order');
        const target = candidates.find((c) => c.order.join('|') === [C, B, A].join('|'));
        const dto = applyCandidateToDTO(loadout([AURA, A, B, C]), target);
        expect(dto.abilities[0].hrid).toBe(AURA);
        expect(orderOf(dto)).toEqual([C, B, A]);
        expect(dto.abilities.find((a) => a.hrid === B)).toMatchObject({
            level: 12,
            triggers: [{ marker: 'b-trigger' }],
        });
    });

    test('costs nothing and carries no purchase', () => {
        const [candidate] = generateCandidates(loadout([AURA, A, B]), orderGameData(), 'ability_order');
        expect(calculateUpgradeCost(candidate, orderGameData())).toBe(0);
        expect(candidate.noPurchase).toBe(true);
    });

    test('an order conflicts with swapping out or filling around the abilities it names, not with levelling them', () => {
        const [order] = generateCandidates(loadout([AURA, A, B]), orderGameData(), 'ability_order');
        const shares = (x, y) => conflictKeys(x).some((key) => conflictKeys(y).includes(key));
        const levelA = { type: 'ability_level', slot: 'ability_1', replacesHrid: A, upgradeHrid: A };
        const swapOutA = { type: 'ability_swap', slot: 'ability_1', replacesHrid: A, upgradeHrid: '/abilities/other' };
        const fill = { type: 'ability_swap', slot: 'ability_3', fillsFreeSlot: true, upgradeHrid: '/abilities/other' };
        expect(shares(order, levelA)).toBe(false);
        expect(shares(order, swapOutA)).toBe(true);
        expect(shares(order, fill)).toBe(true);
    });

    test('an analysis simulates each order and ranks the better one', async () => {
        buildGameDataPayload.mockReturnValue(orderGameData());
        calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
        runSimulation.mockReset();
        runSimulation.mockImplementation(async ({ playerDTOs }) => {
            const order = playerDTOs[0].abilities.slice(1).map((ability) => ability.hrid);
            // Casting C first is the good order
            const damage = order[0] === C ? 2000 : 1000;
            return {
                simulatedTime: 3600 * 1e9,
                encounters: 100,
                deaths: { player1: 0 },
                totalDamageDealt: { player1: damage },
                experienceGained: { player1: { attack: 1000 } },
            };
        });
        const progress = [];
        const { results } = await runUpgradeAnalysis(
            {
                playerDTOs: [loadout([AURA, A, B, C])],
                playerIndex: 0,
                zoneHrid: '/actions/combat/zone',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeModes: ['ability_order'],
            },
            (update) => progress.push(update)
        );

        // 6 orders, the current one is the baseline
        expect(results).toHaveLength(5);
        // baseline + one sim per order
        expect(runSimulation).toHaveBeenCalledTimes(6);
        expect(progress[0].total).toBe(6);
        expect(results.every((r) => r.cost === 0)).toBe(true);
        const best = [...results].sort((x, y) => (y.deltas.dps ?? 0) - (x.deltas.dps ?? 0))[0];
        expect(best.candidate.order[0]).toBe(C);
        expect(best.deltas.dps).toBeGreaterThan(0);
        expect(results.filter((r) => r.candidate.order[0] !== C).every((r) => (r.deltas.dps ?? 0) <= 0)).toBe(true);
    });
});

describe('the verify engine applies a candidate exactly as the analysis simulated it', () => {
    // The analysis applies each candidate inline in runUpgradeAnalysis; verify uses applyCandidateToDTO. If the two
    // ever differ, a verify re-measures a different change from the one the table ranked.
    const SMACK = '/abilities/smack';
    const FIREBALL = '/abilities/fireball';
    const SPIRIT = '/abilities/spirit_aura';
    const STRIKE = '/abilities/water_strike';
    const GUARD = '/abilities/guard_aura';
    const COFFEE = '/items/coffee';
    const TWO_HAND = '/equipment_types/two_hand';

    const loadout = () => ({
        hrid: 'player1',
        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 3 } },
        abilities: [
            null,
            { hrid: SMACK, level: 10, triggers: [{ value: 30 }] },
            { hrid: FIREBALL, level: 7, triggers: null },
            null,
            null,
        ],
        drinks: [null, null, null],
        houseRooms: { '/house_rooms/dojo': 2 },
        scrollBuffs: [],
        guildShrineLevels: {},
        attackLevel: 40,
    });

    const candidates = () => [
        // Equipment
        {
            slot: MAIN_HAND,
            currentHrid: '/items/fine_sword',
            currentLevel: 3,
            upgradeHrid: '/items/regal_sword_refined',
            upgradeLevel: 10,
            description: 'Fine Sword +3 → Regal Sword (R) +10',
            type: 'tier',
        },
        // Ability level
        {
            slot: 'ability_1',
            currentHrid: SMACK,
            currentLevel: 10,
            upgradeHrid: SMACK,
            upgradeLevel: 15,
            description: 'Smack Lv10 → Lv15',
            type: 'ability_level',
        },
        // Ability swap in place of a named ability, at that ability's level
        {
            slot: 'ability_2',
            currentHrid: FIREBALL,
            currentLevel: 7,
            upgradeHrid: STRIKE,
            upgradeLevel: 7,
            replacesHrid: FIREBALL,
            description: 'Fireball → Water Strike (Lv7)',
            type: 'ability_swap',
        },
        // Ability swap into the free ordinary slot, and into the free special slot
        {
            slot: 'ability_3',
            fillsFreeSlot: true,
            currentHrid: GUARD,
            currentLevel: 0,
            upgradeHrid: STRIKE,
            upgradeLevel: 1,
            description: 'Empty slot → Water Strike (Lv1)',
            type: 'ability_swap',
        },
        {
            slot: 'ability_0',
            fillsFreeSlot: true,
            currentHrid: SPIRIT,
            currentLevel: 0,
            upgradeHrid: SPIRIT,
            upgradeLevel: 1,
            description: 'Empty slot → Spirit Aura (Lv1)',
            type: 'ability_swap',
        },
        // Ability order (a hand-checked re-ordering)
        {
            type: 'ability_order',
            slot: 'ability_1',
            checkedAbility: true,
            abilityOrder: true,
            checkedAbilityKey: 'ability_order',
            order: [FIREBALL, SMACK],
            currentHrid: null,
            currentLevel: 0,
            upgradeHrid: '/abilities/__order__',
            upgradeLevel: 0,
            description: 'Order: Fireball → Smack',
            cost: 0,
            noPurchase: true,
        },
        // House, shrine, drink, scroll, community buff, combat level, cross-slot
        {
            type: 'house',
            slot: 'house|/house_rooms/dojo',
            roomHrid: '/house_rooms/dojo',
            currentLevel: 2,
            upgradeLevel: 3,
            description: 'Dojo 2 → 3',
        },
        {
            type: 'guild_shrine',
            slot: 'guild_shrine|/guild_buffs/x',
            buffHrid: '/guild_buffs/x',
            currentLevel: 1,
            upgradeLevel: 2,
            description: 'Shrine X 1 → 2',
        },
        {
            type: 'drink',
            slot: 'drink_1',
            drinkIndex: 1,
            upgradeHrid: COFFEE,
            upgradeLevel: 0,
            triggers: [{ value: 5 }],
            description: 'Add Coffee',
        },
        {
            type: 'scroll',
            slot: 'scroll|/buff_types/x',
            buffTypeHrid: '/buff_types/x',
            enable: true,
            upgradeHrid: '/items/scroll_x',
            upgradeLevel: 0,
            description: 'Scroll X on',
        },
        {
            type: 'combat_level',
            slot: 'combat_level|attackLevel',
            skillKey: 'attackLevel',
            currentLevel: 40,
            upgradeLevel: 45,
            levelBoost: 5,
            description: 'Attack 40 → 45',
        },
        {
            type: 'cross_slot',
            slot: TWO_HAND,
            clearedSlots: [MAIN_HAND],
            addedSlots: { [TWO_HAND]: { hrid: '/items/great_sword', enhancementLevel: 0 } },
            currentHrid: '/items/fine_sword',
            currentLevel: 3,
            upgradeHrid: '/items/great_sword',
            upgradeLevel: 0,
            description: 'Fine Sword → Great Sword',
        },
    ];

    test('every candidate type the Combat table emits gets the same DTO from both', async () => {
        const gameData = {
            ...buildGameData(),
            abilityDetailMap: {},
            houseRoomDetailMap: {},
        };
        buildGameDataPayload.mockReturnValue(gameData);
        calculateSimRevenue.mockReturnValue({ netPerHour: 0 });
        resolveItemPrice.mockImplementation(() => ({ price: 1000 }));
        getItemPrices.mockReturnValue({ ask: 2000, bid: 1500 });
        const sims = [];
        runSimulation.mockClear();
        runSimulation.mockImplementation(async (params) => {
            sims.push(JSON.stringify(params.playerDTOs[0]));
            return {
                simulatedTime: 3600 * 1e9,
                encounters: 100,
                deaths: { player1: 0 },
                totalDamageDealt: { player1: 1000 },
                experienceGained: { player1: { attack: 1000 } },
            };
        });
        const player = loadout();
        const { results } = await runUpgradeAnalysis({
            playerDTOs: [player],
            playerIndex: 0,
            zoneHrid: '/actions/combat/zone',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeModes: ['community_buff'],
            extraCandidates: candidates(),
        });

        const types = new Set(results.map((r) => r.candidate.type));
        for (const t of [
            'tier',
            'ability_level',
            'ability_swap',
            'ability_order',
            'house',
            'guild_shrine',
            'drink',
            'scroll',
            'combat_level',
            'cross_slot',
            'community_buff',
        ]) {
            expect(types, `no row for ${t}`).toContain(t);
        }
        expect(results.filter((r) => r.candidate.fillsFreeSlot)).toHaveLength(2);

        const pool = new Map();
        for (const json of sims) pool.set(json, (pool.get(json) || 0) + 1);
        for (const row of results) {
            const expected = JSON.stringify(applyCandidateToDTO(player, row.candidate));
            const left = pool.get(expected) || 0;
            expect(left, `verify would simulate a different DTO for "${row.candidate.description}"`).toBeGreaterThan(0);
            pool.set(expected, left - 1);
        }
    });
});

describe('one price snapshot per analysis (#544)', () => {
    /** The unit price the market answers with right now; tests move it between reads */
    const market = { price: 100 };

    /** Ten identical drops an hour, valued through the snapshot when one is handed in */
    function priceDrops() {
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockImplementation((_result, _gameData, _hrid, _hours, { priceCache } = {}) => {
            let unit = market.price;
            if (priceCache instanceof Map) {
                if (!priceCache.has('drop')) priceCache.set('drop', market.price);
                unit = priceCache.get('drop');
            }
            return { netPerHour: unit * 10, revenuePerHour: unit * 10, costPerHour: 0 };
        });
    }

    const sameFight = () => ({
        simulatedTime: 3.6e12,
        experienceGained: {},
        deaths: {},
        encounters: 1000,
        totalDamageDealt: {},
    });

    function setup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeMode: 'equipment',
        };
    }

    beforeEach(() => {
        market.price = 100;
        priceDrops();
        runSimulation.mockReset();
    });

    test('a price that moves while the candidates run is not counted as their profit gain', async () => {
        // Every simulation lands after the market has moved again; the fights themselves are identical
        runSimulation.mockImplementation(async () => {
            market.price += 20;
            return sameFight();
        });

        const analysis = await runUpgradeAnalysis(setup(), null, {});

        expect(analysis.results.length).toBeGreaterThan(0);
        for (const row of analysis.results) {
            expect(row.metrics.profitPerHour).toBe(analysis.baseline.profitPerHour);
            expect(row.deltas.profit).toBe(0);
        }
        expect(analysis.context.priceCache).toBeInstanceOf(Map);
    });

    test("confirming a basket after a price change values it on the analysis' snapshot", async () => {
        runSimulation.mockImplementation(async () => sameFight());
        const analysis = await runUpgradeAnalysis(setup(), null, {});
        const pick = analysis.results[0];

        market.price = 120;
        const outcome = await confirmUpgradeBudgetPlan([pick], analysis.context);

        expect(outcome.ok).toBe(true);
        expect(outcome.deltas.profit).toBe(0);
        expect(outcome.economics.profitGainPerHour).toBe(0);
    });

    test('a context whose snapshot was lost to storage revalues both sides on one fresh basis', async () => {
        runSimulation.mockImplementation(async () => sameFight());
        const analysis = await runUpgradeAnalysis(setup(), null, {});
        const pick = analysis.results[0];
        // A JSON round trip (a sync) turns the Map into a plain object
        const restored = { ...analysis.context, priceCache: {} };

        market.price = 120;
        const outcome = await confirmUpgradeBudgetPlan([pick], restored);

        expect(outcome.ok).toBe(true);
        expect(outcome.deltas.profit).toBe(0);
        expect(outcome.economics.profitGainPerHour).toBe(0);
        // The revalued baseline comes back, so a reader shows the gain on the same basis
        expect(outcome.baseline.profitPerHour).toBe(1200);
    });

    test('a real change in what the fight earns still shows, on the one basis', async () => {
        let call = 0;
        runSimulation.mockImplementation(async () => {
            call++;
            market.price += 20;
            return call === 1 ? sameFight() : { ...sameFight(), richer: true };
        });
        calculateSimRevenue.mockImplementation((result, _g, _h, _hrs, { priceCache } = {}) => {
            let unit = market.price;
            if (priceCache instanceof Map) {
                if (!priceCache.has('drop')) priceCache.set('drop', market.price);
                unit = priceCache.get('drop');
            }
            const drops = result.richer ? 12 : 10;
            return { netPerHour: unit * drops, revenuePerHour: unit * drops, costPerHour: 0 };
        });

        const analysis = await runUpgradeAnalysis(setup(), null, {});

        expect(analysis.results[0].deltas.profit).toBeCloseTo(20);
    });
});

describe('profit is taxed as the analysed player pays it', () => {
    const fight = () => ({
        simulatedTime: 3.6e12,
        experienceGained: {},
        deaths: {},
        encounters: 100,
        totalDamageDealt: {},
    });

    /** `calculateSimRevenue`'s options, one entry per call */
    const optionsSeen = () => calculateSimRevenue.mock.calls.map((call) => call[4]);

    function setup(dtoOver = {}, selfHrid = '/players/live') {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/target',
                    ...dtoOver,
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeMode: 'equipment',
            selfHrid,
        };
    }

    beforeEach(() => {
        runSimulation.mockReset();
        runSimulation.mockImplementation(async () => fight());
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
    });

    test('an Iron Cow profile analyzed from a market character: every pricing is untaxed, the basket too', async () => {
        const analysis = await runUpgradeAnalysis(setup({ gameMode: '/game_mode/ironcow' }), null, {});
        expect(analysis.results.length).toBeGreaterThan(0);
        expect(optionsSeen().length).toBeGreaterThan(1);
        for (const options of optionsSeen()) expect(options.saleTaxRate).toBe(0);

        calculateSimRevenue.mockClear();
        const outcome = await confirmUpgradeBudgetPlan([analysis.results[0]], analysis.context);
        expect(outcome.ok).toBe(true);
        expect(optionsSeen()).toHaveLength(2);
        for (const options of optionsSeen()) expect(options.saleTaxRate).toBe(0);
    });

    test('a market profile analyzed from an Iron Cow character: every pricing is taxed', async () => {
        const analysis = await runUpgradeAnalysis(setup({ gameMode: '/game_mode/standard' }), null, {});
        expect(optionsSeen().length).toBeGreaterThan(1);
        for (const options of optionsSeen()) expect(options.saleTaxRate).toBe(MARKET_TAX);

        calculateSimRevenue.mockClear();
        await confirmUpgradeBudgetPlan([analysis.results[0]], analysis.context);
        for (const options of optionsSeen()) expect(options.saleTaxRate).toBe(MARKET_TAX);
    });

    test('the price snapshot is taken under the keys the rate of whoever is analysed reads', async () => {
        seedSimPriceCache.mockClear();
        await runUpgradeAnalysis(setup({ gameMode: '/game_mode/ironcow' }), null, {});
        expect(seedSimPriceCache.mock.calls[0][2].saleTaxRate).toBe(0);

        seedSimPriceCache.mockClear();
        await runUpgradeAnalysis(setup({ hrid: '/players/live' }), null, {});
        expect('saleTaxRate' in seedSimPriceCache.mock.calls[0][2]).toBe(false);
    });

    test('the live character: no rate is passed, so the live tax and the existing cache keys stand', async () => {
        const analysis = await runUpgradeAnalysis(setup({ hrid: '/players/live' }), null, {});
        expect(optionsSeen().length).toBeGreaterThan(1);
        for (const options of optionsSeen()) expect('saleTaxRate' in options).toBe(false);

        calculateSimRevenue.mockClear();
        await confirmUpgradeBudgetPlan([analysis.results[0]], analysis.context);
        expect(optionsSeen()).toHaveLength(2);
        for (const options of optionsSeen()) expect('saleTaxRate' in options).toBe(false);
    });

    test('a context stored before the rate existed prices the basket at the live tax', async () => {
        const analysis = await runUpgradeAnalysis(setup({ hrid: '/players/live' }), null, {});
        const { saleTaxRate: _dropped, ...older } = analysis.context;
        calculateSimRevenue.mockClear();
        await confirmUpgradeBudgetPlan([analysis.results[0]], older);
        for (const options of optionsSeen()) expect('saleTaxRate' in options).toBe(false);
    });
});

describe('Stop keeps the candidates that finished (#540)', () => {
    const fight = () => ({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 100 });

    function setup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeMode: 'equipment',
        };
    }

    /** Baseline and the first candidate finish; Stop then rejects every simulation still running */
    function stopAfterOneCandidate(stop) {
        let call = 0;
        runSimulation.mockReset();
        runSimulation.mockImplementation(() => {
            call++;
            if (call <= 2) return Promise.resolve(fight());
            return new Promise((_resolve, reject) =>
                setTimeout(() => {
                    stop();
                    reject(new Error('Cancelled'));
                }, 0)
            );
        });
    }

    test('a run stopped mid-way returns the candidate already measured instead of failing', async () => {
        const state = { aborted: false };
        stopAfterOneCandidate(() => (state.aborted = true));

        const analysis = await runUpgradeAnalysis(setup(), null, { abortSignal: () => state.aborted });

        expect(analysis.baseline).toBeTruthy();
        expect(analysis.results).toHaveLength(1);
        expect(analysis.context).toBeTruthy();
    });

    test("a cancel that is not this run's Stop is still a failure", async () => {
        // Another simulator cancelled the workers; this analysis was never stopped
        stopAfterOneCandidate(() => {});

        await expect(runUpgradeAnalysis(setup(), null, { abortSignal: () => false })).rejects.toThrow('Cancelled');
    });

    test('Stop during the baseline is a stopped run with nothing measured, not a failure', async () => {
        const state = { aborted: false };
        runSimulation.mockReset();
        runSimulation.mockImplementation(() => {
            state.aborted = true;
            return Promise.reject(new Error('Cancelled'));
        });

        const analysis = await runUpgradeAnalysis(setup(), null, { abortSignal: () => state.aborted });

        expect(analysis).toEqual({ baseline: null, results: [] });
        expect(runSimulation).toHaveBeenCalledTimes(1);
    });

    test('a worker that genuinely fails still fails the run', async () => {
        let call = 0;
        runSimulation.mockReset();
        runSimulation.mockImplementation(async () => {
            call++;
            if (call === 2) throw new Error('worker died');
            return fight();
        });

        await expect(runUpgradeAnalysis(setup(), null, { abortSignal: () => false })).rejects.toThrow('worker died');
    });
});

describe('profit significance is judged in gold against the gross scale (#541)', () => {
    function setup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeMode: 'equipment',
        };
    }

    /** Baseline earns `base`, every candidate `upgraded`; both {revenue, cost} per hour over 1,000 encounters */
    function runWith(base, upgraded) {
        let call = 0;
        runSimulation.mockReset();
        runSimulation.mockImplementation(async () => {
            call++;
            return { simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 1000, first: call === 1 };
        });
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockImplementation((result) => {
            const side = result.first ? base : upgraded;
            return { revenuePerHour: side.revenue, costPerHour: side.cost, netPerHour: side.revenue - side.cost };
        });
    }

    test('a 500/hr gain on a near break-even fight is within the noise, however large its percent of net', async () => {
        runWith({ revenue: 50_000, cost: 49_990 }, { revenue: 50_500, cost: 49_990 });

        const { results } = await runUpgradeAnalysis(setup(), null, {});

        expect(results[0].deltas.profit).toBeCloseTo(5000);
        expect(results[0].significantBy.profit).toBe(false);
    });

    test('the same near break-even fight still recognizes a gain well outside the gross error', async () => {
        runWith({ revenue: 50_000, cost: 49_990 }, { revenue: 60_000, cost: 49_990 });

        const { results } = await runUpgradeAnalysis(setup(), null, {});

        expect(results[0].significantBy.profit).toBe(true);
    });

    test('a negative or exactly zero net baseline is judged on the same gross scale', async () => {
        runWith({ revenue: 50_000, cost: 50_000 }, { revenue: 50_500, cost: 50_000 });
        expect((await runUpgradeAnalysis(setup(), null, {})).results[0].significantBy.profit).toBe(false);

        runWith({ revenue: 49_990, cost: 50_000 }, { revenue: 50_490, cost: 50_000 });
        expect((await runUpgradeAnalysis(setup(), null, {})).results[0].significantBy.profit).toBe(false);
    });

    test('the other axes keep their percentage rule', () => {
        const noise = { dps: 1, profit: 4.47 };
        const verdict = significantDeltas({ dps: 5, profit: 5000 }, noise, {
            baseline: { profitPerHour: 10, revenuePerHour: 50_000, costPerHour: 49_990 },
            upgraded: { profitPerHour: 510 },
        });

        expect(verdict.dps).toBe(true);
        expect(verdict.profit).toBe(false);
    });
});

describe('a resale credits what the sale pays after the market tax (#539)', () => {
    const BODY = '/equipment_types/body';
    const LEGS = '/equipment_types/legs';
    const gameData = () => ({
        itemDetailMap: {
            '/items/cheese_sword': { name: 'Cheese Sword', isTradable: true, equipmentDetail: { type: MAIN_HAND } },
            '/items/verdant_sword': { name: 'Verdant Sword', isTradable: true, equipmentDetail: { type: MAIN_HAND } },
            '/items/fire_top': { name: 'Fire Top', isTradable: true, equipmentDetail: { type: BODY } },
            '/items/fire_bottoms': { name: 'Fire Bottoms', isTradable: true, equipmentDetail: { type: LEGS } },
            '/items/nature_top': { name: 'Nature Top', isTradable: true, equipmentDetail: { type: BODY } },
            '/items/nature_bottoms': { name: 'Nature Bottoms', isTradable: true, equipmentDetail: { type: LEGS } },
        },
    });
    const enhance = {
        type: 'enhancement',
        slot: MAIN_HAND,
        currentHrid: '/items/cheese_sword',
        currentLevel: 7,
        upgradeHrid: '/items/cheese_sword',
        upgradeLevel: 10,
    };

    beforeEach(() => {
        saleTax.ironCow = false;
        // No mirror quote, so the ordinary market route is the one priced; enhanced levels read the book
        resolveItemPrice.mockImplementation(conservativeBook({ price: null }));
    });

    afterEach(() => {
        saleTax.ironCow = false;
    });

    test('an enhancement whose bid equals the ask costs the 4M tax, not nothing', () => {
        getItemPrices.mockReturnValue({ ask: 100_000_000, bid: 100_000_000 });

        const cost = calculateUpgradeCost(enhance, gameData());
        const detail = explainUpgradeCost(enhance, gameData());

        expect(cost).toBe(4_000_000);
        expect(detail).toMatchObject({ gross: 100_000_000, credit: 96_000_000, net: 4_000_000, creditCapped: false });
    });

    test('and a budget below the tax cannot buy it', () => {
        getItemPrices.mockReturnValue({ ask: 100_000_000, bid: 100_000_000 });
        const cost = calculateUpgradeCost(enhance, gameData());

        const plan = planWithinBudget([{ candidate: enhance, cost, attemptsDelta: -1 }], 3_999_999);

        expect(plan.picks).toHaveLength(0);
    });

    test('a tier swap nets the replaced piece after tax', () => {
        resolveItemPrice.mockImplementation((hrid, { side }) =>
            side === 'sell' ? { price: 100_000_000 } : { price: hrid === '/items/verdant_sword' ? 120_000_000 : null }
        );
        getItemPrices.mockReturnValue({ ask: 120_000_000, bid: 100_000_000 });
        const swap = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/cheese_sword',
            currentLevel: 7,
            upgradeHrid: '/items/verdant_sword',
            upgradeLevel: 7,
        };

        expect(calculateUpgradeCost(swap, gameData())).toBe(24_000_000);
        expect(explainUpgradeCost(swap, gameData())).toMatchObject({ credit: 96_000_000, net: 24_000_000 });
    });

    test('a two-piece cross-slot swap nets each piece after tax', () => {
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({
            price: side === 'sell' ? 10_000_000 : 30_000_000,
        }));
        getItemPrices.mockReturnValue({ ask: 30_000_000, bid: 10_000_000 });
        const swap = {
            type: 'cross_slot',
            addedSlots: {
                [BODY]: { hrid: '/items/fire_top', enhancementLevel: 0 },
                [LEGS]: { hrid: '/items/fire_bottoms', enhancementLevel: 0 },
            },
            removedItems: [
                { hrid: '/items/nature_top', enhancementLevel: 0 },
                { hrid: '/items/nature_bottoms', enhancementLevel: 0 },
            ],
        };

        const cost = calculateUpgradeCost(swap, gameData());
        expect(cost).toBe(60_000_000 - 2 * 9_600_000);
        expect(explainUpgradeCost(swap, gameData()).net).toBe(cost);
    });

    test('a fractional payout is floored to whole coins, as the game pays a sale', () => {
        resolveItemPrice.mockImplementation((hrid, { side }) =>
            side === 'sell' ? { price: 1_001 } : { price: hrid === '/items/verdant_sword' ? 5_000 : null }
        );
        getItemPrices.mockReturnValue(null);
        const swap = {
            type: 'tier',
            slot: MAIN_HAND,
            currentHrid: '/items/cheese_sword',
            currentLevel: 0,
            upgradeHrid: '/items/verdant_sword',
            upgradeLevel: 0,
        };

        // 1,001 × 0.96 = 960.96 → 960
        expect(calculateUpgradeCost(swap, gameData())).toBe(5_000 - 960);
    });

    test('an Iron Cow character pays no market tax, so its resale is credited whole', () => {
        saleTax.ironCow = true;
        getItemPrices.mockReturnValue({ ask: 100_000_000, bid: 90_000_000 });

        expect(calculateUpgradeCost(enhance, gameData())).toBe(10_000_000);
    });

    test('an unlisted target or current level with no sweep to fall back on is unpriced, never free', () => {
        // The bench sweep has a material nobody prices (the suite default), so it cannot stand in either
        getItemPrices.mockImplementation((_hrid, level) =>
            level === 10 ? { ask: null, bid: 90_000_000 } : { ask: 80_000_000, bid: 70_000_000 }
        );
        expect(calculateUpgradeCost(enhance, gameData())).toBeNull();
        expect(explainUpgradeCost(enhance, gameData()).net).toBeNull();

        getItemPrices.mockImplementation((_hrid, level) =>
            level === 10 ? { ask: 100_000_000, bid: 90_000_000 } : { ask: 80_000_000, bid: null }
        );
        expect(calculateUpgradeCost(enhance, gameData())).toBeNull();
        expect(explainUpgradeCost(enhance, gameData()).net).toBeNull();
    });

    test('the outlier cap is weighed against the after-tax proceeds', () => {
        // 104M bid pays 99.84M: under the 100M ask, so an ordinary trade, not a capped outlier
        getItemPrices.mockImplementation((_hrid, level) =>
            level === 10 ? { ask: 100_000_000, bid: 1 } : { ask: 200_000_000, bid: 104_000_000 }
        );

        const detail = explainUpgradeCost(enhance, gameData());

        expect(detail.creditCapped).toBe(false);
        expect(detail.net).toBe(160_000);
        expect(calculateUpgradeCost(enhance, gameData())).toBe(160_000);
    });
});

describe('a budget fits new coffees into distinct free drink slots (#542)', () => {
    const families = ['speed', 'lucky', 'wisdom', 'power'];

    function drinkGameData() {
        const coffee = (family, itemLevel, prefix = '') => [
            `/items/${prefix}${family}_coffee`,
            {
                name: `${prefix ? 'Super ' : ''}${family} coffee`,
                itemLevel,
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    hitpointRestore: 0,
                    manapointRestore: 0,
                    cooldownDuration: 300,
                    buffs: [{ uniqueHrid: `/buff_uniques/${family}_coffee`, typeHrid: '/buff_types/damage' }],
                    defaultCombatTriggers: [{ dependencyHrid: '/combat_trigger_dependencies/self' }],
                },
            },
        ];
        return {
            itemDetailMap: Object.fromEntries([
                ...families.map((family) => coffee(family, 20)),
                coffee('power', 50, 'super_'),
            ]),
        };
    }

    const fight = () => ({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 10 });

    /** Rows shaped like analysis results: every coffee helps, a little more each, and costs nothing */
    const rowsFor = (candidates) =>
        candidates.map((candidate, index) => ({
            candidate,
            cost: 0,
            attemptsDelta: -(10 + index),
            significant: true,
        }));

    function context(gameData, drinks) {
        return {
            gameData,
            playerDTOs: [{ hrid: '/players/me', equipment: FULL_POUCH, drinks }],
            playerIndex: 0,
            playerHrid: '/players/me',
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            seed: 1,
            baselineResult: fight(),
            baseline: { dps: 100, xpPerHour: 0, profitPerHour: 0, deathsPerHour: 0, encountersPerHour: 10 },
        };
    }

    beforeEach(() => {
        runSimulation.mockReset();
        runSimulation.mockResolvedValue(fight());
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
    });

    const simulatedDrinks = () => runSimulation.mock.calls.at(-1)[0].playerDTOs[0].drinks.map((d) => d?.hrid ?? null);

    test('an empty bar takes three of four families across five tier choices, and the run wears all three', async () => {
        const gameData = drinkGameData();
        const drinks = [null, null, null];
        const candidates = generateDrinkCandidates({ equipment: FULL_POUCH, drinks }, gameData).filter(
            (c) => !c.currentHrid
        );
        expect(candidates).toHaveLength(5);

        const plan = planWithinBudget(rowsFor(candidates), 100);
        expect(plan.picks).toHaveLength(3);
        expect(plan.skipped.map((s) => s.reason)).toContain('no drink slot is left free for it');

        const outcome = await confirmUpgradeBudgetPlan(plan.picks, context(gameData, drinks));
        expect(outcome.ok).toBe(true);
        const worn = simulatedDrinks();
        for (const pick of plan.picks)
            expect(worn.filter((hrid) => hrid === pick.candidate.upgradeHrid)).toHaveLength(1);
    });

    test('two occupied slots leave room for exactly one, and the worn drinks stay', async () => {
        const gameData = drinkGameData();
        const drinks = [{ hrid: '/items/existing_0' }, { hrid: '/items/existing_1' }, null];
        const candidates = generateDrinkCandidates({ equipment: FULL_POUCH, drinks }, gameData);

        const plan = planWithinBudget(rowsFor(candidates), 100);
        expect(plan.picks).toHaveLength(1);

        const outcome = await confirmUpgradeBudgetPlan(plan.picks, context(gameData, drinks));
        expect(outcome.ok).toBe(true);
        expect(simulatedDrinks()).toEqual([
            '/items/existing_0',
            '/items/existing_1',
            plan.picks[0].candidate.upgradeHrid,
        ]);
    });

    test('a tier up of a worn family combines with additions without replacing anything else', async () => {
        const gameData = drinkGameData();
        const drinks = [null, { hrid: '/items/power_coffee' }, null];
        const candidates = generateDrinkCandidates({ equipment: FULL_POUCH, drinks }, gameData).filter(
            (c) => !c.currentHrid || c.buffFamily === '/buff_uniques/power_coffee'
        );
        const tierUp = candidates.find((c) => c.currentHrid === '/items/power_coffee');
        expect(tierUp.upgradeHrid).toBe('/items/super_power_coffee');

        const plan = planWithinBudget(rowsFor(candidates), 100);
        // The tier up plus two additions; a power addition is not offered beside the worn power family
        expect(plan.picks).toHaveLength(3);
        expect(plan.picks.map((p) => p.candidate)).toContain(tierUp);

        const outcome = await confirmUpgradeBudgetPlan(plan.picks, context(gameData, drinks));
        expect(outcome.ok).toBe(true);
        const worn = simulatedDrinks();
        expect(worn[1]).toBe('/items/super_power_coffee');
        for (const pick of plan.picks) expect(worn).toContain(pick.candidate.upgradeHrid);
    });

    test('a basket naming more new coffees than the bar holds is refused, not simulated short', async () => {
        const gameData = drinkGameData();
        const drinks = [{ hrid: '/items/existing_0' }, { hrid: '/items/existing_1' }, null];
        const picks = generateDrinkCandidates({ equipment: FULL_POUCH, drinks }, gameData)
            .filter((candidate) => candidate.upgradeHrid !== '/items/super_power_coffee')
            .map((candidate) => ({
                candidate,
                cost: 0,
            }));
        expect(picks.length).toBeGreaterThan(1);

        const outcome = await confirmUpgradeBudgetPlan(picks, context(gameData, drinks));

        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toMatch(/cannot fit on the drink bar/);
        expect(runSimulation).not.toHaveBeenCalled();
    });

    test('a second coffee of one family takes no slot and is not bought', () => {
        const addition = (name) => ({
            candidate: {
                type: 'drink',
                slot: 'drink_0',
                drinkIndex: 0,
                currentHrid: null,
                upgradeHrid: `/items/${name}`,
                buffFamily: '/buff_uniques/same_family',
                fillsFreeDrinkSlot: true,
                freeDrinkSlots: 3,
                description: `Add ${name}`,
            },
            cost: 0,
            attemptsDelta: -1,
            significant: true,
        });
        const plan = planWithinBudget([addition('a'), addition('a2')], 1000);
        expect(plan.picks.map((pick) => pick.candidate.description)).toEqual(['Add a']);
    });
});

describe('worn tradable +0 gear that nobody is bidding on brings nothing back', () => {
    const sword = (name) => ({ name, isTradable: true, equipmentDetail: { type: MAIN_HAND } });
    const gameData = {
        itemDetailMap: {
            '/items/cheese_sword': sword('Cheese Sword'),
            '/items/verdant_sword': sword('Verdant Sword'),
        },
    };
    const swap = {
        type: 'tier',
        slot: MAIN_HAND,
        currentHrid: '/items/cheese_sword',
        currentLevel: 0,
        upgradeHrid: '/items/verdant_sword',
        upgradeLevel: 0,
    };
    /** The sell side answers `sold` for the worn piece; the new sword costs `buy` */
    const price = (sold, book, buy = 1_400_000) => {
        saleTax.ironCow = false;
        resolveItemPrice.mockImplementation((hrid, { side }) =>
            side === 'sell' ? sold : { price: hrid === '/items/verdant_sword' ? buy : null }
        );
        getItemPrices.mockReturnValue(book);
    };

    test.each([
        ['its craft cost', { price: 809_400_000, estimated: true, production: true }, null],
        [
            'the official value on an empty book',
            { price: 809_400_000, estimated: true },
            { ask: 809_400_000, bid: 809_400_000, askEstimated: true, bidEstimated: true },
        ],
        ['an unfilled listing', { price: 809_400_000 }, { ask: 809_400_000, bid: null }],
    ])('with no bid, %s is not gold back', (_name, sold, book) => {
        price(sold, book);

        expect(calculateUpgradeCost(swap, gameData)).toBe(1_400_000);
        const detail = explainUpgradeCost(swap, gameData);
        expect(detail).toMatchObject({ credit: 0, net: 1_400_000 });
        expect(detail.credits).toEqual([expect.objectContaining({ price: 0, noSalePrice: true, noBuyers: true })]);
        expect(noBuyersSentence(detail)).toBe('No buyers for your +0 Cheese Sword, so nothing back.');
        expect(compactCostLines(detail, {})[0].text).toContain('no buyers for your +0, so nothing back');
    });

    test('a real bid is credited after tax as before', () => {
        price({ price: 1_000_000 }, { ask: 1_100_000, bid: 1_000_000 });

        expect(calculateUpgradeCost(swap, gameData)).toBe(1_400_000 - 960_000);
        expect(explainUpgradeCost(swap, gameData).credits[0].noBuyers).toBeUndefined();
    });

    test('a custom sell price still counts', () => {
        price({ price: 1_000_000, custom: true }, { ask: null, bid: null });
        expect(calculateUpgradeCost(swap, gameData)).toBe(1_400_000 - 960_000);
    });

    test('two copies taken off, a +0 with no buyers and a +5 with one, credit only the +5', () => {
        price({ price: 1_000_000 }, { ask: 1_100_000, bid: null });
        const detail = explainUpgradeCost(
            {
                ...swap,
                removedItems: [
                    { hrid: '/items/cheese_sword', enhancementLevel: 0 },
                    { hrid: '/items/cheese_sword', enhancementLevel: 5 },
                ],
            },
            gameData
        );
        expect(detail.credits.map((credit) => credit.price)).toEqual([0, 960_000]);
    });

    test('a purchase nothing prices stays unknown, never free', () => {
        price({ price: 809_400_000, estimated: true, production: true }, null, null);

        expect(calculateUpgradeCost(swap, gameData)).toBeNull();
        expect(explainUpgradeCost(swap, gameData).net).toBeNull();
    });

    test('buying the next level of the worn piece credits nothing for the +0', () => {
        price({ price: 1_000_000 }, { ask: 1_100_000, bid: null });
        getItemPrices.mockImplementation((_hrid, level) =>
            level === 0 ? { ask: 1_100_000, bid: null } : { ask: 3_000_000, bid: 2_000_000 }
        );
        resolveItemPrice.mockImplementation((_hrid, { side, enhancementLevel }) => ({
            price: side === 'sell' ? 1_000_000 : enhancementLevel ? 3_000_000 : 1_100_000,
        }));
        const detail = explainUpgradeCost(
            {
                type: 'enhancement',
                slot: MAIN_HAND,
                currentHrid: '/items/cheese_sword',
                currentLevel: 0,
                upgradeLevel: 5,
            },
            gameData
        );
        expect(detail.credit).toBe(0);
        expect(detail.credits).toEqual([expect.objectContaining({ price: 0, noBuyers: true })]);
    });
});

describe('pinned and excluded picks in a budget plan (#545)', () => {
    const gear = (name, over = {}) => ({
        candidate: {
            type: 'tier',
            slot: over.slot || `/equipment_types/${name}`,
            upgradeHrid: `/items/${name}`,
            description: name,
        },
        cost: over.cost ?? 100,
        attemptsDelta: over.attemptsDelta ?? -1,
        significant: true,
    });
    const drink = (name, over = {}) => ({
        candidate: {
            type: 'drink',
            slot: `drink_${name}`,
            upgradeHrid: `/items/${name}`,
            description: name,
            buffFamily: over.family || name,
            fillsFreeDrinkSlot: true,
            freeDrinkSlots: over.room ?? 2,
        },
        cost: over.cost ?? 100,
        attemptsDelta: over.attemptsDelta ?? -1,
        significant: true,
    });
    const names = (plan) => plan.picks.map((p) => p.candidate.description);

    test('a pinned pick is always in the basket, even a weak one, and its cost counts against the budget', () => {
        const weak = gear('weak', { cost: 400, attemptsDelta: -0.01 });
        const strong = gear('strong', { cost: 400, attemptsDelta: -5 });
        const plan = planWithinBudget([strong, weak], 500, { required: [candidateKey(weak)] });

        expect(names(plan)).toEqual(['weak']);
        expect(plan.picks[0].pinned).toBe(true);
        expect(plan.totalCost).toBe(400);
        expect(plan.skipped.find((s) => s.result === strong).reason).toBe('over budget');
        expect(plan.blocked).toBeNull();
    });

    test('the rest of the budget is filled around the pins', () => {
        const a = gear('a', { cost: 200 });
        const b = gear('b', { cost: 200 });
        const plan = planWithinBudget([a, b], 500, { required: [candidateKey(b)] });

        expect(names(plan)).toEqual(['b', 'a']);
        expect(plan.totalCost).toBe(400);
    });

    test('an excluded candidate is never chosen, and says why', () => {
        const best = gear('best', { attemptsDelta: -9 });
        const other = gear('other');
        const plan = planWithinBudget([best, other], 1000, { excluded: new Set([candidateKey(best)]) });

        expect(names(plan)).toEqual(['other']);
        expect(plan.skipped.find((s) => s.result === best).reason).toBe('excluded by you');
    });

    test('the pins alone over the budget block the plan with a reason and keep no half-plan', () => {
        const a = gear('a', { cost: 300 });
        const b = gear('b', { cost: 300 });
        const plan = planWithinBudget([a, b, gear('c')], 500, { required: [candidateKey(a), candidateKey(b)] });

        expect(plan.picks).toEqual([]);
        expect(plan.blocked.map((x) => x.kind)).toEqual(['over-budget']);
        expect(plan.blocked[0].reason).toContain('budget');
        expect(plan.required).toEqual([candidateKey(a), candidateKey(b)].sort());
    });

    test('two pins for one exclusive slot (the same ability) conflict', () => {
        const ability = (to) => ({
            candidate: {
                type: 'ability_level',
                slot: 'ability_1',
                upgradeHrid: '/abilities/berserk',
                upgradeLevel: to,
                description: `Berserk to ${to}`,
            },
            cost: 10,
            attemptsDelta: -1,
            significant: true,
        });
        const a = ability(70);
        const b = ability(75);
        const plan = planWithinBudget([a, b], 1000, { required: [candidateKey(a), candidateKey(b)] });

        expect(plan.picks).toEqual([]);
        expect(plan.blocked[0].kind).toBe('conflict');
        expect(plan.blocked[0].ids).toEqual([candidateKey(a), candidateKey(b)]);
        expect(plan.blocked[0].reason).toContain('they use the same slot.');
    });

    test('two pinned pieces for one equipment slot conflict in a single loadout, and are allowed otherwise', () => {
        const a = gear('a', { slot: '/equipment_types/body' });
        const b = gear('b', { slot: '/equipment_types/body' });
        const required = [candidateKey(a), candidateKey(b)];

        expect(planWithinBudget([a, b], 1000, { required, singleLoadout: true }).blocked[0].kind).toBe('conflict');
        expect(planWithinBudget([a, b], 1000, { required }).blocked).toBeNull();
    });

    test('a fill candidate for a pinned slot is left out rather than worn in its place', () => {
        const pinned = gear('pinned', { slot: '/equipment_types/body', attemptsDelta: -1 });
        const better = gear('better', { slot: '/equipment_types/body', attemptsDelta: -3 });
        const plan = planWithinBudget([pinned, better], 1000, {
            required: [candidateKey(pinned)],
            singleLoadout: true,
        });

        expect(names(plan)).toEqual(['pinned']);
        expect(plan.skipped.find((s) => s.result === better).reason).toBe('a pinned pick uses what this needs');
    });

    test('a pinned candidate missing from the results is reported by id', () => {
        const plan = planWithinBudget([gear('a')], 1000, { required: ['tier|x|/items/gone||gone'] });

        expect(plan.picks).toEqual([]);
        expect(plan.blocked).toEqual([expect.objectContaining({ kind: 'missing', ids: ['tier|x|/items/gone||gone'] })]);
    });

    test('a pinned candidate with no price is blocked, not counted as free', () => {
        const unpriced = { ...gear('a'), cost: null };
        const plan = planWithinBudget([unpriced], 1000, { required: [candidateKey(unpriced)] });

        expect(plan.blocked[0].kind).toBe('unpriced');
        expect(plan.picks).toEqual([]);
    });

    test('pinning and excluding the same candidate is blocked', () => {
        const a = gear('a');
        const plan = planWithinBudget([a], 1000, { required: [candidateKey(a)], excluded: [candidateKey(a)] });

        expect(plan.blocked[0].kind).toBe('pin-and-exclude');
    });

    test('more pinned drinks than free drink slots block the plan', () => {
        const a = drink('a', { room: 1 });
        const b = drink('b', { room: 1 });
        const plan = planWithinBudget([a, b], 1000, { required: [candidateKey(a), candidateKey(b)] });

        expect(plan.blocked.map((x) => x.kind)).toContain('drink-slots');
        expect(plan.picks).toEqual([]);
    });

    test('a pinned drink uses up a slot the fill would otherwise take', () => {
        const a = drink('a', { room: 1, attemptsDelta: -0.1 });
        const b = drink('b', { room: 1, attemptsDelta: -5 });
        const plan = planWithinBudget([a, b], 1000, { required: [candidateKey(a)] });

        expect(names(plan)).toEqual(['a']);
        expect(plan.skipped.find((s) => s.result === b).reason).toBe('no drink slot is left free for it');
    });

    test('a pinned swap with a resale credit gives budget back to the fill, at the cost the rows carry', () => {
        const refund = gear('refund', { cost: -150, attemptsDelta: -0.5 });
        const big = gear('big', { cost: 600, attemptsDelta: -2 });
        const plan = planWithinBudget([refund, big], 500, { required: [candidateKey(refund)] });

        expect(names(plan)).toEqual(['refund', 'big']);
        expect(plan.totalCost).toBe(450);
    });

    test('an empty pin set changes nothing and reports an empty constraint list', () => {
        const plan = planWithinBudget([gear('a')], 1000, { required: new Set(), excluded: new Set() });

        expect(names(plan)).toEqual(['a']);
        expect(plan.blocked).toBeNull();
        expect(plan.required).toEqual([]);
    });

    test('candidate ids do not depend on array position', () => {
        const a = gear('a');
        const b = gear('b');
        expect(candidateKey(a)).toBe(candidateKey({ ...a }));
        expect(candidateKey(a)).not.toBe(candidateKey(b));
        const forward = planWithinBudget([a, b], 1000, { excluded: [candidateKey(a)] });
        const reversed = planWithinBudget([b, a], 1000, { excluded: [candidateKey(a)] });
        expect(names(forward)).toEqual(names(reversed));
    });
});

describe('the analysis price snapshot covers what only a candidate uses (#560 review)', () => {
    const COFFEE = '/items/wisdom_coffee';
    const market = { coffee: 100 };
    const addCoffee = {
        type: 'drink',
        slot: 'drink_0',
        drinkIndex: 0,
        currentHrid: null,
        upgradeHrid: COFFEE,
        upgradeLevel: 0,
        triggers: null,
        buffFamily: '/buff_uniques/wisdom_coffee',
        fillsFreeDrinkSlot: true,
        freeDrinkSlots: 3,
        description: 'Add Wisdom Coffee',
    };

    beforeEach(() => {
        market.coffee = 100;
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        // The seed reads the coffee's price into the snapshot, as the adapter's does
        seedSimPriceCache.mockImplementation((cache, _gameData, { consumableHrids = [] } = {}) => {
            for (const hrid of consumableHrids)
                if (hrid && !cache.has(`buy|${hrid}`)) cache.set(`buy|${hrid}`, market.coffee);
            return cache;
        });
        // Lazy, like the real one: an item is priced the first time a result uses it
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockImplementation((result, _g, _h, _hrs, { priceCache } = {}) => {
            let cost = 0;
            for (const [hrid, count] of Object.entries(result.drank || {})) {
                if (!priceCache.has(`buy|${hrid}`)) priceCache.set(`buy|${hrid}`, market.coffee);
                cost += count * priceCache.get(`buy|${hrid}`);
            }
            return { netPerHour: 10_000 - cost, revenuePerHour: 10_000, costPerHour: cost };
        });
        runSimulation.mockReset();
        runSimulation.mockImplementation(async ({ playerDTOs }) => {
            const drinks = playerDTOs[0].drinks || [];
            const drank = drinks.some((d) => d?.hrid === COFFEE) ? { [COFFEE]: 1 } : {};
            // The market moves while every run is in flight
            market.coffee += 50;
            return { simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 100, drank };
        });
    });

    afterEach(() => {
        seedSimPriceCache.mockImplementation((cache) => cache);
    });

    test('a coffee the baseline never drinks is valued at the price when the analysis started', async () => {
        const { results, context } = await runUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], drinks: [null, null, null], hrid: '/players/me' }],
                playerIndex: 0,
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeMode: 'equipment',
                extraCandidates: [addCoffee],
            },
            null,
            {}
        );

        const row = results.find((r) => r.candidate.upgradeHrid === COFFEE);
        expect(row.metrics.costPerHour).toBe(100);
        expect(context.priceCache.get(`buy|${COFFEE}`)).toBe(100);
        // Seeded once, before the first simulation started, for this zone
        expect(seedSimPriceCache.mock.invocationCallOrder[0]).toBeLessThan(runSimulation.mock.invocationCallOrder[0]);
        expect(seedSimPriceCache.mock.calls[0][2].zoneHrid).toBe('/actions/combat/fly');
    });
});

describe('resale is taxed as the analysed character pays it, not the live one (#561 review)', () => {
    const swap = {
        type: 'tier',
        slot: MAIN_HAND,
        currentHrid: '/items/fine_sword',
        currentLevel: 10,
        upgradeHrid: '/items/regal_sword_refined',
        upgradeLevel: 10,
        description: 'Taxed swap',
    };

    /** The analysed player, with the game mode their DTO carries (none when undefined) */
    async function costFor({ gameMode, self = false } = {}) {
        buildGameDataPayload.mockReturnValue(buildGameData());
        getItemPrices.mockReturnValue({ ask: 200_000_000, bid: 150_000_000 });
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({ price: side === 'sell' ? 1_000_000 : 5_000_000 }));
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
        runSimulation.mockReset();
        runSimulation.mockResolvedValue({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 10 });
        plannedWorkerCount.mockReturnValue(1);
        const player = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 10 } },
            abilities: [],
            hrid: '/players/target',
            ...(gameMode ? { gameMode } : {}),
        };
        const { results } = await runUpgradeAnalysis(
            {
                playerDTOs: [player],
                playerIndex: 0,
                selfHrid: self ? '/players/target' : null,
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeMode: 'equipment',
                extraCandidates: [swap],
            },
            null,
            {}
        );
        // The mode may generate the same swap; either way it is this trade
        return results.find(
            (r) =>
                r.candidate.slot === MAIN_HAND &&
                r.candidate.upgradeHrid === '/items/regal_sword_refined' &&
                r.candidate.upgradeLevel === 10
        ).cost;
    }

    afterEach(() => {
        saleTax.ironCow = false;
    });

    test('a live Iron Cow analysing a market player charges that player the tax', async () => {
        saleTax.ironCow = true;
        expect(await costFor({ gameMode: 'standard' })).toBe(200_000_000 - 960_000);
        // A profile that does not say which mode it is gets the common case: taxed
        expect(await costFor({})).toBe(200_000_000 - 960_000);
    });

    test('a live market player analysing an Iron Cow credits the resale whole', async () => {
        saleTax.ironCow = false;
        expect(await costFor({ gameMode: 'legacy_ironcow' })).toBe(200_000_000 - 1_000_000);
    });

    test("the live character's own analysis follows their own status", async () => {
        saleTax.ironCow = true;
        expect(await costFor({ self: true })).toBe(200_000_000 - 1_000_000);
        saleTax.ironCow = false;
        expect(await costFor({ self: true })).toBe(200_000_000 - 960_000);
    });
});

describe('the Lab single-fight analysis taxes resale as the analysed character pays it (#560 review)', () => {
    const swap = {
        type: 'tier',
        slot: MAIN_HAND,
        currentHrid: '/items/fine_sword',
        currentLevel: 10,
        upgradeHrid: '/items/regal_sword_refined',
        upgradeLevel: 10,
        description: 'Taxed lab swap',
    };

    async function labCostFor({ gameMode, self = false } = {}) {
        buildGameDataPayload.mockReturnValue(buildGameData());
        getItemPrices.mockReturnValue({ ask: 200_000_000, bid: 150_000_000 });
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({ price: side === 'sell' ? 1_000_000 : 5_000_000 }));
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
        const player = {
            equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 10 } },
            abilities: [],
            staminaLevel: 50,
            hrid: '/players/target',
            ...(gameMode ? { gameMode } : {}),
        };
        const { results } = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [player],
                playerIndex: 0,
                selfHrid: self ? '/players/target' : null,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                extraCandidates: [swap],
            },
            null,
            {}
        );
        const row = results.find((r) => r.candidate.upgradeHrid === '/items/regal_sword_refined');
        return { cost: row.cost, detailCost: row.costDetail?.cost ?? null };
    }

    afterEach(() => {
        saleTax.ironCow = false;
    });

    test('a live Iron Cow analysing a market player charges that player the tax', async () => {
        saleTax.ironCow = true;
        expect((await labCostFor({ gameMode: 'standard' })).cost).toBe(200_000_000 - 960_000);
    });

    test('a live market player analysing an Iron Cow credits the resale whole', async () => {
        saleTax.ironCow = false;
        expect((await labCostFor({ gameMode: 'legacy_ironcow' })).cost).toBe(200_000_000 - 1_000_000);
    });

    test("the live character's own analysis follows their own status", async () => {
        saleTax.ironCow = true;
        expect((await labCostFor({ self: true })).cost).toBe(200_000_000 - 1_000_000);
    });
});

describe('a hand-checked swap beside a generated row for the same change', () => {
    const generated = {
        type: 'tier',
        slot: MAIN_HAND,
        currentHrid: '/items/fine_sword',
        currentLevel: 10,
        upgradeHrid: '/items/regal_sword_refined',
        upgradeLevel: 10,
        description: 'Generated',
    };
    const checked = { ...generated, description: 'Checked', checkedSwap: true, allLoadouts: true };
    const player = () => ({
        equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 10 } },
        abilities: [],
        staminaLevel: 50,
        hrid: '/players/target',
    });

    beforeEach(() => {
        buildGameDataPayload.mockReturnValue(buildGameData());
        getItemPrices.mockReturnValue({ ask: 200_000_000, bid: 150_000_000 });
        resolveItemPrice.mockImplementation((_hrid, { side }) => ({ price: side === 'sell' ? 1_000_000 : 5_000_000 }));
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 100, encounters: 50 });
    });

    test('the whole-run pool keeps one row, and it is the checked one', async () => {
        const { results } = await runLabyrinthAllFightsAnalysis(
            {
                fights: [{ monsterHrid: '/monsters/goblin', monsterName: 'Goblin', roomLevel: 100, dto: player() }],
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: [],
                extraCandidates: [generated, checked],
            },
            null,
            {}
        );
        expect(results).toHaveLength(1);
        expect(results[0].candidate).toMatchObject({ description: 'Checked', checkedSwap: true });
    });

    test('the single-fight analysis keeps one row, and it is the checked one', async () => {
        const { results } = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [player()],
                playerIndex: 0,
                selfHrid: null,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'ability_swap',
                extraCandidates: [generated, checked],
            },
            null,
            {}
        );
        const rows = results.filter((r) => r.candidate.upgradeHrid === '/items/regal_sword_refined');
        expect(rows).toHaveLength(1);
        expect(rows[0].candidate).toMatchObject({ description: 'Checked', checkedSwap: true });
    });

    test('a checked swap of a copy already worn stays free in the single-fight table, with no purchase breakdown', async () => {
        const owned = { ...checked, noPurchase: true, cost: 0 };
        const { results } = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [player()],
                playerIndex: 0,
                selfHrid: null,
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
        const row = results.find((r) => r.candidate.checkedSwap);
        expect(row.cost).toBe(0);
        expect(row.costDetail).toBeNull();
    });
});

describe('a pinned loss stays a loss in the plan (#562)', () => {
    const BASE = [0, 1].map((i) => ({ monsterHrid: `/monsters/m${i}`, roomLevel: 100, winRate: 0.5 }));
    const piece = (name, delta, extra = {}) => ({
        candidate: {
            type: 'tier',
            slot: extra.slot || `/equipment_types/${name}`,
            upgradeHrid: `/items/${name}`,
            description: name,
        },
        cost: 100,
        attemptsDelta: delta,
        significant: true,
        ...(extra.fights ? { fights: extra.fights } : {}),
    });
    const sum = (plan) => plan.picks.reduce((total, pick) => total + pick.marginalAttemptsSaved, 0);

    test('a losing pin beside a winner totals the signed sum, and the row is negative', () => {
        const loser = piece('loser', 1000);
        const plan = planWithinBudget([loser, piece('winner', -200)], 500, { required: [candidateKey(loser)] });

        expect(plan.picks.map((p) => p.marginalAttemptsSaved)).toEqual([-1000, 200]);
        expect(plan.attemptsSaved).toBeCloseTo(-800);
    });

    test('a losing pin alone totals negative, and an unpinned loser is not taken', () => {
        const loser = piece('loser', 3);
        expect(planWithinBudget([loser], 500, { required: [candidateKey(loser)] }).attemptsSaved).toBeCloseTo(-3);
        expect(planWithinBudget([loser], 500).picks).toEqual([]);
    });

    test('per-fight savings keep the sign: a pin that wins one room and loses another nets out', () => {
        const mixed = piece('mixed', 0, {
            fights: [
                { ...BASE[0], winRate: 1, applied: true },
                { ...BASE[1], winRate: 0.25, applied: true },
            ],
        });
        // Room 0: 2 -> 1 attempts (+1); room 1: 2 -> 4 attempts (-2)
        const plan = planWithinBudget([mixed], 500, { baselineFights: BASE, required: [candidateKey(mixed)] });
        expect(plan.attemptsSaved).toBeCloseTo(-1);
        expect(sum(plan)).toBeCloseTo(-1);
    });

    test('a fill sharing a pinned loss is credited only what it adds, so the pin loss is not cancelled', () => {
        const body = '/equipment_types/body';
        const loser = piece('loser', 10, { slot: body });
        const fill = piece('fill', -3, { slot: body });
        const plan = planWithinBudget([loser, fill], 500, { required: [candidateKey(loser)] });

        expect(sum(plan)).toBeCloseTo(plan.attemptsSaved);
        expect(plan.attemptsSaved).toBeLessThan(0);
    });
});

describe('drinks are never a Labyrinth upgrade, since drink slots do not run there', () => {
    const COFFEE = '/items/wisdom_coffee';
    const levels = { staminaLevel: 50, intelligenceLevel: 50, attackLevel: 50, meleeLevel: 50 };
    /** buildGameData plus two coffees of different families, so the drink generator has something to offer */
    function gameDataWithCoffees() {
        const gameData = buildGameData();
        const coffee = (hrid, family) => ({
            name: hrid,
            itemLevel: 30,
            isTradable: true,
            categoryHrid: '/item_categories/drink',
            consumableDetail: {
                hitpointRestore: 0,
                manapointRestore: 0,
                cooldownDuration: 300,
                buffs: [{ uniqueHrid: `/buff_uniques/${family}`, typeHrid: '/buff_types/damage', flatBoost: 0.05 }],
                defaultCombatTriggers: [],
            },
        });
        gameData.itemDetailMap[COFFEE] = coffee(COFFEE, 'wisdom_coffee');
        gameData.itemDetailMap['/items/power_coffee'] = coffee('/items/power_coffee', 'power_coffee');
        return gameData;
    }
    const addCoffee = () => ({
        type: 'drink',
        slot: 'drink_0',
        drinkIndex: 0,
        currentHrid: null,
        upgradeHrid: COFFEE,
        upgradeLevel: 0,
        triggers: null,
        buffFamily: '/buff_uniques/wisdom_coffee',
        fillsFreeDrinkSlot: true,
        freeDrinkSlots: 3,
        description: 'Add Wisdom Coffee',
    });
    const simmedACoffee = () =>
        runLabyrinthSimulation.mock.calls.some(([params]) =>
            (params.playerDTOs || []).some((dto) => (dto.drinks || []).some((drink) => drink?.hrid === COFFEE))
        );

    beforeEach(() => {
        buildGameDataPayload.mockReturnValue(gameDataWithCoffees());
        resolveItemPrice.mockImplementation(() => ({ price: 1000 }));
        runLabyrinthSimulation.mockReset();
        runLabyrinthSimulation.mockImplementation(async () => ({ labyAttemptCount: 100, encounters: 50 }));
    });

    test('the Combat Sim still generates drink candidates', () => {
        const dto = { equipment: {}, drinks: [null, null, null], ...levels };
        const drinks = generateCandidates(dto, gameDataWithCoffees(), 'drink');
        expect(drinks.length).toBeGreaterThan(0);
        expect(drinks.every((candidate) => candidate.type === 'drink')).toBe(true);
    });

    test('the Lab single-fight analysis ranks no drink, from the drink mode or handed in by name', async () => {
        const result = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], drinks: [null, null, null], ...levels }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'drink',
                extraCandidates: [addCoffee()],
            },
            null,
            {}
        );
        expect(result.results.filter((row) => row.candidate.type === 'drink')).toEqual([]);
        expect(simmedACoffee()).toBe(false);
    });

    test('the Lab all-fights analysis pools no drink, from a mode or handed in by name', async () => {
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [0, 1].map((i) => ({
                    monsterHrid: `/monsters/m${i}`,
                    monsterName: `M${i}`,
                    roomLevel: 100,
                    dto: { equipment: {}, drinks: [null, null, null], ...levels },
                })),
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['drink'],
                extraCandidates: [addCoffee()],
            },
            null,
            {}
        );
        expect(result.results.filter((row) => row.candidate.type === 'drink')).toEqual([]);
        expect(simmedACoffee()).toBe(false);
    });

    test('a drink applies to no Lab loadout, even one with a free drink slot', () => {
        expect(candidateAppliesToDTO(addCoffee(), { drinks: [null, null, null] }, gameDataWithCoffees())).toBe(false);
    });

    // Combat scrolls are cleared from every Labyrinth sim by the worker, like the drink slots
    const addScroll = () => ({
        type: 'scroll',
        slot: 'scroll|/buff_types/damage',
        buffTypeHrid: '/buff_types/damage',
        enable: true,
        measuresLoss: false,
        description: 'Add Damage scroll',
    });
    const simmedAScroll = () =>
        runLabyrinthSimulation.mock.calls.some(([params]) =>
            (params.playerDTOs || []).some((dto) => (dto.scrollBuffs || []).length > 0)
        );

    test('a combat scroll applies to no Lab loadout', () => {
        expect(candidateAppliesToDTO(addScroll(), { drinks: [null, null, null] }, gameDataWithCoffees())).toBe(false);
    });

    test('the Lab single-fight analysis ranks no scroll handed in by name', async () => {
        const result = await runLabyrinthUpgradeAnalysis(
            {
                playerDTOs: [{ equipment: {}, abilities: [], drinks: [null, null, null], ...levels }],
                playerIndex: 0,
                monsterHrid: '/monsters/goblin',
                roomLevel: 100,
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                upgradeMode: 'combat_level',
                extraCandidates: [addScroll()],
            },
            null,
            {}
        );
        expect(result.results.filter((row) => row.candidate.type === 'scroll')).toEqual([]);
        expect(simmedAScroll()).toBe(false);
    });

    test('the Lab all-fights analysis pools no scroll handed in by name', async () => {
        const result = await runLabyrinthAllFightsAnalysis(
            {
                fights: [0, 1].map((i) => ({
                    monsterHrid: `/monsters/m${i}`,
                    monsterName: `M${i}`,
                    roomLevel: 100,
                    dto: { equipment: {}, drinks: [null, null, null], ...levels },
                })),
                crates: [],
                hours: 1,
                communityBuffs: {},
                labyrinthCombatBuffs: [],
                modes: ['combat_level'],
                extraCandidates: [addScroll()],
            },
            null,
            {}
        );
        expect(result.results.filter((row) => row.candidate.type === 'scroll')).toEqual([]);
        expect(simmedAScroll()).toBe(false);
    });
});

describe('an unpriced running cost keeps a profit gain provisional (#651 T02)', () => {
    function setup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            upgradeMode: 'equipment',
        };
    }

    /** Baseline earns 50k; every candidate 60k, with the given consumables nothing priced */
    function runWith(unpricedConsumables) {
        let call = 0;
        runSimulation.mockReset();
        runSimulation.mockImplementation(async () => {
            call++;
            return { simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 1000, first: call === 1 };
        });
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockImplementation((result) =>
            result.first
                ? { revenuePerHour: 50_000, costPerHour: 0, netPerHour: 50_000 }
                : { revenuePerHour: 60_000, costPerHour: 0, netPerHour: 60_000, unpricedConsumables }
        );
    }

    test('a priced control: the gain is significant and carries a payback and an ROI', async () => {
        runWith([]);
        const { results } = await runUpgradeAnalysis(setup(), null, {});

        expect(results[0].significantBy.profit).toBe(true);
        expect(results[0].economics.provisional).toBeUndefined();
        expect(Number.isFinite(results[0].goldPer.profit)).toBe(true);
    });

    test('an extra coffee nothing priced is free in the profit, so the gain is not ranked, repaid or budgeted', async () => {
        runWith(['Wisdom Coffee']);
        const { results } = await runUpgradeAnalysis(setup(), null, {});
        const row = results[0];

        expect(row.metrics.unpricedCost).toEqual(['Wisdom Coffee']);
        expect(row.costUnpriced).toEqual(['Wisdom Coffee']);
        expect(row.significantBy.profit).toBe(false);
        expect(row.goldPer.profit).toBe(Infinity);
        expect(row.economics).toMatchObject({
            provisional: true,
            roiAnnualPct: null,
            repayHours: Infinity,
            costUnpriced: ['Wisdom Coffee'],
        });
        // The planner reads this flag: a pick on the profit axis is an estimate, not a measured gain
        expect(row.significant).toBe(Boolean(row.significantBy.dps || row.significantBy.xp));
    });

    test('withUnknownCost keeps the payback of a known cost: it divides by the baseline, not the flagged gain', () => {
        const economics = computeEconomics(10_000, { profitPerHour: 1000 }, { profitPerHour: 2000 });
        const flagged = withUnknownCost(economics, ['Wisdom Coffee']);
        expect(flagged.paybackHours).toBe(10);
        expect(flagged.repayHours).toBe(Infinity);
        expect(flagged.roiAnnualPct).toBeNull();
    });

    test('an item both runs left unpriced is flagged when the candidate spends more of it', () => {
        const base = { unpricedCost: ['Food'], unpricedCostRates: { Food: 10 } };
        // Twice the food, counted as free: the gain is still a ceiling
        expect(newlyUnpricedCosts(base, { unpricedCost: ['Food'], unpricedCostRates: { Food: 20 } })).toEqual(['Food']);
        // The same, or a hair more from sampling: not new
        expect(newlyUnpricedCosts(base, { unpricedCost: ['Food'], unpricedCostRates: { Food: 10.1 } })).toEqual([]);
        // Less is not a hidden cost
        expect(newlyUnpricedCosts(base, { unpricedCost: ['Food'], unpricedCostRates: { Food: 4 } })).toEqual([]);
        // No rates to compare (an older result): name-only, as before
        expect(newlyUnpricedCosts({ unpricedCost: ['Food'] }, { unpricedCost: ['Food'] })).toEqual([]);
    });

    test('an item the baseline also left unpriced is not new to the candidate', () => {
        expect(newlyUnpricedCosts({ unpricedCost: ['Food'] }, { unpricedCost: ['Food', 'Coffee'] })).toEqual([
            'Coffee',
        ]);
        expect(newlyUnpricedCosts({}, {})).toEqual([]);
    });

    test('a running cost priced from the market value is named when its use moves the gain (#1293)', () => {
        const base = { estimatedCost: ['Coffee', 'Tea'], estimatedCostRates: { Coffee: 10, Tea: 4 } };
        // More coffee drunk, the same tea: only the coffee moves the gain
        const more = { estimatedCost: ['Coffee', 'Tea'], estimatedCostRates: { Coffee: 20, Tea: 4 } };
        expect(newlyEstimatedCosts(base, more)).toEqual(['Coffee']);
        // A hair of sampling difference is the same use
        const same = { estimatedCost: ['Coffee', 'Tea'], estimatedCostRates: { Coffee: 10.1, Tea: 4 } };
        expect(newlyEstimatedCosts(base, same)).toEqual([]);
        // A coffee given up, or one only the candidate drinks: its saving or its cost is an estimate
        expect(newlyEstimatedCosts(base, { estimatedCost: ['Tea'], estimatedCostRates: { Tea: 4 } })).toEqual([
            'Coffee',
        ]);
        const added = {
            estimatedCost: ['Coffee', 'Tea', 'Juice'],
            estimatedCostRates: { Coffee: 10, Tea: 4, Juice: 3 },
        };
        expect(newlyEstimatedCosts(base, added)).toEqual(['Juice']);
        expect(newlyEstimatedCosts({}, {})).toEqual([]);
    });

    test('a basket that adds an unpriced coffee confirms provisionally, with no ROI or payback', async () => {
        runWith(['Wisdom Coffee']);
        const { results, context } = await runUpgradeAnalysis(setup(), null, {});
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockImplementation((result) =>
            result.first
                ? { revenuePerHour: 50_000, costPerHour: 0, netPerHour: 50_000 }
                : { revenuePerHour: 60_000, costPerHour: 0, netPerHour: 60_000, unpricedConsumables: ['Wisdom Coffee'] }
        );
        runSimulation.mockResolvedValue({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 1000 });

        const outcome = await confirmUpgradeBudgetPlan([{ ...results[0], cost: 100 }], context);

        expect(outcome.ok).toBe(true);
        expect(outcome.provisional).toBe(true);
        expect(outcome.costUnpriced).toEqual(['Wisdom Coffee']);
        expect(outcome.economics.roiAnnualPct).toBeNull();
        expect(outcome.economics.repayHours).toBe(Infinity);
    });
});

describe('the drink bar and the ability bar offer only what the character can use (#652 T04)', () => {
    const POUCH = '/equipment_types/pouch';
    const coffee = (family, itemLevel) => ({
        name: `${family} coffee`,
        itemLevel,
        categoryHrid: '/item_categories/drink',
        consumableDetail: {
            hitpointRestore: 0,
            manapointRestore: 0,
            buffs: [{ uniqueHrid: `/buff_uniques/${family}_coffee`, typeHrid: '/buff_types/damage' }],
            defaultCombatTriggers: [{ dependencyHrid: '/combat_trigger_dependencies/self' }],
        },
    });
    const gameData = (extra = {}) => ({
        itemDetailMap: {
            '/items/speed_coffee': coffee('speed', 20),
            '/items/lucky_coffee': coffee('lucky', 20),
            '/items/wisdom_coffee': coffee('wisdom', 20),
            '/items/medium_pouch': {
                name: 'Medium Pouch',
                equipmentDetail: {
                    type: POUCH,
                    combatStats: { drinkSlots: 1 },
                    combatEnhancementBonuses: { drinkSlots: 0.5 },
                },
            },
        },
        enhancementLevelTotalBonusMultiplierTable: { 0: 0, 2: 1 },
        ...extra,
    });
    const additions = (dto, data = gameData()) => generateDrinkCandidates(dto, data).filter((c) => !c.currentHrid);

    beforeEach(() => {
        resolveItemPrice.mockImplementation(() => ({ price: 1000 }));
    });

    test('a build with no pouch has one drink slot: a filled bar is offered no second coffee', () => {
        const dto = { equipment: {}, drinks: [{ hrid: '/items/speed_coffee' }, null, null] };

        expect(drinkCapacity(dto, gameData())).toBe(1);
        expect(additions(dto)).toEqual([]);
    });

    test('with an empty sole slot one coffee is offered, filed under that slot', () => {
        const dto = { equipment: {}, drinks: [null, null, null] };
        const offered = additions(dto);

        expect(offered.length).toBeGreaterThan(0);
        expect(offered.every((c) => c.drinkIndex === 0 && c.freeDrinkSlots === 1 && c.drinkCapacity === 1)).toBe(true);
    });

    test('a pouch adds its slots, with its enhancement bonus', () => {
        const pouch = (enhancementLevel) => ({
            equipment: { [POUCH]: { hrid: '/items/medium_pouch', enhancementLevel } },
            drinks: [null, null, null],
        });

        expect(drinkCapacity(pouch(0), gameData())).toBe(2);
        expect(drinkCapacity(pouch(2), gameData())).toBe(2);
        const full = { ...pouch(0), drinks: [{ hrid: '/items/speed_coffee' }, null, null] };
        expect(additions(full).every((c) => c.drinkIndex === 1 && c.freeDrinkSlots === 1)).toBe(true);
    });

    test('saved coffees beyond the capacity are warned about, kept, and never upgraded or duplicated', () => {
        const dto = {
            equipment: {},
            drinks: [
                { hrid: '/items/speed_coffee' },
                { hrid: '/items/lucky_coffee' },
                { hrid: '/items/wisdom_coffee' },
            ],
        };

        expect(slotWarnings(dto, gameData())).toHaveLength(1);
        expect(slotWarnings(dto, gameData())[0]).toMatch(/2 saved drinks/);
        // Nothing is dropped from the saved bar, and nothing is proposed for the slots that do not exist
        expect(dto.drinks.filter((d) => d)).toHaveLength(3);
        expect(generateDrinkCandidates(dto, gameData()).every((c) => c.drinkIndex === 0)).toBe(true);
        expect(slotWarnings({ equipment: {}, drinks: [{ hrid: '/items/speed_coffee' }] }, gameData())).toEqual([]);
    });

    test('an addition applied to a bar never lands beyond the capacity it was made for', () => {
        const dto = { equipment: {}, drinks: [{ hrid: '/items/speed_coffee' }, null, null] };
        const wisdom = {
            type: 'drink',
            slot: 'drink_1',
            drinkIndex: 1,
            drinkCapacity: 1,
            currentHrid: null,
            upgradeHrid: '/items/wisdom_coffee',
            fillsFreeDrinkSlot: true,
            triggers: null,
        };

        // No free usable slot: reject the change instead of overwriting the existing coffee.
        expect(() => applyCandidateToDTO(dto, wisdom)).toThrow(/cannot fit on the drink bar/);
        expect(dto.drinks).toEqual([{ hrid: '/items/speed_coffee' }, null, null]);
    });

    test('an Intelligence bonus does not open a slot: base 49 leaves slot 3 shut, 50 and 90 open it', () => {
        const data = gameData({ abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90] });

        expect(abilitySlotUnlocks({ intelligenceLevel: 49, combatDetails: { intelligenceLevel: 80 } }, data)).toEqual([
            true,
            true,
            true,
            false,
            false,
        ]);
        // The live list (test server) has six entries, indexed by the game's slot number; the bar's slot i reads i + 1
        expect(abilitySlotUnlocks({ intelligenceLevel: 30 }, data)).toEqual([true, true, true, false, false]);
        expect(abilitySlotUnlocks({ intelligenceLevel: 60 }, data)).toEqual([true, true, true, true, false]);
        expect(abilitySlotUnlocks({ intelligenceLevel: 50 }, data)).toEqual([true, true, true, true, false]);
        expect(abilitySlotUnlocks({ intelligenceLevel: 90 }, data)).toEqual([true, true, true, true, true]);
        // Without the list or the level nothing is guessed shut
        expect(abilitySlotUnlocks({ intelligenceLevel: 1 }, gameData())).toEqual([true, true, true, true, true]);
        expect(abilitySlotUnlocks({}, data)).toEqual([true, true, true, true, true]);
    });

    test('an Intelligence the build never carried (an import default of 1) locks nothing; a known 1 still does', () => {
        const data = gameData({ abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90] });

        expect(abilitySlotUnlocks({ intelligenceLevel: 1, intelligenceUnknown: true }, data)).toEqual([
            true,
            true,
            true,
            true,
            true,
        ]);
        expect(abilitySlotUnlocks({ intelligenceLevel: 1 }, data)).toEqual([true, true, false, false, false]);
    });

    test('guide fills target only open slots; abilities in shut slots are warned about and not offered levels', () => {
        const ABILITIES = {
            '/abilities/fireball': { name: 'Fireball' },
            '/abilities/precision': { name: 'Precision' },
            '/abilities/smack': { name: 'Smack' },
            '/abilities/mystic_aura': { name: 'Mystic Aura', isSpecialAbility: true },
        };
        const ITEMS = {
            '/items/blazing_trident': {
                name: 'Blazing Trident',
                equipmentDetail: {
                    type: '/equipment_types/two_hand',
                    combatStats: { magicDamage: 50, damageType: '/damage_types/fire' },
                },
            },
        };
        const data = {
            actionDetailMap: {},
            itemDetailMap: ITEMS,
            abilityDetailMap: ABILITIES,
            abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
        };
        const dto = (intelligenceLevel) => ({
            intelligenceLevel,
            equipment: { '/equipment_types/two_hand': { hrid: '/items/blazing_trident' } },
            abilities: [
                { hrid: '/abilities/mystic_aura', level: 5 },
                { hrid: '/abilities/smack', level: 30 },
                null,
                null,
                null,
            ],
        });
        const fills = (d) =>
            generateCandidates(d, data, 'ability_swap').filter((c) => c.fillsFreeSlot && !c.replacesHrid);

        // INT 49: only slot 2 is open among the empties, so every fill is filed under it
        expect([...new Set(fills(dto(49)).map((c) => c.slot))]).toEqual(['ability_2']);
        // INT 90: slots 2, 3 and 4 are open, and the offers are shared out among them
        expect([...new Set(fills(dto(90)).map((c) => c.slot))].sort()).toEqual(['ability_2', 'ability_3']);
        // Nothing open at all: no fill is made up
        const shut = dto(1);
        shut.abilities[2] = { hrid: '/abilities/precision', level: 1 };
        expect(fills(shut)).toEqual([]);

        // A level-up for an ability saved in a slot that is not open is not offered
        const overFull = dto(49);
        overFull.abilities[3] = { hrid: '/abilities/fireball', level: 10 };
        const levels = generateCandidates(overFull, data, 'ability_level');
        expect(levels.map((c) => c.upgradeHrid)).not.toContain('/abilities/fireball');
        expect(levels.map((c) => c.upgradeHrid)).toContain('/abilities/smack');
        expect(slotWarnings(overFull, data).some((w) => /ability slot/.test(w))).toBe(true);
    });
});

describe('main hand and off hand do not conflict; free ability slots are capacity (#652 T05)', () => {
    const MAIN = '/equipment_types/main_hand';
    const OFF = '/equipment_types/off_hand';
    const TWO = '/equipment_types/two_hand';
    const enhance = (slot) => ({ type: 'enhancement', slot, upgradeHrid: `/items/${slot}`, upgradeLevel: 5 });

    test('independent hands carry separate keys; a two-hander takes both', () => {
        expect(conflictKeys(enhance(MAIN))).toEqual(['hand:main']);
        expect(conflictKeys(enhance(OFF))).toEqual(['hand:off']);
        expect(conflictKeys(enhance(TWO)).sort()).toEqual(['hand:main', 'hand:off']);
        const swap = { type: 'cross_slot', slot: TWO, addedSlots: { [MAIN]: {}, [OFF]: {} }, clearedSlots: [TWO] };
        expect(conflictKeys(swap).sort()).toEqual(['hand:main', 'hand:off']);
        // Other slots keep their own key, and a hand beside one keeps both
        expect(conflictKeys(enhance('/equipment_types/body'))).toEqual(['slot:/equipment_types/body']);
    });

    test('a budget buys a main-hand and an off-hand enhancement together; a two-hander excludes either', () => {
        const row = (slot, gain) => ({
            candidate: { ...enhance(slot), description: `${slot} +5`, currentLevel: 0 },
            cost: 10,
            attemptsDelta: -gain,
            significant: true,
        });
        const both = planWithinBudget([row(MAIN, 5), row(OFF, 4)], 1000, { singleLoadout: true });
        expect(both.picks).toHaveLength(2);

        const clash = planWithinBudget([row(TWO, 9), row(OFF, 4)], 1000, { singleLoadout: true });
        expect(clash.picks).toHaveLength(1);
    });

    test('across loadouts a two-hander and an off hand do not both count in one fight, but may in different fights', () => {
        const perFight = (slot, fights) => ({
            candidate: { ...enhance(slot), description: `${slot} +5`, currentLevel: 0 },
            cost: 10,
            attemptsDelta: -1,
            significant: true,
            fights,
        });
        const baselineFights = [{ winRate: 0.5 }, { winRate: 0.5 }];
        const wins = (rate) => ({ winRate: rate, applied: true });
        const off = { winRate: 0.5, applied: false };
        // Different rooms: the two-hander helps the first fight, the off hand the second, so both are worn
        const apart = planWithinBudget([perFight(TWO, [wins(0.9), off]), perFight(OFF, [off, wins(0.9)])], 1000, {
            baselineFights,
        });
        expect(apart.picks).toHaveLength(2);
        // The same room: they cannot be worn together, so only one counts there
        const same = planWithinBudget([perFight(TWO, [wins(0.9), off]), perFight(OFF, [wins(0.8), off])], 1000, {
            baselineFights,
        });
        expect(same.picks).toHaveLength(1);
        const plain = (slot, gain) => ({
            candidate: { ...enhance(slot), description: `${slot} +5`, currentLevel: 0 },
            cost: 10,
            attemptsDelta: -gain,
            significant: true,
        });
        // One fight (no per-fight detail): the two-hander saves 5, the off hand 4; they cannot stack
        const one = planWithinBudget([plain(TWO, 5), plain(OFF, 4)], 1000);
        expect(one.picks).toHaveLength(1);
        expect(one.attemptsSaved).toBe(5);

        // Independent hands still add up
        const hands = planWithinBudget([plain(MAIN, 5), plain(OFF, 4)], 1000);
        expect(hands.picks).toHaveLength(2);
        expect(hands.attemptsSaved).toBe(9);
    });

    test('a two-hander displaced by a better main hand gives its off-hand reservation back', () => {
        const row = (slot, gain, cost) => ({
            candidate: { ...enhance(slot), description: `${slot} +5`, currentLevel: 0 },
            cost,
            attemptsDelta: -gain,
            significant: true,
        });
        const plan = planWithinBudget([row(TWO, 5, 1), row(MAIN, 10, 10), row(OFF, 4, 100)], 1000, {
            singleLoadout: true,
        });

        expect(plan.picks.map((pick) => pick.candidate.slot).sort()).toEqual([MAIN, OFF].sort());
        expect(plan.attemptsSaved).toBe(14);
    });

    describe('an overlapping pick replaces the pick it clashes with when it earns more', () => {
        const row = (slot, gain, cost) => ({
            candidate: { ...enhance(slot), description: `${slot} +5`, currentLevel: 0 },
            cost,
            attemptsDelta: -gain,
            significant: true,
        });
        const plan = (rows) => planWithinBudget(rows, 1000, { singleLoadout: true });
        const slots = (p) => p.picks.map((pick) => pick.candidate.slot).sort();

        test('a cheap two-hander is replaced by a stronger off hand', () => {
            const p = plan([row(TWO, 5, 1), row(OFF, 10, 10)]);
            expect(slots(p)).toEqual([OFF]);
            expect(p.attemptsSaved).toBe(10);
            expect(p.totalCost).toBe(10);
        });

        test('a stronger two-hander is kept against a weaker off hand', () => {
            const p = plan([row(TWO, 20, 1), row(OFF, 10, 10)]);
            expect(slots(p)).toEqual([TWO]);
            expect(p.attemptsSaved).toBe(20);
        });

        test('main hand and off hand bought together beat a two-hander and never stack with it', () => {
            const p = plan([row(MAIN, 6, 1), row(OFF, 6, 1), row(TWO, 8, 10)]);
            expect(slots(p)).toEqual([MAIN, OFF].sort());
            expect(p.attemptsSaved).toBe(12);
        });

        test('the displaced two-hander still frees the off hand for an independent upgrade', () => {
            const p = plan([row(TWO, 5, 1), row(MAIN, 10, 10), row(OFF, 4, 100)]);
            expect(slots(p)).toEqual([MAIN, OFF].sort());
            expect(p.attemptsSaved).toBe(14);
        });

        test('a pinned two-hander is never replaced', () => {
            const pinned = row(TWO, 5, 1);
            const p = planWithinBudget([pinned, row(OFF, 10, 10)], 1000, {
                singleLoadout: true,
                required: [candidateKey(pinned)],
            });
            expect(slots(p)).toEqual([TWO]);
        });
    });

    test('a guide fill lands in the slot it was analysed in while it is free, else the first free one (#666)', () => {
        const fill = (slot) => ({
            type: 'ability_swap',
            slot,
            fillsFreeSlot: true,
            currentHrid: '/abilities/b',
            currentLevel: 0,
            upgradeHrid: '/abilities/b',
            upgradeLevel: 3,
            description: 'Empty slot -> b',
        });
        const a = { hrid: '/abilities/a', level: 1, triggers: null };
        const dto = { equipment: {}, abilities: [null, null, a, null, null] };

        const placed = applyCandidateToDTO(dto, fill('ability_3'));
        expect(placed.abilities.map((x) => x?.hrid ?? null)).toEqual([
            null,
            null,
            '/abilities/a',
            '/abilities/b',
            null,
        ]);
        // Its slot taken on this bar: the first free ordinary slot
        const taken = { equipment: {}, abilities: [null, null, a, a, null] };
        expect(applyCandidateToDTO(taken, fill('ability_3')).abilities[1].hrid).toBe('/abilities/b');
        expect(applyCandidateToDTO(taken, fill('ability_3')).abilities[4]).toBeNull();
    });

    test('Confirm together accepts independent hands and still refuses a genuine overlap', async () => {
        runSimulation.mockReset();
        runSimulation.mockResolvedValue({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 10 });
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
        const gameData = buildGameData();
        const context = {
            gameData,
            playerDTOs: [
                {
                    hrid: '/players/me',
                    equipment: {
                        [MAIN]: { hrid: '/items/fine_sword', enhancementLevel: 0 },
                        [OFF]: { hrid: '/items/fine_sword', enhancementLevel: 0 },
                    },
                    drinks: [],
                    abilities: [],
                },
            ],
            playerIndex: 0,
            playerHrid: '/players/me',
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
            seed: 1,
            baselineResult: { simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 10 },
            baseline: { dps: 100, xpPerHour: 0, profitPerHour: 0, deathsPerHour: 0, encountersPerHour: 10 },
        };
        const pick = (slot) => ({
            cost: 1,
            candidate: {
                type: 'enhancement',
                slot,
                currentHrid: '/items/fine_sword',
                currentLevel: 0,
                upgradeHrid: '/items/fine_sword',
                upgradeLevel: 5,
                description: `${slot} +5`,
            },
        });

        expect((await confirmUpgradeBudgetPlan([pick(MAIN), pick(OFF)], context)).ok).toBe(true);
        const clash = await confirmUpgradeBudgetPlan([pick(TWO), pick(OFF)], context);
        expect(clash.ok).toBe(false);
        expect(clash.reason).toMatch(/cannot both be worn/);
    });

    test('two distinct guide abilities fill two open empty slots under separate keys; a duplicate still conflicts', () => {
        const fill = (hrid, slot) => ({
            type: 'ability_swap',
            slot,
            fillsFreeSlot: true,
            upgradeHrid: hrid,
            currentHrid: hrid,
            description: `Empty slot -> ${hrid}`,
        });
        const a = conflictKeys(fill('/abilities/a', 'ability_3'));
        const b = conflictKeys(fill('/abilities/b', 'ability_4'));
        expect(a.some((key) => b.includes(key))).toBe(false);
        // The same ability twice still collides, and so do two fills aimed at one slot
        expect(conflictKeys(fill('/abilities/a', 'ability_4')).some((key) => b.includes(key))).toBe(true);
        expect(conflictKeys(fill('/abilities/a', 'ability_3')).some((key) => a.includes(key))).toBe(true);
    });
});

describe('a raw skill candidate recomputes the party level-gap penalty (#652 T22)', () => {
    test('withLevelGapsFor leaves the roster alone for any other candidate, and recomputes it for a skill level', async () => {
        const adapter = await import('./combat-sim-adapter.js');
        adapter.recomputeLevelGapDebuffs.mockImplementation((players) => {
            const top = Math.max(...players.map((p) => p.meleeLevel));
            for (const player of players) player.debuffOnLevelGap = player.meleeLevel >= top ? 0 : -0.9;
        });
        const roster = [
            { hrid: 'p1', meleeLevel: 150, debuffOnLevelGap: -0.9 },
            { hrid: 'p2', meleeLevel: 150, debuffOnLevelGap: 0 },
        ];

        expect(withLevelGapsFor(roster, { type: 'enhancement' })).toBe(roster);
        const after = withLevelGapsFor(roster, { type: 'combat_level', skillKey: 'meleeLevel' });
        expect(after.map((p) => p.debuffOnLevelGap)).toEqual([0, 0]);
        // The roster handed in is not mutated: only copies are recomputed
        expect(roster[0].debuffOnLevelGap).toBe(-0.9);
        adapter.recomputeLevelGapDebuffs.mockReset();
    });

    test('the analysis recomputes the penalty on the candidate roster, and only on the candidate', async () => {
        const adapter = await import('./combat-sim-adapter.js');
        adapter.recomputeLevelGapDebuffs.mockImplementation((players) => {
            const top = Math.max(...players.map((p) => p.meleeLevel));
            for (const player of players) player.debuffOnLevelGap = player.meleeLevel >= top ? 0 : -0.9;
        });
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        resolveItemPrice.mockImplementation(() => ({ price: 1000 }));
        plannedWorkerCount.mockReturnValue(1);
        const seen = [];
        runSimulation.mockReset();
        runSimulation.mockImplementation(async ({ playerDTOs }) => {
            seen.push(playerDTOs.map((p) => p.debuffOnLevelGap));
            return { simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 100 };
        });
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
        const candidate = {
            type: 'combat_level',
            slot: 'skill_meleeLevel',
            skillKey: 'meleeLevel',
            currentLevel: 100,
            upgradeLevel: 150,
            description: 'Melee 100 -> 150',
        };

        await runUpgradeAnalysis(
            {
                playerDTOs: [
                    {
                        hrid: 'player1',
                        equipment: {},
                        abilities: [],
                        drinks: [],
                        meleeLevel: 100,
                        debuffOnLevelGap: -0.9,
                    },
                    { hrid: 'player2', equipment: {}, abilities: [], drinks: [], meleeLevel: 150, debuffOnLevelGap: 0 },
                ],
                playerIndex: 0,
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeMode: 'equipment',
                extraCandidates: [candidate],
            },
            null,
            {}
        );

        // The baseline keeps the penalty it was built with; the candidate, now level with the leader, pays none
        expect(seen[0]).toEqual([-0.9, 0]);
        expect(seen.some((roster) => roster[0] === 0 && roster[1] === 0)).toBe(true);
        adapter.recomputeLevelGapDebuffs.mockReset();
    });
});

describe('combat drink replacements and tier comparisons', () => {
    const POUCH = '/items/giant_pouch';
    const MAGIC = '/items/magic_coffee';
    const SUPER = '/items/super_magic_coffee';
    const ULTRA = '/items/ultra_magic_coffee';
    const LUCKY = '/items/lucky_coffee';
    const WISDOM = '/items/wisdom_coffee';
    const SWIFT = '/items/swiftness_coffee';
    const CHANNEL = '/items/channeling_coffee';
    const skillNames = ['stamina', 'intelligence', 'attack', 'defense', 'melee', 'ranged', 'magic'];
    const coffee = (family, type, tier = 0) => {
        const prefix = ['', 'super_', 'ultra_'][tier];
        const hrid = `/items/${prefix}${family}_coffee`;
        return [
            hrid,
            {
                name: `${['', 'Super ', 'Ultra '][tier]}${family[0].toUpperCase()}${family.slice(1)} Coffee`,
                itemLevel: [20, 65, 90][tier],
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    hitpointRestore: 0,
                    manapointRestore: 0,
                    cooldownDuration: 300e9,
                    usableInActionTypeMap: { '/action_types/combat': true },
                    buffs: [
                        {
                            uniqueHrid: `/buff_uniques/${family}_coffee`,
                            typeHrid: `/buff_types/${type}`,
                            flatBoost: tier + 1,
                            ratioBoost: [0.08, 0.16, 0.22][tier],
                        },
                    ],
                    defaultCombatTriggers: [
                        {
                            dependencyHrid: '/combat_trigger_dependencies/self',
                            conditionHrid: `/combat_trigger_conditions/${family}_coffee`,
                            comparatorHrid: '/combat_trigger_comparators/is_inactive',
                        },
                    ],
                },
            },
        ];
    };
    const gameData = () => ({
        itemDetailMap: {
            ...Object.fromEntries([
                ...skillNames.flatMap((skill) => [0, 1, 2].map((tier) => coffee(skill, `${skill}_level`, tier))),
                coffee('lucky', 'combat_drop_rate'),
                coffee('wisdom', 'wisdom'),
                coffee('swiftness', 'attack_speed'),
                coffee('channeling', 'cast_speed'),
            ]),
            [POUCH]: { equipmentDetail: { combatStats: { drinkSlots: 2 } } },
        },
    });
    const dto = (hrids = [LUCKY, SWIFT, CHANNEL], slots = 3) => ({
        hrid: '/players/me',
        equipment: slots === 3 ? { '/equipment_types/pouch': { hrid: POUCH, enhancementLevel: 0 } } : {},
        abilities: [],
        food: [],
        drinks: hrids.map((hrid) => (hrid ? { hrid, triggers: [{ value: 123 }] } : null)),
    });
    const rows = (candidates) =>
        candidates.map((candidate, index) => ({
            candidate,
            cost: 0,
            attemptsDelta: -(100 - index),
            significant: true,
        }));
    const pick = (player, from, to, data = gameData()) =>
        generateDrinkCandidates(player, data).find((c) => c.currentHrid === from && c.upgradeHrid === to);
    const fight = () => ({ simulatedTime: 3.6e12, experienceGained: {}, deaths: {}, encounters: 100 });
    const context = (player, data = gameData()) => ({
        gameData: data,
        playerDTOs: [player],
        playerIndex: 0,
        playerHrid: player.hrid,
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 0,
        hours: 1,
        communityBuffs: {},
        seed: 17,
        baselineResult: fight(),
        baseline: { dps: 100, xpPerHour: 0, profitPerHour: 0, deathsPerHour: 0, encountersPerHour: 100 },
    });

    beforeEach(() => {
        resolveItemPrice.mockReturnValue({ price: 1000 });
        runSimulation.mockReset();
        runSimulation.mockResolvedValue(fight());
        calculateSimRevenue.mockReset();
        calculateSimRevenue.mockReturnValue({ netPerHour: 0, revenuePerHour: 0, costPerHour: 0 });
    });

    test.each(skillNames)('includes pure %s-level coffees and all their tiers', (skill) => {
        const additions = generateDrinkCandidates(dto([null, null, null]), gameData());
        expect(
            additions.filter((c) => c.buffFamily === `/buff_uniques/${skill}_coffee`).map((c) => c.upgradeHrid)
        ).toEqual([`/items/${skill}_coffee`, `/items/super_${skill}_coffee`, `/items/ultra_${skill}_coffee`]);
    });

    test('offers Lucky to Wisdom on a full bar, and keeps the actual game-shaped source untouched', () => {
        const player = dto();
        const before = structuredClone(player);
        const candidate = pick(player, LUCKY, WISDOM);
        expect(candidate).toMatchObject({
            type: 'drink',
            drinkIndex: 0,
            drinkCapacity: 3,
            currentHrid: LUCKY,
            upgradeHrid: WISDOM,
            description: 'Lucky Coffee → Wisdom Coffee',
        });
        expect(candidate.fillsFreeDrinkSlot).not.toBe(true);
        const changed = applyCandidateToDTO(player, candidate);
        expect(changed.drinks.map((d) => d.hrid)).toEqual([WISDOM, SWIFT, CHANNEL]);
        expect(changed.drinks[0].triggers).toEqual(
            gameData().itemDetailMap[WISDOM].consumableDetail.defaultCombatTriggers
        );
        expect(player).toEqual(before);
    });

    test('compares cheaper tiers too and never suggests the identical drink', () => {
        const player = dto([SUPER, LUCKY, WISDOM]);
        const sameFamily = generateDrinkCandidates(player, gameData()).filter(
            (c) => c.currentHrid === SUPER && c.buffFamily === '/buff_uniques/magic_coffee'
        );
        expect(sameFamily.map((c) => c.upgradeHrid)).toEqual([MAGIC, ULTRA]);
        expect(generateDrinkCandidates(player, gameData()).some((c) => c.currentHrid === c.upgradeHrid)).toBe(false);
    });

    test('never offers a family another slot already carries, including a locked saved slot', () => {
        const player = dto([LUCKY, SUPER, null], 1);
        const candidates = generateDrinkCandidates(player, gameData());
        expect(candidates.length).toBeGreaterThan(0);
        expect(candidates.every((c) => c.drinkIndex === 0 && c.currentHrid === LUCKY)).toBe(true);
        expect(candidates.some((c) => c.buffFamily === '/buff_uniques/magic_coffee')).toBe(false);
        expect(candidates.some((c) => c.upgradeHrid === LUCKY)).toBe(false);
    });

    test('does not replace unknown or restorative drinks or offer skilling-only tea', () => {
        const data = gameData();
        data.itemDetailMap['/items/wisdom_tea'] = structuredClone(data.itemDetailMap[WISDOM]);
        data.itemDetailMap['/items/wisdom_tea'].consumableDetail.usableInActionTypeMap = {
            '/action_types/milking': true,
        };
        data.itemDetailMap['/items/restorative'] = structuredClone(data.itemDetailMap[MAGIC]);
        data.itemDetailMap['/items/restorative'].consumableDetail.manapointRestore = 100;
        const candidates = generateDrinkCandidates(dto(['/items/unknown', '/items/restorative', null]), data);
        expect(candidates.every((c) => !c.currentHrid && c.drinkIndex === 2)).toBe(true);
        expect(candidates.some((c) => ['/items/wisdom_tea', '/items/restorative'].includes(c.upgradeHrid))).toBe(false);
    });

    test('has a linear single-slot bound and stable unique identities, not a combination search', () => {
        const data = gameData();
        const full = generateDrinkCandidates(dto(), data);
        expect(full.length).toBeLessThanOrEqual(3 * 25);
        expect(new Set(full.map(candidateAssignmentKey)).size).toBe(full.length);
        const empty = generateDrinkCandidates(dto([null, null, null]), data);
        expect(empty).toHaveLength(25);
        expect(empty.every((c) => c.fillsFreeDrinkSlot && c.freeDrinkSlots === 3)).toBe(true);
    });

    test('two replacements of the same source are alternatives in automatic and pinned budgets', () => {
        const player = dto();
        const choices = rows([pick(player, LUCKY, WISDOM), pick(player, LUCKY, MAGIC)]);
        expect(planWithinBudget(choices, 0, { singleLoadout: true }).picks).toHaveLength(1);
        const pinned = planWithinBudget(choices, 0, { singleLoadout: true, required: choices.map(candidateKey) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked[0].kind).toBe('conflict');
        expect(pinned.blocked[0].reason).toContain('they replace the same drink slot.');
        expect(pinned.blocked[0].reason).not.toContain('same buff family');
    });

    test('the same incoming family cannot be selected for two different outgoing slots', () => {
        const player = dto();
        const choices = rows([pick(player, LUCKY, MAGIC), pick(player, SWIFT, ULTRA)]);
        expect(planWithinBudget(choices, 0).picks).toHaveLength(1);
    });

    test.each([
        ['different outgoing drinks', [LUCKY, SWIFT, CHANNEL], 1],
        ['duplicate outgoing drinks', [LUCKY, LUCKY, CHANNEL], 1],
        ['a replacement and an addition', [LUCKY, null, CHANNEL], 1],
        ['two additions', [null, null, CHANNEL], 0],
    ])('pinned drinks name their incoming-family conflict for %s', (_label, hrids, secondSlot) => {
        const candidates = generateDrinkCandidates(dto(hrids), gameData());
        const choices = rows([
            candidates.find((c) => c.drinkIndex === 0 && c.upgradeHrid === MAGIC),
            candidates.find((c) => c.drinkIndex === secondSlot && c.upgradeHrid === ULTRA),
        ]);
        for (const ordered of [choices, [...choices].reverse()]) {
            const plan = planWithinBudget(ordered, 0, {
                singleLoadout: true,
                required: ordered.map(candidateKey),
            });
            expect(plan.picks).toEqual([]);
            expect(plan.blocked).toHaveLength(1);
            expect(plan.blocked[0]).toMatchObject({
                kind: 'conflict',
                ids: ordered.map(candidateKey),
            });
            expect(plan.blocked[0].reason).toContain('they would equip two drinks from the same buff family.');
            expect(plan.blocked[0].reason).not.toContain('same slot');
            expect(plan.blocked[0].reason).not.toContain('same drink slot');
        }
    });

    test('pinned tiers for one source name the drink slot even when their incoming family also overlaps', () => {
        const player = dto();
        const choices = rows([pick(player, LUCKY, MAGIC), pick(player, LUCKY, ULTRA)]);
        const plan = planWithinBudget(choices, 0, { singleLoadout: true, required: choices.map(candidateKey) });
        expect(plan.picks).toEqual([]);
        expect(plan.blocked).toHaveLength(1);
        expect(plan.blocked[0].reason).toContain('they replace the same drink slot.');
        expect(plan.blocked[0].reason).not.toContain('same buff family');
    });

    test('a tier change conflicts with replacing that same outgoing drink', () => {
        const player = dto([MAGIC, LUCKY, CHANNEL]);
        const choices = rows([pick(player, MAGIC, SUPER), pick(player, MAGIC, WISDOM)]);
        expect(planWithinBudget(choices, 0).picks).toHaveLength(1);
    });

    test('independent swaps combine with an addition and confirmation wears every chosen drink', async () => {
        const player = dto([LUCKY, SWIFT, null]);
        const choices = rows([pick(player, LUCKY, WISDOM), pick(player, SWIFT, MAGIC), pick(player, null, CHANNEL)]);
        const plan = planWithinBudget(choices, 0, { singleLoadout: true });
        expect(plan.picks).toHaveLength(3);
        const outcome = await confirmUpgradeBudgetPlan(plan.picks, context(player));
        expect(outcome.ok).toBe(true);
        expect(runSimulation.mock.calls.at(-1)[0].playerDTOs[0].drinks.map((d) => d.hrid)).toEqual([
            WISDOM,
            MAGIC,
            CHANNEL,
        ]);
        expect(player.drinks.map((d) => d?.hrid)).toEqual([LUCKY, SWIFT, undefined]);
    });

    test('conflicting swaps are refused before a confirmation simulation', async () => {
        const player = dto();
        const choices = rows([pick(player, LUCKY, WISDOM), pick(player, LUCKY, MAGIC)]);
        const outcome = await confirmUpgradeBudgetPlan(choices, context(player));
        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toMatch(/cannot both be worn/);
        expect(runSimulation).not.toHaveBeenCalled();
    });

    test('an absent outgoing source is refused instead of overwriting the stale slot', () => {
        const candidate = pick(dto(), LUCKY, WISDOM);
        expect(() => applyCandidateToDTO(dto([MAGIC, SWIFT, CHANNEL]), candidate)).toThrow(/no longer/);
    });

    test('a moved unique outgoing source is followed without touching the other slots', () => {
        const candidate = pick(dto(), LUCKY, WISDOM);
        const changed = applyCandidateToDTO(dto([SWIFT, LUCKY, CHANNEL]), candidate);
        expect(changed.drinks.map((d) => d.hrid)).toEqual([SWIFT, WISDOM, CHANNEL]);
    });

    test('a duplicate incoming family at another tier is rejected', () => {
        const candidate = pick(dto(), LUCKY, MAGIC);
        expect(() => applyCandidateToDTO(dto([LUCKY, SUPER, CHANNEL]), candidate)).toThrow(/family/);
    });

    test('a source saved only beyond capacity cannot be followed into a locked slot', () => {
        const candidate = { ...pick(dto(), LUCKY, WISDOM), drinkCapacity: 1 };
        expect(() => applyCandidateToDTO(dto([MAGIC, LUCKY, CHANNEL], 1), candidate)).toThrow(/no longer/);
    });

    test('an overfull addition never overwrites an occupied slot', () => {
        const candidate = pick(dto([null, null, null]), null, WISDOM);
        expect(() => applyCandidateToDTO(dto(), candidate)).toThrow(/cannot fit/);
    });

    test('a duplicate source uses its named slot, never the first matching copy', () => {
        const player = dto([LUCKY, LUCKY, CHANNEL]);
        const candidate = generateDrinkCandidates(player, gameData()).find(
            (c) => c.drinkIndex === 1 && c.upgradeHrid === WISDOM
        );
        expect(applyCandidateToDTO(player, candidate).drinks.map((d) => d.hrid)).toEqual([LUCKY, WISDOM, CHANNEL]);
    });

    test('duplicate source drinks in distinct slots can be replaced together with different families', async () => {
        const player = dto([LUCKY, LUCKY, CHANNEL]);
        const candidates = generateDrinkCandidates(player, gameData());
        const choices = rows([
            candidates.find((c) => c.drinkIndex === 0 && c.upgradeHrid === WISDOM),
            candidates.find((c) => c.drinkIndex === 1 && c.upgradeHrid === MAGIC),
        ]);
        const plan = planWithinBudget(choices, 0, { singleLoadout: true, required: choices.map(candidateKey) });
        expect(plan.picks).toHaveLength(2);
        expect((await confirmUpgradeBudgetPlan(plan.picks, context(player))).ok).toBe(true);
        expect(runSimulation.mock.calls.at(-1)[0].playerDTOs[0].drinks.map((drink) => drink.hrid)).toEqual([
            WISDOM,
            MAGIC,
            CHANNEL,
        ]);
        expect(player.drinks.map((drink) => drink.hrid)).toEqual([LUCKY, LUCKY, CHANNEL]);
    });

    test('old remembered tier candidates without family metadata still apply', () => {
        const old = {
            type: 'drink',
            slot: 'drink_0',
            drinkIndex: 0,
            currentHrid: MAGIC,
            upgradeHrid: SUPER,
            buffFamily: '/buff_uniques/magic_coffee',
        };
        expect(applyCandidateToDTO(dto([MAGIC, LUCKY, CHANNEL]), old).drinks[0].hrid).toBe(SUPER);
    });
    const analyze = async ({ missing = [], twoPlayers = false } = {}) => {
        const data = gameData();
        buildGameDataPayload.mockReturnValue(data);
        plannedWorkerCount.mockReturnValue(1);
        const player = dto([LUCKY], 1);
        const roster = twoPlayers ? [{ ...dto([CHANNEL], 1), hrid: '/players/other' }, player] : [player];
        runSimulation.mockImplementation(async ({ playerDTOs }) => {
            const drinks = playerDTOs[twoPlayers ? 1 : 0].drinks;
            const wisdom = drinks.some((drink) => drink?.hrid === WISDOM);
            const unpriced = drinks.map((drink) => drink?.hrid).filter((hrid) => missing.includes(hrid));
            return {
                ...fight(),
                experienceGained: { [player.hrid]: { magic: wisdom ? 112 : 100 } },
                revenue: {
                    netPerHour: wisdom ? 80 : 100,
                    revenuePerHour: wisdom ? 100 : 110,
                    costPerHour: wisdom ? 20 : 10,
                    unpricedConsumables: unpriced,
                    unpricedRates: Object.fromEntries(unpriced.map((hrid) => [hrid, 12])),
                },
            };
        });
        calculateSimRevenue.mockImplementation((result) => result.revenue);
        const result = await runUpgradeAnalysis(
            {
                playerDTOs: roster,
                playerIndex: twoPlayers ? 1 : 0,
                selfHrid: '/players/other',
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                upgradeMode: 'drink',
            },
            null,
            {}
        );
        return {
            ...result,
            player,
            row: result.results.find((r) => r.candidate.currentHrid === LUCKY && r.candidate.upgradeHrid === WISDOM),
        };
    };

    test('the real analysis keeps XP gains and profit losses separate, with no one-time drink charge', async () => {
        const { row, player, context: analysis } = await analyze({ twoPlayers: true });
        expect(row.metrics.xpPerHour).toBe(112);
        expect(row.deltas.xp).toBeCloseTo(12);
        expect(row.economics.profitGainPerHour).toBe(-20);
        expect(row.metrics.costPerHour).toBe(20);
        expect(row.cost).toBe(0);
        expect(row.costDetail.source).toBe('ongoing');
        expect(player.drinks[0].hrid).toBe(LUCKY);
        expect(runSimulation.mock.calls.every(([params]) => params.playerDTOs[0].drinks[0].hrid === CHANNEL)).toBe(
            true
        );
        expect(runSimulation.mock.calls.every(([params]) => params.seed === analysis.seed)).toBe(true);
        expect(seedSimPriceCache.mock.calls.at(-1)[2].consumableHrids).toEqual(
            expect.arrayContaining([LUCKY, WISDOM, MAGIC, SUPER, ULTRA])
        );
    });

    test('unpriced incoming coffee retains XP results but cannot win or be pinned in a profit budget', async () => {
        const { row } = await analyze({ missing: [WISDOM] });
        expect(row.costUnpriced).toEqual([WISDOM]);
        expect(row.costUnpricedBaseline).toBeUndefined();
        expect(row.significantBy.profit).toBe(false);
        expect(row.goldPer.profit).toBe(Infinity);
        expect(row.economics.roiAnnualPct).toBeNull();
        const eligible = { ...row, attemptsDelta: -10 };
        expect(planWithinBudget([eligible], 0, { excludeCostUnpriced: true }).picks).toEqual([]);
        expect(
            planWithinBudget([eligible], 0, { excludeCostUnpriced: true, required: [candidateKey(eligible)] })
                .blocked[0].kind
        ).toBe('cost-unpriced');
        expect(planWithinBudget([eligible], 0, { includeUnmeasured: true }).picks).toHaveLength(1);
    });

    test('an unpriced outgoing coffee makes the comparison unknown, not a claimed ceiling', async () => {
        const { row, context: analysis } = await analyze({ missing: [LUCKY] });
        expect(row.costUnpriced).toEqual([LUCKY]);
        expect(row.costUnpricedBaseline).toEqual([LUCKY]);
        expect(row.economics.costUnpricedBaseline).toEqual([LUCKY]);
        expect(row.economics.paybackHours).toBe(Infinity);
        expect(row.economics.roiAnnualPct).toBeNull();
        expect(row.significantBy.profit).toBe(false);
        const plan = planWithinBudget([{ ...row, attemptsDelta: -10 }], 0, { excludeCostUnpriced: true });
        expect(plan.picks).toEqual([]);
        expect(plan.skipped[0].reason).toContain('unknown');
        const confirmed = await confirmUpgradeBudgetPlan([row], analysis);
        expect(confirmed.ok).toBe(true);
        expect(confirmed.provisional).toBe(true);
        expect(confirmed.costUnpricedBaseline).toEqual([LUCKY]);
        expect(confirmed.economics.roiAnnualPct).toBeNull();
    });

    test('both missing drink prices remain flagged across JSON save and basket confirmation', async () => {
        const { row, context: analysis } = await analyze({ missing: [LUCKY, WISDOM] });
        const restored = JSON.parse(JSON.stringify(row));
        expect(restored.costUnpriced).toEqual([WISDOM, LUCKY]);
        expect(restored.costUnpricedBaseline).toEqual([LUCKY]);
        const confirmed = await confirmUpgradeBudgetPlan([restored], { ...analysis, priceCache: {} });
        expect(confirmed.ok).toBe(true);
        expect(confirmed.costUnpriced).toEqual([WISDOM, LUCKY]);
        expect(confirmed.costUnpricedBaseline).toEqual([LUCKY]);
        expect(restored.candidate.drinkFamilyHrids).toContain(WISDOM);
    });

    test('all new drink swap and tier candidates remain excluded from the Labyrinth', () => {
        const player = dto();
        const candidates = generateDrinkCandidates(player, gameData());
        expect(candidates.length).toBeGreaterThan(0);
        expect(candidates.every((candidate) => !candidateAppliesToDTO(candidate, player, gameData()))).toBe(true);
    });
});

describe('upgrade trims: Score and drink relevance', () => {
    const NOISY = { dps: false, xp: false, profit: false, encounters: false, deaths: false };
    const scored = (name, { goldPer, sig = {}, deltas = {}, swap = false, gain = 0 }) => ({
        candidate: swap
            ? { type: 'drink', description: name, currentHrid: '/items/ultra_melee_coffee', drinkIndex: 0 }
            : { description: name },
        goldPer: { dps: Infinity, xp: Infinity, profit: Infinity, encounters: Infinity, deaths: Infinity, ...goldPer },
        economics: { repayHours: Infinity, profitGainPerHour: gain },
        significantBy: { ...NOISY, ...sig },
        deltas: { dps: 0, xp: 0, profit: 0, deaths: 0, encounters: 0, ...deltas },
    });

    describe('deaths are judged on the counts, not on the percentage', () => {
        test('200 deaths becoming 2 clears the noise; 6 becoming 3 and 0 becoming 0 do not', () => {
            expect(deathCountsDiffer(200, 2)).toBe(true);
            expect(deathCountsDiffer(6, 3)).toBe(false);
            expect(deathCountsDiffer(0, 0)).toBe(false);
            expect(deathCountsDiffer(0, 10)).toBe(true);
            expect(deathCountsDiffer(0, 3)).toBe(false);
        });

        test('significantDeltas uses the counts when it has them, so a real survival upgrade is not "noise"', () => {
            const deltas = { dps: 0, xp: 0, profit: 0, deaths: -99, encounters: 0 };
            // the percentage error of 200 -> 2 is 71%: 1.96 * 71 = 139 > 99, the old verdict
            const noise = { dps: 1, xp: 1, profit: 1, deaths: 71, encounters: 1 };
            expect(significantDeltas(deltas, noise).deaths).toBe(false);
            expect(significantDeltas(deltas, noise, { deathCounts: { baseline: 200, upgraded: 2 } }).deaths).toBe(true);
            const small = { ...deltas, deaths: -50 };
            expect(significantDeltas(small, noise, { deathCounts: { baseline: 6, upgraded: 3 } }).deaths).toBe(false);
        });
    });

    describe('a cheaper swap ranks no lower than a free swap that is worse in every way', () => {
        const free = (name, gain, dpsPct, sigProfit) => {
            const base = { profitPerHour: 1000 };
            const up = { profitPerHour: 1000 + gain };
            const deltas = { dps: dpsPct, xp: 0, profit: gain / 10, deaths: 0, encounters: dpsPct };
            return {
                candidate: {
                    type: 'drink',
                    description: name,
                    currentHrid: '/items/ultra_melee_coffee',
                    drinkIndex: 0,
                },
                cost: 0,
                deltas,
                // the real economics: a free row reads repay 0 whatever it earns
                economics: computeEconomics(0, base, up),
                goldPer: {
                    dps: Infinity,
                    xp: Infinity,
                    profit: gain > 0 ? 0 : Infinity,
                    deaths: Infinity,
                    encounters: Infinity,
                },
                significantBy: { dps: true, xp: false, profit: sigProfit, encounters: true, deaths: false },
            };
        };

        test('the worse swap no longer earns a repay placing the cheaper one is denied', () => {
            const cheaper = free('Defense Coffee', 80_000, -17, true);
            const worse = free('Ultra Defense Coffee', -67_000, -17, true);
            const rows = [cheaper, worse];
            assignRankScores(rows);
            expect(worse.score).toBe(0);
            expect(cheaper.score).toBeGreaterThanOrEqual(worse.score);
            assignScores(rows);
            expect(cheaper.score).toBeGreaterThanOrEqual(worse.score);
        });

        test('a swap that loses DPS beyond noise and gains only a within-noise profit sliver scores 0', () => {
            const sliver = free('Sliver Coffee', 900, -17, false);
            const real = free('Real', 5_000, 2, true);
            const rows = [sliver, real];
            assignRankScores(rows);
            expect(sliver.score).toBe(0);
            expect(real.score).toBeGreaterThan(0);
            assignScores(rows);
            expect(sliver.score).toBe(0);
        });

        test('a free row that does gain keeps its repay placing', () => {
            const real = free('Real', 5_000, 2, true);
            real.significantBy.dps = true;
            const rows = [real];
            assignRankScores(rows);
            expect(real.rankPoints.repay).toMatchObject({ place: 1 });
        });
    });

    describe('a deaths change counts toward Score only when it clears the noise', () => {
        const rows = () => [
            // deaths 0.06 -> 0.03/hr: a one or two death difference, inside its Poisson error
            scored('noise deaths', { goldPer: { deaths: 0 }, deltas: { deaths: -50 }, sig: { deaths: false } }),
            scored('real dps', { goldPer: { dps: 5 }, deltas: { dps: 2 }, sig: { dps: true } }),
        ];

        test('points scale: a noisy deaths drop earns nothing', () => {
            const r = rows();
            assignRankScores(r);
            expect(r[0].score).toBe(0);
            expect(r[0].rankPoints.deaths).toBeUndefined();
            expect(r[1].score).toBeGreaterThan(0);
        });

        test('percent-of-best scale: a noisy deaths drop earns nothing', () => {
            const r = rows();
            assignScores(r);
            // no row has a deaths figure left, so the column says nothing about anyone
            expect(r[0].scoreParts.deaths).toBeUndefined();
            expect(r[0].score).toBe(0);
            expect(r[1].score).toBe(100);
        });

        test('a real deaths drop that clears the noise still scores', () => {
            const r = [
                scored('real deaths', { goldPer: { deaths: 0 }, deltas: { deaths: -80 }, sig: { deaths: true } }),
                scored('other', { goldPer: { dps: 5 }, sig: { dps: true } }),
            ];
            assignRankScores(r);
            expect(r[0].rankPoints.deaths).toMatchObject({ place: 1 });
        });

        test('a row from an older run, with no verdict, keeps the deaths figure it had', () => {
            const r = [scored('old', { goldPer: { deaths: 0 } })];
            delete r[0].significantBy;
            assignRankScores(r);
            expect(r[0].rankPoints.deaths).toMatchObject({ place: 1 });
        });
    });

    describe('a cheaper coffee swap is not ranked as an upgrade', () => {
        const cheaper = () =>
            scored('Ultra Melee Coffee → Defense Coffee', {
                swap: true,
                gain: 80_000,
                goldPer: { dps: Infinity, profit: 0 },
                deltas: { dps: -17, profit: 2 },
                sig: { dps: true, profit: true },
            });
        const real = () =>
            scored('Ring', { goldPer: { dps: 50, profit: 50 }, deltas: { dps: 1, profit: 1 }, sig: { dps: true } });

        test('it scores 0 and takes no placing from a real upgrade', () => {
            const r = [cheaper(), real()];
            assignRankScores(r);
            expect(r[0].score).toBe(0);
            expect(r[1].rankPoints.profit).toMatchObject({ place: 1, points: RANK_PLACES });
        });

        test('on the percent scale it does not become the column best the others are measured against', () => {
            const r = [cheaper(), real()];
            assignScores(r);
            expect(r[0].score).toBe(0);
            expect(r[1].scoreParts.profit.pct).toBe(100);
        });

        test('a swap that also improves something beyond noise stays ranked', () => {
            const wisdom = scored('Ultra Melee Coffee → Wisdom Coffee', {
                swap: true,
                gain: 100,
                goldPer: { xp: 0, profit: 0 },
                deltas: { dps: -17, xp: 5, profit: 0.4 },
                sig: { dps: true, xp: true },
            });
            const r = [wisdom, real()];
            assignRankScores(r);
            expect(r[0].score).toBeGreaterThan(0);
        });
    });

    describe('drinks the build cannot use are not simulated', () => {
        const SWORD = '/items/test_sword';
        const buff = (type) => [{ uniqueHrid: `/buff_uniques/${type}`, typeHrid: `/buff_types/${type}` }];
        const coffee = (hrid, name, type) => [
            hrid,
            {
                name,
                itemLevel: 20,
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    hitpointRestore: 0,
                    manapointRestore: 0,
                    cooldownDuration: 300,
                    buffs: buff(type),
                    defaultCombatTriggers: [{ dependencyHrid: '/combat_trigger_dependencies/self' }],
                },
            },
        ];
        const ability = (style, manaCost = 10) => ({
            manaCost,
            abilityEffects: [
                { effectType: '/ability_effect_types/damage', combatStyleHrid: `/combat_styles/${style}` },
            ],
        });
        const data = (weaponStats = { slashDamage: 10 }, abilities = { '/abilities/frenzy': ability('slash') }) => ({
            abilityDetailMap: abilities,
            itemDetailMap: {
                [SWORD]: { name: 'Sword', equipmentDetail: { combatStats: weaponStats } },
                '/items/test_pouch': { name: 'Pouch', equipmentDetail: { combatStats: {} } },
                '/items/bloom_ring': { name: 'Bloom Ring', equipmentDetail: { combatStats: { bloom: 0.1 } } },
                '/items/enh_ring': {
                    name: 'Enh Ring',
                    equipmentDetail: { combatStats: {}, combatEnhancementBonuses: { blaze: 0.01 } },
                },
                ...Object.fromEntries([
                    coffee('/items/ultra_melee_coffee', 'Ultra Melee Coffee', 'melee_level'),
                    coffee('/items/magic_coffee', 'Magic Coffee', 'magic_level'),
                    coffee('/items/ranged_coffee', 'Ranged Coffee', 'ranged_level'),
                    coffee('/items/intelligence_coffee', 'Intelligence Coffee', 'intelligence_level'),
                    coffee('/items/channeling_coffee', 'Channeling Coffee', 'cast_speed'),
                    coffee('/items/wisdom_coffee', 'Wisdom Coffee', 'wisdom'),
                    coffee('/items/lucky_coffee', 'Lucky Coffee', 'rare_find'),
                    coffee('/items/defense_coffee', 'Defense Coffee', 'defense_level'),
                ]),
            },
        });
        const player = (abilities = ['/abilities/frenzy']) => ({
            equipment: { '/equipment_types/main_hand': { hrid: SWORD }, ...FULL_POUCH },
            abilities: abilities.map((hrid) => ({ hrid })),
            drinks: [{ hrid: '/items/ultra_melee_coffee' }, null, null],
        });
        const offered = (dto, gd) =>
            generateDrinkCandidates(dto, gd)
                .filter((c) => c.currentHrid)
                .map((c) => c.upgradeHrid);

        test('a melee-only build is not offered Magic or Ranged coffee, and keeps the rest', () => {
            const list = offered(player(), data());
            expect(list).not.toContain('/items/magic_coffee');
            expect(list).not.toContain('/items/ranged_coffee');
            expect(list).toEqual(
                expect.arrayContaining([
                    '/items/defense_coffee',
                    '/items/wisdom_coffee',
                    '/items/lucky_coffee',
                    '/items/intelligence_coffee',
                    '/items/channeling_coffee',
                ])
            );
        });

        test('an equipped magic ability keeps the Magic coffee in play for a melee weapon', () => {
            const gd = data(
                { slashDamage: 10 },
                { '/abilities/frenzy': ability('slash'), '/abilities/fire': ability('magic') }
            );
            const list = offered(player(['/abilities/frenzy', '/abilities/fire']), gd);
            expect(list).toContain('/items/magic_coffee');
            expect(list).not.toContain('/items/ranged_coffee');
        });

        const withRing = (hrid) => {
            const dto = player();
            dto.equipment = { ...dto.equipment, '/equipment_types/ring': { hrid } };
            return dto;
        };

        test('gear that rolls Bloom or Blaze keeps Magic coffee for a melee build, and still drops Ranged', () => {
            for (const hrid of ['/items/bloom_ring', '/items/enh_ring']) {
                const list = offered(withRing(hrid), data());
                expect(list).toContain('/items/magic_coffee');
                expect(list).not.toContain('/items/ranged_coffee');
            }
        });

        test('an aura whose buffs scale with Ranged keeps Ranged coffee although it has no combat style', () => {
            const aura = {
                manaCost: 10,
                abilityEffects: [
                    {
                        effectType: '/ability_effect_types/buff',
                        combatStyleHrid: '',
                        buffs: [{ typeHrid: '/buff_types/critical_rate', multiplierForSkillHrid: '/skills/ranged' }],
                    },
                ],
            };
            const gd = data(
                { slashDamage: 10 },
                { '/abilities/frenzy': ability('slash'), '/abilities/critical_aura': aura }
            );
            const list = offered(player(['/abilities/frenzy', '/abilities/critical_aura']), gd);
            expect(list).toContain('/items/ranged_coffee');
            expect(list).not.toContain('/items/magic_coffee');
        });

        test('a worn item the game data does not describe keeps everything', () => {
            const list = offered(withRing('/items/mystery_ring'), data());
            expect(list).toContain('/items/magic_coffee');
            expect(list).toContain('/items/ranged_coffee');
        });

        test('a magic weapon keeps Magic coffee and drops Ranged', () => {
            const list = offered(player(), data({ magicDamage: 10 }));
            expect(list).toContain('/items/magic_coffee');
            expect(list).not.toContain('/items/ranged_coffee');
        });

        test('no ability costs mana: Intelligence coffee has no use; no abilities at all: Channeling has none', () => {
            const free = offered(player(), data({ slashDamage: 10 }, { '/abilities/frenzy': ability('slash', 0) }));
            expect(free).not.toContain('/items/intelligence_coffee');
            const none = offered({ ...player([]) }, data());
            expect(none).not.toContain('/items/channeling_coffee');
            expect(none).not.toContain('/items/intelligence_coffee');
        });

        test('when the data cannot settle it (no weapon, an ability missing from the game data), everything is kept', () => {
            const noWeapon = { ...player(), equipment: FULL_POUCH };
            expect(offered(noWeapon, data())).toContain('/items/magic_coffee');
            expect(offered(player(['/abilities/unknown']), data())).toContain('/items/ranged_coffee');
        });
    });
});

describe('weapon swaps across lines of the same style', () => {
    const OFF = '/equipment_types/off_hand';
    const TWO_HAND_SLOT = '/equipment_types/two_hand';
    const ranged = (rangedDamage) => ({ rangedDamage, rangedAccuracy: rangedDamage / 2 });
    // Shapes and levels read off the test server's game data (2026-12-02): Griffin Bulwark T95 two-hand with only
    // defensiveDamage 1.1 (defense 95, ★ defense 110), Spiked Bulwark T85 defensiveDamage 0.88 (defense 85), Chaotic
    // Flail T95 main hand smashDamage 2.25, Cursed Bow T95 two-hand rangedDamage 1.3 (ranged 95), Sundering
    // Crossbow T95 main hand. The other entries are stand-ins
    const weapon = (name, type, itemLevel, combatStats, requirement = 0, skill = 'ranged') => ({
        name,
        itemLevel,
        isTradable: true,
        sortIndex: itemLevel,
        equipmentDetail: {
            type,
            combatStats,
            levelRequirements: requirement ? [{ skillHrid: `/skills/${skill}`, level: requirement }] : [],
        },
    });
    const gameData = () => ({
        actionDetailMap: {},
        itemDetailMap: {
            '/items/sundering_crossbow': weapon('Sundering Crossbow', MAIN_HAND, 95, ranged(40), 95),
            '/items/manticore_shield': weapon('Manticore Shield', OFF, 95, { rangedAccuracy: 5, armor: 10 }),
            '/items/cursed_bow': weapon(
                'Cursed Bow',
                TWO_HAND_SLOT,
                95,
                { attackInterval: 3200000000, rangedDamage: 1.3 },
                95
            ),
            '/items/vampiric_bow': weapon('Vampiric Bow', TWO_HAND_SLOT, 85, ranged(45), 85),
            '/items/soul_hunter_crossbow': weapon('Soul Hunter Crossbow', MAIN_HAND, 85, ranged(30), 85),
            // A same-tier ranged main hand the character cannot yet wear, and one it can
            '/items/locked_crossbow': weapon('Locked Crossbow', MAIN_HAND, 95, ranged(42), 120),
            '/items/other_crossbow': weapon('Other Crossbow', MAIN_HAND, 95, ranged(41), 90),
            '/items/blazing_trident': weapon(
                'Blazing Trident',
                MAIN_HAND,
                95,
                { magicDamage: 50, fireAmplify: 0.3, damageType: '/damage_types/fire' },
                95,
                'magic'
            ),
            '/items/griffin_bulwark': weapon(
                'Griffin Bulwark',
                TWO_HAND_SLOT,
                95,
                { attackInterval: 3600000000, defensiveDamage: 1.1 },
                95,
                'defense'
            ),
            '/items/griffin_bulwark_refined': weapon(
                'Griffin Bulwark ★',
                TWO_HAND_SLOT,
                95,
                { attackInterval: 3600000000, defensiveDamage: 1.3 },
                110,
                'defense'
            ),
            '/items/spiked_bulwark': weapon(
                'Spiked Bulwark',
                TWO_HAND_SLOT,
                85,
                { attackInterval: 3600000000, defensiveDamage: 0.88 },
                85,
                'defense'
            ),
            '/items/holy_bulwark': weapon(
                'Holy Bulwark',
                TWO_HAND_SLOT,
                70,
                { attackInterval: 3600000000, defensiveDamage: 0.6 },
                70,
                'defense'
            ),
            '/items/chaotic_flail': weapon(
                'Chaotic Flail',
                MAIN_HAND,
                95,
                { attackInterval: 3300000000, smashDamage: 2.25 },
                95,
                'attack'
            ),
            // A two-handed smash weapon that is not a bulwark
            '/items/great_hammer': weapon('Great Hammer', TWO_HAND_SLOT, 95, { smashDamage: 2.4 }, 95, 'attack'),
            '/items/brutal_shield': weapon('Brutal Shield', OFF, 95, { smashAccuracy: 5, armor: 10 }, 0),
        },
    });
    const crossbowLoadout = (rangedLevel = 100) => ({
        rangedLevel,
        magicLevel: 100,
        defenseLevel: 120,
        attackLevel: 100,
        equipment: {
            [MAIN_HAND]: { hrid: '/items/sundering_crossbow', enhancementLevel: 10 },
            [OFF]: { hrid: '/items/manticore_shield', enhancementLevel: 5 },
        },
        abilities: [],
    });
    const offered = (candidates) => candidates.map((c) => c.upgradeHrid);

    test('a crossbow loadout tries the same-tier Cursed Bow, which drops the shield', () => {
        const candidates = generateCandidates(crossbowLoadout(), gameData(), 'equipment');
        const bow = candidates.find((c) => c.upgradeHrid === '/items/cursed_bow');
        expect(bow).toBeDefined();
        expect(bow).toMatchObject({
            type: 'cross_slot',
            addedSlots: { [TWO_HAND_SLOT]: { hrid: '/items/cursed_bow', enhancementLevel: 10 } },
            clearedSlots: [MAIN_HAND, OFF],
        });
        expect(bow.removedItems).toEqual([
            { hrid: '/items/sundering_crossbow', enhancementLevel: 10 },
            { hrid: '/items/manticore_shield', enhancementLevel: 5 },
        ]);
        // Installed, the two-hander leaves no off hand behind
        const after = applyCandidateToDTO(crossbowLoadout(), bow);
        expect(after.equipment[OFF]).toBeFalsy();
        expect(after.equipment[TWO_HAND_SLOT]).toMatchObject({ hrid: '/items/cursed_bow' });
    });

    test('another same-tier line in the same hand is a sidegrade row, never the next tier', () => {
        const candidates = generateCandidates(crossbowLoadout(), gameData(), 'equipment');
        const other = candidates.filter((c) => c.upgradeHrid === '/items/other_crossbow');
        expect(other).toHaveLength(1);
        expect(other[0]).toMatchObject({ type: 'tier', sidegrade: true, slot: MAIN_HAND, upgradeLevel: 10 });
        expect(other[0].caveat).toContain('same tier');
    });

    test('lower tiers, other styles and weapons above the character level are not offered', () => {
        const hrids = offered(generateCandidates(crossbowLoadout(), gameData(), 'equipment'));
        expect(hrids).not.toContain('/items/vampiric_bow');
        expect(hrids).not.toContain('/items/soul_hunter_crossbow');
        expect(hrids).not.toContain('/items/blazing_trident');
        expect(hrids).not.toContain('/items/griffin_bulwark');
        expect(hrids).not.toContain('/items/locked_crossbow');
        // Below Cursed Bow's requirement, it is out too
        expect(offered(generateCandidates(crossbowLoadout(94), gameData(), 'equipment'))).not.toContain(
            '/items/cursed_bow'
        );
    });

    test('a worn T95 bulwark tries the T85 one, as a saving, and only there', () => {
        expect(WEAPON_SAVING_SWAPS.get('/items/griffin_bulwark')).toBe('/items/spiked_bulwark');
        const tank = {
            defenseLevel: 120,
            equipment: { [TWO_HAND_SLOT]: { hrid: '/items/griffin_bulwark', enhancementLevel: 10 } },
            abilities: [],
        };
        const candidates = generateCandidates(tank, gameData(), 'equipment');
        const saving = candidates.filter((c) => c.upgradeHrid === '/items/spiked_bulwark');
        expect(saving).toHaveLength(1);
        expect(saving[0]).toMatchObject({ type: 'tier', saving: true, upgradeLevel: 10 });
        expect(saving[0].caveat).toContain('saves');
        expect(candidateAppliesToDTO(saving[0], tank, gameData())).toBe(true);
        // Not a "saving" for anyone not wearing the T95 bulwark
        const otherTank = { equipment: { [TWO_HAND_SLOT]: { hrid: '/items/cursed_bow', enhancementLevel: 10 } } };
        expect(candidateAppliesToDTO(saving[0], otherTank, gameData())).toBe(false);
        // Any other lower tier stays out
        expect(offered(candidates).filter((hrid) => hrid !== '/items/spiked_bulwark')).not.toContain(
            '/items/vampiric_bow'
        );
    });

    test('the saving reads as gold handed back when the T95 sells for more than the T85 costs', () => {
        getItemPrices.mockImplementation((hrid, level) => {
            if (level !== 10) return null;
            if (hrid === '/items/spiked_bulwark') return { ask: 20_000_000, bid: 18_000_000 };
            if (hrid === '/items/griffin_bulwark') return { ask: 300_000_000, bid: 250_000_000 };
            return null;
        });
        resolveItemPrice.mockImplementation(conservativeBook());
        const tank = { equipment: { [TWO_HAND_SLOT]: { hrid: '/items/griffin_bulwark', enhancementLevel: 10 } } };
        const [saving] = generateCandidates(tank, gameData(), 'equipment').filter(
            (c) => c.upgradeHrid === '/items/spiked_bulwark'
        );
        expect(calculateUpgradeCost(saving, gameData())).toBeLessThan(0);
    });

    const wearing = (hrid, levels = { defenseLevel: 120, attackLevel: 120, rangedLevel: 120 }) => ({
        ...levels,
        equipment: { [hrid.includes('flail') ? MAIN_HAND : TWO_HAND_SLOT]: { hrid, enhancementLevel: 10 } },
        abilities: [],
    });

    // The equivalent-only rule (maintainer, 2026-12-03): a worn ★ is offered other lines' ★ and never their plain
    // version, a worn plain weapon the plain versions and never a ★
    const withStars = () => {
        const data = gameData();
        const map = data.itemDetailMap;
        const star = (hrid, name) => {
            const base = map[hrid];
            map[`${hrid}_refined`] = {
                ...base,
                name: `${name} ★`,
                isTradable: false,
                equipmentDetail: {
                    ...base.equipmentDetail,
                    levelRequirements: base.equipmentDetail.levelRequirements.map((r) => ({ ...r, level: 110 })),
                },
            };
        };
        star('/items/sundering_crossbow', 'Sundering Crossbow');
        star('/items/cursed_bow', 'Cursed Bow');
        star('/items/other_crossbow', 'Other Crossbow');
        star('/items/chaotic_flail', 'Chaotic Flail');
        star('/items/great_hammer', 'Great Hammer');
        star('/items/spiked_bulwark', 'Spiked Bulwark');
        star('/items/blazing_trident', 'Blazing Trident');
        return data;
    };
    const starCrossbow = (rangedLevel = 120, level = 20) => ({
        rangedLevel,
        magicLevel: 100,
        defenseLevel: 120,
        attackLevel: 100,
        equipment: {
            [MAIN_HAND]: { hrid: '/items/sundering_crossbow_refined', enhancementLevel: level },
            [OFF]: { hrid: '/items/manticore_shield', enhancementLevel: 5 },
        },
        abilities: [],
    });

    test('a worn ★ crossbow is offered the other lines only as ★, in the same hand and as a hand switch', () => {
        const candidates = generateCandidates(starCrossbow(), withStars(), 'equipment');
        const hrids = offered(candidates);
        expect(hrids).toContain('/items/other_crossbow_refined');
        expect(hrids).toContain('/items/cursed_bow_refined');
        expect(hrids).not.toContain('/items/other_crossbow');
        expect(hrids).not.toContain('/items/cursed_bow');
        const bow = candidates.find((c) => c.upgradeHrid === '/items/cursed_bow_refined');
        expect(bow).toMatchObject({ type: 'cross_slot', upgradeLevel: 20, sidegrade: true });
        expect(bow.addedSlots[TWO_HAND_SLOT]).toEqual({ hrid: '/items/cursed_bow_refined', enhancementLevel: 20 });
        const other = candidates.find((c) => c.upgradeHrid === '/items/other_crossbow_refined');
        expect(other).toMatchObject({ type: 'tier', crossLine: true, sidegrade: true, upgradeLevel: 20 });
    });

    test('a worn plain crossbow is offered the plain versions and never a ★', () => {
        const hrids = offered(generateCandidates(crossbowLoadout(120), withStars(), 'equipment'));
        expect(hrids).toContain('/items/other_crossbow');
        expect(hrids).toContain('/items/cursed_bow');
        expect(hrids.filter((hrid) => hrid.endsWith('_refined') && !hrid.startsWith('/items/sundering'))).toEqual([]);
    });

    test('a worn ★ two-hander is offered one-hand ★ only, with the off hand; a plain one the plain ones', () => {
        const star = {
            rangedLevel: 120,
            equipment: { [TWO_HAND_SLOT]: { hrid: '/items/cursed_bow_refined', enhancementLevel: 20 } },
            abilities: [],
        };
        const swaps = generateCandidates(star, withStars(), 'equipment').filter((c) => c.type === 'cross_slot');
        expect(offered(swaps)).toContain('/items/sundering_crossbow_refined');
        expect(offered(swaps)).toContain('/items/other_crossbow_refined');
        expect(offered(swaps)).not.toContain('/items/sundering_crossbow');
        expect(offered(swaps)).not.toContain('/items/other_crossbow');
        const plain = { ...star, equipment: { [TWO_HAND_SLOT]: { hrid: '/items/cursed_bow', enhancementLevel: 20 } } };
        const plainSwaps = generateCandidates(plain, withStars(), 'equipment').filter((c) => c.type === 'cross_slot');
        expect(offered(plainSwaps)).toContain('/items/sundering_crossbow');
        expect(offered(plainSwaps).filter((hrid) => hrid.endsWith('_refined'))).toEqual([]);
    });

    test('a hand switch skips a magic weapon of another element, like the same-hand swap does', () => {
        const data = gameData();
        const magic = (name, slot, element) =>
            weapon(name, slot, 95, { magicDamage: 50, damageType: `/damage_types/${element}` }, 95, 'magic');
        data.itemDetailMap['/items/frost_staff'] = magic('Frost Staff', TWO_HAND_SLOT, 'water');
        data.itemDetailMap['/items/fire_staff_x'] = magic('Fire Staff X', TWO_HAND_SLOT, 'fire');
        data.itemDetailMap['/items/frost_trident'] = magic('Frost Trident', MAIN_HAND, 'water');
        const fire = {
            magicLevel: 120,
            equipment: { [MAIN_HAND]: { hrid: '/items/blazing_trident', enhancementLevel: 10 } },
            abilities: [],
        };
        const fromTrident = offered(generateCandidates(fire, data, 'equipment'));
        expect(fromTrident).not.toContain('/items/frost_staff');
        expect(fromTrident).toContain('/items/fire_staff_x');
        const wornStaff = {
            magicLevel: 120,
            equipment: { [TWO_HAND_SLOT]: { hrid: '/items/fire_staff_x', enhancementLevel: 10 } },
            abilities: [],
        };
        expect(offered(generateCandidates(wornStaff, data, 'equipment'))).not.toContain('/items/frost_trident');
    });

    test('a ★ whose requirement the character does not meet is not offered', () => {
        // The ★ lines need Ranged 110 in this fixture; the plain ones 95
        const hrids = offered(generateCandidates(starCrossbow(100), withStars(), 'equipment'));
        expect(hrids).not.toContain('/items/cursed_bow_refined');
        expect(hrids).not.toContain('/items/other_crossbow_refined');
        expect(offered(generateCandidates(starCrossbow(110), withStars(), 'equipment'))).toContain(
            '/items/cursed_bow_refined'
        );
    });

    test('a line with no ★ offers nothing to a worn ★, not even its plain version', () => {
        const data = withStars();
        delete data.itemDetailMap['/items/other_crossbow_refined'];
        const hrids = offered(generateCandidates(starCrossbow(), data, 'equipment'));
        expect(hrids).not.toContain('/items/other_crossbow');
        expect(hrids).not.toContain('/items/other_crossbow_refined');
    });

    test('a ★ row reaches only ★ wearers and a plain row only plain wearers', () => {
        const data = withStars();
        const star = generateCandidates(starCrossbow(), data, 'equipment').find(
            (c) => c.upgradeHrid === '/items/other_crossbow_refined'
        );
        const plain = generateCandidates(crossbowLoadout(120), data, 'equipment').find(
            (c) => c.upgradeHrid === '/items/other_crossbow'
        );
        expect(candidateAppliesToDTO(star, starCrossbow(), data)).toBe(true);
        expect(candidateAppliesToDTO(star, crossbowLoadout(120), data)).toBe(false);
        expect(candidateAppliesToDTO(plain, crossbowLoadout(120), data)).toBe(true);
        expect(candidateAppliesToDTO(plain, starCrossbow(), data)).toBe(false);
    });

    test('a worn ★ Griffin Bulwark gets the ★ of the saving bulwark, and only when that ★ exists', () => {
        const data = withStars();
        const wearer = wearing('/items/griffin_bulwark_refined');
        const candidates = generateCandidates(wearer, data, 'equipment');
        const saving = candidates.filter((c) => c.saving);
        expect(saving.map((c) => c.upgradeHrid)).toEqual(['/items/spiked_bulwark_refined']);
        expect(offered(candidates)).not.toContain('/items/spiked_bulwark');
        expect(candidateAppliesToDTO(saving[0], wearer, data)).toBe(true);
        expect(candidateAppliesToDTO(saving[0], wearing('/items/griffin_bulwark'), data)).toBe(false);
        // No ★ of the saving bulwark in the data: no saving row for a worn ★
        expect(generateCandidates(wearer, gameData(), 'equipment').filter((c) => c.saving)).toEqual([]);
        // A worn plain Griffin keeps the plain saving row
        const plain = generateCandidates(wearing('/items/griffin_bulwark'), data, 'equipment');
        expect(plain.filter((c) => c.saving).map((c) => c.upgradeHrid)).toEqual(['/items/spiked_bulwark']);
    });

    describe('pricing a ★ swap', () => {
        const STAR = '/items/other_crossbow_refined';
        const row = () =>
            generateCandidates(starCrossbow(), withStars(), 'equipment').find((c) => c.upgradeHrid === STAR);
        const copy = (enhancementLevel, itemLocationHrid = '/item_locations/inventory') => ({
            itemHrid: STAR,
            enhancementLevel,
            count: 1,
            itemLocationHrid,
        });
        afterEach(() => {
            held.items = [];
        });

        test('a spare ★ held at or above the level is free; a lower one leaves the row unpriced', () => {
            getItemPrices.mockReturnValue({ ask: 900_000_000, bid: 800_000_000 });
            held.items = [copy(20)];
            expect(calculateUpgradeCost(row(), withStars())).toBeLessThanOrEqual(0);
            // Two copies at different levels: the one that reaches +20 is used
            held.items = [copy(12), copy(21)];
            expect(calculateUpgradeCost(row(), withStars())).toBeLessThanOrEqual(0);
            // Only a +12 spare and no enhancing data: never ranked as free
            held.items = [copy(12)];
            expect(calculateUpgradeCost(row(), withStars())).toBeNull();
        });

        test('an unowned ★ with nothing to price it by stays unpriced, never free', () => {
            getItemPrices.mockReturnValue(null);
            resolveItemPrice.mockReturnValue({ price: null });
            held.items = [];
            expect(calculateUpgradeCost(row(), withStars())).toBeNull();
        });
    });

    test('bulwark tiers step up among bulwarks, as a step and not a sidegrade', () => {
        const fromSpiked = generateCandidates(wearing('/items/spiked_bulwark'), gameData(), 'equipment');
        const griffin = fromSpiked.find((c) => c.upgradeHrid === '/items/griffin_bulwark');
        expect(griffin).toBeDefined();
        expect(griffin.sidegrade).toBeUndefined();
        expect(griffin.saving).toBeUndefined();
    });

    test('a bulwark and a mace never stand in for each other, in either hand arrangement', () => {
        for (const worn of ['/items/griffin_bulwark', '/items/spiked_bulwark']) {
            const hrids = offered(generateCandidates(wearing(worn), gameData(), 'equipment'));
            expect(hrids).not.toContain('/items/great_hammer');
            expect(hrids).not.toContain('/items/chaotic_flail');
        }
        for (const worn of ['/items/chaotic_flail', '/items/great_hammer']) {
            const hrids = offered(generateCandidates(wearing(worn), gameData(), 'equipment'));
            expect(hrids.filter((hrid) => hrid.includes('bulwark'))).toEqual([]);
        }
    });

    test('a two-hand swap at the same tier carries the sidegrade badge, a higher one does not', () => {
        const bow = generateCandidates(crossbowLoadout(), gameData(), 'equipment').find(
            (c) => c.upgradeHrid === '/items/cursed_bow'
        );
        expect(bow).toMatchObject({ type: 'cross_slot', sidegrade: true });
        expect(bow.caveat).toContain('same tier');
        const fromSoulHunter = {
            ...crossbowLoadout(),
            equipment: { [MAIN_HAND]: { hrid: '/items/soul_hunter_crossbow', enhancementLevel: 10 } },
        };
        const step = generateCandidates(fromSoulHunter, gameData(), 'equipment').find(
            (c) => c.type === 'cross_slot' && c.upgradeHrid === '/items/cursed_bow'
        );
        expect(step).toBeDefined();
        expect(step.sidegrade).toBeUndefined();
    });

    test('a one-hand swap at the same tier from a two-hander carries the sidegrade badge', () => {
        const swaps = generateCandidates(wearing('/items/great_hammer'), gameData(), 'equipment').filter(
            (c) => c.type === 'cross_slot' && c.upgradeHrid === '/items/chaotic_flail'
        );
        expect(swaps.length).toBeGreaterThan(0);
        for (const swap of swaps) expect(swap.sidegrade).toBe(true);
    });

    test('a level the DTO only filled in is not held against a weapon', () => {
        const bow = gameData().itemDetailMap['/items/cursed_bow'];
        expect(meetsLevelRequirements(bow, { rangedLevel: 1 })).toBe(false);
        expect(meetsLevelRequirements(bow, { rangedLevel: 1, unknownLevels: ['rangedLevel'] })).toBe(true);
        expect(meetsLevelRequirements(bow, { rangedLevel: 95 })).toBe(true);
    });

    test('a same-tier weapon row reaches only same-tier wearers, a step-up row only the others', () => {
        const data = gameData();
        const bulwarks = generateCandidates(wearing('/items/holy_bulwark'), data, 'equipment');
        const step = bulwarks.find((c) => c.upgradeHrid === '/items/spiked_bulwark' && !c.saving);
        expect(step).toBeDefined();
        const saving = generateCandidates(wearing('/items/griffin_bulwark'), data, 'equipment').find(
            (c) => c.upgradeHrid === '/items/spiked_bulwark'
        );
        // Each reaches only its own group, and they pool apart
        expect(candidateAppliesToDTO(step, wearing('/items/holy_bulwark'), data)).toBe(true);
        expect(candidateAppliesToDTO(step, wearing('/items/griffin_bulwark'), data)).toBe(false);
        expect(candidateAppliesToDTO(saving, wearing('/items/holy_bulwark'), data)).toBe(false);
        expect(candidateAppliesToDTO(saving, wearing('/items/griffin_bulwark'), data)).toBe(true);
        // Other Crossbow is a sidegrade for a Sundering wearer and a step up from Soul Hunter
        const side = generateCandidates(crossbowLoadout(), data, 'equipment').find(
            (c) => c.upgradeHrid === '/items/other_crossbow'
        );
        const soul = { ...crossbowLoadout(), equipment: { [MAIN_HAND]: { hrid: '/items/soul_hunter_crossbow' } } };
        const up = generateCandidates(soul, data, 'equipment').find((c) => c.upgradeHrid === '/items/other_crossbow');
        expect(side.sidegrade).toBe(true);
        expect(up.sidegrade).toBeUndefined();
        expect(candidateAppliesToDTO(side, soul, data)).toBe(false);
        expect(candidateAppliesToDTO(up, crossbowLoadout(), data)).toBe(false);
        expect(candidateAppliesToDTO(up, soul, data)).toBe(true);
    });
});

describe('two rows that each sell the same held item', () => {
    const CAPE = '/items/grand_cape_refined';
    const NECK = '/equipment_types/neck';
    const seller = (name, slot) => ({
        candidate: { type: 'cross_slot', slot, upgradeHrid: `/items/${name}`, description: name },
        cost: 10,
        costDetail: { buys: [], credits: [{ hrid: CAPE, enhancementLevel: 7, price: 1000 }], gross: 1010, net: 10 },
        attemptsDelta: -1,
        significant: true,
    });
    const rows = () => [seller('a', BACK), seller('b', NECK)];
    const atSeven = (itemLocationHrid) => ({ itemHrid: CAPE, enhancementLevel: 7, count: 1, itemLocationHrid });
    afterEach(() => {
        held.items = [];
    });

    test('with one copy, both cannot be pinned, and the reason says both sell it', () => {
        held.items = [atSeven('/item_locations/back')];
        const plan = planWithinBudget(rows(), 1e12, { required: rows().map(candidateKey) });
        expect(plan.picks).toEqual([]);
        expect(plan.blocked.map((b) => b.reason).join(' ')).toContain('both sell the copy you hold');
    });

    test('with two copies, each sells one', () => {
        held.items = [atSeven('/item_locations/back'), atSeven('/item_locations/inventory')];
        const plan = planWithinBudget(rows(), 1e12, { required: rows().map(candidateKey) });
        expect(plan.blocked ?? []).toEqual([]);
        expect(plan.picks).toHaveLength(2);
    });

    // Codex on #1220: with two copies, each pair of three rows looked fine, so two rows sold a copy each while a
    // third forced row wore one for free
    const wearer = () => ({
        candidate: { type: 'cross_slot', slot: '/equipment_types/ring', upgradeHrid: CAPE, description: 'wear' },
        cost: 0,
        costDetail: {
            buys: [{ hrid: CAPE, enhancementLevel: 7, price: 0, owned: true }],
            credits: [],
            gross: 0,
            net: 0,
            ladder: {
                itemHrid: CAPE,
                fromLevel: 7,
                toLevel: 7,
                alreadyHeld: true,
                owned: true,
                copiesAtLevel: 2,
                isSelf: true,
            },
        },
        attemptsDelta: -1,
        significant: true,
    });

    test('two copies cannot be sold twice and also worn: the copies are counted across all the rows', () => {
        held.items = [atSeven('/item_locations/back'), atSeven('/item_locations/inventory')];
        const all = [...rows(), wearer()];
        const greedy = planWithinBudget(all, 1e12, {});
        expect(greedy.picks).toHaveLength(2);
        const pinned = planWithinBudget(all, 1e12, { required: all.map(candidateKey) });
        expect(pinned.picks).toEqual([]);
        expect(pinned.blocked).toHaveLength(1);
        expect(pinned.blocked[0].ids).toHaveLength(3);
        expect(pinned.blocked[0].reason).toContain('one sells a copy you hold that the other uses');
        // One sale and the wearer fit in two copies
        const two = [rows()[0], wearer()];
        expect(planWithinBudget(two, 1e12, { required: two.map(candidateKey) }).picks).toHaveLength(2);
    });
});

describe('two rows that buy the same piece for different loadouts', () => {
    const SPIKED = '/items/spiked_bulwark';
    // Two loadouts: the step-up row (from a Holy Bulwark) helps the first, the saving row (from a Griffin) the second
    const row = (name, fightIndex, credit) => ({
        candidate: {
            type: 'tier',
            slot: '/equipment_types/two_hand',
            upgradeHrid: SPIKED,
            upgradeLevel: 10,
            description: name,
            ...(name === 'saving' ? { saving: true } : {}),
        },
        cost: 20_000_000 - credit,
        costDetail: {
            buys: [{ hrid: SPIKED, enhancementLevel: 10, price: 20_000_000, source: 'market' }],
            credits: [],
            gross: 20_000_000,
            net: 20_000_000 - credit,
        },
        fights: [0, 1].map((i) => ({ applied: i === fightIndex, winRate: i === fightIndex ? 0.8 : 0.5 })),
        attemptsDelta: -1,
        significant: true,
    });
    const rows = () => [row('step', 0, 1_000_000), row('saving', 1, 5_000_000)];
    const baselineFights = [{ winRate: 0.5 }, { winRate: 0.5 }];

    test('pay for the piece once, the second row adding only what differs', () => {
        const plan = planWithinBudget(rows(), 1e12, { baselineFights });
        expect(plan.picks).toHaveLength(2);
        // 19M + 15M, less the second 20M purchase
        expect(plan.totalCost).toBe(19_000_000 + 15_000_000 - 20_000_000);
    });

    test('a budget that fits the one purchase takes both rows', () => {
        const plan = planWithinBudget(rows(), 19_000_000, { baselineFights });
        expect(plan.picks).toHaveLength(2);
    });

    test('pins of both are priced the same way', () => {
        const plan = planWithinBudget(rows(), 19_000_000, { baselineFights, required: rows().map(candidateKey) });
        expect(plan.blocked ?? []).toEqual([]);
        expect(plan.totalCost).toBe(14_000_000);
    });
});

describe('three rows that buy the same piece at different quotes', () => {
    const row = (price) => ({
        cost: price,
        costDetail: { buys: [{ hrid: '/items/spiked_bulwark', enhancementLevel: 10, price, source: 'market' }] },
    });

    test('pay the dearest quote once, whatever the row order', async () => {
        const { planSpend } = await import('./upgrade-advisor.js');
        expect(planSpend([row(100), row(200), row(200)])).toBe(200);
        expect(planSpend([row(200), row(200), row(100)])).toBe(200);
        expect(planSpend([row(200), row(100), row(200)])).toBe(200);
    });
});

describe('a refine of the only plain copy another row wears for free', () => {
    const LEGS = '/items/anchorbound_plate_legs';
    const wear = {
        costDetail: {
            ladder: { itemHrid: LEGS, fromLevel: 7, toLevel: 7, alreadyHeld: true, copiesAtLevel: 1, isSelf: true },
        },
    };
    const refine = {
        costDetail: {
            ladder: {
                fromLevel: 7,
                toLevel: 7,
                fresh: false,
                alreadyHeld: false,
                fromEquipped: false,
                isSelf: true,
                refine: { baseHrid: LEGS, materialCost: 100 },
            },
        },
    };

    test('cannot both be taken: the refine uses the copy up', async () => {
        const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
        expect(heldCopyUses(refine)).toEqual([{ key: `${LEGS}@7`, mode: 'consumes', fromEquipped: false }]);
        expect(copyLedgerClash([...heldCopyUses(wear), ...heldCopyUses(refine)])).not.toBeNull();
    });

    test('a mirror refine with no held copy files no use', async () => {
        const { heldCopyUses } = await import('./upgrade-advisor.js');
        const mirror = structuredClone(refine);
        mirror.costDetail.ladder.refine.mirror = { mirrorCount: 1, heldLevels: [] };
        expect(heldCopyUses(mirror)).toBeNull();
    });

    describe('a mirror refine that spends held base copies', () => {
        const copy = (level, location = '/item_locations/inventory') => ({
            itemHrid: LEGS,
            enhancementLevel: level,
            itemLocationHrid: location,
            count: 1,
        });
        const mirrorRefine = (heldLevels, heldWornLevels = []) => {
            const row = structuredClone(refine);
            row.costDetail.ladder.refine.mirror = { mirrorCount: 1, heldLevels, heldWornLevels };
            return row;
        };
        const wearTwo = () => {
            const row = structuredClone(wear);
            row.costDetail.ladder.copiesAtLevel = 2;
            return row;
        };
        afterEach(() => {
            held.items = [];
        });

        test('files one consumes use per held level, worn ones from equipped', async () => {
            const { heldCopyUses } = await import('./upgrade-advisor.js');
            held.items = [copy(7), copy(6, '/item_locations/legs')];
            expect(heldCopyUses(mirrorRefine([7, 6], [6]))).toEqual([
                { key: `${LEGS}@7`, mode: 'consumes', fromEquipped: false, spent: true, copies: 1 },
                { key: `${LEGS}@6`, mode: 'consumes', fromEquipped: true, spent: true, copies: 1 },
            ]);
        });

        test('the only +7 taken by the mirror clashes with a forced row wearing it', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7), copy(6)];
            const clash = copyLedgerClash([...heldCopyUses(wear), ...heldCopyUses(mirrorRefine([7]))]);
            expect(clash?.key).toBe(`${LEGS}@7`);
        });

        test('two held +7s let the mirror spend one while the forced row wears the other', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7), copy(7)];
            expect(copyLedgerClash([...heldCopyUses(wearTwo()), ...heldCopyUses(mirrorRefine([7]))])).toBeNull();
        });

        test('two +7s spent by one mirror leave none to wear, and do not clash with themselves', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7), copy(7)];
            const uses = heldCopyUses(mirrorRefine([7, 7]));
            expect(copyLedgerClash(uses)).toBeNull();
            expect(copyLedgerClash([...heldCopyUses(wearTwo()), ...uses])).not.toBeNull();
        });

        test('two mirror refines cannot both spend the only +7', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7)];
            const clash = copyLedgerClash([...heldCopyUses(mirrorRefine([7])), ...heldCopyUses(mirrorRefine([7]))]);
            expect(clash?.key).toBe(`${LEGS}@7`);
        });

        test('one row spending and selling shares of the same copy is one outcome, not two copies', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7, '/item_locations/legs')];
            // A Blessed Tea skip: the worn +7 is spent when the step runs and the rest of it is sold
            const row = mirrorRefine([7], [7]);
            row.candidate = { isSelf: true };
            row.costDetail.credits = [{ hrid: LEGS, enhancementLevel: 7, price: 500 }];
            const uses = heldCopyUses(row);
            expect(uses.some((use) => use.spent)).toBe(true);
            expect(uses).toHaveLength(1);
            expect(copyLedgerClash(uses)).toBeNull();
            // Another row taking the only copy still clashes
            expect(copyLedgerClash([...uses, ...heldCopyUses(mirrorRefine([7]))])).not.toBeNull();
        });

        test('a plain refine of the only +7 clashes with a mirror refine spending it', async () => {
            const { heldCopyUses, copyLedgerClash } = await import('./upgrade-advisor.js');
            held.items = [copy(7)];
            expect(copyLedgerClash([...heldCopyUses(refine), ...heldCopyUses(mirrorRefine([7]))])).not.toBeNull();
        });
    });
});

describe('resuming an interrupted analysis (#548)', () => {
    /** A party with a sword several enhancement steps can improve, so the run has a handful of candidates */
    function setup() {
        const gameData = buildGameData();
        buildGameDataPayload.mockReturnValue(gameData);
        calculateSimRevenue.mockReturnValue({ totalRevenue: 0, itemRevenues: [] });
        resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
        getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
        plannedWorkerCount.mockReturnValue(1);
        runSimulation.mockClear();
        // The same build and seed always come out the same, as the seeded engine does; a different build differs
        runSimulation.mockImplementation(async (args) => {
            const text = JSON.stringify(args.playerDTOs) + String(args.seed);
            let h = 7;
            for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 1_000_003;
            return {
                simulatedTime: 3.6e12,
                encounters: 100,
                totalDamageDealt: { '/players/me': 1_000_000 + h },
                experienceGained: { '/players/me': { melee: 5000 } },
                deaths: {},
            };
        });
        return {
            playerDTOs: [
                {
                    equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 0 } },
                    abilities: [],
                    hrid: '/players/me',
                },
            ],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 10,
            communityBuffs: {},
            upgradeMode: 'equipment',
            enhancementSteps: 3,
        };
    }

    /** A full run, with every checkpoint hook's output kept */
    async function fullRun() {
        const saved = { rows: [] };
        const result = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: {
                onStart: (info) => Object.assign(saved, info, { rows: [] }),
                onBaseline: (value) => (saved.baselineDigest = value),
                onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
            },
        });
        return { saved, result };
    }

    const byCandidate = (res) =>
        Object.fromEntries(res.results.map((r) => [candidateAssignmentKey(r.candidate), r.deltas.dps]));

    test('reuses each saved row once, runs only the rest, and ends where an uninterrupted run ends', async () => {
        const { saved, result } = await fullRun();
        expect(saved.candidates.length).toBeGreaterThan(2);
        expect(saved.rows).toHaveLength(saved.candidates.length);
        // Interrupted after two candidates
        const kept = saved.rows.slice(0, 2);
        runSimulation.mockClear();
        const resumed = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: { resume: { ...saved, rows: kept } },
        });
        // The baseline again, and one sim per candidate not saved
        expect(runSimulation).toHaveBeenCalledTimes(1 + saved.candidates.length - kept.length);
        expect(resumed.resumedRows).toBe(2);
        expect(resumed.results).toHaveLength(saved.candidates.length);
        expect(new Set(resumed.results.map((r) => candidateAssignmentKey(r.candidate))).size).toBe(
            saved.candidates.length
        );
        expect(byCandidate(resumed)).toEqual(byCandidate(result));
        // Every sim drew the saved seed
        expect(runSimulation.mock.calls.every((call) => call[0].seed === saved.seed)).toBe(true);
    });

    test("a combat level's saved row is measured again: its time to level reads the live XP", async () => {
        const { saved } = await fullRun();
        const candidates = saved.candidates.map((c, i) =>
            i === 0 ? { ...c, type: 'combat_level', skillKey: 'meleeLevel', upgradeLevel: 2 } : c
        );
        const resumed = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: { resume: { ...saved, candidates, rows: saved.rows.slice(0, 2) } },
        });
        expect(resumed.resumedRows).toBe(1);
    });

    test('a candidate list that changed refuses the saved rows before any sim', async () => {
        const { saved } = await fullRun();
        runSimulation.mockClear();
        const keys = [...saved.candidateKeys];
        keys[0] = 'equip:something-else';
        const resumed = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: { resume: { ...saved, candidateKeys: keys } },
        });
        expect(resumed).toMatchObject({ resumeRejected: 'candidates', results: [] });
        expect(runSimulation).not.toHaveBeenCalled();
    });

    test('a baseline that no longer comes out the same refuses the saved rows', async () => {
        const { saved } = await fullRun();
        runSimulation.mockClear();
        const onRow = vi.fn();
        const resumed = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: { resume: { ...saved, baselineDigest: 'not-this-one' }, onRow },
        });
        expect(resumed).toMatchObject({ resumeRejected: 'baseline', results: [] });
        expect(runSimulation).toHaveBeenCalledTimes(1);
        expect(onRow).not.toHaveBeenCalled();
    });

    test('a resumed run keeps the saved costs and price snapshot, not what is read now', async () => {
        const { saved } = await fullRun();
        // Prices moved since the run started
        resolveItemPrice.mockImplementation(() => ({ price: 9_000_000 }));
        const candidates = saved.candidates.map((c) => ({ ...c, cost: 123 }));
        const resumed = await runUpgradeAnalysis(setup(), null, {
            now: () => 0,
            checkpoint: {
                resume: { ...saved, candidates, rows: [], priceEntries: [['drop|/items/x', { unitValue: 7 }]] },
            },
        });
        expect(resumed.results.every((r) => r.cost === 123)).toBe(true);
        expect(resumed.context.priceCache.get('drop|/items/x')).toEqual({ unitValue: 7 });
    });

    test('a row Stop cut short is not handed to the checkpoint', async () => {
        const params = setup();
        let stopped = false;
        // Stop lands as the first candidate finishes, while the other lanes' sims are still out
        const onRow = vi.fn(() => {
            stopped = true;
        });
        const sim = runSimulation.getMockImplementation();
        runSimulation.mockImplementation(async (args) => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            return sim(args);
        });
        await runUpgradeAnalysis(params, null, {
            now: () => 0,
            abortSignal: () => stopped,
            checkpoint: { onRow },
        });
        expect(runSimulation.mock.calls.length).toBeGreaterThan(2);
        expect(onRow).toHaveBeenCalledTimes(1);
    });
});

describe('swapping a piece into a skill kit that borrowed the worn hands', () => {
    test('an off hand clears a borrowed two-handed piece', () => {
        const equipMap = { '/skills/milking': { '/equipment_types/two_hand': { hrid: '/items/spear' } } };
        const payload = { hrid: '/items/eye_watch', enhancementLevel: 5 };
        applyToEquipment(
            { skillKey: '/skills/milking', slot: '/equipment_types/off_hand' },
            payload,
            { equipment: {} },
            equipMap
        );
        expect(equipMap['/skills/milking']).toEqual({ '/equipment_types/off_hand': payload });
    });
});
