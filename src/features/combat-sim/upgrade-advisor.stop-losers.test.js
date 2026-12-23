/**
 * Stopping clear losers early: what `runUpgradeAnalysis` simulates and what a stopped row holds.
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
        getCombatExperienceBonus: (...args) => clearRate.impl.getCombatExperienceBonus?.(...args) ?? 0,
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

const MAIN_HAND = '/equipment_types/main_hand';
const BACK = '/equipment_types/back';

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

const { runUpgradeAnalysis, estimateUpgradeSims, confirmUpgradeBudgetPlan, assignRankScores, DEFAULT_SCORE_KEYS } =
    await import('./upgrade-advisor.js');
const { runSimulation, plannedWorkerCount } = await import('./combat-sim-runner.js');
const { buildGameDataPayload, calculateSimRevenue } = await import('./combat-sim-adapter.js');
const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
const { getItemPrices } = await import('../../utils/market-data.js');
const config = (await import('../../core/config.js')).default;

const ME = '/players/me';
const NS = 3600 * 1e9;

/**
 * What a sim of the sword at each level does per hour, as a multiple of the worn +5. Level 7 loses on everything, 10
 * gains on everything, 12 loses DPS and EXP but earns more, and the refined sword gains.
 */
const WORN = { dps: 1, xp: 1, encounters: 1, profit: 1 };
const PROFILES = {
    5: WORN,
    7: { dps: 0.8, xp: 0.8, encounters: 0.8, profit: 0.7 },
    10: { dps: 1.2, xp: 1.2, encounters: 1.2, profit: 1.3 },
    12: { dps: 0.8, xp: 0.8, encounters: 0.8, profit: 1.3 },
    refined: { dps: 1.1, xp: 1.1, encounters: 1.1, profit: 1.1 },
};

/** A SimResult in chunks, so the paired error is measured; identical runs and fixed multiples measure zero */
function simOf(hours, profile) {
    const count = Math.min(50, Math.floor(hours * 4));
    const t = (hours * NS) / count;
    const chunkHours = hours / count;
    // A short run reads a little higher than a full one, as two samples do
    const luck = hours < 48 ? 1.1 : 1;
    const timeChunks = Array.from({ length: count }, (_, i) => {
        const base = chunkHours * (100 + (i % 5)) * luck;
        // A profile with `wobble` is luck of its own, window by window: its error is not zero
        const own = 1 + (profile.wobble || 0) * (((i * 7) % 5) - 2);
        return {
            t,
            encounters: base * profile.encounters,
            damage: { [ME]: base * 10 * profile.dps * own },
            xp: { [ME]: base * 5 * profile.xp },
            lootStates: { gold: base * 20 * profile.profit },
        };
    });
    const sum = (read) => timeChunks.reduce((total, c) => total + read(c), 0);
    return {
        simulatedTime: hours * NS,
        encounters: sum((c) => c.encounters),
        deaths: profile.deaths ? { [ME]: profile.deaths } : {},
        totalDamageDealt: { [ME]: sum((c) => c.damage[ME]) },
        experienceGained: { [ME]: { melee: sum((c) => c.xp[ME]) } },
        lootStates: { gold: sum((c) => c.lootStates.gold) },
        timeChunks,
    };
}

/** Extra fields `calculateSimRevenue` answers for every run (an unpriced or estimated cost) */
let revenueExtra = {};
/** Settings this test overrides */
let settings = {};
const levelOf = (dtos) => {
    const worn = dtos[0].equipment[MAIN_HAND];
    return worn?.hrid === '/items/fine_sword' ? worn.enhancementLevel : 'refined';
};
/** Every sim run, as `[hours, level]` */
const runs = () => runSimulation.mock.calls.map(([p]) => [p.hours, levelOf(p.playerDTOs)]);

beforeEach(() => {
    revenueExtra = {};
    settings = {};
    const real = config.getSettingValue.bind(config);
    const spy = vi
        .spyOn(config, 'getSettingValue')
        .mockImplementation((key, ...rest) => (key in settings ? settings[key] : real(key, ...rest)));
    const realGet = config.getSetting.bind(config);
    const resim = vi.spyOn(config, 'getSetting').mockImplementation((key, ...rest) => {
        if (key === 'combatSim_resimMaxMinutes') return 100_000;
        return key === 'combatSim_maxConcurrentSims' ? 1 : realGet(key, ...rest);
    });
    buildGameDataPayload.mockReturnValue(buildGameData());
    calculateSimRevenue.mockImplementation((result, _gameData, _hrid, hours) => {
        const perHour = (result.lootStates?.gold || 0) / hours;
        return { netPerHour: perHour, revenuePerHour: perHour, costPerHour: 0, ...revenueExtra };
    });
    resolveItemPrice.mockImplementation(() => ({ price: 1_000_000 }));
    getItemPrices.mockReturnValue({ ask: 2_000_000, bid: 1_500_000 });
    plannedWorkerCount.mockReturnValue(1);
    runSimulation.mockReset();
    runSimulation.mockImplementation(async ({ playerDTOs, hours }) => simOf(hours, PROFILES[levelOf(playerDTOs)]));
    return () => {
        spy.mockRestore();
        resim.mockRestore();
    };
});

