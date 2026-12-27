/**
 * Close calls in the upgrade search: run on for fresh hours, marked when they stay close. And what the table may take
 * from a run that did not finish: a short run never on top, nothing cut short by Stop. The runner is a stand-in with a
 * set gain and error per option, so what the search sees is known.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RING, ZONE_HRID, fighter, fightGameData } from './same-fight.fixture.js';

/** Running costs per hour, beside the gold a run keeps */
const running = vi.hoisted(() => ({ cost: 0 }));
vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: vi.fn(),
}));
vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateSimRevenue: vi.fn((result, _gameData, _hrid, hours) => {
        const perHour = (result.lootStates?.gold || 0) / hours;
        return { netPerHour: perHour, revenuePerHour: perHour + running.cost, costPerHour: running.cost };
    }),
}));

const { runUpgradeAnalysis, markCloseCalls } = await import('./upgrade-advisor.js');
const { runSimulation } = await import('./combat-sim-runner.js');
const { resumableRows } = await import('./upgrade-checkpoint.js');
const { default: config } = await import('../../core/config.js');
const { default: marketAPI } = await import('../../api/marketplace.js');

const gameData = fightGameData();
const ME = fighter().hrid;
const NS = 3600 * 1e9;
let settings = {};
let clock = 0;
/** Ring level → gain on everything, in percent of the worn +2 */
let gainOf = () => 0;
/** Ring level and run → deaths in it */
let deathsOf = () => 0;
/** Ring level and run → gold per hour, when it is not the gain on everything */
let goldOf = null;
/** Size of an hour's own luck; a longer window's averages out */
let wobble = 0.05;

/** A small generator, so a run is a function of its seed and fight */
function luckOf(seed, level) {
    let state = (seed + level * 7919) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 - 0.5;
    };
}

const ringOf = (params) => params.playerDTOs[0].equipment[RING].enhancementLevel;
function simOf(params) {
    const { hours, seed } = params;
    const level = ringOf(params);
    const count = Math.min(50, Math.floor(hours * 4));
    const luck = luckOf(seed, level);
    const share = 1 + (level === 2 ? 0 : gainOf(level)) / 100;
    const timeChunks = Array.from({ length: count }, () => {
        const amount =
            (hours / count) * 100 * (share + (level === 2 ? 0 : (wobble * luck()) / Math.sqrt(hours / count)));
        return {
            t: (hours * NS) / count,
            encounters: amount,
            damage: { [ME]: amount * 10 },
            xp: { [ME]: amount * 5 },
            lootStates: { gold: goldOf ? (hours / count) * goldOf(level, params, luck) : amount * 20 },
        };
    });
    const sum = (read) => timeChunks.reduce((total, chunk) => total + read(chunk), 0);
    return {
        simulatedTime: hours * NS,
        encounters: sum((c) => c.encounters),
        deaths: deathsOf(level, params) ? { [ME]: deathsOf(level, params) } : {},
        totalDamageDealt: { [ME]: sum((c) => c.damage[ME]) },
        experienceGained: { [ME]: { melee: sum((c) => c.xp[ME]) } },
        lootStates: { gold: sum((c) => c.lootStates.gold) },
        timeChunks,
    };
}

beforeEach(() => {
    settings = { combatSim_maxConcurrentSims: 3, combatSim_resimMaxMinutes: 0 };
    clock = 0;
    gainOf = () => 0;
    deathsOf = () => 0;
    goldOf = null;
    running.cost = 0;
    wobble = 0.05;
    const value = config.getSettingValue.bind(config);
    const get = config.getSetting.bind(config);
    const spies = [
        vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, ...rest) => (key in settings ? settings[key] : value(key, ...rest))),
        vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key, ...rest) => (key in settings ? settings[key] : get(key, ...rest))),
        vi.spyOn(Math, 'random').mockReturnValue(0.4321),
        vi.spyOn(marketAPI, 'getPrice').mockReturnValue({ ask: 2_000_000, bid: 1_500_000 }),
    ];
    runSimulation.mockReset();
    runSimulation.mockImplementation(async (params) => {
        await null;
        clock += params.hours * 1000;
        return simOf(params);
    });
    return () => spies.forEach((spy) => spy.mockRestore());
});

const ring = (upgradeLevel) => ({
    type: 'enhancement',
    slot: RING,
    currentHrid: '/items/ring',
    currentLevel: 2,
    upgradeHrid: '/items/ring',
    upgradeLevel,
    description: `ring +${upgradeLevel}`,
});
/** Rings +3 to +(count + 2): that many different fights */
const setup = (count = 16, extra = {}) => ({
    playerDTOs: [fighter()],
    playerIndex: 0,
    zoneHrid: ZONE_HRID,
    difficultyTier: 0,
    hours: 96,
    communityBuffs: { comExp: 0, comDrop: 0 },
    upgradeModes: ['guild_shrine'],
    extraCandidates: Array.from({ length: count }, (_, i) => ring(i + 3)),
    ...extra,
});
const search = (params = setup(), options = {}, onProgress = null) =>
    runUpgradeAnalysis(params, onProgress, { gameData, now: () => clock, ...options });
