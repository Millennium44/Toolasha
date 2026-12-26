/**
 * A search with many options runs in stages: what each option is simulated for, which stop between stages, and that a
 * row's figures and errors are all its stretches together. The runner is a stand-in with a set gain and error per
 * option, so what the rule sees is known.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RING, ZONE_HRID, fighter, fightGameData } from './same-fight.fixture.js';

vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: vi.fn(),
}));
vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateSimRevenue: vi.fn((result, _gameData, _hrid, hours) => {
        const perHour = (result.lootStates?.gold || 0) / hours;
        return { netPerHour: perHour, revenuePerHour: perHour, costPerHour: 0 };
    }),
}));

const { runUpgradeAnalysis, RANK_PLACES } = await import('./upgrade-advisor.js');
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
/** Ring level → deaths in every run of it */
let deathsOf = () => 0;
/** Size of each window's own luck */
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
        const amount = (hours / count) * 100 * (share + (level === 2 ? 0 : wobble * luck()));
        return {
            t: (hours * NS) / count,
            encounters: amount,
            damage: { [ME]: amount * 10 },
            xp: { [ME]: amount * 5 },
            lootStates: { gold: amount * 20 },
        };
    });
    const sum = (read) => timeChunks.reduce((total, chunk) => total + read(chunk), 0);
    return {
        simulatedTime: hours * NS,
        encounters: sum((c) => c.encounters),
        deaths: deathsOf(level) ? { [ME]: deathsOf(level) } : {},
        totalDamageDealt: { [ME]: sum((c) => c.damage[ME]) },
        experienceGained: { [ME]: { melee: sum((c) => c.xp[ME]) } },
        lootStates: { gold: sum((c) => c.lootStates.gold) },
        timeChunks,
    };
}

beforeEach(() => {
    settings = { combatSim_maxConcurrentSims: 3 };
    clock = 0;
    gainOf = () => 0;
    deathsOf = () => 0;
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
        // About the spread of 150 windows of even luck, never the smaller error of more hours than were run
        const windowSd = (wobble * 100) / Math.sqrt(12);
        expect(row.noise.dps).toBeGreaterThan((0.75 * windowSd) / Math.sqrt(150));
        expect(row.noise.dps).toBeLessThan((2 * windowSd) / Math.sqrt(150));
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