function setup(extra = {}) {
    return {
        playerDTOs: [
            {
                equipment: { [MAIN_HAND]: { hrid: '/items/fine_sword', enhancementLevel: 5 } },
                abilities: [],
                hrid: ME,
            },
        ],
        playerIndex: 0,
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 0,
        hours: 96,
        communityBuffs: {},
        upgradeModes: ['equipment'],
        enhancementSteps: 3,
        ...extra,
    };
}
const byLevel = (result) =>
    Object.fromEntries(
        result.results.map((r) => [
            r.candidate.upgradeHrid === '/items/fine_sword' ? r.candidate.upgradeLevel : 'refined',
            r,
        ])
    );
const run = (params = setup(), options = {}, onProgress = null) =>
    runUpgradeAnalysis(params, onProgress, { now: () => 0, ...options });

describe('stopping clear losers early', () => {
    test('a candidate that loses on everything stops at the short run; the others run the full hours', async () => {
        const result = await run();
        const rows = byLevel(result);
        expect(rows[7].stoppedEarly).toEqual({ hours: 6 });
        expect(rows[10].stoppedEarly).toBeUndefined();
        expect(rows[12].stoppedEarly).toBeUndefined();
        expect(rows.refined.stoppedEarly).toBeUndefined();
        expect(
            runs()
                .filter(([hours]) => hours === 96)
                .map(([, level]) => level)
                .sort()
        ).toEqual([10, 12, 5, 'refined']);
        expect(
            runs()
                .filter(([hours]) => hours === 6)
                .map(([, level]) => level)
                .sort()
        ).toEqual([10, 12, 5, 7, 'refined']);
    });

    test('rows that were not stopped are identical to a run with the setting off', async () => {
        const on = byLevel(await run());
        settings.combatSim_stopClearLosers = false;
        const off = byLevel(await run());
        expect(off[7].stoppedEarly).toBeUndefined();
        expect(on[10]).toEqual(off[10]);
        expect(on[12]).toEqual(off[12]);
        expect(on.refined).toEqual(off.refined);
    });

    test("a stopped row's figures sit on the table's baseline, its time to afford on the table's profit", async () => {
        const result = await run();
        const row = byLevel(result)[7];
        const short = simOf(6, WORN);
        const lose = simOf(6, PROFILES[7]);
        const gain = (lose.totalDamageDealt[ME] - short.totalDamageDealt[ME]) / (6 * 3600);
        expect(row.metrics.dps).toBeCloseTo(result.baseline.dps + gain);
        expect(row.deltas.dps).toBeCloseTo(-20);
        expect(row.economics.paybackHours).toBeCloseTo(row.cost / result.baseline.profitPerHour);
        expect(row.economics.repayHours).toBe(Infinity);
        expect(row.score).toBe(0);
    });

    test.each([
        ['a precision target', { precision: { target: 1 } }, {}, 96],
        ['the shared seed off', {}, { combatSim_sharedSeed: false }, 96],
        ['under 48 hours', { hours: 47 }, {}, 47],
        ['the setting off', {}, { combatSim_stopClearLosers: false }, 96],
    ])('%s runs every candidate once at the chosen hours', async (_name, params, overrides, hours) => {
        Object.assign(settings, overrides);
        const result = await run(setup(params));
        expect(runs()).toHaveLength(5);
        expect(new Set(runs().map(([h]) => h))).toEqual(new Set([hours]));
        expect(result.results.some((r) => r.stoppedEarly)).toBe(false);
    });

    test('the short run is hours/16 once that is over 6 h', async () => {
        const result = await run(setup({ hours: 160 }));
        expect(byLevel(result)[7].stoppedEarly).toEqual({ hours: 10 });
    });

    test('an unpriced running cost in the baseline runs everything in full, with no short sim', async () => {
        revenueExtra = { unpricedConsumables: ['/items/mystery_cake'] };
        const result = await run();
        expect(new Set(runs().map(([h]) => h))).toEqual(new Set([96]));
        expect(result.results.some((r) => r.stoppedEarly)).toBe(false);
    });

    test('an unpriced drop in the baseline runs everything in full, with no short sim', async () => {
        revenueExtra = { unpricedDrops: ['/items/mystery_drop'] };
        const result = await run();
        expect(new Set(runs().map(([h]) => h))).toEqual(new Set([96]));
        expect(result.results.some((r) => r.stoppedEarly)).toBe(false);
    });

    test('a short run that came back after Stop is dropped, not judged', async () => {
        let stopped = false;
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const level = levelOf(playerDTOs);
            if (hours === 6 && level === 7) stopped = true;
            return simOf(hours, PROFILES[level]);
        });
        const result = await run(setup(), { abortSignal: () => stopped });
        expect(result.results).toEqual([]);
    });

    test('an estimated running cost in the baseline runs everything in full, with no short sim', async () => {
        revenueExtra = { estimatedConsumables: ['/items/thin_cake'], estimatedRates: { '/items/thin_cake': 1 } };
        await run();
        expect(new Set(runs().map(([h]) => h))).toEqual(new Set([96]));
    });

    test('a value the caller read wins over the setting, both ways', async () => {
        expect(byLevel(await run(setup(), { stopClearLosers: false }))[7].stoppedEarly).toBeUndefined();
        settings.combatSim_stopClearLosers = false;
        expect(byLevel(await run(setup(), { stopClearLosers: true }))[7].stoppedEarly).toEqual({ hours: 6 });
    });

    test('a build that dies runs exactly as with the setting off: sims, rows and time left', async () => {
        const measure = async (enabled) => {
            settings.combatSim_stopClearLosers = enabled;
            let clock = 0;
            runSimulation.mockReset();
            runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
                clock += hours * 1000;
                const level = levelOf(playerDTOs);
                return simOf(hours, { ...PROFILES[level], deaths: level === 5 ? 1 : 0 });
            });
            const progress = [];
            const result = await run(setup(), { now: () => clock }, (p) => progress.push({ ...p }));
            return { sims: runs(), rows: result.results, progress };
        };
        const off = await measure(false);
        const on = await measure(true);
        expect(on.sims).toHaveLength(5);
        expect(on.sims).toEqual(off.sims);
        expect(on.rows).toEqual(off.rows);
        expect(on.progress).toEqual(off.progress);
    });

    test('a ruled-out row the player pins is confirmed at the full hours', async () => {
        const result = await run();
        const row = byLevel(result)[7];
        expect(row.stoppedEarly).toBeDefined();
        runSimulation.mockClear();
        const confirmed = await confirmUpgradeBudgetPlan([row], result.context);
        expect(confirmed.ok).toBe(true);
        expect(runs()).toEqual([[96, 7]]);
    });

    test('the setting is read once: turning it off mid-run changes nothing', async () => {
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            settings.combatSim_stopClearLosers = false;
            return simOf(hours, PROFILES[levelOf(playerDTOs)]);
        });
        expect(byLevel(await run())[7].stoppedEarly).toEqual({ hours: 6 });
    });

    test('a combat level never gets a short run', async () => {
        runSimulation.mockImplementation(async ({ hours }) => simOf(hours, PROFILES[7]));
        const result = await run(
            setup({ upgradeModes: ['combat_level'], combatLevelBoost: 5, combatLevelType: 'boost' })
        );
        expect(result.results.length).toBeGreaterThan(0);
        expect(result.results.every((r) => r.candidate.type === 'combat_level')).toBe(true);
        expect(new Set(runs().map(([h]) => h))).toEqual(new Set([96]));
    });

    test('Stop during a short run drops that candidate', async () => {
        let stopped = false;
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const level = levelOf(playerDTOs);
            if (hours === 6 && level === 7) {
                stopped = true;
                throw new Error('Cancelled');
            }
            return simOf(hours, PROFILES[level]);
        });
        const result = await run(setup(), { abortSignal: () => stopped });
        expect(result.results.map((r) => r.candidate.upgradeLevel)).not.toContain(7);
    });

    test('Stop during the short baseline ends the run with no rows', async () => {
        let stopped = false;
        runSimulation.mockImplementation(async ({ hours }) => {
            if (hours === 6) {
                stopped = true;
                throw new Error('Cancelled');
            }
            return simOf(hours, WORN);
        });
        const result = await run(setup(), { abortSignal: () => stopped });
        expect(result.results).toEqual([]);
        expect(runs()).toHaveLength(2);
    });

    test('a failing short run that was not stopped fails the analysis', async () => {
        runSimulation.mockImplementation(async ({ hours }) => {
            if (hours === 6) throw new Error('worker died');
            return simOf(hours, WORN);
        });
        await expect(run()).rejects.toThrow('worker died');
    });

    test('a saved stopped row resumes as it is, with no sim for it', async () => {
        const saved = { rows: [] };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows] }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
        };
        const first = byLevel(await run(setup(), { checkpoint }));
        runSimulation.mockClear();
        const resume = { ...saved, rows: saved.rows.filter(([, row]) => row.stoppedEarly) };
        expect(resume.rows).toHaveLength(1);
        const second = byLevel(await run(setup(), { checkpoint: { resume } }));
        expect(second[7].stoppedEarly).toEqual({ hours: 6 });
        expect(second[7].metrics).toEqual(first[7].metrics);
        expect(runs().some(([, level]) => level === 7)).toBe(false);

        // Every row saved: nothing could be stopped any more, so no short baseline is run either
        runSimulation.mockClear();
        await run(setup(), { checkpoint: { resume: saved } });
        expect(runs()).toEqual([[96, 5]]);
    });

    test('the progress count stays one per option, and a stopped full run leaves the time plan', async () => {
        let clock = 0;
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            clock += hours * 1000;
            return simOf(hours, PROFILES[levelOf(playerDTOs)]);
        });
        const progress = [];
        const params = setup();
        const counted = estimateUpgradeSims(structuredClone(params));
        await run(params, { now: () => clock }, (p) => progress.push(p));
        const last = progress[progress.length - 1];
        expect(last.current).toBe(counted);
        expect(last.total).toBe(counted);
        // Nothing is left planned: the stopped candidate's full run was taken off
        expect(last.remainingMs).toBe(0);
    });

    test('close-call re-sims are budgeted on what one full sim took, short runs counted as their share', async () => {
        let clock = 0;
        // 96 h baseline + 96 h × 3 kept + 5 short of 6 h = 414 h simulated, in 23 s of clock: 4.3125 full sims
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            clock += (hours * 23_000) / 414;
            const level = levelOf(playerDTOs);
            const noisy = level === 10 || level === 12;
            return simOf(hours, { ...PROFILES[level], wobble: noisy ? 0.3 : 0 });
        });
        const result = await run(setup({ resimCloseCalls: true }), { now: () => clock });
        // A 2× round of the close rows does not fit the 30 s floor at 23 s / 4.3125 a sim; counted as 5 sims it would
        expect(result.resim).toMatchObject({ rounds: 0, reason: 'time-cap', budgetMs: 30_000 });
    });

    /** A clock that puts `total` ms on the sims run, by their hours */
    const clocked = (total, hoursSimulated) => {
        let clock = 0;
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            clock += (hours * total) / hoursSimulated;
            return simOf(hours, PROFILES[levelOf(playerDTOs)]);
        });
        return () => clock;
    };

    test('stopped rows do not shrink the re-sim budget: it is what the first pass would take in full', async () => {
        // 414 h simulated in 414 s: a full 96 h sim is 96 s, and the first pass in full is baseline + 4 of them
        const result = await run(setup({ resimCloseCalls: true }), { now: clocked(414_000, 414) });
        expect(byLevel(result)[7].stoppedEarly).toEqual({ hours: 6 });
        expect(result.resim.budgetMs).toBeCloseTo(480_000, 3);
    });

    test('with nothing stopped the re-sim budget is the first pass as it took, short runs or not', async () => {
        const off = await run(setup({ resimCloseCalls: true }), {
            now: clocked(400_000, 480),
            stopClearLosers: false,
        });
        expect(off.resim.budgetMs).toBeCloseTo(400_000, 3);

        // Every option the same as worn: four short runs, none stopped, 510 h simulated
        let clock = 0;
        runSimulation.mockReset();
        runSimulation.mockImplementation(async ({ hours }) => {
            clock += (hours * 400_000) / 510;
            return simOf(hours, WORN);
        });
        const on = await run(setup({ resimCloseCalls: true }), { now: () => clock });
        expect(on.results.some((r) => r.stoppedEarly)).toBe(false);
        expect(runs().filter(([hours]) => hours === 6)).toHaveLength(5);
        expect(on.resim.budgetMs).toBeCloseTo(400_000, 3);
    });

    test('a resumed run counts the quick runs of saved rows that then ran in full', async () => {
        const saved = { rows: [] };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows] }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
        };
        await run(setup(), { checkpoint });
        // Every row saved, after a first pass of 414 h simulated in 414 s: the same budget as the run itself
        const result = await run(setup({ resimCloseCalls: true }), {
            checkpoint: { resume: { ...saved, firstPassMs: 414_000 } },
        });
        expect(result.resim.budgetMs).toBeCloseTo(480_000, 3);
    });

    test("a stopped row's quick-run return takes no placing from another row, and scores as without ROI", () => {
        // Both lose profit: the ruled-out one's quick run read the smaller loss
        const losses = () => [
            { candidate: {}, goldPer: {}, economics: { roiAnnualPct: -5 }, stoppedEarly: { hours: 6 } },
            { candidate: {}, goldPer: { dps: 10 }, economics: { roiAnnualPct: -20 } },
        ];
        const [stopped, other] = assignRankScores(losses(), { keys: [...DEFAULT_SCORE_KEYS, 'roi'] });
        expect(stopped.score).toBe(0);
        expect(stopped.rankPoints.roi).toBeUndefined();
        expect(other.rankPoints.roi).toMatchObject({ place: 1 });
    });
});
