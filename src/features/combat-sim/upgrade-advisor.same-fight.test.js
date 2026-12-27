/**
 * An Upgrade search whose options come out as the same fight: what it simulates, and that every figure is the one a
 * search that simulates each option gives. The runner is the real engine, without a worker.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
    EARRINGS,
    MAIN_HAND,
    RING,
    TRINKET,
    ZONE_HRID,
    fighter,
    fightGameData,
    runEngine,
} from './same-fight.fixture.js';

const sharing = vi.hoisted(() => ({ on: true, experience: false }));
vi.mock('./same-fight.js', async (importOriginal) => {
    const real = await importOriginal();
    // Off: no fight has a key, which is what a search did before fights were shared
    return {
        ...real,
        fightKey: (params) => (sharing.on ? real.fightKey(params) : null),
        // Off but for its own tests: this fixture's rooms change only experience, and the others count their sims
        otherExperience: (...args) => (sharing.experience ? real.otherExperience(...args) : null),
    };
});
vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: vi.fn(),
}));

const food = vi.hoisted(() => ({ sims: 0, run: null }));
vi.mock('./food-optimizer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    estimateFoodSimCount: () => food.sims,
    runFoodOptimization: (...args) => food.run(...args),
}));

const { runUpgradeAnalysis, estimateUpgradeSims } = await import('./upgrade-advisor.js');
const { runSimulation } = await import('./combat-sim-runner.js');
const { default: config } = await import('../../core/config.js');
const { default: marketAPI } = await import('../../api/marketplace.js');

const gameData = fightGameData();
let settings = {};
let clock = 0;
/** Hours asked for per hour fought, by the hours asked for: a 48-hour search in the time of a short one */
let pace = () => 1;

beforeEach(() => {
    sharing.on = true;
    sharing.experience = false;
    food.sims = 0;
    food.run = async () => null;
    settings = { combatSim_maxConcurrentSims: 3, combatSim_resimMaxMinutes: 100_000 };
    clock = 0;
    pace = () => 1;
    const value = config.getSettingValue.bind(config);
    const get = config.getSetting.bind(config);
    const spies = [
        vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, ...rest) => (key in settings ? settings[key] : value(key, ...rest))),
        vi
            .spyOn(config, 'getSetting')
            .mockImplementation((key, ...rest) => (key in settings ? settings[key] : get(key, ...rest))),
        // The search's seed: the same for the run with sharing and the one without
        vi.spyOn(Math, 'random').mockReturnValue(0.4321),
        vi.spyOn(marketAPI, 'getPrice').mockReturnValue({ ask: 2_000_000, bid: 1_500_000 }),
    ];
    runSimulation.mockReset();
    runSimulation.mockImplementation(async (params) => {
        await null;
        clock += params.hours * 1000;
        return runEngine({ ...params, hours: params.hours / pace(params.hours) });
    });
    return () => spies.forEach((spy) => spy.mockRestore());
});

const levelUp = (slot, hrid, upgradeLevel) => ({
    type: 'enhancement',
    slot,
    currentHrid: hrid,
    currentLevel: 2,
    upgradeHrid: hrid,
    upgradeLevel,
    description: `${slot} +${upgradeLevel}`,
});
/** Kitchen, Garden and Cellar (the same fight; 1M, 5M and 1M), Gym (another), a level for each jewel, and the badge */
const setup = (extra = {}) => ({
    playerDTOs: [fighter(), fighter('player2')],
    playerIndex: 0,
    zoneHrid: ZONE_HRID,
    difficultyTier: 0,
    hours: 1,
    communityBuffs: { comExp: 0, comDrop: 0 },
    upgradeModes: ['house'],
    extraCandidates: [
        levelUp(RING, '/items/ring', 6),
        levelUp(EARRINGS, '/items/earrings', 6),
        levelUp(TRINKET, '/items/badge', 10),
        levelUp(MAIN_HAND, '/items/mace', 6),
    ],
    ...extra,
});
const search = (params = setup(), options = {}, onProgress = null) =>
    runUpgradeAnalysis(params, onProgress, { gameData, now: () => clock, ...options });