const byLevel = (result) => Object.fromEntries(result.results.map((row) => [row.candidate.upgradeLevel, row]));
/** Hours of every sim of one ring level, in order */
const hoursOf = (level) =>
    runSimulation.mock.calls.filter(([params]) => ringOf(params) === level).map(([params]) => params.hours);

describe('what a run that did not finish may put in the table', () => {
    test('an option worth buying is never shown on a short run, whatever free options lead by', async () => {
        // Five free swaps far ahead, dear upgrades behind them, and one small gain at a price that puts it first per gold
        gainOf = (level) => (level <= 7 ? 40 + level : level === 9 ? 5 : level === 10 ? -30 : level > 12 ? 20 : 0);
        marketAPI.getPrice.mockImplementation((_hrid, level) => {
            const ask = level === 2 ? 2_000_000 : level <= 7 ? 1_300_000 : level === 9 ? 2_050_000 : 2_000_000_000;
            return { ask, bid: 1_500_000 };
        });
        const result = await search();
        const rows = byLevel(result);
        expect(rows[3].cost).toBeLessThanOrEqual(0);
        const priced = result.results.filter((row) => row.cost > 0);
        const best = [...priced].sort((a, b) => b.economics.roiAnnualPct - a.economics.roiAnnualPct)[0];
        expect(best.candidate.upgradeLevel).toBe(9);
        expect(rows[9].stoppedEarly).toBeUndefined();
        // Only a loser on every figure stops: it has no figure to lead a column with
        const stopped = result.results.filter((row) => row.stoppedEarly);
        expect(stopped.map((row) => row.candidate.upgradeLevel)).toEqual([10]);
        for (const key of ['dps', 'xp', 'profit', 'encounters']) expect(stopped[0].goldPer[key]).toBe(Infinity);
        expect(stopped[0].economics.roiAnnualPct).toBeLessThanOrEqual(0);
    });

    test('Stop leaves only options measured in full: as many as the header counts', async () => {
        gainOf = (level) => level;
        settings.combatSim_maxConcurrentSims = 2;
        let sims = 0;
        let stopped = false;
        runSimulation.mockImplementation(async (params) => {
            if (++sims === 25) stopped = true;
            if (stopped) throw new Error('Cancelled');
            return simOf(params);
        });
        const saved = [];
        const result = await search(setup(), {
            abortSignal: () => stopped,
            checkpoint: { onRow: (index, row) => saved.push(row.candidate.upgradeLevel) },
        });
        expect(result.candidateCount).toBe(16);
        expect(result.results.length).toBeGreaterThan(3);
        expect(result.results.length).toBeLessThan(16);
        for (const row of result.results) expect(hoursOf(row.candidate.upgradeLevel)).toContain(96);
        expect(result.results.map((row) => row.candidate.upgradeLevel).sort((a, b) => a - b)).toEqual(
            saved.sort((a, b) => a - b)
        );
    });

    test('a resumed run takes over as many rows as the Resume line counts, combat levels measured again', async () => {
        const params = () => setup(3, { upgradeModes: ['combat_level'], combatLevelBoost: 1 });
        const saved = { rows: [] };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows] }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
        };
        await search(params(), { checkpoint });
        expect(saved.rows.length).toBeGreaterThan(3);
        const again = await search(params(), { checkpoint: { resume: structuredClone(saved) } });
        expect(resumableRows(saved)).toHaveLength(3);
        expect(again.resumedRows).toBe(3);
    });
});

