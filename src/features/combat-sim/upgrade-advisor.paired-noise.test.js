/**
 * The paired error of an upgrade delta (#856): measured from both runs' equal time chunks instead of assumed from
 * the encounter count as if the two runs were independent. With the shared seed the runs share most of their luck,
 * so the independent formula put "within noise" on nearly every row, including an XP-only change whose runs fought
 * the very same fights.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }), getInitClientData: () => null },
}));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => null, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({}),
    expectedValueCalculator: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { getCachedValue: () => null, calculateSingleContainer: () => null },
}));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => null,
    getItemPrices: () => ({}),
    getItemPriceInfo: () => ({ price: null, estimated: false, source: null }),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));

const {
    PAIRED_MIN_CHUNKS,
    PAIRED_MIN_DEATHS,
    PAIRED_SPREAD_FLOOR,
    SIGNIFICANCE_Z,
    chunkProfits,
    computeDeltas,
    computeMetrics,
    pairedSpread,
    rateDeltaNoisePct,
    significantDeltas,
    tInflation,
} = await import('./upgrade-advisor.js');
const { profitScale } = await import('./trigger-tuning.js');
const { isClearLoser } = await import('./early-stop.js');
const { default: CombatSimulator } = await import('./engine/combat-simulator.js');
const { setGameData } = await import('./engine/game-data.js');
const { default: Player } = await import('./engine/player.js');
const { clearSimRng, deriveSeed, seedSimRng } = await import('./engine/rng.js');
const { default: Zone } = await import('./engine/zone.js');

const HOUR = 3600 * 1e9;
const P = 'player1';
const RAT = '/monsters/golden_rat';
const HIDE = '/items/test_hide';
const CAKE = '/items/test_cake';

/** Prices the chunks are valued at, held the way `seedSimPriceCache` holds them */
const PRICES = new Map([
    [`drop|${HIDE}`, { priced: true, unitValue: 100 }],
    [`buy|${CAKE}`, { priced: true, unitCost: 50 }],
]);

/** Game data for the profit of a chunk: one monster that drops one hide per kill */
const GAME_DATA = {
    combatMonsterDetailMap: {
        [RAT]: {
            dropTable: [
                {
                    itemHrid: HIDE,
                    dropRate: 1,
                    minCount: 1,
                    maxCount: 1,
                    minDifficultyTier: 0,
                    dropRatePerDifficultyTier: 0,
                },
            ],
            rareDropTable: [],
        },
    },
};

/**
 * A SimResult built from its chunks, so the totals and the chunks always agree.
 * @param {Array<Object>} chunks - `{damage, xp, encounters, deaths, kills, cakes, t}` per chunk
 */
function runOf(chunks) {
    const timeChunks = chunks.map((c) => ({
        t: c.t ?? HOUR,
        encounters: c.encounters ?? 10,
        damage: { [P]: c.damage ?? 1000 },
        xp: { [P]: c.xp ?? 500 },
        deaths: { [P]: c.deaths ?? 0, [RAT]: c.kills ?? 10 },
        ...(c.cakes ? { consumables: { [P]: { [CAKE]: c.cakes } } } : {}),
    }));
    const total = (read) => timeChunks.reduce((sum, c) => sum + read(c), 0);
    const cakes = total((c) => c.consumables?.[P]?.[CAKE] || 0);
    return {
        encounters: total((c) => c.encounters),
        deaths: { [P]: total((c) => c.deaths[P]), [RAT]: total((c) => c.deaths[RAT]) },
        totalDamageDealt: { [P]: total((c) => c.damage[P]) },
        experienceGained: { [P]: { melee: total((c) => c.xp[P]) } },
        consumablesUsed: cakes ? { [P]: { [CAKE]: cakes } } : {},
        dropRateMultiplier: { [P]: 1 },
        rareFindMultiplier: { [P]: 1 },
        numberOfPlayers: 1,
        simulatedTime: total((c) => c.t),
        timeChunks,
    };
}

