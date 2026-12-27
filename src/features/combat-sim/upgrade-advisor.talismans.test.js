/**
 * Talisman rows through the real Upgrade analysis: the rows are simulated with the talismans they name (the sim is
 * stood in for by a function of the DTO it was handed, read through the engine's own talisman rules), priced free
 * or unpriced, kept out of the ranking when free and within noise, planned within a budget without clashing, and
 * checkpointed by their lines.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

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

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => true,
}));

const { BELT_ITEMS, CURRENT_BELT_ITEMS, MODIFIER_DETAILS, TALISMAN_ENHANCEMENT_TABLE } =
    await import('../../__fixtures__/talisman-bonuses.js');
const { computeTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
const advisor = await import('./upgrade-advisor.js');
const fold = await import('./upgrade-fold.js');
const { checkpointFingerprint } = await import('./upgrade-checkpoint.js');
const mod = await import('./talisman-upgrade-candidates.js');
const { runSimulation, plannedWorkerCount } = await import('./combat-sim-runner.js');
const { buildGameDataPayload, calculateSimRevenue } = await import('./combat-sim-adapter.js');

const BELT = '/equipment_types/belt';
const ARMOR = '/talisman_modifiers/armor';
const MELEE = '/talisman_modifiers/melee_damage';
const lines = (...pairs) => pairs.map(([hrid, grade]) => ({ hrid, grade }));
const A2 = lines([ARMOR, 2]);
const M3 = lines([MELEE, 3]);
const A6 = lines([ARMOR, 6]);

const GAME_DATA = {
    talismansEnabled: true,
    actionDetailMap: {},
    itemDetailMap: BELT_ITEMS,
    talismanModifierDetailMap: MODIFIER_DETAILS,
    enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
};

const owned = (modifiers, id) => ({
    id,
    talismanTypeHrid: '/talisman_types/combat',
    iconHrid: '/items/icon',
    marker: 1,
    modifiers,
    pendingModifiers: null,
    lockedModifierHrid: '',
    slotIndex: 0,
});

const player = (worn, belt = '/items/medium_talisman_belt') => ({
    hrid: '/players/me',
    equipment: { [BELT]: { hrid: belt, enhancementLevel: 0 } },
    abilities: [],
    talismans: Object.entries(worn).map(([slot, modifiers]) => ({ slotIndex: Number(slot), modifiers })),
});

/** Damage rises with the Armor the engine's own talisman rules read off the DTO the sim was handed */
let dtosSeen = [];
function stubSim(dpsOf = (armor) => 1000 + armor * 400) {
    runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
        dtosSeen.push(playerDTOs[0].talismans);
        const bonuses = computeTalismanBonuses({
            talismans: playerDTOs[0].talismans,
            belt: { itemHrid: playerDTOs[0].equipment[BELT].hrid, enhancementLevel: 0 },
            itemDetailMap: BELT_ITEMS,
            modifierDetailMap: MODIFIER_DETAILS,
            enhancementTable: TALISMAN_ENHANCEMENT_TABLE,
        });
        return {
            simulatedTime: hours * 3600 * 1e9,
            encounters: 5 * hours,
            deaths: {},
            totalDamageDealt: { '/players/me': dpsOf(bonuses.combat.armor || 0) * hours * 3600 },
            experienceGained: {},
        };
    });
}

function runParams(build, talismanInputs, over = {}) {
    return {
        playerDTOs: [build],
        playerIndex: 0,
        selfHrid: '/players/me',
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 0,
        hours: 10,
        communityBuffs: {},
        upgradeModes: ['talisman'],
        talismanInputs,
        ...over,
    };
}

const inputs = (records, rerolls = null) =>
    mod.buildTalismanInputs({ ownedRecords: records, modifierDetailMap: MODIFIER_DETAILS, rerolls });

beforeEach(() => {
    dtosSeen = [];
    buildGameDataPayload.mockReturnValue(GAME_DATA);
    calculateSimRevenue.mockReturnValue({ totalRevenue: 0, itemRevenues: [] });
    plannedWorkerCount.mockReturnValue(1);
    runSimulation.mockReset();
});