const byName = (result) => Object.fromEntries(result.results.map((row) => [row.candidate.description, row]));
const hoursRun = () => runSimulation.mock.calls.map(([params]) => params.hours);

/** The same search with sharing and without, and the hours of every sim each ran */
async function both(params, options) {
    const on = await search(structuredClone(params), options);
    const shared = hoursRun();
    sharing.on = false;
    runSimulation.mockClear();
    clock = 0;
    const off = await search(structuredClone(params), options);
    const separate = hoursRun();
    // Without sharing a search does not know which options are one fight, and calls those close
    for (const { closeCall: _close, closeCallUnsure: _unsure, ...row } of off.results.splice(0)) off.results.push(row);
    for (const { closeCall: _close, closeCallUnsure: _unsure, ...row } of on.results.splice(0)) on.results.push(row);
    return { on, off, shared, separate };
}

describe('options that are the same fight', () => {
    test('are simulated once and read as if each had been', async () => {
        const { on, off, shared, separate } = await both(setup());
        // Baseline + 8 options; the garden, the cellar, the earrings and the badge (the baseline's own fight) take a result
        expect(separate).toHaveLength(9);
        expect(shared).toHaveLength(5);
        expect(on).toEqual(off);
        expect(on.results.map((row) => row.candidate.description)).toEqual(
            off.results.map((row) => row.candidate.description)
        );
    });

    test('keep their own cost, and what is worked out from it', async () => {
        const rows = byName(await search());
        const [kitchen, garden] = [rows['Kitchen Lv1 → Lv2'], rows['Garden Lv1 → Lv2']];
        expect([kitchen.cost, garden.cost]).toEqual([1_000_000, 5_000_000]);
        expect(garden.deltas).toEqual(kitchen.deltas);
        expect(kitchen.deltas.xp).toBeGreaterThan(0);
        expect(garden.goldPer.xp).toBeCloseTo(kitchen.goldPer.xp * 5);
        expect(garden.metrics).not.toBe(kitchen.metrics);
        // The gym differs from them in one buff, and has its own figures
        expect(rows['Gym Lv1 → Lv2'].deltas).not.toEqual(kitchen.deltas);
    });

    test('with quick runs first, every figure is the same', async () => {
        // Quick runs long enough to be judged (ten time chunks), the rest shorter
        pace = (hours) => (hours < 48 ? 2 : 8);
        const params = setup({ playerDTOs: [fighter()], hours: 48 });
        params.extraCandidates.push(
            { ...levelUp(RING, '/items/dull_ring', 2), description: 'Dull ring' },
            { ...levelUp(EARRINGS, '/items/dull_earrings', 2), description: 'Dull earrings' }
        );
        const { on, off, shared, separate } = await both(params);
        expect(on).toEqual(off);
        // Both dull jewels are ruled out by one quick run, and nothing of theirs is run in full
        expect(byName(on)['Dull ring'].stoppedEarly).toEqual({ hours: 6 });
        expect(byName(on)['Dull earrings'].stoppedEarly).toEqual({ hours: 6 });
        // Baseline and ten options: six fights with the baseline's, one of them ruled out
        const count = (list, hours) => list.filter((ran) => ran === hours).length;
        expect([count(separate, 6), count(separate, 48)]).toEqual([11, 9]);
        expect([count(shared, 6), count(shared, 48)]).toEqual([6, 5]);
    }, 20_000);

    test('combat levels: the leveling sim is shared between the steps of a skill', async () => {
        const params = setup({
            upgradeModes: ['combat_level'],
            combatLevelType: 'increment',
            combatLevelBoost: 1,
            combatLevelSteps: 3,
            extraCandidates: [],
        });
        const { on, off, shared, separate } = await both(params);
        expect(on.results.length).toBeGreaterThan(3);
        expect(on).toEqual(off);
        // No charm is worn and none is offered, so every leveling sim is the baseline's fight
        expect(separate.length - shared.length).toBeGreaterThanOrEqual(on.results.length);
    });

    test('an option whose full result is there already is not ruled out by a quick run', async () => {
        pace = (hours) => (hours < 48 ? 2 : 8);
        settings.combatSim_maxConcurrentSims = 1;
        const charm = '/equipment_types/charm';
        const data = structuredClone(gameData);
        // A charm that costs damage: a clear loser, and the one the attack steps are leveled in
        data.itemDetailMap['/items/attack_charm'] = {
            name: 'Attack charm',
            isTradable: true,
            equipmentDetail: {
                type: charm,
                combatStats: { focusTraining: '/skills/attack', smashDamage: -0.4 },
                combatEnhancementBonuses: {},
            },
        };
        const charmRow = { ...levelUp(charm, '/items/attack_charm', 0), currentHrid: null, description: 'Charm' };
        const params = (upgradeModes) =>
            setup({
                playerDTOs: [fighter()],
                hours: 48,
                upgradeModes,
                combatLevelType: 'increment',
                combatLevelBoost: 1,
                extraCandidates: [charmRow],
            });
        const charmRuns = () =>
            runSimulation.mock.calls.filter(([{ playerDTOs }]) => playerDTOs[0].equipment[charm]).map(([p]) => p.hours);

        const alone = await search(params(['house']), { gameData: data });
        expect(byName(alone).Charm.stoppedEarly).toEqual({ hours: 6 });
        expect(charmRuns()).toEqual([6]);

        runSimulation.mockClear();
        const leveled = await search(params(['combat_level']), { gameData: data });
        expect(byName(leveled).Charm.stoppedEarly).toBeUndefined();
        expect(charmRuns()).toEqual([48]);
    }, 20_000);

    test('an upgrade for the second party member is that member’s own', async () => {
        const { on, off, shared } = await both(setup({ playerIndex: 1 }));
        expect(shared).toHaveLength(5);
        expect(on).toEqual(off);
    });

    test('with the shared seed off every option is its own sample', async () => {
        settings.combatSim_sharedSeed = false;
        await search();
        expect(runSimulation).toHaveBeenCalledTimes(9);
        expect(runSimulation.mock.calls.every(([params]) => params.seed === null)).toBe(true);
    });

    test('a precision run shares among its options, not with its baseline', async () => {
        const { on, off, shared } = await both(setup({ precision: { target: 1 } }));
        expect(shared).toHaveLength(6);
        expect(on).toEqual(off);
    });
});