/** `count` chunks whose figures wobble by a fixed pattern, so the spread is known and nonzero */
function wobbly(count, { scale = 1, shift = 0, deaths = 0 } = {}) {
    return Array.from({ length: count }, (_, i) => {
        const wobble = ((i * 7 + shift) % 5) - 2;
        return {
            damage: (1000 + 40 * wobble) * scale,
            xp: 500 + 25 * wobble,
            encounters: 10 + (wobble > 0 ? 1 : 0),
            kills: 10 + wobble,
            deaths: deaths ? (i % Math.max(1, Math.round(count / deaths)) === 0 ? 1 : 0) : 0,
            cakes: 4 + (wobble === 2 ? 1 : 0),
        };
    });
}

const hoursOf = (result) => result.simulatedTime / HOUR;
const metricsOf = (result) => computeMetrics(result, GAME_DATA, P, hoursOf(result), { priceCache: PRICES });
const pairedOptions = (a, b) => ({
    baseline: metricsOf(a),
    upgraded: metricsOf(b),
    gameData: GAME_DATA,
    hours: hoursOf(a),
    priceCache: PRICES,
    saleTaxRate: null,
});
/** The whole row measurement, as `measureRow` does it */
function measure(a, b) {
    const baseline = metricsOf(a);
    const upgraded = metricsOf(b);
    const deltas = computeDeltas(baseline, upgraded);
    const noise = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));
    const significantBy = significantDeltas(deltas, noise, {
        baseline,
        upgraded,
        deathCounts: { baseline: a.deaths[P], upgraded: b.deaths[P] },
    });
    return { deltas, noise, significantBy };
}

/**
 * The variance of a run's summed residuals and its degrees of freedom, worked by hand: the sum of squares plus twice
 * the neighbor products (unbiased for independent residuals), held at 0.36 of batch means, with floor(n/2) - 1 df
 */
function spreadByHand(residuals) {
    const n = residuals.length;
    const squares = residuals.reduce((s, e) => s + e * e, 0);
    let neighbors = 0;
    for (let i = 1; i < n; i++) neighbors += residuals[i] * residuals[i - 1];
    const corrected = ((n * n) / ((n - 1) * (n - 2))) * (squares + 2 * neighbors);
    return { variance: Math.max(corrected, 0.36 * (n / (n - 1)) * squares), df: Math.floor(n / 2) - 1 };
}

describe('two runs that fought the same fights', () => {
    const base = runOf(wobbly(50));
    // An XP-only change (a house room that does not touch combat): every chunk's experience is a fixed multiple
    const xpOnly = runOf(wobbly(50).map((c) => ({ ...c, xp: c.xp * 1.0034 })));

    test('the unchanged figures read 0 ± 0, and the EXP gain is real with no error at all', () => {
        const { deltas, noise, significantBy } = measure(base, xpOnly);

        for (const key of ['dps', 'encounters', 'profit', 'deaths']) {
            expect(deltas[key]).toBe(0);
            expect(noise[key]).toBe(0);
            // A delta that did not move is not a gain, and an error of zero divides nothing
            expect(significantBy[key]).toBe(false);
        }
        expect(deltas.xp).toBeCloseTo(0.34, 9);
        expect(noise.xp).toBeLessThan(1e-9);
        expect(significantBy.xp).toBe(true);
        expect(noise.pairedBy).toEqual({ dps: true, xp: true, profit: true, encounters: true, deaths: true });
    });

    test('the independent formula called that same gain noise', () => {
        const independent = rateDeltaNoisePct(base, xpOnly, P);
        expect(independent.xp).toBeGreaterThan(1);
        expect(0.34 > SIGNIFICANCE_Z * independent.xp).toBe(false);
    });
});