describe('the run, through the real path', () => {
    test('each row is simulated with the talismans it names: the DTO the sim got changes and the gain shows', async () => {
        stubSim();
        // Slot 1 wears Armor G2; a spare Armor G6 goes in slot 1, and a spare Melee fills slot 2's... both slots worn
        const build = player({ 1: A2, 2: M3 });
        const params = runParams(build, inputs([owned(A6, 11)]));
        const result = await advisor.runUpgradeAnalysis(params, null, { now: () => 0 });
        const rows = result.results;
        expect(rows.map((r) => r.candidate.type)).toEqual(['talisman_swap', 'talisman_swap']);
        const slot1 = rows.find((r) => r.candidate.talismanSlot === 1);
        const slot2 = rows.find((r) => r.candidate.talismanSlot === 2);
        // Armor 4 -> 8 at the belt's power: a measured DPS gain; the other slot loses the Melee line and gains Armor
        expect(slot1.deltas.dps).toBeGreaterThan(0);
        expect(slot1.cost).toBe(0);
        expect(slot2.deltas.dps).toBeGreaterThan(0);
        // Not the silent +0.00% of an unhandled type: the sim saw different talismans than the baseline's
        const sigs = new Set(dtosSeen.map((t) => JSON.stringify(t)));
        expect(sigs.size).toBe(3);
    });

    test('the pre-run count is the total the run opens its progress with, rerolls included', async () => {
        stubSim();
        const build = player({ 1: A2 });
        const reroll = {
            slot: 1,
            fromSig: mod.lineSignature(A2),
            to: lines([MELEE, 3]),
            orbs: 10,
            coins: 2_000_000,
        };
        const params = runParams(build, inputs([owned(A6, 11)], { rerollStatus: 'ready', rerolls: [reroll] }));
        const counted = advisor.estimateUpgradeSims({ ...params, playerDTOs: structuredClone(params.playerDTOs) });
        const progress = [];
        const result = await advisor.runUpgradeAnalysis(params, (p) => progress.push(p), { now: () => 0 });
        expect(counted).toBe(progress[0].total);
        expect(result.results.map((r) => r.candidate.type).sort()).toEqual([
            'talisman_reroll',
            'talisman_swap',
            'talisman_swap',
        ]);
        const rerollRow = result.results.find((r) => r.candidate.type === 'talisman_reroll');
        expect(rerollRow.cost).toBe(2_000_000);
        expect(rerollRow.costDetail.talisman.kind).toBe('reroll');
    });

    test('rerolls not prepared are counted as an upper bound before the run, then are none in it', () => {
        const build = player({ 1: A2 });
        const unprepared = runParams(build, { ...inputs([]), rerollEstimate: 6 });
        const prepared = runParams(build, inputs([]));
        const a = advisor.estimateUpgradeSims({ ...unprepared, playerDTOs: structuredClone(unprepared.playerDTOs) });
        const b = advisor.estimateUpgradeSims({ ...prepared, playerDTOs: structuredClone(prepared.playerDTOs) });
        expect(a - b).toBe(6);
    });

    test('an unpriced reroll is a measured row with no cost, in the unpriced group, never 0', async () => {
        stubSim();
        const build = player({ 1: A2 });
        const reroll = { slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 5]), orbs: 10, coins: null };
        const result = await advisor.runUpgradeAnalysis(
            runParams(build, inputs([], { rerollStatus: 'ready', rerolls: [reroll] })),
            null,
            { now: () => 0 }
        );
        const [row] = result.results;
        expect(row.cost).toBeNull();
        expect(row.costDetail.unpriced.length).toBeGreaterThan(0);
        expect(row.deltas.dps).toBeGreaterThan(0);
        // A priced budget never plans it
        const plan = advisor.planWithinBudget([{ ...row, attemptsDelta: -1, significant: true }], 1e12);
        expect(plan.picks).toEqual([]);
    });

    test('anyone but the live character gets no talisman rows', async () => {
        stubSim();
        const params = runParams(player({ 1: A2 }), inputs([owned(A6, 11)]), { selfHrid: '/players/other' });
        const result = await advisor.runUpgradeAnalysis(params, null, { now: () => 0 });
        expect(result.results).toEqual([]);
    });

    test('a free swap within noise is not ranked, scored or marked best', async () => {
        // The spare changes nothing the sim reads: every swap measures a zero gain
        stubSim(() => 1000);
        const build = player({ 1: A2 });
        const result = await advisor.runUpgradeAnalysis(runParams(build, inputs([owned(M3, 12)])), null, {
            now: () => 0,
        });
        const [row] = result.results;
        expect(row.cost).toBe(0);
        expect(Object.values(row.goldPer).every((value) => value === Infinity)).toBe(true);
        expect(fold.isUnrankedSwap(row)).toBe(true);
        advisor.assignRankScores(result.results);
        expect(row.score ?? 0).toBe(0);
    });
});