describe('progress and time left', () => {
    test('the food search is counted one sim at a time, however many run at once before it', async () => {
        food.sims = 6;
        // Six food sims in a row, 1 s each on this clock, reported as each starts
        food.run = async (_params, onProgress) => {
            for (let i = 0; i < 6; i++) {
                onProgress({ description: `Food ${i}` });
                clock += 1000;
            }
            return null;
        };
        const progress = [];
        // Three at once: these sims queue on one clock, so give each the 1 s a real one would take beside the others
        runSimulation.mockImplementation(async (params) => {
            const startedAt = clock;
            await null;
            clock = Math.max(clock, startedAt + 1000);
            return runEngine(params);
        });
        await search(setup({ optimizeFood: true }), {}, (entry) => progress.push(entry));
        const left = progress.filter((entry) => /^Food/.test(entry.description)).map((entry) => entry.remainingMs);
        expect(left).toEqual([6000, 5000, 4000, 3000, 2000, 1000]);
    });

    test('one step per option as before, and nothing planned that will not run', async () => {
        const progress = [];
        const params = setup();
        const planned = estimateUpgradeSims(structuredClone(params), { gameData });
        settings.combatSim_maxConcurrentSims = 1;
        await search(params, {}, (entry) => progress.push(entry));
        expect(progress.at(-1)).toMatchObject({ current: planned, total: planned, remainingMs: 0 });
        // Every sim takes 1 s of this clock. After the baseline, four are left to run, not eight
        const queued = progress.find((entry) => entry.description === 'Simulating 8 upgrades');
        expect(queued.remainingMs).toBe(4000);
        // A result taken over from another option teaches nothing: a sim is still 1 s
        const left = progress.filter((entry) => entry.current > 1).map((entry) => entry.remainingMs);
        expect(left).toEqual([...left].sort((a, b) => b - a));
        expect(left.every((ms) => ms % 1000 === 0)).toBe(true);
    });

    test('the re-sims are allowed the time the pass would have taken with every option simulated', async () => {
        settings.combatSim_maxConcurrentSims = 1;
        pace = () => 24;
        const result = await search(setup({ hours: 40, resimCloseCalls: true }));
        // Baseline and 8 options at 40 s each, 5 of the 9 run
        expect(result.resim.budgetMs).toBeCloseTo(9 * 40_000, 3);
    });
});