describe('two runs that went separate ways', () => {
    test('the error is the spread of the chunk differences, neighbors included, over the root of their number', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 2, scale: 1.01 }));
        const noise = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));

        // By hand: residual c - R·b per chunk, sum of squares corrected for the fitted ratio
        const xa = a.timeChunks.map((c) => c.damage[P]);
        const xb = b.timeChunks.map((c) => c.damage[P]);
        const sa = xa.reduce((s, v) => s + v, 0);
        const ratio = xb.reduce((s, v) => s + v, 0) / sa;
        const { variance, df } = spreadByHand(xa.map((v, i) => xb[i] - ratio * v));
        const expected = (Math.sqrt(variance) / sa) * 100 * tInflation(df);
        expect(noise.dps).toBeCloseTo(expected, 10);
        expect(noise.pairedBy.dps).toBe(true);
    });

    test('a delta exactly at the 95% bar is not called a gain; just past it is', () => {
        const deltas = { dps: 2, xp: 0, profit: 0, encounters: 0, deaths: 0 };
        const at = { dps: 2 / SIGNIFICANCE_Z, xp: 0, profit: 0, encounters: 0, deaths: 0 };
        expect(significantDeltas(deltas, at).dps).toBe(false);
        expect(significantDeltas({ ...deltas, dps: 2.0001 }, at).dps).toBe(true);
    });

    test('profit is the gold difference per chunk, sized on the gold moving through the fight', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 1 }));
        const noise = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));
        const profitA = chunkProfits(a, metricsOf(a), { gameData: GAME_DATA, playerHrid: P, priceCache: PRICES });
        const profitB = chunkProfits(b, metricsOf(b), { gameData: GAME_DATA, playerHrid: P, priceCache: PRICES });

        // Each chunk priced on its own: kills × 100 less cakes × 50
        expect(profitA[0]).toBe(a.timeChunks[0].deaths[RAT] * 100 - a.timeChunks[0].consumables[P][CAKE] * 50);
        const diffs = profitB.map((p, i) => p - profitA[i]);
        const whole = diffs.reduce((s, d) => s + d, 0);
        const { variance, df } = spreadByHand(diffs.map((d) => d - whole / 50));
        const base = metricsOf(a);
        const scale = profitScale({ profit: base.profitPerHour, revenue: base.revenuePerHour, cost: base.costPerHour });
        const goldPerHour = Math.sqrt(variance) / 50;
        expect(noise.profit).toBeCloseTo((goldPerHour / scale) * 100 * tInflation(df), 10);
        expect(noise.pairedBy.profit).toBe(true);
    });

    test('a chunk whose revive took back a kill from an earlier chunk is valued negative, so the chunks add up', () => {
        const KEY = '0|0|0';
        const run = runOf(wobbly(20));
        // Chunk 3 gains three kills; chunk 4 only takes one of them back (its bucket was deleted at zero)
        run.timeChunks[3] = {
            t: HOUR,
            encounters: 0,
            deaths: { [RAT]: 3 },
            lootStates: { [P]: { [RAT]: { [KEY]: 3 } } },
        };
        run.timeChunks[4] = {
            t: HOUR,
            encounters: 0,
            deaths: { [RAT]: -1 },
            lootStates: { [P]: { [RAT]: { [KEY]: -1 } } },
        };
        const kills = run.timeChunks.reduce((s, c) => s + (c.deaths?.[RAT] || 0), 0);
        run.deaths[RAT] = kills;
        run.consumablesUsed = {
            [P]: { [CAKE]: run.timeChunks.reduce((s, c) => s + (c.consumables?.[P]?.[CAKE] || 0), 0) },
        };
        const metrics = metricsOf(run);
        const profits = chunkProfits(run, metrics, {
            gameData: GAME_DATA,
            playerHrid: P,
            hours: 20,
            priceCache: PRICES,
        });

        expect(profits[4]).toBe(-100);
        expect(profits.reduce((s, p) => s + p, 0)).toBeCloseTo(metrics.profitPerHour * 20, 6);
    });

    test('the per-result chunk prices are kept only for the same inputs', () => {
        const run = runOf(wobbly(20));
        const metrics = metricsOf(run);
        const pricing = { gameData: GAME_DATA, playerHrid: P, hours: 20, priceCache: PRICES };
        const first = chunkProfits(run, metrics, pricing);
        expect(chunkProfits(run, metrics, pricing)).toBe(first);
        // Other metrics (the 0.5% check reads them) or other game data reprice the run
        const off = { ...metrics, profitPerHour: metrics.profitPerHour * 10 };
        expect(chunkProfits(run, off, pricing)).toBeNull();
        const dearer = {
            combatMonsterDetailMap: {
                [RAT]: { ...GAME_DATA.combatMonsterDetailMap[RAT], dropTable: [] },
            },
        };
        expect(chunkProfits(run, metrics, { ...pricing, gameData: dearer })).toBeNull();
        expect(chunkProfits(run, metrics, pricing)).toEqual(first);
    });

    test('chunks that do not price to the run (a profit input they lack) keep the independent profit error', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 1 }));
        // The run's own profit counts consumables the chunks never saw
        a.consumablesUsed = { [P]: { [CAKE]: 10_000 } };
        const noise = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));
        expect(noise.pairedBy.profit).toBe(false);
        expect(noise.profit).toBe(rateDeltaNoisePct(a, b, P).profit);
        expect(noise.pairedBy.dps).toBe(true);
    });
});