describe('every way a run can end says so in the result', () => {
    const run = (build, talismanInputs, over) =>
        advisor.runUpgradeAnalysis(runParams(build, talismanInputs, over), null, { now: () => 0 });

    test('nothing to swap and no ranking: the note says what is missing and what to run', async () => {
        stubSim();
        const result = await run(player({ 1: A2 }), inputs([owned(A2, 11)]));
        expect(result.results).toEqual([]);
        expect(result.talismanNote).toMatch(/^Talismans:/);
        expect(result.talismanNote).toMatch(/Talisman lines/);
    });

    test('another player: a note says own character only, and no row', async () => {
        stubSim();
        const result = await run(player({ 1: A2 }), inputs([owned(A6, 11)]), { selfHrid: '/players/other' });
        expect(result.results).toEqual([]);
        expect(result.talismanNote).toMatch(/your own character only/);
    });

    test('unpriced rerolls are said to be orb counts, and a floor gain is said once', async () => {
        stubSim();
        const rerolls = {
            rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 4]), orbs: 4, coins: null }],
            rerollStatus: 'ready',
            limited: false,
        };
        const result = await run(player({ 1: A2 }), inputs([owned(A2, 11)], rerolls));
        expect(result.results).toHaveLength(1);
        expect(result.talismanNote).toMatch(/orb counts, not coins/);
        expect(result.talismanNote).toMatch(/gain is a floor/);
    });

    test('the live character with no inputs (an All players run) says All players, not another player', async () => {
        stubSim();
        const result = await run(player({ 1: A2 }), null);
        expect(result.talismanNote).toMatch(/All players adds no talisman rows/);
        expect(result.talismanNote).not.toMatch(/this player has no talisman rows/);
    });

    test('the chip off: no note', async () => {
        stubSim();
        const result = await run(player({ 1: A2 }), inputs([owned(A6, 11)]), { upgradeModes: ['equipment'] });
        expect(result.talismanNote ?? null).toBeNull();
    });
});

describe('freeSwapEconomics', () => {
    const free = { profitGainPerHour: 5, paybackHours: 0, repayHours: 0, roiAnnualPct: Infinity };
    const swapRow = (significantBy) => ({ candidate: { type: 'talisman_swap' }, economics: free, significantBy });

    test('a swap that cleared only DPS keeps payback but gets no repay or return', () => {
        const out = advisor.freeSwapEconomics(swapRow({ dps: true, profit: false }));
        expect(out.paybackHours).toBe(0);
        expect(out.repayHours).toBe(Infinity);
        expect(out.roiAnnualPct).toBeNull();
    });

    test('one that cleared profit keeps all three; one that cleared nothing keeps none', () => {
        expect(advisor.freeSwapEconomics(swapRow({ profit: true }))).toEqual(free);
        const idle = advisor.freeSwapEconomics(swapRow({ dps: false, profit: false }));
        expect([idle.paybackHours, idle.repayHours, idle.roiAnnualPct]).toEqual([Infinity, Infinity, null]);
    });

    test('a loss past its error bar is not a gain: a losing swap gets none of the free figures', () => {
        const losing = {
            ...swapRow({ dps: true, profit: true }),
            economics: { ...free, profitGainPerHour: -2_000_000, roiAnnualPct: 0 },
            deltas: { dps: -3, xp: 0, encounters: 0, deaths: 0, profit: -4 },
        };
        const out = advisor.freeSwapEconomics(losing);
        expect([out.paybackHours, out.repayHours, out.roiAnnualPct]).toEqual([Infinity, Infinity, null]);
        // More DPS for less profit: free to make, but it never repays
        const trade = advisor.freeSwapEconomics({ ...losing, deltas: { ...losing.deltas, dps: 3 } });
        expect([trade.paybackHours, trade.repayHours, trade.roiAnnualPct]).toEqual([0, Infinity, null]);
    });

    test('a measured swap that loses DPS past its error bar is not free time-to-afford', async () => {
        stubSim((armor) => 5000 - armor * 400);
        const result = await advisor.runUpgradeAnalysis(runParams(player({ 1: A2 }), inputs([owned(A6, 11)])), null, {
            now: () => 0,
        });
        const [row] = result.results;
        expect(row.significantBy.dps).toBe(true);
        expect(row.deltas.dps).toBeLessThan(0);
        expect(row.economics.paybackHours).toBe(Infinity);
    });

    test('another kind of row is left alone', () => {
        const row = { candidate: { type: 'equipment' }, economics: free, significantBy: {} };
        expect(advisor.freeSwapEconomics(row)).toBe(free);
    });
});