describe('working out which options are the same fight', () => {
    /** Every look at the clock takes 20 ms, and how often a task of the page's got to run before the first option */
    const slow = async (options) => {
        let ticks = 0;
        let running = true;
        const tick = () => {
            if (!running) return;
            ticks++;
            setTimeout(tick, 0);
        };
        let ticksBefore = null;
        const real = runSimulation.getMockImplementation();
        runSimulation.mockImplementation(async (params) => {
            if (runSimulation.mock.calls.length === 1) {
                const result = await real(params);
                setTimeout(tick, 0);
                return result;
            }
            ticksBefore ??= ticks;
            return real(params);
        });
        let at = 0;
        const result = await search(setup(), { now: () => (at += 20), ...options(() => ticks) });
        running = false;
        return { result, ticksBefore };
    };

    test('lets the page run in between, and shares the same fights', async () => {
        const { result, ticksBefore } = await slow(() => ({}));
        expect(ticksBefore).toBeGreaterThan(1);
        expect(result.results).toHaveLength(8);
        expect(runSimulation).toHaveBeenCalledTimes(5);
    });

    test('Stop pressed in between simulates nothing more', async () => {
        const { result } = await slow((ticks) => ({ abortSignal: () => ticks() > 0 }));
        expect(result.results).toEqual([]);
        expect(runSimulation).toHaveBeenCalledTimes(1);
    });
});