describe('a dungeon run', () => {
    const DEN = '/actions/combat/chimerical_den';
    const CHEST = '/items/chimerical_chest';
    const DUNGEON_DATA = {
        combatMonsterDetailMap: {},
        actionDetailMap: {
            [DEN]: {
                combatZoneInfo: {
                    dungeonInfo: { rewardDropTable: [{ itemHrid: CHEST, dropRate: 1, minCount: 1, maxCount: 1 }] },
                },
            },
        },
    };
    const DUNGEON_PRICES = new Map([
        [`drop|${CHEST}`, { priced: true, unitValue: 10_000 }],
        ['key|/items/chimerical_entry_key', 1000],
        ['key|/items/chimerical_chest_key', 2000],
    ]);
    /** Completions per chunk; a completion pays one chest and spends its entry and chest keys */
    const dungeonRun = (completions) => ({
        deaths: {},
        dropRateMultiplier: { [P]: 1 },
        rareFindMultiplier: { [P]: 1 },
        combatDropQuantity: { [P]: 0 },
        debuffOnLevelGap: { [P]: 0 },
        numberOfPlayers: 1,
        difficultyTier: 0,
        isDungeon: true,
        zoneName: DEN,
        dungeonsCompleted: completions.reduce((s, c) => s + c, 0),
        consumablesUsed: {},
        simulatedTime: completions.length * HOUR,
        timeChunks: completions.map((dungeons) => ({ t: HOUR, ...(dungeons ? { dungeons } : {}) })),
    });

    test('each chunk is priced on its own completions, chests and keys, and the chunks add up to the run', () => {
        const run = dungeonRun(Array.from({ length: 20 }, (_, i) => 2 + (i % 3)));
        const metrics = computeMetrics(run, DUNGEON_DATA, P, 20, { priceCache: DUNGEON_PRICES });
        const profits = chunkProfits(run, metrics, {
            gameData: DUNGEON_DATA,
            playerHrid: P,
            hours: 20,
            priceCache: DUNGEON_PRICES,
        });

        expect(profits).not.toBeNull();
        const perCompletion = profits[0] / run.timeChunks[0].dungeons;
        // A solo completion pays CHESTS_PER_COMPLETION (5) chests at 10,000, each less its entry and chest keys
        expect(perCompletion).toBeCloseTo(5 * (10_000 - 3000), 6);
        expect(profits[1]).toBeCloseTo(perCompletion * run.timeChunks[1].dungeons, 6);
        expect(profits.reduce((s, p) => s + p, 0)).toBeCloseTo(metrics.profitPerHour * 20, 4);
    });

    /**
     * A run of 50-wave completions: each chunk holds the waves fought in it and the completions that fell in it, so
     * the reward lands whole in one chunk
     */
    const wavedRun = (waves, { failed = 0 } = {}) => {
        let cleared = 0;
        const completions = waves.map((fought) => {
            const before = Math.floor(cleared / 50);
            cleared += fought;
            return Math.floor(cleared / 50) - before;
        });
        const run = dungeonRun(completions);
        run.timeChunks.forEach((chunk, i) => {
            chunk.encounters = waves[i];
        });
        run.encounters = cleared;
        return { ...run, dungeonsFailed: failed };
    };
    const steady = (count, waves = 20) => Array.from({ length: count }, (_, i) => waves + (i % 2));
    /** A slightly faster build: the same waves and one more every seventh chunk, so its completions drift earlier */
    const faster = (count, waves = 20) => steady(count, waves).map((w, i) => w + (i % 7 === 0 ? 1 : 0));

    const dungeonNoise = (a, b) => {
        const hours = a.simulatedTime / HOUR;
        const metrics = (run) => computeMetrics(run, DUNGEON_DATA, P, hours, { priceCache: DUNGEON_PRICES });
        const pricing = { gameData: DUNGEON_DATA, hours, priceCache: DUNGEON_PRICES, saleTaxRate: null };
        const baseline = metrics(a);
        const upgraded = metrics(b);
        const noise = rateDeltaNoisePct(a, b, P, { ...pricing, baseline, upgraded });
        const profitsOf = (run, m) => chunkProfits(run, m, { ...pricing, playerHrid: P });
        const before = profitsOf(a, baseline);
        const diffs = profitsOf(b, upgraded).map((p, i) => p - before[i]);
        const whole = diffs.reduce((sum, d) => sum + d, 0);
        const { variance, df } = spreadByHand(diffs.map((d) => d - whole / diffs.length));
        const scale = profitScale({
            profit: baseline.profitPerHour,
            revenue: baseline.revenuePerHour,
            cost: baseline.costPerHour,
        });
        const inPercent = (gold) => (gold / hours / scale) * 100;
        return { noise, byTime: inPercent(Math.sqrt(variance)) * tInflation(df), inPercent };
    };
    /** A completion's chests less its keys */
    const PER_COMPLETION = 5 * (10_000 - 3000);

    test('cleared every attempt: rewards landing in different chunks no longer widen the profit range', () => {
        const { noise, byTime, inPercent } = dungeonNoise(wavedRun(steady(40)), wavedRun(faster(40)));

        expect(noise.pairedBy.profit).toBe(true);
        expect(noise.profit).toBeLessThan(byTime / 2);
        // ...and never under the cut: the clock can stop either run just short of a completion
        expect(noise.profit).toBeGreaterThan(inPercent(PER_COMPLETION * Math.SQRT1_2));
    });

    test.each([
        ['one run failed', steady(40), { failed: 1 }],
        ['under five completions (a very slow dungeon)', steady(40, 5), {}],
        ['split over two workers', steady(100), {}],
    ])('%s: the time-chunk spread stands', (_label, waves, options) => {
        const candidate = waves.map((w, i) => w + (i % 7 === 0 ? 1 : 0));
        const { noise, byTime } = dungeonNoise(wavedRun(waves), wavedRun(candidate, options));

        expect(noise.profit).toBeCloseTo(byTime, 9);
    });

    test('the same fights are cut at the same place, so the error is still nothing', () => {
        const { noise } = dungeonNoise(wavedRun(steady(40)), wavedRun(steady(40)));

        expect(noise.profit).toBe(0);
    });
});