describe('a free swap whose small gain is inside the error bar', () => {
    test('is never the best figure, ranked or scored, though its gain is positive and its cost 0', async () => {
        // A real but tiny gain: well inside the few-encounter error bar
        stubSim((armor) => 1000 + armor * 0.01);
        const build = player({ 1: A2 });
        const result = await advisor.runUpgradeAnalysis(runParams(build, inputs([owned(A6, 11)])), null, {
            now: () => 0,
        });
        const [row] = result.results;
        expect(row.cost).toBe(0);
        expect(row.deltas.dps).toBeGreaterThan(0);
        expect(Object.values(row.significantBy ?? {}).some(Boolean)).toBe(false);
        // Free would read as payback 0, repay 0 and an infinite return: it must read as none of them
        expect(Object.values(row.goldPer).every((value) => value === Infinity)).toBe(true);
        expect(row.economics.paybackHours).toBe(Infinity);
        expect(row.economics.repayHours).toBe(Infinity);
        expect(row.economics.roiAnnualPct).toBeNull();
        expect(fold.isUnrankedSwap(row)).toBe(true);
        advisor.assignRankScores(result.results);
        expect(row.score ?? 0).toBe(0);
    });
});

describe('the other paths that apply a row', () => {
    const build = player({ 1: A2, 2: M3 });
    const swap = () =>
        mod.generateTalismanSwaps(build, GAME_DATA, inputs([owned(A6, 11)])).find((r) => r.talismanSlot === 1);

    test('applyCandidateToDTO changes the talismans (it used to fall through to an equipment write)', () => {
        const row = swap();
        const out = advisor.applyCandidateToDTO(build, row);
        expect(out.talismans.find((t) => t.slotIndex === 1).modifiers).toEqual(A6);
        expect(out.equipment[row.slot]).toBeUndefined();
        expect(build.talismans[0].modifiers).toEqual(A2);
        // Stale: another build's slot
        expect(() => advisor.applyCandidateToDTO(player({ 1: M3 }), row)).toThrow(/Analyze again/);
    });

    test('the budget plan: a spare used once, a slot changed once, a swap and a reroll of one slot clash', () => {
        const swapRows = mod.generateTalismanSwaps(build, GAME_DATA, inputs([owned(A6, 11)]));
        const [s1, s2] = swapRows;
        const reroll = mod.generateTalismanRerolls(build, GAME_DATA, {
            rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 4]), orbs: 1, coins: 50 }],
        })[0];
        const res = (candidate, saved) => ({
            candidate,
            cost: candidate.cost,
            attemptsDelta: -saved,
            significant: true,
        });
        const plan = advisor.planWithinBudget([res(s1, 3), res(s2, 2), res(reroll, 1)], 1e9, { singleLoadout: true });
        const names = plan.picks.map((p) => p.candidate.description);
        // Slot 1's swap wins; the same spare in slot 2 and the reroll of slot 1 are refused
        expect(names).toEqual([s1.description]);
        expect(plan.skipped.length).toBe(2);
    });

    test('two spares of different lines go to two slots in one plan', () => {
        const rows = mod.generateTalismanSwaps(build, GAME_DATA, inputs([owned(A6, 11), owned(lines([ARMOR, 5]), 12)]));
        const a = rows.find((r) => r.talismanSlot === 1 && r.talismanLines[0].grade === 6);
        const b = rows.find((r) => r.talismanSlot === 2 && r.talismanLines[0].grade === 5);
        const res = (candidate, saved) => ({ candidate, cost: 0, attemptsDelta: -saved, significant: true });
        const plan = advisor.planWithinBudget([res(a, 3), res(b, 2)], 0, { singleLoadout: true });
        expect(plan.picks).toHaveLength(2);
    });

    test('a belt equipment row claims every talisman slot, so it never shares a plan with a talisman row', () => {
        const beltRow = { type: 'equipment', slot: BELT, upgradeHrid: '/items/large_talisman_belt', upgradeLevel: 0 };
        const keys = advisor.conflictKeys(beltRow);
        const talismanKeys = advisor.conflictKeys(swap());
        expect(keys.some((k) => talismanKeys.includes(k))).toBe(true);
        // Another equipment slot is untouched
        expect(advisor.conflictKeys({ type: 'equipment', slot: '/equipment_types/body' })).toEqual([
            'slot:/equipment_types/body',
        ]);
    });

    test('a belt row and a swap through the planner and through the confirming run', async () => {
        const beltRow = {
            type: 'equipment',
            slot: BELT,
            upgradeHrid: '/items/large_talisman_belt',
            upgradeLevel: 0,
            description: 'Large Talisman Belt',
            cost: 5,
        };
        const row = swap();
        const res = (candidate, saved) => ({
            candidate,
            cost: candidate.cost,
            attemptsDelta: -saved,
            significant: true,
        });
        const plan = advisor.planWithinBudget([res(beltRow, 3), res(row, 2)], 1e9, { singleLoadout: true });
        // Either order of value: the two never end up in one plan
        expect(plan.picks).toHaveLength(1);
        const reversed = advisor.planWithinBudget([res(beltRow, 2), res(row, 3)], 1e9, { singleLoadout: true });
        expect(reversed.picks).toHaveLength(1);
        // A plan built by hand with both is refused by the confirming run before anything is simulated
        const refused = await advisor.confirmUpgradeBudgetPlan([{ candidate: beltRow }, { candidate: row }], {
            gameData: GAME_DATA,
            playerDTOs: [build],
            playerIndex: 0,
            baselineResult: {},
            baseline: {},
        });
        expect(refused.ok).toBe(false);
        expect(refused.reason).toMatch(/cannot both be worn/);
    });

    test('an unpriced reroll explains its cost as unknown, never as 0 coins', () => {
        const reroll = mod.generateTalismanRerolls(build, GAME_DATA, {
            rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 4]), orbs: 4, coins: null }],
        })[0];
        const detail = advisor.explainUpgradeCost(reroll, GAME_DATA, true);
        expect(detail.gross ?? null).toBeNull();
        expect(detail.net ?? null).toBeNull();
        expect(detail.talisman).toBeTruthy();
        const priced = mod.generateTalismanRerolls(build, GAME_DATA, {
            rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 4]), orbs: 4, coins: 900 }],
        })[0];
        expect(advisor.explainUpgradeCost(priced, GAME_DATA, true).net).toBe(900);
    });

    test('rows key apart for resume and for the extras dedupe', () => {
        const rows = mod.generateTalismanSwaps(build, GAME_DATA, inputs([owned(A6, 11), owned(lines([ARMOR, 5]), 12)]));
        const keys = rows.map(advisor.candidateAssignmentKey);
        expect(new Set(keys).size).toBe(keys.length);
        expect(keys.every((k) => !k.includes('undefined'))).toBe(true);
    });

    test('cost: a swap is 0, a reroll carries its coins or null, in the plain and the explained figure', () => {
        const row = swap();
        expect(advisor.calculateUpgradeCost(row, GAME_DATA, true)).toBe(0);
        const reroll = mod.generateTalismanRerolls(build, GAME_DATA, {
            rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to: lines([ARMOR, 4]), orbs: 1, coins: null }],
        })[0];
        expect(advisor.calculateUpgradeCost(reroll, GAME_DATA, true)).toBeNull();
        expect(advisor.explainUpgradeCost(reroll, GAME_DATA, true).unpriced.length).toBeGreaterThan(0);
        expect(advisor.explainUpgradeCost(row, GAME_DATA, true).unpriced).toEqual([]);
    });
});