describe('failure, Stop and resume', () => {
    const failOnce = (match) => {
        const real = runSimulation.getMockImplementation();
        let failed = false;
        runSimulation.mockImplementation(async (params) => {
            if (!failed && match(params)) {
                failed = true;
                throw new Error('worker died');
            }
            return real(params);
        });
    };

    test('a failed run fails the search as it did, and is not handed to the option after it', async () => {
        failOnce((params) => params.playerDTOs[0].houseRooms['/house_rooms/kitchen'] === 2);
        await expect(search()).rejects.toThrow('worker died');
        // Nothing is kept between searches: the next one simulates everything again and finishes
        runSimulation.mockClear();
        expect((await search()).results).toHaveLength(8);
        expect(runSimulation).toHaveBeenCalledTimes(5);
    });

    test('a cancel from elsewhere starts nothing for the steps waiting on one leveling sim', async () => {
        settings.combatSim_maxConcurrentSims = 4;
        const real = runSimulation.getMockImplementation();
        let cancel;
        const cancelled = new Promise((_resolve, reject) => (cancel = () => reject(new Error('Cancelled'))));
        cancelled.catch(() => {});
        let boosted = 0;
        runSimulation.mockImplementation(async (params) => {
            const attack = params.playerDTOs[0].attackLevel;
            if (attack > 160) {
                boosted++;
                return real(params);
            }
            // The baseline runs; the leveling sim, in another charm, is the one cut short
            if (!params.playerDTOs[0].equipment['/equipment_types/charm']) return real(params);
            return cancelled;
        });
        const charmed = structuredClone(gameData);
        charmed.itemDetailMap['/items/attack_charm'] = {
            name: 'Attack charm',
            equipmentDetail: {
                type: '/equipment_types/charm',
                combatStats: { focusTraining: '/skills/attack' },
                combatEnhancementBonuses: {},
            },
        };
        const params = setup({
            upgradeModes: ['combat_level'],
            combatLevelType: 'increment',
            combatLevelBoost: 1,
            combatLevelSteps: 3,
            extraCandidates: [],
        });
        const run = runUpgradeAnalysis(params, null, { gameData: charmed, now: () => clock });
        const ended = run.catch((error) => error);
        await vi.waitFor(() => expect(boosted).toBe(3));
        await new Promise((resolve) => setTimeout(resolve, 20));
        const before = runSimulation.mock.calls.length;
        cancel();
        expect((await ended).message).toBe('Cancelled');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(runSimulation).toHaveBeenCalledTimes(before);
    });

    test('Stop during a shared fight leaves out every option waiting on it', async () => {
        let stopped = false;
        const real = runSimulation.getMockImplementation();
        runSimulation.mockImplementation(async (params) => {
            if (params.playerDTOs[0].houseRooms['/house_rooms/kitchen'] === 2) {
                stopped = true;
                throw new Error('Cancelled');
            }
            return real(params);
        });
        settings.combatSim_maxConcurrentSims = 1;
        const result = await search(setup(), { abortSignal: () => stopped });
        expect(result.results).toEqual([]);
        expect(runSimulation).toHaveBeenCalledTimes(2);
    });

    test('a run resumed from a checkpoint gives the same rows, and simulates only what is not saved', async () => {
        settings.combatSim_maxConcurrentSims = 1;
        const saved = { rows: [] };
        const checkpoint = {
            onStart: (info) => Object.assign(saved, info, { rows: [...info.rows] }),
            onBaseline: (value) => (saved.baselineDigest = value),
            onRow: (index, row) => saved.rows.push([index, structuredClone(row)]),
        };
        const whole = await search(setup(), { checkpoint });
        // Rows are saved by their place in the list, whichever order they were measured in
        for (const [index, row] of saved.rows) {
            expect(row.candidate.description).toBe(saved.candidates[index].description);
        }
        const kitchen = saved.rows.filter(([, row]) => row.candidate.description === 'Kitchen Lv1 → Lv2');
        runSimulation.mockClear();
        const resumed = await search(setup(), { checkpoint: { resume: { ...saved, rows: kitchen } } });
        expect(resumed.results).toEqual(whole.results);
        // The kitchen's row is saved and its sim is not, so the garden runs: baseline, garden, gym, ring, mace
        expect(hoursRun()).toHaveLength(5);

        // Every row saved: the re-sims get the budget the whole run gave them
        runSimulation.mockClear();
        pace = () => 24;
        const params = setup({ hours: 40, resimCloseCalls: true });
        const long = { rows: [] };
        const first = await search(structuredClone(params), {
            checkpoint: {
                onStart: (info) => Object.assign(long, info, { rows: [...info.rows] }),
                onBaseline: (value) => (long.baselineDigest = value),
                onRow: (index, row, firstPassMs) => {
                    long.rows.push([index, structuredClone(row)]);
                    long.firstPassMs = firstPassMs;
                },
            },
        });
        const again = await search(params, {
            // The saved session's own baseline aside, which the resumed run does again
            checkpoint: { resume: { ...long, firstPassMs: long.firstPassMs - 40_000 } },
        });
        expect(again.resim.budgetMs).toBeCloseTo(first.resim.budgetMs, 3);
        expect(again.results).toEqual(first.results);
    });
});