describe('an event that crosses a chunk boundary in one run and not the other', () => {
    /**
     * Two runs whose XP differs only by kills landing on the other side of a boundary: chunk i of the candidate
     * gains s_i and gives back s_(i-1), so the swings cancel from the run's total except the last.
     */
    function straddled(count) {
        const swing = (i) => (i < 0 ? 0 : 25 * (((i * 7) % 5) - 2));
        const a = runOf(Array.from({ length: count }, () => ({ xp: 500 })));
        const b = runOf(Array.from({ length: count }, (_, i) => ({ xp: 500 + swing(i) - swing(i - 1) })));
        return { a, b };
    }

    test('is not counted as error twice: the neighbor products put the cancellation back', () => {
        const { a, b } = straddled(20);
        const noise = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));
        const xa = a.timeChunks.map((c) => c.xp[P]);
        const xb = b.timeChunks.map((c) => c.xp[P]);
        const sa = xa.reduce((s, v) => s + v, 0);
        const ratio = xb.reduce((s, v) => s + v, 0) / sa;
        const residuals = xa.map((v, i) => xb[i] - ratio * v);
        const squares = residuals.reduce((s, e) => s + e * e, 0);
        const batchMeans = (Math.sqrt((20 / 19) * squares) / sa) * 100 * tInflation(19);
        // Batch means read every swing as error; the total moved by one swing at most
        expect(noise.xp).toBeLessThan(0.7 * batchMeans);
        const { variance, df } = spreadByHand(residuals);
        expect(noise.xp).toBeCloseTo((Math.sqrt(variance) / sa) * 100 * tInflation(df), 10);
    });

    test('never below the floor: a correction estimated from the same chunks cannot take the error to nothing', () => {
        // Strictly alternating residuals: the neighbor products cancel the squares entirely
        const residuals = Array.from({ length: 20 }, (_, i) => (i % 2 ? -30 : 30));
        const batchMeans = (20 / 19) * residuals.reduce((s, e) => s + e * e, 0);
        expect(pairedSpread(residuals).variance).toBeCloseTo(PAIRED_SPREAD_FLOOR * batchMeans, 9);
        expect(pairedSpread(residuals).df).toBe(9);
    });

    test('neighbors that move together widen the error, and the same fights stay exactly 0', () => {
        // Residuals in runs of four (+ + + + - - - - ...): positively correlated neighbors
        const residuals = Array.from({ length: 20 }, (_, i) => (Math.floor(i / 4) % 2 ? -30 : 30));
        const batchMeans = (20 / 19) * residuals.reduce((s, e) => s + e * e, 0);
        expect(pairedSpread(residuals).variance).toBeGreaterThan(1.5 * batchMeans);
        expect(pairedSpread(Array(50).fill(0))).toEqual({ variance: 0, df: 24 });
    });
});

