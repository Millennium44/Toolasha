/**
 * A search with many options runs in stages: what each option is simulated for, which stop between stages, and that a
 * row's figures and errors are all its stretches together. The runner is a stand-in with a set gain and error per
 * option, so what the rule sees is known.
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

const { computeDeltas, runUpgradeAnalysis, markCloseCalls, RANK_PLACES } = await import('./upgrade-advisor.js');
const { runSimulation } = await import('./combat-sim-runner.js');
const { OUT_OF_PLACES } = await import('./early-stop.js');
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

/** Five rings far ahead, then a gain, a loss, and rings that change nothing */
const spread = (level) => (level <= 7 ? 40 + level : level === 9 ? 5 : level === 10 ? -30 : 0);

describe('a search in stages', () => {
    test('a settled gain outside the top places stops; a loser stops; contenders and the undecided run in full', async () => {
        gainOf = spread;
        const rows = byLevel(await search());
        expect(rows[9].stoppedEarly).toEqual({ hours: 6, reason: 'places' });
        expect(rows[10].stoppedEarly).toEqual({ hours: 6 });
        for (const level of [3, 4, 5, 6, 7, 8, 11, 12, 18]) {
            expect(rows[level].stoppedEarly).toBeUndefined();
            // Every hour is simulated once: the stages add up to the hours asked for
            expect(hoursOf(level)).toEqual([6, 18, 24, 48]);
        }
        expect(hoursOf(9)).toEqual([6]);
        // The table's baseline in full, and one for every stage
        expect(hoursOf(2)).toEqual([96, 6, 18, 24, 48]);
    });

    test('every stage draws its own seed, the same for its baseline and its options', async () => {
        gainOf = spread;
        await search();
        const seeds = new Map();
        for (const [params] of runSimulation.mock.calls) {
            seeds.set(params.hours, (seeds.get(params.hours) ?? new Set()).add(params.seed));
        }
        expect([...seeds.values()].map((set) => set.size)).toEqual([1, 1, 1, 1, 1]);
        expect(new Set([...seeds.values()].map((set) => [...set][0])).size).toBe(5);
    });

    test('a gain only just behind the fifth place is not stopped', async () => {
        gainOf = (level) => (level <= 7 ? 5 + level / 100 : level === 8 ? 5 : 0);
        expect(byLevel(await search())[8].stoppedEarly).toBeUndefined();
    });

    test('one the raw gains leave behind but its price puts first runs in full', async () => {
        gainOf = spread;
        marketAPI.getPrice.mockImplementation((_hrid, level) =>
            level === 9 ? { ask: 1_600_000, bid: 1_500_000 } : { ask: 2_000_000_000, bid: 1_500_000 }
        );
        const rows = byLevel(await search());
        expect(rows[9].cost).toBeLessThan(rows[8].cost / 100);
        expect(rows[9].stoppedEarly).toBeUndefined();
    });

    test('a row in full is its four stretches together, error included', async () => {
        gainOf = (level) => level;
        const result = await search();
        const row = byLevel(result)[18];
        const stretches = runSimulation.mock.calls
            .map(([params]) => params)
            .filter((params) => ringOf(params) === 18)
            .map((params) => simOf(params));
        const dps = stretches.reduce((sum, sim) => sum + sim.totalDamageDealt[ME], 0) / (96 * 3600);
        expect(row.metrics.dps).toBeCloseTo(dps, 6);
        expect(row.deltas.dps).toBeCloseTo((dps / result.baseline.dps - 1) * 100, 6);
        expect(row.noise.pairedBy).toMatchObject({ dps: true, xp: true, profit: true, encounters: true });
        // The error of 96 hours of that luck, never the smaller one of more hours than were run
        const expected = (wobble * 100) / Math.sqrt(12 * 96);
        expect(row.noise.dps).toBeGreaterThan(0.75 * expected);
        expect(row.noise.dps).toBeLessThan(1.6 * expected);
    });

    test('a stopped row keeps the wider error of the hours it ran', async () => {
        gainOf = spread;
        const rows = byLevel(await search());
        expect(rows[9].noise.dps).toBeGreaterThan(1.5 * rows[12].noise.dps);
    });

    test.each([
        ['fewer different fights', () => setup(14), {}],
        ['the setting off', () => setup(), { combatSim_stopClearLosers: false }],
        ['the shared seed off', () => setup(), { combatSim_sharedSeed: false }],
        ['a precision target', () => setup(16, { precision: { target: 1 } }), {}],
        ['under 48 hours', () => setup(16, { hours: 40 }), {}],
    ])('%s: no stages', async (_name, params, extra) => {
        gainOf = spread;
        Object.assign(settings, extra);
        const run = params();
        const rows = byLevel(await search(run));
        expect(hoursOf(3)).toContain(run.hours);
        expect(rows[9].stoppedEarly).toBeUndefined();
    });

    test('a build that dies runs every option once in full', async () => {
        gainOf = spread;
        deathsOf = (level) => (level === 2 ? 1 : 0);
        await search();
        expect(new Set(runSimulation.mock.calls.map(([params]) => params.hours))).toEqual(new Set([96]));
    });

    test('options that are one fight share its stages, count as one ahead, and stop only together', async () => {
        gainOf = spread;
        const params = setup();
        // Five more copies of the best ring: still one fight ahead of the sixth
        const copies = Array.from({ length: 5 }, (_, i) => ({ ...ring(8), description: `copy ${i}` }));
        params.extraCandidates.push(...copies, { ...ring(9), description: 'again +9' });
        const result = await search(params);
        expect(hoursOf(8)).toEqual([6, 18, 24, 48]);
        const nines = result.results.filter((row) => row.candidate.upgradeLevel === 9);
        expect(nines.map((row) => row.stoppedEarly?.hours)).toEqual(nines.map(() => 6));
    });

    test('Stop keeps what has a figure, says how long it ran, and leaves it for the resumed run', async () => {
        gainOf = spread;
        settings.combatSim_maxConcurrentSims = 1;
        let stopped = false;
        runSimulation.mockImplementation(async (params) => {
            if (params.hours === 24 && ringOf(params) === 5) {
                stopped = true;
                throw new Error('Cancelled');
            }
            return simOf(params);
        });
        const saved = [];
        const result = await search(setup(), {
            abortSignal: () => stopped,
            checkpoint: { onRow: (index, row) => saved.push(row.candidate.upgradeLevel) },
        });
        const rows = byLevel(result);
        expect(result.results).toHaveLength(16);
        expect(rows[3].stoppedEarly).toEqual({ hours: 48, reason: 'stop' });
        expect(rows[5].stoppedEarly).toEqual({ hours: 24, reason: 'stop' });
        expect(saved.sort((a, b) => a - b)).toEqual([9, 10]);
    });

    test('a resumed run keeps its saved rows and judges the others against them', async () => {
        gainOf = spread;
        const saved = { rows: [] };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows] }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
        };
        const first = byLevel(await search(setup(), { checkpoint }));
        runSimulation.mockClear();
        const resume = { ...saved, rows: saved.rows.filter(([, row]) => row.candidate.upgradeLevel <= 8) };
        expect(resume.rows).toHaveLength(6);
        const second = byLevel(await search(setup(), { checkpoint: { resume } }));
        expect(hoursOf(3)).toEqual([]);
        expect(second[3].metrics).toEqual(first[3].metrics);
        expect(second[9].stoppedEarly).toEqual({ hours: 6, reason: 'places' });
        expect(second[12].metrics).toEqual(first[12].metrics);
    });

    /** Every sim of a search, kept as a reload would find it: rows and stages, each as it was handed over */
    function keep() {
        const saved = { rows: [], stages: new Map() };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows], stages: new Map(info.stages) }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
            onStage: (index, stage) => saved.stages.set(index, structuredClone(stage)),
        };
        return { checkpoint, resume: () => structuredClone({ ...saved, stages: [...saved.stages] }) };
    }

    test.each([
        ['after Stop', true],
        ['after a reload', false],
    ])('%s a resumed run goes on from the stages that finished: no hour twice, none lost', async (_name, pressStop) => {
        gainOf = spread;
        const whole = await search(setup());
        runSimulation.mockClear();
        let sims = 0;
        let stopped = false;
        let snapshot = null;
        const first = keep();
        runSimulation.mockImplementation(async (params) => {
            if (++sims === 40) {
                snapshot = first.resume();
                stopped = true;
            }
            if (stopped) throw new Error('Cancelled');
            return simOf(params);
        });
        const cut = await search(setup(), { abortSignal: () => stopped, checkpoint: first.checkpoint });
        // Nothing cut short is among the finished rows, and it says so in the table
        const resume = pressStop ? first.resume() : snapshot;
        const finished = new Set(resume.rows.map(([index]) => index));
        expect(resume.stages.filter(([index]) => !finished.has(index)).length).toBeGreaterThan(5);
        for (const [, row] of resume.rows) expect(row.stoppedEarly?.reason).not.toBe('stop');
        expect(cut.results.filter((row) => row.stoppedEarly?.reason === 'stop').length).toBeGreaterThan(5);
        const done = new Map(resume.stages.map(([index, stage]) => [index + 3, stage.measured.hours]));

        runSimulation.mockReset();
        runSimulation.mockImplementation(async (params) => simOf(params));
        const seen = [];
        const again = await search(setup(), { checkpoint: { resume } }, (progress) => seen.push(progress));
        for (const [level, row] of Object.entries(byLevel(again))) {
            const ran = hoursOf(Number(level)).reduce((sum, hours) => sum + hours, 0);
            expect(ran + (done.get(Number(level)) ?? 0)).toBe(row.stoppedEarly?.hours ?? 96);
        }
        expect(byLevel(again)).toEqual(byLevel(whole));
        expect(seen[seen.length - 1]).toMatchObject({ current: 17, total: 17, remainingMs: 0 });
    });

    test('a saved stage that is not this run’s is measured again', async () => {
        gainOf = spread;
        const first = keep();
        await search(setup(), { checkpoint: first.checkpoint });
        const resume = { ...first.resume(), rows: [] };
        const odd = [12, 13, 14];
        const [seeds, hours, none] = odd.map((level) => resume.stages.find(([index]) => index === level - 3)[1]);
        seeds.seeds[0] += 1;
        hours.measured.hours -= 1;
        none.measured = null;
        runSimulation.mockClear();
        await search(setup(), { checkpoint: { resume } });
        const again = [...Array(16).keys()].map((i) => i + 3).filter((level) => hoursOf(level).length);
        expect(again).toEqual(odd);
    });

    test.each([
        ['twice the short stage’s', 500_000, 1_000_000],
        ['near nothing', -200_000, 1_000],
        ['a loss', 300_000, -500_000],
    ])('a stopped row never sorts above one ahead of it: the table’s profit %s', async (_name, short, table) => {
        wobble = 0;
        const gold = (level) => (level === 2 ? 0 : level <= 8 ? 60_000 + level : level === 9 ? 40_000 : 0);
        goldOf = (level, { hours }) => (hours === 6 ? short : table) + gold(level);
        const result = await search();
        const rows = byLevel(result);
        expect(rows[9].stoppedEarly).toEqual({ hours: 6, reason: 'places' });
        const ranked = [...result.results].sort((a, b) => a.goldPer.profit - b.goldPer.profit);
        expect(ranked.findIndex((row) => row === rows[9])).toBe(6);
        expect(rows[9].rankPoints.profit).toBeUndefined();
        for (const row of result.results) {
            // One baseline for the figure and for its share, on every metric
            const read = computeDeltas(result.baseline, row.metrics);
            for (const [key, value] of Object.entries(read)) expect(row.deltas[key]).toBeCloseTo(value, 8);
            const gain = row.metrics.profitPerHour - result.baseline.profitPerHour;
            expect(gain).toBeCloseTo(gold(row.candidate.upgradeLevel), 3);
            expect(row.economics.profitGainPerHour).toBeCloseTo(gain, 6);
        }
    });

    test('a close pair on profit keeps its mark when the stages earned less than the table’s baseline', async () => {
        wobble = 0;
        // The gold moving is mostly spent again: profit's error is many times its share of the net
        running.cost = 3_000_000;
        let tableSeed = null;
        const gold = (level) => (level === 3 ? 100_000 : level === 4 ? 60_000 : 0);
        goldOf = (level, { seed, hours }, luck) => {
            tableSeed ??= seed;
            const own = gold(level) ? (300_000 * luck()) / Math.sqrt(hours / Math.min(50, hours * 4)) : 0;
            return (seed === tableSeed ? 1_000_000 : 250_000) + gold(level) + own;
        };
        const rows = byLevel(await search());
        expect(rows[3].closeCall).toEqual(['profit']);
        expect(rows[4].closeCall).toEqual(['profit']);
    });

    test('a failing sim fails the search', async () => {
        runSimulation.mockImplementation(async (params) => {
            if (params.hours === 18) throw new Error('worker died');
            return simOf(params);
        });
        await expect(search()).rejects.toThrow('worker died');
    });

    test('progress only grows, ends on the count, and leaves no time', async () => {
        gainOf = spread;
        const seen = [];
        await search(setup(), {}, (progress) => seen.push(progress));
        for (let i = 1; i < seen.length; i++) expect(seen[i].current).toBeGreaterThanOrEqual(seen[i - 1].current);
        const last = seen[seen.length - 1];
        expect(last).toMatchObject({ current: 17, total: 17, remainingMs: 0 });
    });

    test('the places it judges are the ones the score pays', () => {
        expect(OUT_OF_PLACES).toBe(RANK_PLACES);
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
        const first = hoursOf(4).slice(0, 4);
        expect(first).toEqual([6, 18, 24, 48]);
        // To 192 h in all, then to 384 h
        expect(hoursOf(4).slice(4)).toEqual([96, 192]);
        const seedsBefore = new Set(seedsOf().slice(0, runSimulation.mock.calls.length - 1));
        expect(seedsBefore.size).toBeGreaterThan(5);
        const at = (hours, stage) =>
            runSimulation.mock.calls.filter(([p]) => p.hours === hours && ringOf(p) === stage).map(([p]) => p.seed);
        // The full baseline and the 2x round's are both 96 h, on different seeds; the round's own rows share its seed
        const [table, round] = at(96, 2);
        expect(round).not.toBe(table);
        expect(at(96, 4)).toEqual([round]);
        const row = byLevel(result)[4];
        expect(row.resim).toMatchObject({ hours: 384, multiplier: 4, rounds: 2 });
        // Its figures are all 384 hours, on the table's baseline
        const all = runSimulation.mock.calls.map(([p]) => p).filter((p) => ringOf(p) === 4);
        const dps = all.reduce((sum, p) => sum + simOf(p).totalDamageDealt[ME], 0) / (384 * 3600);
        expect(row.metrics.dps).toBeCloseTo(dps, 6);
        expect(row.noise.dps).toBeLessThan(row.resim.noiseBefore.dps);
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
            plain(9.99, 1, { stoppedEarly: { hours: 6, reason: 'places' } }),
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

    test('one cut short by Stop still counts: its range is its own', () => {
        const rows = [plain(10, 0.1), plain(9, 3, { stoppedEarly: { hours: 6, reason: 'stop' } })];
        markCloseCalls(rows);
        expect(rows.map((row) => row.closeCall)).toEqual([['dps'], ['dps']]);
    });

    test('a single row, or none, is nothing to compare', () => {
        const one = [plain(10, 5)];
        markCloseCalls(one);
        expect(one[0].closeCall).toBeUndefined();
        expect(() => markCloseCalls([])).not.toThrow();
    });
});