describe('options that change only experience', () => {
    const rooms = ['Kitchen Lv1 → Lv2', 'Garden Lv1 → Lv2', 'Cellar Lv1 → Lv2'];
    /** Every number of two rows, to float rounding */
    function expectClose(a, b) {
        for (const part of ['metrics', 'deltas', 'goldPer', 'noise']) {
            for (const [key, value] of Object.entries(b[part])) {
                if (typeof value !== 'number') continue;
                if (Number.isFinite(value)) expect(a[part][key]).toBeCloseTo(value, 6);
                else expect(a[part][key]).toBe(value);
            }
        }
        expect(a.significantBy).toEqual(b.significantBy);
    }

    test('are not simulated, and read as the simulation has them', async () => {
        const simulated = byName(await search(setup({ hours: 5 })));
        const without = hoursRun().length;
        runSimulation.mockClear();
        sharing.experience = true;
        const rows = byName(await search(setup({ hours: 5 })));
        // The three rooms were one sim
        expect(hoursRun()).toHaveLength(without - 1);
        for (const name of rooms) {
            expectClose(rows[name], simulated[name]);
            expect(rows[name].deltas.xp).toBeGreaterThan(0);
            expect(rows[name].deltas.dps).toBe(0);
            expect(rows[name].significantBy).toMatchObject({ xp: true, dps: false, profit: false });
        }
        expect(rows['Gym Lv1 → Lv2']).toEqual(simulated['Gym Lv1 → Lv2']);
    });

    test('one that is the baseline’s own fight has changed nothing, not a rounding error', async () => {
        sharing.experience = true;
        for (const luck of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]) {
            Math.random.mockReturnValue(luck);
            const badge = byName(await search())[`${TRINKET} +10`];
            expect(badge.deltas).toEqual({ dps: 0, xp: 0, profit: 0, deaths: 0, encounters: 0 });
            expect(Object.values(badge.significantBy)).not.toContain(true);
        }
    });

    test('the leveling sim of a combat level in another charm is worked out too', async () => {
        const params = () =>
            setup({ hours: 2, upgradeModes: ['combat_level'], extraCandidates: [], combatLevelBoost: 1 });
        const charmed = structuredClone(gameData);
        for (const skill of ['attack', 'melee', 'stamina', 'defense']) {
            charmed.itemDetailMap[`/items/advanced_${skill}_charm`] = {
                name: `Advanced ${skill} Charm`,
                equipmentDetail: {
                    type: '/equipment_types/charm',
                    combatStats: { focusTraining: `/skills/${skill}`, [`${skill}Experience`]: 0.05 },
                    combatEnhancementBonuses: {},
                },
            };
        }
        const run = (extra) => search(params(), { gameData: charmed, ...extra });
        const simulated = byName(await run());
        const without = hoursRun().length;
        runSimulation.mockClear();
        sharing.experience = true;
        const rows = byName(await run());
        expect(hoursRun().length).toBeLessThan(without);
        for (const [name, row] of Object.entries(simulated)) {
            expectClose(rows[name], row);
            expect(rows[name].levelTimeHours).toEqual(row.levelTimeHours);
        }
    });

    test('a precision target simulates them, since its baseline ends where it likes', async () => {
        sharing.experience = true;
        await search(setup({ precision: { target: 1 } }));
        const asked = runSimulation.mock.calls.map(
            ([params]) => params.playerDTOs[0].houseRooms['/house_rooms/kitchen']
        );
        expect(asked).toContain(2);
    });

    test('progress still counts each, and no time is planned for them', async () => {
        sharing.experience = true;
        settings.combatSim_maxConcurrentSims = 1;
        const seen = [];
        await search(setup(), {}, (progress) => seen.push(progress));
        const last = seen[seen.length - 1];
        expect(last.current).toBe(last.total);
        expect(last.remainingMs).toBe(0);
    });
});