describe('deaths', () => {
    test('none in either run: no change, judged as before', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 1 }));
        const { deltas, noise, significantBy } = measure(a, b);
        expect(deltas.deaths).toBe(0);
        expect(significantBy.deaths).toBe(false);
        expect(noise.pairedBy.deaths).toBe(false);
    });

    test('rare deaths (2 against 0) stay on the count test, and the ± printed is that test’s own', () => {
        const a = runOf(wobbly(50, { deaths: 2 }));
        const b = runOf(wobbly(50, { shift: 1 }));
        expect(a.deaths[P]).toBe(2);
        const { deltas, noise, significantBy } = measure(a, b);

        expect(noise.pairedBy.deaths).toBe(false);
        // |0 - 2| against 1.96·√2 deaths: noise, as before chunks
        expect(significantBy.deaths).toBe(false);
        expect(noise.deaths).toBeCloseTo((Math.sqrt(2) / 2) * 100, 9);
        // The label agrees with the ± beside it
        expect(Math.abs(deltas.deaths) > SIGNIFICANCE_Z * noise.deaths).toBe(significantBy.deaths);
    });

    test('a run with no deaths against one with a few: the ± printed matches the count verdict', () => {
        for (const deaths of [3, 4, 5]) {
            const a = runOf(wobbly(50, { shift: 1 }));
            const b = runOf(wobbly(50, { deaths }));
            const { deltas, noise, significantBy } = measure(a, b);
            expect(Math.abs(deltas.deaths) > SIGNIFICANCE_Z * noise.deaths).toBe(significantBy.deaths);
        }
    });

    test(`with ${PAIRED_MIN_DEATHS} or more in each run the paired error judges them`, () => {
        const a = runOf(wobbly(50, { deaths: 50 }));
        const b = runOf(
            wobbly(50, { deaths: 50, shift: 3 }).map((c, i) => ({ ...c, deaths: i % 3 === 0 ? 1 : c.deaths }))
        );
        const { noise } = measure(a, b);
        expect(a.deaths[P]).toBeGreaterThanOrEqual(PAIRED_MIN_DEATHS);
        expect(b.deaths[P]).toBeGreaterThanOrEqual(PAIRED_MIN_DEATHS);
        expect(noise.pairedBy.deaths).toBe(true);
    });
});