describe('close calls', () => {
    /** Two rings near each other at the top, the rest nowhere */
    const two = (level) => (level === 3 ? 10 : level === 4 ? 10.02 : level < 12 ? 1 : 0);
    const seedsOf = () => runSimulation.mock.calls.map(([params]) => params.seed);

    test('are run on, on seeds the first pass did not use, and no hour twice', async () => {
        gainOf = two;
        wobble = 0.5;
        const result = await search(setup(16, { resimCloseCalls: true }));
        // The quick run and the full one, then to 192 h in all and to 384 h
        expect(hoursOf(4)).toEqual([6, 96, 96, 192]);
        expect(new Set(seedsOf()).size).toBe(3);
        const at = (hours, stage) =>
            runSimulation.mock.calls.filter(([p]) => p.hours === hours && ringOf(p) === stage).map(([p]) => p.seed);
        // The full baseline and the 2x round's are both 96 h, on different seeds; the round's own rows share its seed
        const [table, round] = at(96, 2);
        expect(round).not.toBe(table);
        expect(at(96, 4)).toEqual([table, round]);
        const row = byLevel(result)[4];
        expect(row.resim).toMatchObject({ hours: 384, multiplier: 4, rounds: 2 });
        // Its figures are all 384 hours, on the table's baseline
        const all = runSimulation.mock.calls.map(([p]) => p).filter((p) => ringOf(p) === 4 && p.hours > 6);
        const dps = all.reduce((sum, p) => sum + simOf(p).totalDamageDealt[ME], 0) / (384 * 3600);
        expect(row.metrics.dps).toBeCloseTo(dps, 6);
        expect(row.noise.dps).toBeLessThan(row.resim.noiseBefore.dps);
    });

    test('each round counts its own sims, from the baseline to the last row', async () => {
        gainOf = two;
        wobble = 0.5;
        const seen = [];
        await search(setup(4, { resimCloseCalls: true, hours: 40 }), {}, (progress) => seen.push(progress));
        const pass = seen.filter((progress) => !progress.round);
        expect(pass[pass.length - 1]).toMatchObject({ current: 5, total: 5 });
        const rounds = seen.filter((progress) => progress.round).map((progress) => progress.round);
        expect(rounds.map(({ multiplier, current, total }) => [multiplier, current, total])).toEqual([
            [2, 0, 3],
            [2, 1, 3],
            [2, 2, 3],
            [2, 3, 3],
            [4, 0, 3],
            [4, 1, 3],
            [4, 2, 3],
            [4, 3, 3],
        ]);
    });

    test('a round’s rows run beside its baseline, not after it', async () => {
        gainOf = two;
        wobble = 0.5;
        const running = new Set();
        let beside = false;
        runSimulation.mockImplementation(async (params) => {
            running.add(params);
            const again = [...running].filter((other) => other.seed === params.seed);
            if (params.hours === 80 && again.some((p) => ringOf(p) === 2) && again.some((p) => ringOf(p) === 4)) {
                beside = true;
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            running.delete(params);
            return simOf(params);
        });
        await search(setup(4, { resimCloseCalls: true, hours: 40 }));
        expect(beside).toBe(true);
    });

    test.each([1, 3])('Stop in a round leaves every row as the first pass had it (%s lanes)', async (width) => {
        gainOf = two;
        wobble = 0.5;
        settings.combatSim_maxConcurrentSims = width;
        const plainRun = byLevel(await search(setup(4, { hours: 40 })));
        for (const level of [2, 3]) {
            let stopped = false;
            runSimulation.mockImplementation(async (params) => {
                await null;
                if (params.hours === 80 && ringOf(params) === level) stopped = true;
                if (stopped) throw new Error('Cancelled');
                return simOf(params);
            });
            const result = await search(setup(4, { resimCloseCalls: true, hours: 40 }), { abortSignal: () => stopped });
            expect(result.resim).toMatchObject({ rounds: 1, reason: 'stopped' });
            expect(byLevel(result)[5]).toEqual(plainRun[5]);
            expect(byLevel(result)[4].resim.multiplier).toBe(2);
        }
    });

    test('a failing sim in a round fails the search', async () => {
        gainOf = two;
        wobble = 0.5;
        for (const level of [2, 3]) {
            runSimulation.mockImplementation(async (params) => {
                await null;
                if (params.hours === 80 && ringOf(params) === level) throw new Error('worker died');
                return simOf(params);
            });
            await expect(search(setup(4, { resimCloseCalls: true, hours: 40 }))).rejects.toThrow('worker died');
        }
    });

    test('in a small search too: the whole first run is not repeated', async () => {
        gainOf = two;
        wobble = 0.5;
        await search(setup(4, { resimCloseCalls: true, hours: 40 }));
        expect(hoursOf(4)).toEqual([40, 40, 80]);
        const seeds = runSimulation.mock.calls.filter(([p]) => ringOf(p) === 4).map(([p]) => p.seed);
        expect(new Set(seeds).size).toBe(3);
    });

    test('a second round adds to the deaths that were counted, not to ones worked back from a rate', async () => {
        gainOf = two;
        wobble = 0.5;
        // By how many runs of 40 h came before: the table's, the 2x round's, the 4x round's
        const counts = { 2: [5, 10, 20], 4: [5, 2, 6] };
        const seeds = [];
        deathsOf = (level, { seed }) => {
            if (!seeds.includes(seed)) seeds.push(seed);
            return counts[level]?.[seeds.indexOf(seed)] ?? 0;
        };
        const result = await search(setup(4, { resimCloseCalls: true, hours: 40 }));
        const row = byLevel(result)[4];
        expect(row.resim.rounds).toBe(2);
        // 35 against 13 deaths in 160 h, as a share of the table's own rate
        expect(row.noise.deaths).toBeCloseTo(((Math.sqrt(35 + 13) / 35) * 100 * (35 / 160)) / (5 / 40), 6);
        expect(row.significantBy.deaths).toBe(true);
    });

    test('options that are one fight are run on once, together, and are not close to each other', async () => {
        gainOf = two;
        wobble = 0.5;
        const params = setup(4, { resimCloseCalls: true, hours: 40 });
        // Another ring with the same stats
        const data = structuredClone(gameData);
        data.itemDetailMap['/items/twin_ring'] = { ...data.itemDetailMap['/items/ring'], name: 'Twin' };
        params.extraCandidates.push({ ...ring(3), upgradeHrid: '/items/twin_ring', description: 'twin +3' });
        const result = await search(params, { gameData: data });
        const threes = result.results.filter((row) => row.candidate.upgradeLevel === 3);
        expect(hoursOf(3)).toEqual([40, 40, 80]);
        expect(threes.map((row) => row.resim?.multiplier)).toEqual([4, 4]);
        expect(threes[0].deltas).toEqual(threes[1].deltas);

        // On its own at the top, a fight is settled however many options come out as it
        gainOf = (level) => (level === 3 ? 10 : level === 4 ? 1 : 0);
        wobble = 0.001;
        runSimulation.mockClear();
        const alone = await search(params, { gameData: data });
        expect(alone.resim.rounds).toBe(0);
        expect(alone.results.some((row) => row.closeCall)).toBe(false);
    });

    test('a row that led on a lucky first run loses the lead', async () => {
        gainOf = (level) => (level === 4 ? 10 : level === 3 ? 8.5 : 0);
        wobble = 0.2;
        const lucky = { first: null };
        runSimulation.mockImplementation(async (params) => {
            lucky.first ??= params.seed;
            const result = simOf(params);
            // Ring +3 draws 3.5% too much on the first pass's seed
            if (ringOf(params) === 3 && params.seed === lucky.first) {
                result.totalDamageDealt[ME] *= 1.035;
                for (const chunk of result.timeChunks) chunk.damage[ME] *= 1.035;
            }
            return result;
        });
        const lead = async (resimCloseCalls) => {
            lucky.first = null;
            const result = await search(setup(4, { resimCloseCalls, hours: 40 }));
            return result.results[0].candidate.upgradeLevel;
        };
        expect(await lead(false)).toBe(3);
        expect(await lead(true)).toBe(4);
    });

    test('still inside each other’s error are marked; a clear leader is not', async () => {
        gainOf = two;
        wobble = 0.5;
        const rows = byLevel(await search());
        expect(rows[3].closeCall).toContain('dps');
        expect(rows[4].closeCall).toContain('dps');
        expect(rows[5].closeCall).toBeUndefined();
        wobble = 0.0001;
        const clear = await search();
        expect(clear.results.some((row) => row.closeCall)).toBe(false);
    });

    const plain = (dps, error, extra = {}) => ({
        candidate: { type: 'enhancement' },
        cost: 100,
        metrics: {},
        deltas: { dps },
        goldPer: { dps: 1 / dps },
        noise: { dps: error },
        ...extra,
    });

    test('only the first places are marked, never a row stopped early, free, unpriced or a combat level', () => {
        const rows = [10, 9.9, 9.8, 9.7, 9.6, 9.5].map((dps) => plain(dps, 1));
        const left = [
            plain(9.99, 1, { stoppedEarly: { hours: 6 } }),
            plain(9.99, 1, { cost: 0 }),
            plain(9.99, 1, { costUnpriced: ['tea'] }),
            plain(9.99, 1, { candidate: { type: 'combat_level' } }),
        ];
        // A mark from before is not kept
        left[1].closeCall = ['dps'];
        markCloseCalls([...rows, ...left]);
        expect(rows.map((row) => row.closeCall)).toEqual([...new Array(5).fill(['dps']), undefined]);
        expect(left.every((row) => row.closeCall === undefined)).toBe(true);
    });

    test('a leader whose own gain is inside its error is marked as that', () => {
        const rows = [plain(10, 8), plain(2, 0.1)];
        markCloseCalls(rows);
        expect(rows.map((row) => row.closeCallUnsure)).toEqual([['dps'], ['dps']]);
        const near = [plain(10, 1), plain(9.9, 1)];
        near[0].closeCallUnsure = ['dps'];
        markCloseCalls(near);
        expect(near.map((row) => row.closeCallUnsure)).toEqual([undefined, undefined]);
        expect(near.map((row) => row.closeCall)).toEqual([['dps'], ['dps']]);
    });

    test('a single row, or none, is nothing to compare', () => {
        const one = [plain(10, 5)];
        markCloseCalls(one);
        expect(one[0].closeCall).toBeUndefined();
        expect(() => markCloseCalls([])).not.toThrow();
    });
});