describe('the checkpoint', () => {
    const dtoSignature = (dto) => JSON.stringify(dto.talismans);
    const fingerprint = (params) =>
        checkpointFingerprint(params, { ownerId: 1, dtoSignature, version: 'v', settings: {} });

    test('the same lines at another reroll price resume; other lines do not', () => {
        const build = player({ 1: A2 });
        const withCoins = (coins, to = lines([MELEE, 3])) =>
            runParams(
                build,
                inputs([owned(A6, 1)], {
                    rerollStatus: 'ready',
                    rerolls: [{ slot: 1, fromSig: mod.lineSignature(A2), to, orbs: 5, coins }],
                })
            );
        expect(fingerprint(withCoins(100)).upgrades).toBe(fingerprint(withCoins(900)).upgrades);
        expect(fingerprint(withCoins(100)).upgrades).not.toBe(fingerprint(withCoins(100, lines([MELEE, 4]))).upgrades);
        // A spare gained between the run and the resume changes the rows: not resumable
        const more = runParams(build, inputs([owned(A6, 1), owned(M3, 2)]));
        expect(fingerprint(more).upgrades).not.toBe(fingerprint(runParams(build, inputs([owned(A6, 1)]))).upgrades);
    });
});

describe('a build with no belt, tried with one it does not wear', () => {
    const ORION = '/items/orions_belt';
    const TWO = [owned(A6, 11), owned(A6, 12)];
    const DATA = { ...GAME_DATA, itemDetailMap: { ...BELT_ITEMS, ...CURRENT_BELT_ITEMS } };
    const bare = (worn = {}) => ({ ...player(worn), equipment: {} });
    const tried = (cost, over = {}) => ({
        hrid: ORION,
        level: 0,
        label: "Orion's Belt",
        slots: 3,
        cost,
        needs: '',
        costText: 'the cost in words',
        ...over,
    });
    const PRICED = { kind: 'priced', price: 5_000_000 };
    const HELD = { kind: 'bag', price: 0 };
    const beltInputs = (records, belt) =>
        mod.buildTalismanInputs({
            ownedRecords: records,
            modifierDetailMap: MODIFIER_DETAILS,
            rerolls: { rerolls: null, rerollStatus: 'no_belt', limited: false },
            beltless: belt ? { triedBelt: belt } : {},
        });
    const rowsOf = (build, records, belt) =>
        mod.generateTalismanCandidates(build, DATA, beltInputs(records, belt), { isSelf: true });
    /** Damage from the Armor the engine's own rules read, 1000 with no belt whatever talismans the build carries */
    const beltSim = (dpsOf = (armor) => 1000 + armor * 400) => {
        const seen = [];
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const worn = playerDTOs[0].equipment[BELT];
            seen.push({ belt: worn ?? null, talismans: playerDTOs[0].talismans });
            const armor = worn
                ? computeTalismanBonuses({
                      talismans: playerDTOs[0].talismans,
                      belt: { itemHrid: worn.hrid, enhancementLevel: worn.enhancementLevel },
                      itemDetailMap: DATA.itemDetailMap,
                      modifierDetailMap: MODIFIER_DETAILS,
                      enhancementTable: TALISMAN_ENHANCEMENT_TABLE,
                  }).combat.armor || 0
                : 0;
            return {
                simulatedTime: hours * 3600 * 1e9,
                encounters: 5 * hours,
                deaths: {},
                totalDamageDealt: { '/players/me': dpsOf(armor) * hours * 3600 },
                experienceGained: {},
            };
        });
        return seen;
    };
    const run = (build, records, belt, over) =>
        advisor.runUpgradeAnalysis(runParams(build, beltInputs(records, belt), over), null, { now: () => 0 });

    beforeEach(() => buildGameDataPayload.mockReturnValue(DATA));

    test('the belt goes on with the talismans, is measured against no belt, and its price is the cost', async () => {
        const seen = beltSim();
        const build = bare({ 3: A6 });
        const before = structuredClone(build);
        const result = await run(build, TWO, tried(PRICED));
        // Two talismans with identical lines: one row for one of them, one for both
        expect(result.results.map((r) => r.candidate.talismanSet.length).sort()).toEqual([1, 2]);
        const one = result.results.find((r) => r.candidate.talismanSet.length === 1);
        const two = result.results.find((r) => r.candidate.talismanSet.length === 2);
        expect(two.deltas.dps).toBeCloseTo(one.deltas.dps * 2, 6);
        expect(one.deltas.dps).toBeGreaterThan(0);
        expect([one.cost, two.cost]).toEqual([5_000_000, 5_000_000]);
        expect(one.goldPer.dps).toBeGreaterThan(0);
        expect(Number.isFinite(one.goldPer.dps)).toBe(true);
        // The baseline wore nothing, and the player's own build still does
        expect(seen[0].belt).toBeNull();
        expect(seen.filter((s) => s.belt).every((s) => s.belt.hrid === ORION)).toBe(true);
        expect(build).toEqual(before);
        expect(result.talismanNote).toMatch(/You wear no Talisman Belt.*Orion's Belt.*Gains are over wearing no belt/);
    });

    test('lines edited in Configure are not talismans the player has', () => {
        // Four owned, three slots: only slotted talismans can go in together, and only ones really owned
        const A1 = [{ ...A6[0], grade: 1 }];
        const four = [owned(A1, 11), owned(A1, 12), owned(A6, 13), owned(A1, 14)];
        const together = (worn) =>
            rowsOf(bare(worn), four, tried(PRICED))
                .map((r) => r.talismanSet)
                .filter((set) => set.length > 1);
        expect(together({ 1: A1, 2: A6, 3: A1 })).toHaveLength(1);
        expect(together({ 1: A1, 2: A6, 3: A1 })[0]).toHaveLength(3);
        // One of three edited to a second G6 when one is owned: the owned copy counts once
        expect(together({ 1: A6, 2: A6, 3: A1 })[0].map((t) => t.modifiers[0].grade)).toEqual([6, 1]);
        // All edited: no set is called theirs
        expect(together({ 1: [{ ...A6[0], grade: 3 }], 2: [{ ...A6[0], grade: 4 }] })).toEqual([]);
    });

    test('the count before the run is the count the run opens with', async () => {
        beltSim();
        const params = runParams(bare(), beltInputs(TWO, tried(PRICED)));
        const counted = advisor.estimateUpgradeSims({ ...params, playerDTOs: structuredClone(params.playerDTOs) });
        const progress = [];
        await advisor.runUpgradeAnalysis(params, (p) => progress.push(p), { now: () => 0 });
        expect(counted).toBe(progress[0].total);
    });

    test('a belt in the bag costs 0 and a gain within noise is never ranked; a priced one keeps the paid rules', async () => {
        beltSim(() => 1000);
        const [free] = (await run(bare(), [owned(A6, 1)], tried(HELD))).results;
        expect(free.cost).toBe(0);
        expect(Object.values(free.goldPer).every((v) => v === Infinity)).toBe(true);
        expect(free.economics.paybackHours).toBe(Infinity);
        expect(fold.isUnrankedSwap(free)).toBe(true);
        const [paid] = (await run(bare(), [owned(A6, 1)], tried(PRICED))).results;
        expect(fold.isIdleFreeTalismanSwap(paid)).toBe(false);
    });

    test.each([
        ['unpriced', /none for sale at \+0/],
        ['ironcow', /Iron Cow cannot buy/],
    ])('%s: a measured gain with no cost, never 0, and no budget plan takes it', async (kind, why) => {
        beltSim();
        const [row] = (await run(bare(), [owned(A6, 1)], tried({ kind, price: null }))).results;
        expect(row.cost).toBeNull();
        expect(row.costDetail.unpriced.join()).toMatch(why);
        expect(row.costDetail.net).toBeNull();
        expect(row.deltas.dps).toBeGreaterThan(0);
        expect(advisor.planWithinBudget([{ ...row, attemptsDelta: -1, significant: true }], 1e12).picks).toEqual([]);
    });

    test('who gets no rows: a belt worn, nothing held, none tried, another player', () => {
        expect(rowsOf(player({ 1: A2 }), TWO, tried(PRICED)).some((r) => r.type === 'talisman_belt')).toBe(false);
        expect(rowsOf(bare(), [], tried(PRICED))).toEqual([]);
        expect(rowsOf(bare(), TWO, null)).toEqual([]);
        expect(mod.generateTalismanCandidates(bare(), DATA, beltInputs(TWO, tried(PRICED)), { isSelf: false })).toEqual(
            []
        );
        // The lab asks the same of a loadout: a tried belt is for one with none
        const [row] = rowsOf(bare(), TWO, tried(PRICED));
        expect(advisor.candidateAppliesToDTO(row, bare(), DATA)).toBe(true);
        expect(advisor.candidateAppliesToDTO(row, player({ 1: A2 }), DATA)).toBe(false);
    });

    test('more held than fit: each alone, plus the ones slotted within the belt', () => {
        const four = [owned(A6, 1), owned(A2, 2), owned(M3, 3), owned(lines([ARMOR, 5]), 4)];
        const sizes = (build, belt) => rowsOf(build, four, belt).map((r) => r.talismanSet.length);
        expect(sizes(bare(), tried(PRICED))).toEqual([1, 1, 1, 1]);
        expect(sizes(bare({ 1: A6, 2: M3 }), tried(PRICED))).toEqual([1, 1, 1, 1, 2]);
        // A talisman left in slot 3 does not count on a 1-slot belt
        const small = tried(PRICED, { hrid: '/items/talisman_belt', label: 'Talisman Belt', slots: 1 });
        expect(sizes(bare({ 1: A6, 3: M3 }), small)).toEqual([1, 1, 1, 1]);
        const refined = tried(PRICED, { hrid: '/items/orions_belt_refined', level: 7 });
        const row = rowsOf(bare(), [owned(A6, 1)], refined)[0];
        expect(advisor.applyCandidateToDTO(bare(), row).equipment[BELT]).toEqual({
            hrid: '/items/orions_belt_refined',
            enhancementLevel: 7,
        });
    });

    test('a belt put on since: the row refuses to be applied', () => {
        const row = rowsOf(bare(), TWO, tried(PRICED))[0];
        expect(() => advisor.applyCandidateToDTO(player({}), row)).toThrow(/wears a belt now/);
    });

    test('one tried-belt row in a plan, and never beside a bought belt', () => {
        const [a, both] = rowsOf(bare(), TWO, tried(PRICED));
        const beltRow = { type: 'equipment', slot: BELT, upgradeHrid: ORION, upgradeLevel: 0, cost: 5 };
        const res = (candidate, saved) => ({
            candidate,
            cost: candidate.cost,
            attemptsDelta: -saved,
            significant: true,
        });
        for (const rows of [
            [res(a, 1), res(both, 2)],
            [res(a, 1), res(beltRow, 2)],
        ]) {
            expect(advisor.planWithinBudget(rows, 1e12, { singleLoadout: true }).picks).toHaveLength(1);
        }
        expect(mod.talismanAssignmentKey(a)).not.toBe(mod.talismanAssignmentKey(both));
        const enhanced = rowsOf(bare(), TWO, tried(PRICED, { level: 5 }))[0];
        expect(mod.talismanAssignmentKey(a)).not.toBe(mod.talismanAssignmentKey(enhanced));
    });

    test('the checkpoint tells belts and levels apart, not prices, and keeps the belt it ran with', () => {
        const print = (belt) =>
            checkpointFingerprint(runParams(bare(), beltInputs(TWO, belt)), {
                ownerId: 1,
                dtoSignature: (dto) => JSON.stringify(dto.talismans),
                version: 'v',
                settings: {},
            }).upgrades;
        expect(print(tried(PRICED))).toBe(print(tried({ kind: 'priced', price: 9 })));
        expect(print(tried(PRICED))).not.toBe(print(tried(PRICED, { level: 1 })));
        expect(print(tried(PRICED))).not.toBe(print(tried(PRICED, { hrid: '/items/dragon_belt' })));
        expect(print(tried(PRICED))).not.toBe(print(null));
        const saved = mod.savedRerollTargets(
            JSON.parse(
                JSON.stringify({ summary: { rerollTargets: mod.rerollTargetsToSave(beltInputs(TWO, tried(PRICED))) } })
            )
        );
        expect(saved.triedBelt).toEqual(tried(PRICED));
        // A worn belt: the signature and the saved targets have no new key
        expect(mod.talismanInputsSignature(inputs(TWO))).not.toHaveProperty('triedBelt');
        expect(mod.rerollTargetsToSave(inputs(TWO))).not.toHaveProperty('triedBelt');
    });

    test('test-server rules: a belt that costs something else there has no figure; one in the bag stays free', () => {
        const preview = { ...DATA, testRulesPreview: { costDivergent: new Set([ORION]) } };
        const names = (belt) => advisor.testRulesUnpricedNames(rowsOf(bare(), TWO, belt)[0], preview);
        expect(names(tried(PRICED))).toEqual(["Orion's Belt"]);
        expect(names(tried(HELD))).toEqual([]);
    });

    test('Compare zones: a held belt with no real gain never repays at once', () => {
        const row = (cost) => ({ candidate: { type: 'talisman_belt', cost }, cost });
        expect(mod.isFreeTalismanRow(row(0).candidate, 0)).toBe(true);
        expect(mod.isFreeTalismanRow(row(5).candidate, 5)).toBe(false);
        expect(mod.isFreeTalismanRow(row(null).candidate, null)).toBe(false);
    });

    test('every note: tried, no talismans, none picked, and no picker on screen', () => {
        const note = (records, belt, over = {}) => mod.talismanRunNote({ ...beltInputs(records, belt), ...over }, 0, 0);
        expect(note(TWO, tried(PRICED))).toMatch(/tried with Orion's Belt.*Pick another belt at "Try a belt"/);
        expect(note(TWO, tried(PRICED), { beltPicker: false })).not.toMatch(/Try a belt/);
        expect(note([], tried(PRICED))).toMatch(/a belt with no talisman does nothing/);
        expect(note(TWO, null)).toMatch(/none is picked/);
        expect(note(TWO, null, { beltPicker: false })).toMatch(/your level allows none/);
    });

    test('the row says the belt is not owned, or held and not worn', () => {
        const say = (belt) => mod.talismanRowNote(rowsOf(bare(), TWO, belt)[0]);
        expect(say(tried(PRICED))).toMatchObject({
            text: 'belt not owned',
            title: expect.stringMatching(/you do not own/),
        });
        expect(say(tried(HELD)).text).toBe('belt not worn');
        expect(say(tried(PRICED, { needs: 'needs total level 1500, you have 900' })).title).toMatch(/you have 900/);
    });
});

test('a whole-run plan never takes a belt with a talisman the belt would scale', () => {
    const swap = {
        type: 'talisman_swap',
        talismanPooled: true,
        slot: 'talisman',
        replacesSig: mod.lineSignature(A2),
        talismanSpareSig: mod.lineSignature(A6),
        talismanLines: A6,
        description: 'swap',
    };
    const belt = { type: 'equipment', slot: BELT, upgradeHrid: '/items/large_talisman_belt', description: 'belt' };
    const row = (candidate, cost) => ({ candidate, cost, attemptsDelta: -1, significant: true });
    const planned = (candidate) =>
        advisor.planWithinBudget([row(swap, 0), row(candidate, 10)], 100).picks.map((p) => p.candidate.description);
    expect(planned({ ...belt, talismanSigs: mod.pooledReplacedSigs([swap]) })).toHaveLength(1);
    // The clash is the signature's doing: a belt that does not carry it would be planned beside the swap
    expect(planned(belt)).toHaveLength(2);
});