describe('when the chunks cannot be paired, the independent error stands', () => {
    const independentOf = (a, b) => {
        const { pairedBy, ...rest } = rateDeltaNoisePct(a, b, P, pairedOptions(a, b));
        return { pairedBy, rest };
    };

    test('a run too short for enough chunks', () => {
        const a = runOf(wobbly(PAIRED_MIN_CHUNKS - 1));
        const b = runOf(wobbly(PAIRED_MIN_CHUNKS - 1, { shift: 1 }));
        const { pairedBy, rest } = independentOf(a, b);
        expect(Object.values(pairedBy).some(Boolean)).toBe(false);
        const old = rateDeltaNoisePct(a, b, P);
        for (const key of ['dps', 'xp', 'profit', 'encounters']) expect(rest[key]).toBe(old[key]);
    });

    test('a remembered baseline from before chunks existed', () => {
        const a = runOf(wobbly(50));
        delete a.timeChunks;
        const b = runOf(wobbly(50, { shift: 1 }));
        const { pairedBy, rest } = independentOf(a, b);
        expect(Object.values(pairedBy).some(Boolean)).toBe(false);
        expect(rest.dps).toBe(rateDeltaNoisePct(a, b, P).dps);
    });

    test('runs cut into different numbers of chunks (one stopped early, or other hours)', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(40, { shift: 1 }));
        expect(Object.values(independentOf(a, b).pairedBy).some(Boolean)).toBe(false);
    });

    test('chunks of different lengths', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 1 }).map((c, i) => (i === 7 ? { ...c, t: HOUR * 1.5 } : c)));
        expect(Object.values(independentOf(a, b).pairedBy).some(Boolean)).toBe(false);
    });

    test('a caller that does not ask for the paired error (three arguments) gets the independent one', () => {
        const a = runOf(wobbly(50));
        const b = runOf(wobbly(50, { shift: 1 }));
        const noise = rateDeltaNoisePct(a, b, P);
        expect(noise.pairedBy).toBeUndefined();
        expect(noise.dps).toBeCloseTo(Math.sqrt(2 / a.encounters) * 100, 9);
    });

    test('a multi-worker run merged in worker order pairs with another split the same way', () => {
        // Two workers of 25 chunks each, concatenated as mergeSimResults does
        const a = runOf([...wobbly(25), ...wobbly(25, { shift: 4 })]);
        const b = runOf([...wobbly(25, { shift: 1 }), ...wobbly(25, { shift: 2 })]);
        expect(independentOf(a, b).pairedBy.dps).toBe(true);
    });
});

describe('the t factor on an error estimated from a few chunks', () => {
    test('matches the t table and fades toward 1.96 as the chunks grow', () => {
        expect(tInflation(9) * SIGNIFICANCE_Z).toBeCloseTo(2.262, 3);
        expect(tInflation(49) * SIGNIFICANCE_Z).toBeCloseTo(2.01, 2);
        expect(tInflation(1000) * SIGNIFICANCE_Z).toBeCloseTo(1.962, 3);
        expect(tInflation(0)).toBe(Infinity);
    });
});

/**
 * The acceptance case on the real engine: the same seed with and without a buff that only changes experience (a
 * house room that does nothing for combat). Every combat figure is identical, so its error is zero; the EXP gain is
 * exact, so it is significant.
 */
describe('an experience-only change on the real engine', () => {
    afterEach(() => {
        clearSimRng();
        setGameData(null);
    });

    function simulate(extraBuffs, hours = 5) {
        const levels = (attack, defense, stamina) => ({
            staminaLevel: stamina,
            intelligenceLevel: 5,
            attackLevel: attack,
            meleeLevel: attack,
            defenseLevel: defense,
            rangedLevel: 1,
            magicLevel: 1,
        });
        const monster = (lv, experience) => ({
            experience,
            enrageTime: 300 * 1e9,
            abilities: [],
            dropTable: GAME_DATA.combatMonsterDetailMap[RAT].dropTable,
            rareDropTable: [],
            combatDetails: {
                ...lv,
                attackInterval: 3500000000,
                combatStats: {
                    combatStyleHrids: ['/combat_styles/smash'],
                    damageType: '/damage_types/physical',
                    attackInterval: 0,
                },
            },
        });
        setGameData({
            actionDetailMap: {
                '/actions/combat/golden_meadow': {
                    buffs: null,
                    combatZoneInfo: {
                        isDungeon: false,
                        dungeonInfo: null,
                        fightInfo: {
                            bossSpawns: null,
                            randomSpawnInfo: {
                                maxSpawnCount: 2,
                                maxTotalStrength: 2,
                                spawns: [{ combatMonsterHrid: RAT, difficultyTier: 0, rate: 1, strength: 1 }],
                            },
                        },
                    },
                },
            },
            combatMonsterDetailMap: { [RAT]: monster(levels(40, 30, 10), 60) },
            combatStyleDetailMap: {
                '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
            },
        });
        seedSimRng(deriveSeed(42, 0));
        const zone = new Zone('/actions/combat/golden_meadow', 0);
        const player = Player.createFromDTO({
            hrid: P,
            staminaLevel: 70,
            intelligenceLevel: 40,
            attackLevel: 70,
            meleeLevel: 70,
            defenseLevel: 60,
            rangedLevel: 1,
            magicLevel: 1,
            equipment: {},
            food: [null, null, null],
            drinks: [null, null, null],
            abilities: [null, null, null, null],
            houseRooms: {},
            debuffOnLevelGap: 0,
        });
        player.zoneBuffs = zone.buffs;
        player.extraBuffs = extraBuffs;
        // Through the worker's clone, as a result reaches the advisor
        return structuredClone(new CombatSimulator([player], zone).simulate(hours * HOUR));
    }

    test('a 6 h pair is measured well enough to stop a weaker build, and only that one', () => {
        const damage = (ratioBoost) => ({
            uniqueHrid: '/buff_uniques/test_damage',
            typeHrid: '/buff_types/damage',
            ratioBoost,
            flatBoost: 0,
            duration: 0,
        });
        const base = simulate([], 6);
        const full = simulate([], 96);
        const judge = (upgraded, fullBaseline = { deaths: {} }) => {
            const { deltas, noise } = measure(base, upgraded);
            const row = { candidate: { type: 'tier', cost: 1 }, cost: 1, metrics: metricsOf(upgraded), deltas, noise };
            const short = { metrics: metricsOf(base), result: base };
            return { noise, stops: isClearLoser({ row, base: short, fullBaseline, playerHrid: P }) };
        };

        const weaker = judge(simulate([damage(-0.4)], 6));
        expect(weaker.noise.pairedBy).toMatchObject({ dps: true, xp: true, profit: true, encounters: true });
        expect(weaker.stops).toBe(true);
        expect(judge(simulate([damage(0.4)], 6)).stops).toBe(false);
        expect(judge(simulate([], 6)).stops).toBe(false);
        // This character does die over the full hours, so a weaker build that dies no more often runs them all
        expect(full.deaths[P]).toBeGreaterThan(0);
        expect(judge(simulate([damage(-0.4)], 6), full).stops).toBe(false);
    });

    test('EXP is significant with no error; DPS, encounters, profit and deaths read 0 ± 0', () => {
        const wisdom = {
            uniqueHrid: '/buff_uniques/test_wisdom',
            typeHrid: '/buff_types/wisdom',
            ratioBoost: 0,
            flatBoost: 0.0034,
            duration: 0,
        };
        const a = simulate([]);
        const b = simulate([wisdom]);
        expect(a.timeChunks).toHaveLength(20);

        const { deltas, noise, significantBy } = measure(a, b);
        expect(deltas.xp).toBeCloseTo(0.34, 6);
        expect(significantBy.xp).toBe(true);
        expect(noise.xp).toBeLessThan(1e-6);
        for (const key of ['dps', 'encounters', 'profit', 'deaths']) {
            expect(deltas[key]).toBe(0);
            expect(noise[key]).toBe(0);
        }
        // The old formula's verdict on the same runs
        expect(Math.abs(deltas.xp) > SIGNIFICANCE_Z * rateDeltaNoisePct(a, b, P).xp).toBe(false);
    });
});
